import { add, div, max, mul, sub } from 'biggystring'
import {
  asArray,
  asEither,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue,
  Cleaner
} from 'cleaners'
import {
  EdgeConfirmationState,
  EdgeCurrencyInfo,
  EdgeTokenId,
  EdgeTokenMap,
  EdgeTransaction
} from 'edge-core-js/types'

import { asIntegerString } from '../../common/types'
import {
  decimalToHex,
  pickRandomOne,
  safeErrorMessage
} from '../../common/utils'
import {
  BroadcastResults,
  EdgeTransactionsBlockHeightTuple,
  EthereumNetworkUpdate,
  getFeeRateUsed
} from '../EthereumNetwork'
import {
  asEtherscanGetAccountNonce,
  asEtherscanGetBlockHeight
} from '../ethereumSchema'
import {
  asGetTransactionReceipt,
  asRpcResultString,
  EthereumTxOtherParams,
  RpcResultString
} from '../ethereumTypes'
import { getEvmScanApiKey } from '../fees/feeProviders'
import type { BlockscoutAdapterConfig } from './BlockscoutAdapter'
import { makeEvmScanUrl } from './evmScanUrl'
import {
  EvmScanKeyRefusalError,
  GetTxsParams,
  NetworkAdapter,
  RateLimitError
} from './networkAdapterTypes'

interface GetEthscanAllTxsOptions {
  contractAddress?: string
  /**
   * Set when `contractAddress` is the native asset's ERC-20 interface: the
   * factor from the interface's units to native units.
   */
  nativeInterfaceScale?: string
  searchRegularTxs?: boolean
}

interface GetEthscanAllTxsResponse {
  allTransactions: EdgeTransaction[]
  server: string | undefined
}

const NUM_TRANSACTIONS_TO_QUERY = 50

/** Per source, when `fetchInternalTxs` may call it again after a throttle */
const internalTxsRateLimits = new Map<string, number>()
/** A throttle clears within the provider's window */
const RATE_LIMIT_COOLDOWN_MS = 60 * 1000

/**
 * Per server, chain and key (`''` for a keyless request), when a key whose
 * plan the server said does not cover the chain may be sent again. Only that
 * plan refusal counts: it repeats until the key or plan changes, while
 * "Invalid API Key" can be a passing fault about a good key. A changed key
 * takes an app restart, which clears this map, and the hour bounds how long
 * a plan upgrade waits to take effect.
 */
const keyRefusals = new Map<string, number>()
const KEY_REFUSAL_COOLDOWN_MS = 60 * 60 * 1000

export interface EvmScanAdapterConfig {
  type: 'evmscan'
  servers: string[]

  /** Whether the API supports gastracker module */
  gastrackerSupport?: boolean

  /**
   * Also serve `txlistinternal` through `fetchInternalTxs`, for a chain whose
   * primary history source cannot see internal transactions (the Alchemy
   * adapter on networks without the `internal` category). Off by default:
   * the engine calls `fetchInternalTxs` on every native-asset sync whose
   * history lacks internal rows, so turning it on everywhere would add a
   * request per sync on every chain.
   */
  internalTxsSupport?: boolean
}

export class EvmScanAdapter<
  Config extends
    | EvmScanAdapterConfig
    | BlockscoutAdapterConfig = EvmScanAdapterConfig
> extends NetworkAdapter<Config> {
  /**
   * `fetchTxs` folds internal transactions in, so this stays out of the
   * waterfall unless the config sets `internalTxsSupport`. `BlockscoutAdapter`
   * always serves them here instead.
   */
  fetchInternalTxs:
    | ((params: GetTxsParams) => Promise<EthereumNetworkUpdate>)
    | null = this.servesInternalTxs()
    ? async (params: GetTxsParams): Promise<EthereumNetworkUpdate> =>
        await this.fetchEvmScanInternalTxs(params)
    : null

  /** Extra headers on every `/api` request; subclasses set them per provider */
  protected requestHeaders: Record<string, string> | undefined = undefined

  /**
   * Explorer API keys are shared by every EVM wallet, so throttle replies are
   * routine. Unbounded retries double the wait each time and hold the engine's
   * sync open, which also stops token detection until the app restarts. Give
   * up after a few tries and let the next sync pass ask again.
   */
  protected rateLimitRetries = 3

  batchMulticastRpc = null
  connect = null
  disconnect = null
  fetchTokenBalances = null
  getBaseFeePerGas = null
  multicastRpc = null
  subscribeAddressSync = null

  /** Nullable so a subclass can leave the waterfall; see `BlockscoutAdapter` */
  fetchBlockheight: (() => Promise<EthereumNetworkUpdate>) | null =
    async (): Promise<EthereumNetworkUpdate> => {
      const { result: jsonObj, server } = await this.serialServers(
        async server => {
          if (!server.includes('etherscan') && !server.includes('blockscout')) {
            throw new Error(`Unsupported command eth_blockNumber in ${server}`)
          }
          let blockNumberUrlSyntax = `?module=proxy&action=eth_blockNumber`
          // special case for blockscout
          if (server.includes('blockscout')) {
            blockNumberUrlSyntax = `?module=block&action=eth_block_number`
          }

          const response = await this.fetchGetEtherscan(
            server,
            blockNumberUrlSyntax
          )
          if ('status' in response && response.status === '0') {
            this.handledUnexpectedResponse(server, 'eth_blockNumber', response)
          }
          return { server, result: response }
        }
      )

      const clean = asEtherscanGetBlockHeight(jsonObj)
      return { blockHeight: clean.result, server }
    }

  broadcast = async (
    edgeTransaction: EdgeTransaction
  ): Promise<BroadcastResults> => {
    return await this.parallelServers(async baseUrl => {
      // RSK also uses the "eth_sendRaw" syntax
      const urlSuffix = `?module=proxy&action=eth_sendRawTransaction&hex=${edgeTransaction.signedTx}`
      const response = await this.fetchGetEtherscan(baseUrl, urlSuffix)
      // The proxy module answers every real send in JSON-RPC shape. A
      // `status: "0"` envelope means the API refused the call before it
      // reached a node (a plan or key refusal, an unknown module), and its
      // `result` is a string, which `broadcastResponseHandler` would count
      // as a transaction id:
      if ('status' in response && response.status === '0') {
        const { message, result } = response
        throw new Error(
          `${baseUrl} refused the broadcast: ${message}: ${
            typeof result === 'string' ? result : JSON.stringify(result)
          }`
        )
      }
      return {
        result: this.broadcastResponseHandler(
          response,
          baseUrl,
          edgeTransaction
        ),
        server: 'etherscan'
      }
    }, 'Broadcast failed:')
  }

  fetchNonce = async (): Promise<EthereumNetworkUpdate> => {
    const address = this.ethEngine.walletLocalData.publicKey

    const url = `?module=proxy&action=eth_getTransactionCount&address=${address}&tag=latest`
    const response = await this.serialServers(async server => {
      // if falsy URL then error thrown
      if (!server.includes('etherscan') && !server.includes('blockscout')) {
        throw new Error(
          `Unsupported command eth_getTransactionCount in ${server}`
        )
      }
      const response = await this.fetchGetEtherscan(server, url)
      if ('status' in response && response.status === '0') {
        this.handledUnexpectedResponse(
          server,
          'eth_getTransactionCount',
          response
        )
      }
      return { server, result: response }
    })

    const clean = asEtherscanGetAccountNonce(response.result)
    return { newNonce: clean.result, server: response.server }
  }

  fetchTokenBalance = async (
    tokenId: EdgeTokenId
  ): Promise<EthereumNetworkUpdate> => {
    const address = this.ethEngine.walletLocalData.publicKey
    let response
    let jsonObj
    let server
    let cleanedResponseObj: RpcResultString
    try {
      if (tokenId == null) {
        const url = `?module=account&action=balance&address=${address}&tag=latest`
        response = await this.serialServers(async server => {
          const response = await this.fetchGetEtherscan(server, url)
          if ('status' in response && response.status === '0') {
            this.handledUnexpectedResponse(server, 'eth_getBalance', response)
          }
          asIntegerString(response.result)
          return { server, result: response }
        })

        jsonObj = response.result
        server = response.server
      } else {
        const tokenInfo = this.ethEngine.getTokenInfo(tokenId)
        if (
          tokenInfo != null &&
          typeof tokenInfo.networkLocation?.contractAddress === 'string'
        ) {
          const contractAddress = tokenInfo.networkLocation?.contractAddress

          const url = `?module=account&action=tokenbalance&contractaddress=${contractAddress}&address=${address}&tag=latest`
          const response = await this.serialServers(async server => {
            const response = await this.fetchGetEtherscan(server, url)
            if ('status' in response && response.status === '0') {
              this.handledUnexpectedResponse(
                server,
                'getTokenBalance',
                response
              )
            }
            return { server, result: response }
          })

          jsonObj = response.result
          server = response.server
        }
      }
      cleanedResponseObj = asRpcResultString(jsonObj)
    } catch (e: any) {
      this.ethEngine.error(
        `checkTokenBalEthscan token ${tokenId} response ${String(
          response ?? ''
        )} `,
        e
      )
      // A key refusal keeps its own cause for the caller:
      if (e instanceof EvmScanKeyRefusalError) throw e
      throw new Error(
        `checkTokenBalEthscan invalid ${tokenId} response ${JSON.stringify(
          jsonObj
        )}`
      )
    }
    if (/^\d+$/.test(cleanedResponseObj.result)) {
      const balance = cleanedResponseObj.result
      return { tokenBal: new Map([[tokenId, balance]]), server }
    } else {
      throw new Error(
        `checkTokenBalEthscan returned invalid JSON for ${tokenId}`
      )
    }
  }

  fetchTxs: ((params: GetTxsParams) => Promise<EthereumNetworkUpdate>) | null =
    async (params: GetTxsParams): Promise<EthereumNetworkUpdate> => {
      const { startBlock, tokenId } = params
      let server: string
      let allTransactions
      let includesInternal = false

      if (tokenId === null) {
        const txsRegularResp = await this.getAllTxsEthscan(
          startBlock,
          tokenId,
          asEvmScanTransaction,
          { searchRegularTxs: true }
        )
        let txsInternalResp: GetEthscanAllTxsResponse = {
          allTransactions: [],
          server: ''
        }
        if (this.ethEngine.networkInfo.disableEvmScanInternal !== true) {
          txsInternalResp = await this.getAllTxsEthscan(
            startBlock,
            tokenId,
            asEvmScanInternalTransaction,
            { searchRegularTxs: false }
          )
        }
        // Transfers through the native asset's ERC-20 interface move native
        // value that neither list above reports:
        let txsInterfaceResp: GetEthscanAllTxsResponse = {
          allTransactions: [],
          server: ''
        }
        const { nativeErc20Interface } = this.ethEngine.networkInfo
        if (nativeErc20Interface != null) {
          txsInterfaceResp = await this.getAllTxsEthscan(
            startBlock,
            tokenId,
            asEvmScanTokenTransaction,
            {
              contractAddress: nativeErc20Interface.contractAddress,
              nativeInterfaceScale: div(
                this.ethEngine.currencyInfo.denominations[0].multiplier,
                nativeErc20Interface.multiplier
              )
            }
          )
        }
        server = txsRegularResp.server ?? txsInternalResp.server ?? ''
        allTransactions = mergeEdgeTransactions([
          ...txsRegularResp.allTransactions,
          ...txsInternalResp.allTransactions,
          ...txsInterfaceResp.allTransactions
        ])
        includesInternal =
          this.ethEngine.networkInfo.disableEvmScanInternal !== true
      } else {
        const tokenInfo = this.ethEngine.allTokensMap[tokenId]
        if (
          tokenInfo != null &&
          typeof tokenInfo?.networkLocation?.contractAddress === 'string'
        ) {
          const contractAddress = tokenInfo.networkLocation.contractAddress
          const resp = await this.getAllTxsEthscan(
            startBlock,
            tokenId,
            asEvmScanTokenTransaction,
            { contractAddress }
          )
          server = resp.server ?? ''
          allTransactions = resp.allTransactions
        } else {
          return {}
        }
      }

      return this.makeTxsUpdate(tokenId, startBlock, allTransactions, server, {
        includesInternal
      })
    }

  /**
   * Whether `fetchInternalTxs` takes part in the waterfall. Left out without
   * a server, since `getAllTxsEthscan` answers an empty list with zero rows
   * that would be marked complete and keep the engine from asking the next
   * source. Left out on etherscan.io without a key: every call there would
   * fail; `usableApiKeys` decides what counts as a key.
   */
  private servesInternalTxs(): boolean {
    const { config, ethEngine } = this
    if (!('internalTxsSupport' in config) || config.internalTxsSupport !== true)
      return false
    if (config.servers.length === 0) return false
    if (ethEngine.networkInfo.disableEvmScanInternal === true) return false

    const hasEtherscanKey =
      usableApiKeys(ethEngine.initOptions.etherscanApiKey).length > 0
    return (
      hasEtherscanKey ||
      !config.servers.some(server => server.includes('etherscan.io'))
    )
  }

  /**
   * `txlistinternal` for `fetchInternalTxs`, skipped for a minute after the
   * source throttles. A throttle reply to one wallet pauses every wallet on
   * the same chain and servers, so each one hands the call straight to the
   * next source in the waterfall instead of spending a request to rediscover
   * it.
   */
  protected async fetchEvmScanInternalTxs(
    params: GetTxsParams
  ): Promise<EthereumNetworkUpdate> {
    const { startBlock } = params
    const { chainId } = this.ethEngine.networkInfo.chainParams
    const source = `${this.config.servers.join(',')} (chain ${chainId})`
    const pausedUntil = internalTxsRateLimits.get(source) ?? 0
    if (Date.now() < pausedUntil) {
      throw new Error(
        `Internal transactions from ${source} paused ${Math.ceil(
          (pausedUntil - Date.now()) / 1000
        )}s after a rate limit`
      )
    }

    let response: GetEthscanAllTxsResponse
    try {
      response = await this.getAllTxsEthscan(
        startBlock,
        null,
        asEvmScanInternalTransaction,
        { searchRegularTxs: false }
      )
    } catch (error: unknown) {
      if (error instanceof RateLimitError) {
        internalTxsRateLimits.set(source, Date.now() + RATE_LIMIT_COOLDOWN_MS)
      }
      throw error
    }
    const { allTransactions, server } = response
    return this.makeTxsUpdate(null, startBlock, allTransactions, server, {
      includesInternal: true
    })
  }

  protected makeTxsUpdate(
    tokenId: EdgeTokenId,
    startBlock: number,
    edgeTransactions: EdgeTransactionsBlockHeightTuple['edgeTransactions'],
    server: string | undefined,
    options: { includesInternal: boolean }
  ): EthereumNetworkUpdate {
    const tuple: EdgeTransactionsBlockHeightTuple = {
      blockHeight: startBlock,
      edgeTransactions,
      includesInternal: options.includesInternal
    }
    const maxBlockHeight = edgeTransactions.reduce((max, tx) => {
      return Math.max(max, tx.blockHeight)
    }, 0)
    return {
      tokenTxs: new Map([[tokenId, tuple]]),
      blockHeight: maxBlockHeight,
      server: server ?? ''
    }
  }

  /** The init option holding the key or keys `server` takes */
  protected scanApiKey(server: string): unknown {
    return getEvmScanApiKey(
      this.ethEngine.initOptions,
      this.ethEngine.currencyInfo,
      this.ethEngine.log,
      server
    )
  }

  /**
   * One GET against `server`, with one of its keys picked at random. A build
   * with no usable key sends keyless requests, which count as the key `''`.
   * A key whose plan the server says does not cover this chain is left out
   * for an hour, for every wallet and method, and a call with no key left
   * throws without a request.
   */
  // TODO: Clean return type
  protected async fetchGetEtherscan(
    server: string,
    cmd: string
  ): Promise<EvmScanResponse<unknown>> {
    const { chainId } = this.ethEngine.networkInfo.chainParams
    const apiKeys = usableApiKeys(this.scanApiKey(server))
    const source = `${server} (chain ${chainId})`
    const now = Date.now()
    const sendableKeys = (apiKeys.length > 0 ? apiKeys : ['']).filter(
      key => (keyRefusals.get(`${source} ${key}`) ?? 0) <= now
    )
    if (sendableKeys.length === 0) {
      throw new EvmScanKeyRefusalError(
        `${source} refused ${
          apiKeys.length > 0 ? 'every key' : 'keyless requests'
        } in the last hour`
      )
    }

    // Quick hack to signal to use slower engineFetch over fetch from EdgeIo
    const useFetchCors = server.indexOf('cors-http') === 0
    if (useFetchCors) server = server.replace(/^cors-http/, 'http')

    const apiKey = pickRandomOne(sendableKeys)
    const apiKeyParam = apiKey !== '' ? `&apikey=${apiKey}` : ''

    const url = makeEvmScanUrl(
      server,
      cmd,
      this.ethEngine.networkInfo.chainParams.chainId
    )

    const response = await this.ethEngine.engineFetch(
      `${url}${apiKeyParam}`,
      this.requestHeaders == null ? undefined : { headers: this.requestHeaders }
    )

    if (!response.ok) {
      const resBody = await response.text()
      this.throwError(response, 'fetchGetEtherscan', url, resBody)
    }

    const data = await response.json()
    const cleanData = asEvmScanResponse(asUnknown)(data)
    if ('status' in cleanData && cleanData.status === '0') {
      // The plan refusal goes first, so that a refusal that also mentions a
      // rate limit still leaves the key out instead of retrying it:
      if (isEvmScanPlanRefusalResponse(cleanData)) {
        keyRefusals.set(
          `${source} ${apiKey}`,
          Date.now() + KEY_REFUSAL_COOLDOWN_MS
        )
      } else if (isEvmScanRateLimitResponse(cleanData)) {
        throw new RateLimitError(`fetchGetEtherscan rate limit for ${server}`)
      }
    }
    return cleanData
  }

  protected async getAllTxsEthscan(
    startBlock: number,
    tokenId: EdgeTokenId,
    asTransaction: Cleaner<
      EvmScanTransaction | EvmScanInternalTransaction | EvmScanTokenTransaction
    >,
    options: GetEthscanAllTxsOptions
  ): Promise<GetEthscanAllTxsResponse> {
    const {
      contractAddress,
      nativeInterfaceScale,
      searchRegularTxs = false
    } = options
    const address = this.ethEngine.walletLocalData.publicKey
    let page = 1

    let allTransactions: EdgeTransaction[] = []
    let server: string | undefined
    while (true) {
      const offset = NUM_TRANSACTIONS_TO_QUERY

      let startUrl
      if (contractAddress == null) {
        startUrl = `?action=${
          searchRegularTxs ? 'txlist' : 'txlistinternal'
        }&module=account`
      } else {
        startUrl = `?action=tokentx&contractaddress=${contractAddress}&module=account`
      }

      const url = `${startUrl}&address=${address}&startblock=${startBlock}&endblock=999999999&sort=asc&page=${page}&offset=${offset}`

      const response =
        this.config.servers.length === 0
          ? // HACK: If a currency doesn't have an etherscan API compatible
            // server we need to return an empty array
            { response: { result: [] }, server: undefined }
          : await this.serialServers(async server => {
              const response = await this.fetchGetEtherscan(server, url)
              if (
                'status' in response &&
                response.status === '0' &&
                response.message !== 'No transactions found' &&
                response.message !== 'No internal transactions found' &&
                response.message !== 'No token transfers found'
              ) {
                this.handledUnexpectedResponse(
                  server,
                  'getTransactions',
                  response
                )
              }
              return { server, response }
            })

      server = response.server
      const transactions = asArray(asUnknown)(response.response.result)
      for (let i = 0; i < transactions.length; i++) {
        try {
          let cleanedTx = asTransaction(transactions[i])
          if (nativeInterfaceScale != null && 'tokenDecimal' in cleanedTx) {
            cleanedTx = asNativeInterfaceTransaction(
              cleanedTx,
              nativeInterfaceScale
            )
          }
          const l1RollupFee = await this.getL1RollupFee(cleanedTx)
          const tx = processEvmScanTransaction(
            {
              allTokensMap: this.ethEngine.allTokensMap,
              currencyInfo: this.ethEngine.currencyInfo,
              forWhichAddress: this.ethEngine.walletLocalData.publicKey,
              forWhichTokenId: tokenId,
              forWhichWalletId: this.ethEngine.walletId
            },
            cleanedTx,
            l1RollupFee
          )
          allTransactions = mergeEdgeTransactions([...allTransactions, tx])
        } catch (e: any) {
          this.ethEngine.error(
            `getAllTxsEthscan ${asTransaction.name}\n${safeErrorMessage(
              e
            )}\n${JSON.stringify(transactions[i])}`
          )
          throw new Error(`getAllTxsEthscan ${asTransaction.name} is invalid`)
        }
      }
      if (transactions.length === 0) {
        break
      }
      page++
    }

    return { allTransactions, server }
  }

  protected async getL1RollupFee(
    tx:
      | EvmScanTransaction
      | EvmScanInternalTransaction
      | EvmScanTokenTransaction
  ): Promise<string> {
    const txid = tx.hash ?? tx.transactionHash
    const isSpend =
      tx.from.toLowerCase() ===
      this.ethEngine.walletLocalData.publicKey.toLowerCase()

    let l1RollupFee = '0'
    if (isSpend && this.ethEngine.networkInfo.optimismRollup === true) {
      const rpcResponse = await this.ethEngine.ethNetwork.multicastRpc(
        'eth_getTransactionReceipt',
        [txid]
      )
      let json = asMaybe(asGetTransactionReceipt)(rpcResponse.result.result)
      if (json == null) {
        const path = `?module=proxy&action=eth_getTransactionReceipt&txhash=${txid}`
        const response = await this.serialServers(async server => {
          const response = await this.fetchGetEtherscan(server, path)
          if ('status' in response && response.status === '0') {
            this.handledUnexpectedResponse(
              server,
              'eth_getTransactionReceipt',
              response
            )
          }
          return response
        })
        json = asGetTransactionReceipt(response.result)
      }
      l1RollupFee = add(l1RollupFee, decimalToHex(json.l1Fee))
    }

    return l1RollupFee
  }

  protected handledUnexpectedResponse(
    server: string,
    action: string,
    response: EvmScanErrorResponse
  ): never {
    const message = `Unexpected response from ${server} for action '${action}': ${
      response.status
    } ${response.message} (results: ${typeof response.result})`
    this.ethEngine.error(message)
    throw isEvmScanKeyRefusalResponse(response)
      ? new EvmScanKeyRefusalError(message)
      : new Error(message)
  }
}

/**
 * This is context info about the evm transaction being processed.
 * It contains information about the wallet, currency, and tokens which
 * the transaction is being processed for.
 **/
export interface TransactionProcessingContext {
  allTokensMap: EdgeTokenMap
  currencyInfo: EdgeCurrencyInfo
  /** Which wallet address which the transaction is being processed for */
  forWhichAddress: string
  /** Which tokenId is the transaction being processed for */
  forWhichTokenId: EdgeTokenId
  /** Which walletId is the transaction being processed for */
  forWhichWalletId: string
}

export function processEvmScanTransaction(
  context: TransactionProcessingContext,
  tx: EvmScanTransaction | EvmScanInternalTransaction | EvmScanTokenTransaction,
  l1RollupFee: string
): EdgeTransaction {
  const ourReceiveAddresses: string[] = []

  const txid = tx.hash ?? tx.transactionHash
  if (txid == null) {
    throw new Error('Invalid transaction result format')
  }

  const isSpend =
    tx.from.toLowerCase() === context.forWhichAddress.toLowerCase()
  const tokenTx = context.forWhichTokenId != null
  let currencyCode: string = context.currencyInfo.currencyCode
  if (tokenTx) {
    const knownToken = context.allTokensMap[context.forWhichTokenId ?? '']
    if (knownToken === undefined) {
      throw new Error(
        `Unknown token ${context.forWhichTokenId} for ${context.forWhichAddress}`
      )
    }
    currencyCode =
      context.allTokensMap[context.forWhichTokenId ?? ''].currencyCode
  }
  const gasPrice = 'gasPrice' in tx ? tx.gasPrice : undefined
  const nativeNetworkFee: string =
    gasPrice != null ? mul(gasPrice, tx.gasUsed) : '0'

  let nativeAmount: string
  let networkFee: string
  let parentNetworkFee: string | undefined

  if (isSpend) {
    if (tokenTx) {
      nativeAmount = sub('0', tx.value)
      networkFee = '0'
      parentNetworkFee = add(nativeNetworkFee, l1RollupFee)
    } else {
      // Spend to self. netNativeAmount is just the fee
      if (tx.from.toLowerCase() === tx.to.toLowerCase()) {
        nativeAmount = sub(sub('0', nativeNetworkFee), l1RollupFee)
        networkFee = add(nativeNetworkFee, l1RollupFee)
      } else {
        nativeAmount = sub(
          sub(sub('0', tx.value), nativeNetworkFee),
          l1RollupFee
        )
        networkFee = add(nativeNetworkFee, l1RollupFee)
      }
    }
  } else {
    nativeAmount = tx.value
    networkFee = '0'
    ourReceiveAddresses.push(context.forWhichAddress)
  }

  const otherParams: EthereumTxOtherParams = {
    from: [tx.from],
    to: [tx.to],
    gas: tx.gas,
    gasPrice: gasPrice ?? '',
    gasUsed: tx.gasUsed,
    isFromMakeSpend: false,
    nonceUsed: tx.nonce
  }

  let blockHeight = parseInt(tx.blockNumber)
  if (blockHeight < 0) blockHeight = 0

  const confirmations: EdgeConfirmationState | undefined =
    tx.isError === '1' ? 'failed' : undefined

  const edgeTransaction: EdgeTransaction = {
    blockHeight,
    currencyCode,
    confirmations,
    date: parseInt(tx.timeStamp),
    feeRateUsed:
      gasPrice != null
        ? getFeeRateUsed(gasPrice, tx.gas, tx.gasUsed)
        : undefined,
    isSend: nativeAmount.startsWith('-'),
    memos: [],
    nativeAmount,
    networkFee,
    networkFees: [],
    otherParams,
    ourReceiveAddresses,
    parentNetworkFee,
    signedTx: '',
    tokenId: context.forWhichTokenId,
    txid,
    walletId: context.forWhichWalletId
  }

  return edgeTransaction
  // or should be this.addTransaction(4, tokenId, edgeTransaction)?
}

/**
 * Restates a transfer through the native asset's ERC-20 interface as a native
 * value movement. The gas price is dropped because the same transaction's
 * `txlist` row already carries its fee, and merging adds amounts. A row with
 * no gas price reports no fee and no fee rate.
 */
export function asNativeInterfaceTransaction(
  tx: EvmScanTokenTransaction,
  nativeInterfaceScale: string
): EvmScanInternalTransaction {
  const { gasPrice, ...rest } = tx
  return {
    ...rest,
    value: mul(tx.value, nativeInterfaceScale)
  }
}

export function mergeEdgeTransactions(
  transactions: EdgeTransaction[]
): EdgeTransaction[] {
  // The Map key is the txid and tokenId concatenated. The txid is compared
  // case-insensitively because rows from two APIs may not agree on hex case.
  const txidToTransaction: Map<string, EdgeTransaction> = new Map()
  for (const transaction of transactions) {
    const uniqueKey = `${transaction.txid.toLowerCase()}:${
      transaction.tokenId ?? ''
    }`
    const existingTransaction = txidToTransaction.get(uniqueKey)
    if (existingTransaction == null) {
      txidToTransaction.set(uniqueKey, transaction)
      continue
    }

    // A non-zero network fee is expected to always be present in at least
    // one transaction for native currency transactions. If both sides
    // transactions have a non-zero network fee, they are expected to match.
    if (
      existingTransaction.networkFee !== '0' &&
      transaction.networkFee !== '0' &&
      transaction.networkFee !== existingTransaction.networkFee
    ) {
      throw new Error(
        `Failed to merge transaction '${uniqueKey}': Mismatch networkFee`
      )
    }

    // Parent network is expected to always match for token transactions:
    if (
      existingTransaction.parentNetworkFee != null &&
      transaction.parentNetworkFee != null &&
      existingTransaction.parentNetworkFee !== transaction.parentNetworkFee
    ) {
      throw new Error(
        `Failed to merge transaction '${uniqueKey}': Mismatch parentNetworkFee`
      )
    }

    // We can safely assume that the networkFees for each transaction are
    // either the same or one or both are zero. So, we can take the max
    // of the two networkFees to get the merged networkFee:
    const mergedNetworkFee = max(
      existingTransaction.networkFee,
      transaction.networkFee
    )

    // We can safely assume that the parentNetworkFees for each transaction
    // are either the same or one or both are undefined. So, we can take the
    // first non-undefined parentNetworkFee to get the merged parentNetworkFee:
    const mergedParentNetworkFee =
      existingTransaction.parentNetworkFee ?? transaction.parentNetworkFee

    // Update the existing transaction:
    const nativeAmount = add(
      existingTransaction.nativeAmount,
      transaction.nativeAmount
    )

    const mergedTx = {
      ...existingTransaction,
      isSend: nativeAmount.startsWith('-'),
      nativeAmount,
      networkFee: mergedNetworkFee,
      ourReceiveAddresses: [
        ...existingTransaction.ourReceiveAddresses,
        ...transaction.ourReceiveAddresses
      ]
    }
    if (mergedParentNetworkFee != null) {
      mergedTx.parentNetworkFee = mergedParentNetworkFee
    }

    txidToTransaction.set(uniqueKey, mergedTx)
  }

  return Array.from(txidToTransaction.values())
}

/**
 * Whether a `status: "0"` reply is the API throttling us rather than a real
 * error. Etherscan puts the text in `result` ("Max calls per sec rate limit
 * reached", "Max rate limit reached"); Blockscout answers with `result: null`
 * and the text in `message` ("Too many requests. Increase limits now at
 * https://dev.blockscout.com").
 */
export function isEvmScanRateLimitResponse(
  response: EvmScanErrorResponse
): boolean {
  if (
    typeof response.result === 'string' &&
    /Max calls|rate limit/i.test(response.result)
  ) {
    return true
  }
  return /too many requests|rate limit/i.test(response.message)
}

/**
 * Whether a `status: "0"` reply says the key's plan, or keyless use, does not
 * cover the chain. Etherscan V2 sends it for a free-tier key or a keyless
 * request on a paid-only chain.
 */
export function isEvmScanPlanRefusalResponse(
  response: EvmScanErrorResponse
): boolean {
  return (
    typeof response.result === 'string' &&
    /Free API access is not supported/i.test(response.result)
  )
}

/**
 * Whether a `status: "0"` reply refuses the key itself: missing, invalid, or
 * on a plan that does not cover the chain. Etherscan puts the text in
 * `result` ("Missing/Invalid API Key", "Free API access is not supported for
 * this chain"). Unlike a throttle, waiting does not clear it.
 */
export function isEvmScanKeyRefusalResponse(
  response: EvmScanErrorResponse
): boolean {
  return (
    typeof response.result === 'string' &&
    /Invalid API Key|Free API access is not supported/i.test(response.result)
  )
}

/**
 * The keys in an API-key init option that can authenticate a request,
 * trimmed. The app's `env.json` schema fills an unset key with `''` or `[]`
 * and a list can carry blank entries, so only non-blank strings count: a
 * caller that picks one at random never picks a blank one.
 */
export function usableApiKeys(apiKey: unknown): string[] {
  const keys: unknown[] = Array.isArray(apiKey) ? apiKey : [apiKey]
  const usable: string[] = []
  for (const key of keys) {
    if (typeof key === 'string' && key.trim() !== '') usable.push(key.trim())
  }
  return usable
}

export interface EvmScanErrorResponse {
  status: '0'
  message: string
  result: unknown
}
const asEvmScanErrorResponse = asObject<EvmScanErrorResponse>({
  status: asValue('0'),
  message: asString,
  result: asUnknown
})

interface EvmScanSuccessResponse<T> {
  /**
   * "1" is a complete answer. Blockscout answers "2" with the rows it has
   * when part of the requested block range is still being indexed
   * ("Some internal transactions within this block range have not yet been
   * processed"); the lookback overlap on the next sync picks up the rest.
   */
  status: '1' | '2'
  message: string
  result: T
}
const asEvmScanSuccessResponse =
  <T>(asT: Cleaner<T>): Cleaner<EvmScanSuccessResponse<T>> =>
  (raw: unknown) => {
    return asObject<EvmScanSuccessResponse<T>>({
      status: asValue('1', '2'),
      message: asString,
      result: asT
    })(raw)
  }

interface EvmScanProxyResponse<T> {
  jsonrpc: '2.0'
  id: number
  result: T
}
const asEvmScanProxyResponse =
  <T>(asT: Cleaner<T>): Cleaner<EvmScanProxyResponse<T>> =>
  (raw: unknown) => {
    return asObject<EvmScanProxyResponse<T>>({
      jsonrpc: asValue('2.0'),
      id: asNumber,
      result: asT
    })(raw)
  }

export type EvmScanResponse<T> =
  | EvmScanSuccessResponse<T>
  | EvmScanProxyResponse<T>
  | EvmScanErrorResponse
export const asEvmScanResponse =
  <T>(asT: Cleaner<T>): Cleaner<EvmScanResponse<T>> =>
  (raw: unknown) => {
    return asEither(
      asEvmScanErrorResponse,
      asEvmScanSuccessResponse(asT),
      asEvmScanProxyResponse(asT)
    )(raw)
  }

export type EvmScanTransaction = ReturnType<typeof asEvmScanTransaction>
export const asEvmScanTransaction = asObject({
  blockNumber: asString,
  timeStamp: asString,
  hash: asOptional(asString),
  transactionHash: asOptional(asString),
  to: asString,
  from: asString,
  value: asString,
  nonce: asString,
  gasPrice: asString,
  gas: asString,
  gasUsed: asString,
  confirmations: asOptional(asString),
  isError: asOptional(asString)
})

export type EvmScanInternalTransaction = ReturnType<
  typeof asEvmScanInternalTransaction
>
export const asEvmScanInternalTransaction = asObject({
  hash: asOptional(asString),
  transactionHash: asOptional(asString),
  blockNumber: asString,
  timeStamp: asString,
  gasUsed: asString,
  value: asString,
  nonce: asOptional(asString),
  from: asString,
  to: asString,
  gas: asString,
  isError: asOptional(asString),
  contractAddress: asOptional(asString)
})

export type EvmScanTokenTransaction = ReturnType<
  typeof asEvmScanTokenTransaction
>
export const asEvmScanTokenTransaction = asObject({
  blockNumber: asString,
  timeStamp: asString,
  hash: asOptional(asString),
  transactionHash: asOptional(asString),
  to: asString,
  from: asString,
  value: asString,
  nonce: asString,
  gasPrice: asString,
  gas: asString,
  gasUsed: asString,
  confirmations: asString,
  contractAddress: asString,
  isError: asOptional(asString),
  tokenName: asString,
  tokenSymbol: asString,
  tokenDecimal: asString
})
