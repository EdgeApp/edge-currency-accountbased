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
  hasApiKey,
  pickRandom,
  safeErrorMessage
} from '../../common/utils'
import type { EthereumEngine } from '../EthereumEngine'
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

/**
 * Per-server-list moment (ms since epoch) before which `fetchInternalTxs` is
 * skipped after a throttle reply, shared by every wallet on the same servers
 * so one 429 pauses all of them instead of each rediscovering it. The hosted
 * APIs throttle per API key across all of their chains, so the key leaves the
 * chain out.
 */
const internalTxsCooldownUntil = new Map<string, number>()
const INTERNAL_TXS_COOLDOWN_MS = 60 * 1000

export interface EvmScanAdapterConfig {
  type: 'evmscan'
  servers: string[]

  /** Whether the API supports gastracker module */
  gastrackerSupport?: boolean

  /**
   * Serve `txlistinternal` through `fetchInternalTxs`, so the engine merges
   * internal transactions into a native-asset sync whose `fetchTxs` came
   * from an adapter that cannot see them. Without a usable `etherscanApiKey`
   * the adapter also drops its etherscan.io servers, since Etherscan answers
   * keyless requests with an error on every pass, and leaves every waterfall
   * when no server remains.
   */
  internalTxsSource?: boolean
}

export class EvmScanAdapter<
  Config extends
    | EvmScanAdapterConfig
    | BlockscoutAdapterConfig = EvmScanAdapterConfig
> extends NetworkAdapter<Config> {
  /**
   * Set by the constructor when the config opts in with `internalTxsSource`,
   * unless the network disables Etherscan internal transactions; Blockscout
   * always serves them (see `BlockscoutAdapter`).
   */
  fetchInternalTxs:
    | ((params: GetTxsParams) => Promise<EthereumNetworkUpdate>)
    | null = null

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

  constructor(ethEngine: EthereumEngine, config: Config) {
    super(ethEngine, config)
    if (!this.isInternalTxsSource()) return

    // Etherscan answers a keyless request with a `NOTOK` error rather than
    // data, so a build without an `etherscanApiKey` drops the etherscan.io
    // servers, the only ones that key serves (see `getEvmScanApiKey`). With
    // no server left the adapter leaves every waterfall and the broadcast, the
    // way `BlockscoutAdapter` and `AlchemyAdapter` do, since each remaining
    // call could only fail.
    this.dropKeylessServers(
      ethEngine.initOptions.etherscanApiKey,
      'etherscanApiKey',
      'etherscan.io'
    )
    if (this.config.servers.length === 0) {
      this.broadcast = null
      this.fetchBlockheight = null
      this.fetchNonce = null
      this.fetchTokenBalance = null
      this.fetchTxs = null
      return
    }

    if (ethEngine.networkInfo.disableEvmScanInternal !== true) {
      this.fetchInternalTxs = async (
        params: GetTxsParams
      ): Promise<EthereumNetworkUpdate> =>
        await this.fetchInternalTxsEthscan(params)
    }
  }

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

  broadcast: ((tx: EdgeTransaction) => Promise<BroadcastResults>) | null =
    async (edgeTransaction: EdgeTransaction): Promise<BroadcastResults> => {
      return await this.parallelServers(async baseUrl => {
        // RSK also uses the "eth_sendRaw" syntax
        const urlSuffix = `?module=proxy&action=eth_sendRawTransaction&hex=${edgeTransaction.signedTx}`
        const response = await this.fetchGetEtherscan(baseUrl, urlSuffix)
        // A JSON-RPC answer has no `status`. A key or plan problem comes back
        // in the explorer's own envelope instead, `status: '0'` with the
        // reason as a string `result`, which must not pass for a txid:
        if ('status' in response && response.status === '0') {
          this.handledUnexpectedResponse(
            baseUrl,
            'eth_sendRawTransaction',
            response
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

  fetchNonce: (() => Promise<EthereumNetworkUpdate>) | null =
    async (): Promise<EthereumNetworkUpdate> => {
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

  fetchTokenBalance:
    | ((tokenId: EdgeTokenId) => Promise<EthereumNetworkUpdate>)
    | null = async (tokenId: EdgeTokenId): Promise<EthereumNetworkUpdate> => {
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
   * `txlistinternal` for the wallet's address, paused for every wallet on
   * the same servers for a minute after a throttle reply.
   */
  protected async fetchInternalTxsEthscan(
    params: GetTxsParams
  ): Promise<EthereumNetworkUpdate> {
    const { startBlock } = params
    const cooldownKey = this.config.servers.join(',')
    const cooldownUntil = internalTxsCooldownUntil.get(cooldownKey) ?? 0
    if (Date.now() < cooldownUntil) {
      throw new Error(
        `Internal transactions from ${cooldownKey} paused ${Math.ceil(
          (cooldownUntil - Date.now()) / 1000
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
        internalTxsCooldownUntil.set(
          cooldownKey,
          Date.now() + INTERNAL_TXS_COOLDOWN_MS
        )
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

  /** Whether an Etherscan config opted in with `internalTxsSource` */
  /**
   * Removes the servers whose URL includes `host` when the init option
   * `keyName` holds no usable key, for a host that answers a keyless request
   * with an error rather than data. The app's `env.json` schema fills an
   * unset key with an empty string or an empty list rather than leaving it
   * out; `hasApiKey` reads all of them.
   */
  protected dropKeylessServers(
    key: unknown,
    keyName: string,
    host: string
  ): void {
    if (hasApiKey(key)) return
    this.config = {
      ...this.config,
      servers: this.config.servers.filter(server => {
        if (!server.includes(host)) return true
        this.ethEngine.warn(`Server dropped: no ${keyName} for ${server}`)
        return false
      })
    }
  }

  private isInternalTxsSource(): boolean {
    const config: EvmScanAdapterConfig | BlockscoutAdapterConfig = this.config
    return config.type === 'evmscan' && config.internalTxsSource === true
  }

  // TODO: Clean return type
  protected async fetchGetEtherscan(
    server: string,
    cmd: string
  ): Promise<EvmScanResponse<unknown>> {
    const scanApiKey = getEvmScanApiKey(
      this.ethEngine.initOptions,
      this.ethEngine.currencyInfo,
      this.ethEngine.log,
      server
    )

    // Quick hack to signal to use slower engineFetch over fetch from EdgeIo
    const useFetchCors = server.indexOf('cors-http') === 0
    if (useFetchCors) server = server.replace(/^cors-http/, 'http')

    // `hasApiKey` accepts a list with blank entries, so only real keys are
    // picked from:
    const apiKey = Array.isArray(scanApiKey)
      ? pickRandom(
          scanApiKey.filter(key => key.trim() !== ''),
          1
        )[0] ?? ''
      : scanApiKey ?? ''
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
    if (
      'status' in cleanData &&
      cleanData.status === '0' &&
      isEvmScanRateLimitResponse(cleanData)
    ) {
      throw new RateLimitError(`fetchGetEtherscan rate limit for ${server}`)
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
    // A string `result` is the explorer's reason, such as a plan or key
    // error; anything else is data and stays out of the log:
    const detail =
      typeof response.result === 'string'
        ? response.result.slice(0, 200)
        : `results: ${typeof response.result}`
    const message = `Unexpected response from ${server} for action '${action}': ${response.status} ${response.message} (${detail})`
    this.ethEngine.error(message)
    throw new Error(message)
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
