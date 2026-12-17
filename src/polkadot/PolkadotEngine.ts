// Force asm.js crypto on RN to avoid WASM crash paths
import '@polkadot/wasm-crypto/initOnlyAsm'
import '@polkadot/api-augment/polkadot'

import { ApiPromise, Keyring } from '@polkadot/api'
import { Option } from '@polkadot/types/codec'
import { PalletAssetsAssetAccount } from '@polkadot/types/lookup'
import { abs, add, div, gt, lte, mul, sub } from 'biggystring'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineOptions,
  EdgeDenomination,
  EdgeFetchFunction,
  EdgeFreshAddress,
  EdgeSpendInfo,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTxAmount,
  EdgeWalletInfo,
  InsufficientFundsError,
  JsonObject,
  NetworkError,
  NoAmountSpecifiedError
} from 'edge-core-js/types'
import { base16 } from 'rfc4648'

import { CurrencyEngine } from '../common/CurrencyEngine'
import { PluginEnvironment } from '../common/innerPlugin'
import { getRandomDelayMs } from '../common/network'
import { makeTokenSyncTracker, TokenSyncTracker } from '../common/SyncTracker'
import { asMaybeContractLocation } from '../common/tokenHelpers'
import {
  cleanTxLogs,
  getOtherParams,
  makeEngineFetch,
  makeMutex,
  snooze
} from '../common/utils'
import { PolkadotTools } from './PolkadotTools'
import {
  asLiberlandMeritsResponse,
  asLiberlandTransfersResponse,
  asPolkadotInitOptions,
  asPolkadotWalletOtherData,
  asPolkapolkadotPrivateKeys,
  asSafePolkadotWalletInfo,
  asSubscanResponse,
  asTransactions,
  LiberlandTransfer,
  PolkadotInitOptions,
  PolkadotNetworkInfo,
  PolkadotWalletOtherData,
  SafePolkadotWalletInfo,
  SubscanResponse,
  SubscanTx
} from './polkadotTypes'

const ACCOUNT_POLL_MILLISECONDS = getRandomDelayMs(20000)
const BLOCKCHAIN_POLL_MILLISECONDS = getRandomDelayMs(20000)
const TRANSACTION_POLL_MILLISECONDS = getRandomDelayMs(20000)

/**
 * Every Polkadot wallet in every copy of the app shares one Subscan API key,
 * so throttle replies are routine. Retrying forever never finished the
 * history pass, so the wallet never reported a full sync. Give up after a few
 * tries and let the next poll ask again.
 */
const SUBSCAN_RETRY_LIMIT = 3
const SUBSCAN_RETRY_MILLISECONDS = 1000

/**
 * How long a spend waits for the node connection before it reports the
 * network as unreachable.
 */
const API_CONNECT_WAIT_MILLISECONDS = 10000

/** Resolves with the node API once `startEngine` connects. */
interface ApiReady {
  promise: Promise<ApiPromise>
  resolve: (api: ApiPromise) => void
  resolved: boolean
}

export class PolkadotEngine extends CurrencyEngine<
  PolkadotTools,
  SafePolkadotWalletInfo,
  TokenSyncTracker
> {
  engineFetch: EdgeFetchFunction
  initOptions: PolkadotInitOptions
  networkInfo: PolkadotNetworkInfo
  otherData!: PolkadotWalletOtherData
  keypair!: Keyring
  lightMode: boolean
  nonce: number
  private readonly queryTxMutex = makeMutex()

  /** How long `getApi` waits for the node connection. */
  apiConnectWaitMs: number = API_CONNECT_WAIT_MILLISECONDS

  /** The node API, while the engine runs and its connection is up. */
  private api: ApiPromise | undefined
  private apiReady: ApiReady = makeApiReady()
  /**
   * Wakes calls waiting on a dropped socket when `killEngine` drops its
   * API, or `renewApi` replaces it.
   */
  private readonly apiReplacedListeners = new Set<() => void>()
  /** Set while `renewApi` opens a new connection. */
  private renewingApi = false

  /** Counts `startEngine` and `killEngine` calls, to spot a superseded start. */
  private connectGeneration = 0
  private started = false
  /** Holds this start's place on the shared node connection. */
  private apiSubscriber: object = {}

  constructor(
    env: PluginEnvironment<PolkadotNetworkInfo>,
    tools: PolkadotTools,
    walletInfo: SafePolkadotWalletInfo,
    opts: EdgeCurrencyEngineOptions
  ) {
    super(env, tools, walletInfo, opts, makeTokenSyncTracker)
    this.engineFetch = makeEngineFetch(env.io)
    this.initOptions = asPolkadotInitOptions(env.initOptions)
    this.networkInfo = env.networkInfo
    this.lightMode = opts.lightMode ?? false
    this.nonce = 0
  }

  setOtherData(raw: any): void {
    this.otherData = asPolkadotWalletOtherData(raw)
  }

  async getRecipientBalance(
    api: ApiPromise,
    recipient: string
  ): Promise<string> {
    try {
      const account = await api.query.system.account(recipient)
      return account.data.free.toString()
    } catch (e: any) {
      // API returns valid response for empty accounts. For other errors just assume the recipient's account is sufficient.
      return this.minimumAddressBalance
    }
  }

  /**
   * Returns the node API once it is connected. The connection opens in
   * `startEngine`, so a spend can arrive before it exists, and its socket
   * can drop and reconnect while the engine runs. Waits a bounded time for
   * either, following a restart's API if `killEngine` replaces the one it
   * waits on, then reports the network as unreachable.
   */
  private async getApi(): Promise<ApiPromise> {
    const deadline = Date.now() + this.apiConnectWaitMs
    let api: ApiPromise | undefined
    while (true) {
      api = this.api
      if (api?.isConnected === true) return api
      const out = await this.waitForApi(api, deadline - Date.now())
      if (out === 'timeout') break
      if (out !== 'replaced') return out
    }
    if (api != null && !api.isConnected) this.renewApi(api)
    throw new NetworkError(
      `Unable to connect to the ${this.currencyInfo.chainDisplayName} network. Wait for the wallet to connect, then try again.`
    )
  }

  /**
   * Swaps a socket that stayed down through a whole `getApi` wait for a
   * new connection, which opens once the node answers. The provider
   * retries a dropped socket by itself, but its socket can also stay down
   * after the node returns, which left the wallet offline until the app
   * restarted. Calls waiting on the stale API get the new one.
   */
  private renewApi(stale: ApiPromise): void {
    if (this.renewingApi || !this.started) return
    this.renewingApi = true
    const generation = this.connectGeneration
    this.log.warn('Node connection is down, opening a new one')
    this.tools
      .renewApi(stale, this.apiSubscriber)
      .then(api => {
        // A kill released this start's place on the connection:
        if (generation !== this.connectGeneration) return
        this.log.warn('Opened a new node connection')
        this.api = api
        for (const onReplaced of [...this.apiReplacedListeners]) onReplaced()
      })
      .catch((error: unknown) => {
        if (generation !== this.connectGeneration) return
        this.log.warn(`Opening a new node connection failed: ${String(error)}`)
      })
      .finally(() => {
        this.renewingApi = false
      })
  }

  /**
   * Waits up to `waitMs` for the engine's API to connect. Reports
   * `replaced` when `killEngine` drops the disconnected API being waited on.
   */
  private async waitForApi(
    api: ApiPromise | undefined,
    waitMs: number
  ): Promise<ApiPromise | 'replaced' | 'timeout'> {
    if (waitMs <= 0) return 'timeout'
    let timer: ReturnType<typeof setTimeout> | undefined
    let onConnected: (() => void) | undefined
    let onReplaced: (() => void) | undefined
    const timeout = new Promise<'timeout'>(resolve => {
      timer = setTimeout(() => resolve('timeout'), waitMs)
    })
    const waits: Array<Promise<ApiPromise | 'replaced' | 'timeout'>> = [timeout]
    if (api == null) {
      waits.push(this.apiReady.promise)
    } else {
      waits.push(
        new Promise<ApiPromise>(resolve => {
          // Attached in the same tick as the `isConnected` check in
          // `getApi`, so that a reconnect cannot fall between them:
          onConnected = () => resolve(api)
          api.once('connected', onConnected)
        }),
        new Promise<'replaced'>(resolve => {
          onReplaced = () => resolve('replaced')
          this.apiReplacedListeners.add(onReplaced)
        })
      )
    }

    try {
      return await Promise.race(waits)
    } finally {
      clearTimeout(timer)
      if (api != null && onConnected != null) api.off('connected', onConnected)
      if (onReplaced != null) this.apiReplacedListeners.delete(onReplaced)
    }
  }

  async fetchLiberlandScan(
    endpoint: string,
    operationName: string,
    query: string,
    variables: JsonObject
  ): Promise<any> {
    const body = {
      operationName,
      variables,
      query
    }

    const options = {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    }

    const response = await this.engineFetch(endpoint, options)
    if (!response.ok) {
      throw new Error(`Liberland API failed with status ${response.status}`)
    }
    const out = await response.json()
    return out
  }

  async fetchSubscan(
    baseSubscanUrl: string,
    endpoint: string,
    body: JsonObject
  ): Promise<SubscanResponse> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    }
    if (this.initOptions.subscanApiKey !== '') {
      headers['X-API-Key'] = this.initOptions.subscanApiKey
    }
    const options = {
      method: 'POST',
      headers,
      body: JSON.stringify(body)
    }
    const response = await this.engineFetch(baseSubscanUrl + endpoint, options)
    if (!response.ok) {
      throw new Error(`Subscan ${endpoint} failed with ${response.status}`)
    }
    const out = await response.json()
    return asSubscanResponse(out)
  }

  async queryBalance(): Promise<void> {
    const api = await this.getApi()
    const accountBalanceRes = await api.query.system.account(
      this.walletInfo.keys.publicKey
    )
    this.nonce = accountBalanceRes.nonce.toNumber()
    this.updateBalance(null, accountBalanceRes.data.free.toString())

    for (const tokenId of this.enabledTokenIds) {
      const token = this.allTokensMap[tokenId]
      if (token == null) continue
      const networkLocation = asMaybeContractLocation(token.networkLocation)
      if (networkLocation == null) continue

      const tokenBalanceRes = await api.query.assets.account<
        Option<PalletAssetsAssetAccount>
      >(networkLocation.contractAddress, this.walletInfo.keys.publicKey)

      let tokenBalance = '0'
      if (tokenBalanceRes.isSome) {
        tokenBalance = tokenBalanceRes.unwrap().balance.toString()
      }
      this.updateBalance(tokenId, tokenBalance)
    }
  }

  async queryBlockheight(): Promise<void> {
    try {
      const api = await this.getApi()
      const response = await api.rpc.chain.getBlock()
      const height = response.block.header.number.toNumber()
      this.updateBlockHeight(height)
    } catch (e: any) {
      this.warn('queryBlockheight failed with error: ', e)
    }
  }

  processPolkadotTransaction(tx: SubscanTx, isActiveChain: boolean): void {
    const {
      from,
      to,
      success,
      hash,
      block_num: blockHeight,
      block_timestamp: date,
      module,
      amount: transferAmount, // large denomination
      fee // small denomination
    } = tx

    // Skip irrelevant transactions
    if (module !== 'balances') return

    // Fix amount for unsuccessful transactions
    const amount = success ? transferAmount : '0'

    const denom = this.getDenomination(null)

    const ourReceiveAddresses = []

    let nativeAmount = mul(amount, denom.multiplier)
    if (from === this.walletInfo.keys.publicKey) {
      nativeAmount = `-${add(nativeAmount, fee)}`
    } else {
      ourReceiveAddresses.push(to)
    }

    const edgeTransaction: EdgeTransaction = {
      blockHeight,
      confirmations: !isActiveChain ? 'confirmed' : undefined,
      currencyCode: this.currencyInfo.currencyCode,
      date,
      isSend: nativeAmount.startsWith('-'),
      memos: [],
      nativeAmount,
      networkFee: fee,
      networkFees: [],
      ourReceiveAddresses,
      signedTx: '',
      tokenId: null,
      txid: hash,
      walletId: this.walletId
    }
    this.addTransaction(null, edgeTransaction)
  }

  async queryLiberlandTransactions(): Promise<void> {
    let hasNextPage = true
    let endCursor = null
    let processedCount = 0

    const endpoint = this.networkInfo.liberlandScanUrl
    if (endpoint == null) {
      this.warn('`liberlandBaseUrl` not defined')
      return
    }

    const userId = this.walletInfo.keys.publicKey

    // LLD Transfers
    while (hasNextPage) {
      const transfersOperationName = 'Transfers'
      const transfersQuery = `query Transfers($userId: String, $cursor: Cursor) {
        transfers(
          filter: {
            or: [
              { fromId: { equalTo: $userId } },
              { toId: { equalTo: $userId } }
            ]
          },
          after: $cursor,
          first: 50,
          orderBy: BLOCK_NUMBER_DESC
        ) {
          nodes {
            id
            fromId
            toId
            value
            eventIndex
            block {
              number
              timestamp
              extrinsics {
                nodes {
                  hash
                  id
                  blockId
                  signerId
                  events {
                    nodes {
                      id
                    }
                  }
                }
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
          totalCount
        }
      }`

      try {
        const transfersResponse = await this.fetchLiberlandScan(
          endpoint,
          transfersOperationName,
          transfersQuery,
          {
            userId,
            cursor: endCursor
          }
        )
        const cleanTransfersResponse =
          asLiberlandTransfersResponse(transfersResponse)

        const transfers = cleanTransfersResponse.data.transfers.nodes
        hasNextPage = cleanTransfersResponse.data.transfers.pageInfo.hasNextPage
        endCursor = cleanTransfersResponse.data.transfers.pageInfo.endCursor

        for (const tx of transfers) {
          const edgeTransaction = processLiberlandTransaction(
            {
              walletId: this.walletId,
              walletInfo: this.walletInfo,
              getCurrencyCode: this.getCurrencyCode.bind(this),
              getDenomination: this.getDenomination.bind(this),
              tokenId: null
            },
            tx
          )
          if (edgeTransaction != null) {
            const safeLldTokenId = ''
            if (
              this.otherData.newestTxid[safeLldTokenId] === edgeTransaction.txid
            ) {
              hasNextPage = false
              break
            }

            this.otherData.newestTxid[safeLldTokenId] = edgeTransaction.txid
            this.addTransaction(null, edgeTransaction)
          }
        }

        // Update progress
        const totalCount = cleanTransfersResponse.data.transfers.totalCount
        processedCount += transfers.length

        this.syncTracker.updateHistoryRatio(
          null,
          totalCount === 0 ? 1 : processedCount / totalCount
        )
      } catch (e: any) {
        this.warn(`Error fetching Liberland transactions: ${e.message}`)
        throw e
      }
    }

    this.syncTracker.updateHistoryRatio(null, 1)

    // LLM Transfers. Endpoint only handles specifically the LLM token
    hasNextPage = true
    endCursor = null
    const llmTokenId = '1'

    while (hasNextPage) {
      const meritsOperationName = 'Merits'
      const meritsQuery = `query Merits($userId: String, $cursor: Cursor) {
        merits(
        filter: {or: [{fromId: {equalTo: $userId}}, {toId: {equalTo: $userId}}]}
        after: $cursor
        first: 50
        orderBy: BLOCK_NUMBER_DESC
        ) {
          nodes {
            id
            fromId
            toId
            value
            eventIndex
            blockId
            block {
              number
              timestamp
              extrinsics {
                nodes {
                  hash
                  id
                  blockId
                  signerId
                  events {
                    nodes {
                      id
                    }
                  }
                }
              }
            }
          }
          pageInfo {
            hasNextPage
            endCursor
          }
          totalCount
        }
      }`

      try {
        const meritsResponses = await this.fetchLiberlandScan(
          endpoint,
          meritsOperationName,
          meritsQuery,
          {
            userId,
            cursor: endCursor
          }
        )
        const cleanMeritsResponse = asLiberlandMeritsResponse(meritsResponses)

        const totalCount = cleanMeritsResponse.data.merits.totalCount
        const meritTransfers = cleanMeritsResponse.data.merits.nodes
        hasNextPage = cleanMeritsResponse.data.merits.pageInfo.hasNextPage
        endCursor = cleanMeritsResponse.data.merits.pageInfo.endCursor

        for (const tx of meritTransfers) {
          const edgeTransaction = processLiberlandTransaction(
            {
              walletId: this.walletId,
              walletInfo: this.walletInfo,
              getCurrencyCode: this.getCurrencyCode.bind(this),
              getDenomination: this.getDenomination.bind(this),
              tokenId: llmTokenId
            },
            tx
          )
          if (edgeTransaction != null) {
            if (
              this.otherData.newestTxid[llmTokenId] === edgeTransaction.txid
            ) {
              hasNextPage = false
              break
            }

            this.otherData.newestTxid[llmTokenId] = edgeTransaction.txid
            this.addTransaction(llmTokenId, edgeTransaction)
          }
        }

        // Update progress
        processedCount += meritTransfers.length

        this.syncTracker.updateHistoryRatio(
          llmTokenId,
          totalCount === 0 ? 1 : processedCount / totalCount
        )
      } catch (e: any) {
        this.warn(`Error fetching Liberland transactions: ${e.message}`)
        throw e
      }
    }

    this.syncTracker.updateHistoryRatio(llmTokenId, 1)
    this.sendTransactionEvents()
  }

  async queryTransactions(): Promise<void> {
    return await this.queryTxMutex(async () => {
      // The last subscan url in the array will be the active one where the transactions can be appropriately compared to the network blockheight.
      // Legacy chains have different heights and their transactions will be marked confirmed

      for (let i = 0; i < this.networkInfo.subscanBaseUrls.length; i++) {
        const isActiveChain = i === this.networkInfo.subscanBaseUrls.length - 1
        if (
          !isActiveChain &&
          this.otherData.subscanUrlMap[
            this.networkInfo.subscanBaseUrls[i + 1]
          ] != null
        )
          continue

        const subscanBaseUrl = this.networkInfo.subscanBaseUrls[i]

        if (this.otherData.subscanUrlMap[subscanBaseUrl] == null) {
          this.otherData.subscanUrlMap[subscanBaseUrl] = {
            txCount: 0
          }
          this.walletLocalDataDirty = true
        }

        // If the next subscan url has an entry, that means we can skip this one
        if (
          this.otherData.subscanUrlMap[
            this.networkInfo.subscanBaseUrls[i + 1]
          ] != null
        ) {
          continue
        }

        await this.queryTransactionsInner(subscanBaseUrl, isActiveChain)
      }

      this.syncTracker.updateHistoryRatio(null, 1)
      this.sendTransactionEvents()
    })
  }

  async queryTransactionsInner(
    subscanBaseUrl: string,
    isActiveChain: boolean
  ): Promise<void> {
    // Skip pages we don't need
    let page = Math.floor(
      this.otherData.subscanUrlMap[subscanBaseUrl].txCount /
        this.networkInfo.subscanQueryLimit
    )

    let retries = 0
    while (true) {
      const payload = {
        row: this.networkInfo.subscanQueryLimit,
        page,
        address: this.walletInfo.keys.publicKey
      }

      let count = 0
      let transfers = []
      try {
        const response = await this.fetchSubscan(
          subscanBaseUrl,
          '/v2/scan/transfers',
          payload
        )
        const cleanResponse = asTransactions(response.data)
        count = cleanResponse.count
        transfers = cleanResponse.transfers
      } catch (e: any) {
        this.log.warn('Subscan error:', String(e.message))
        if (retries >= SUBSCAN_RETRY_LIMIT) throw e
        ++retries
        await snooze(SUBSCAN_RETRY_MILLISECONDS)
        continue
      }
      retries = 0

      // count is the total number of transactions ever for an account
      // If we've already seen all the transfers we don't need to bother processing or page through older ones
      if (count === this.otherData.subscanUrlMap[subscanBaseUrl].txCount) break

      // Process txs (newest first)
      transfers.forEach(tx => {
        if (tx == null) return
        this.processPolkadotTransaction(tx, isActiveChain)
      })

      // If we haven't reached the end, Update local txCount and progress and then query the next page
      this.otherData.subscanUrlMap[subscanBaseUrl].txCount =
        page * this.networkInfo.subscanQueryLimit + transfers.length

      // Only update txCount and progress for the current chain
      if (isActiveChain) {
        this.syncTracker.updateHistoryRatio(
          null,
          Math.min(
            1,
            count === 0
              ? 1
              : this.otherData.subscanUrlMap[subscanBaseUrl].txCount / count
          )
        )
      }

      page++
    }
  }

  // // ****************************************************************************
  // // Public methods
  // // ****************************************************************************

  async startEngine(): Promise<void> {
    this.started = true
    const generation = ++this.connectGeneration
    const subscriber = {}
    this.apiSubscriber = subscriber
    let api: ApiPromise
    try {
      api = await this.tools.connectApi(subscriber)
    } catch (error: unknown) {
      // A kill released this start's place and stopped the connection:
      if (generation !== this.connectGeneration) return
      throw error
    }
    // A kill released this start's place on the connection:
    if (generation !== this.connectGeneration) return
    this.api = api
    this.apiReady.resolve(api)
    this.minimumAddressBalance =
      api.consts.balances.existentialDeposit.toString()
    this.addToLoop('queryBlockheight', BLOCKCHAIN_POLL_MILLISECONDS)
    this.addToLoop('queryBalance', ACCOUNT_POLL_MILLISECONDS)
    // A light-mode wallet, such as the one a sweep creates, only needs a
    // balance and the ability to spend it, so it skips history:
    if (!this.lightMode && this.networkInfo.liberlandScanUrl != null) {
      this.addToLoop(
        'queryLiberlandTransactions',
        TRANSACTION_POLL_MILLISECONDS
      )
    }
    if (
      !this.lightMode &&
      this.networkInfo.subscanBaseUrls.length > 0 &&
      this.initOptions.subscanApiKey !== ''
    ) {
      this.addToLoop('queryTransactions', TRANSACTION_POLL_MILLISECONDS)
    } else {
      this.syncTracker.setHistoryRatios([null, ...this.enabledTokenIds], 1)
    }
    await super.startEngine()
  }

  async killEngine(): Promise<void> {
    const subscriber = this.apiSubscriber
    this.started = false
    ++this.connectGeneration
    this.api = undefined
    // A spend already waiting on a pending signal gets the restart's API:
    if (this.apiReady.resolved) this.apiReady = makeApiReady()
    for (const onReplaced of [...this.apiReplacedListeners]) onReplaced()
    await super.killEngine()
    await this.tools.disconnectApi(subscriber)
  }

  async resyncBlockchain(): Promise<void> {
    await this.killEngine()
    await this.clearBlockchainCache()
    await this.startEngine()
  }

  async getMaxSpendable(spendInfo: EdgeSpendInfo): Promise<string> {
    if (
      spendInfo.spendTargets.length === 0 ||
      spendInfo.spendTargets[0].publicAddress == null
    )
      throw new Error('Missing public address')

    const api = await this.getApi()
    const { tokenId } = spendInfo
    const publicAddress = spendInfo.spendTargets[0].publicAddress // Safe after validation

    const balance = this.getBalance({
      tokenId
    })

    if (tokenId != null) {
      const tempSpendTarget = [
        {
          publicAddress: spendInfo.spendTargets[0].publicAddress,
          nativeAmount: balance
        }
      ]
      const maxSpendInfo = { ...spendInfo, spendTargets: tempSpendTarget }
      await this.makeSpend(maxSpendInfo)
      return balance
    }

    const spendableBalance = sub(
      balance,
      api.consts.balances.existentialDeposit.toString()
    )

    const tempSpendTarget = [
      {
        publicAddress: spendInfo.spendTargets[0].publicAddress,
        nativeAmount: '0'
      }
    ]
    const maxSpendInfo = { ...spendInfo, spendTargets: tempSpendTarget }
    const tx = await this.makeSpend(maxSpendInfo)
    const fee = tx.networkFee

    const getMax = async (min: string, max: string): Promise<string> => {
      const diff = sub(max, min)
      if (lte(diff, '1')) {
        return min
      }
      const mid = add(min, div(diff, '2'))

      // Use actual paymentInfo fee calculation to match makeSpend
      const transfer = await api.tx.balances.transferKeepAlive(
        publicAddress,
        mid
      )
      const paymentInfo = await transfer.paymentInfo(
        this.walletInfo.keys.publicKey
      )
      const actualFee = sub(
        paymentInfo.partialFee.toString(),
        mul(
          this.networkInfo.lengthFeePerByte,
          this.networkInfo.partialFeeOffsetMultiplier
        )
      )

      const totalAmount = add(add(actualFee, fee), mid)

      if (gt(totalAmount, spendableBalance)) {
        return await getMax(min, mid)
      } else {
        return await getMax(mid, max)
      }
    }

    return await getMax('0', add(spendableBalance, '1'))
  }

  async makeSpend(edgeSpendInfoIn: EdgeSpendInfo): Promise<EdgeTransaction> {
    const { edgeSpendInfo, currencyCode } = this.makeSpendCheck(edgeSpendInfoIn)
    const { memos = [], tokenId } = edgeSpendInfo

    if (edgeSpendInfo.spendTargets.length !== 1) {
      throw new Error('Error: only one output allowed')
    }
    const { nativeAmount, publicAddress } = edgeSpendInfo.spendTargets[0]

    if (publicAddress == null)
      throw new Error('makeSpend Missing publicAddress')
    if (nativeAmount == null) throw new NoAmountSpecifiedError()

    const api = await this.getApi()
    const balance = this.getBalance({
      tokenId
    })

    let totalTxAmount
    let nativeNetworkFee
    let parentNetworkFee
    const networkFees: EdgeTxAmount[] = []

    if (edgeSpendInfo.tokenId == null) {
      const spendableBalance = sub(
        balance,
        api.consts.balances.existentialDeposit.toString()
      )

      if (gt(nativeAmount, spendableBalance)) {
        throw new InsufficientFundsError({ tokenId })
      }

      const transfer = await api.tx.balances.transferKeepAlive(
        publicAddress,
        nativeAmount
      )

      const paymentInfo = await transfer.paymentInfo(
        this.walletInfo.keys.publicKey
      )

      // The fee returned from partial fee is always off by some length fee, because reasons
      nativeNetworkFee = sub(
        paymentInfo.partialFee.toString(),
        mul(
          this.networkInfo.lengthFeePerByte,
          this.networkInfo.partialFeeOffsetMultiplier
        )
      )
      networkFees.push({
        nativeAmount: nativeNetworkFee,
        tokenId: null
      })

      totalTxAmount = add(nativeAmount, nativeNetworkFee)

      if (gt(totalTxAmount, spendableBalance)) {
        throw new InsufficientFundsError({ tokenId })
      }
    } else {
      if (gt(nativeAmount, balance)) {
        throw new InsufficientFundsError({ tokenId })
      }
      totalTxAmount = nativeAmount
      const transfer = await api.tx.assets.transfer(
        parseInt(edgeSpendInfo.tokenId),
        publicAddress,
        nativeAmount
      )

      const paymentInfo = await transfer.paymentInfo(
        this.walletInfo.keys.publicKey
      )

      // The fee returned from partial fee is always off by some length fee, because reasons
      parentNetworkFee = sub(
        paymentInfo.partialFee.toString(),
        mul(
          this.networkInfo.lengthFeePerByte,
          this.networkInfo.partialFeeOffsetMultiplier
        )
      )
      nativeNetworkFee = '0'
      networkFees.push({
        nativeAmount: parentNetworkFee,
        tokenId: null
      })

      const feeBalance = this.getBalance({
        tokenId: null
      })
      const spendableFeeBalance = sub(
        feeBalance,
        api.consts.balances.existentialDeposit.toString()
      )
      if (gt(parentNetworkFee, spendableFeeBalance)) {
        throw new InsufficientFundsError({
          networkFee: parentNetworkFee,
          tokenId: null
        })
      }
    }

    const otherParams: JsonObject = {
      publicAddress
    }

    // **********************************
    // Create the unsigned EdgeTransaction
    const edgeTransaction: EdgeTransaction = {
      blockHeight: 0,
      currencyCode,
      date: 0,
      isSend: true,
      memos,
      nativeAmount: mul(totalTxAmount, '-1'),
      networkFee: nativeNetworkFee,
      networkFees,
      parentNetworkFee,
      otherParams,
      ourReceiveAddresses: [],
      signedTx: '',
      tokenId,
      txid: '',
      walletId: this.walletId
    }

    return edgeTransaction
  }

  async signTx(
    edgeTransaction: EdgeTransaction,
    privateKeys: JsonObject
  ): Promise<EdgeTransaction> {
    const api = await this.getApi()
    const polkadotPrivateKeys = asPolkapolkadotPrivateKeys(
      this.currencyInfo.pluginId
    )(privateKeys)
    const { publicAddress } = getOtherParams(edgeTransaction)
    if (publicAddress == null)
      throw new Error('Missing publicAddress from makeSpend')

    let transfer
    if (edgeTransaction.tokenId == null) {
      const nativeAmount = abs(
        add(edgeTransaction.nativeAmount, edgeTransaction.networkFee)
      )
      await this.checkRecipientMinimumBalance(
        async recipient => await this.getRecipientBalance(api, recipient),
        nativeAmount,
        publicAddress
      )
      transfer = await api.tx.balances.transferKeepAlive(
        publicAddress,
        nativeAmount
      )
    } else {
      const nativeAmount = abs(edgeTransaction.nativeAmount)
      transfer = await api.tx.assets.transfer(
        parseInt(edgeTransaction.tokenId),
        publicAddress,
        nativeAmount
      )
    }

    const signer = api.createType('SignerPayload', {
      method: transfer,
      nonce: this.nonce,
      genesisHash: api.genesisHash,
      blockHash: api.genesisHash,
      runtimeVersion: api.runtimeVersion,
      version: api.extrinsicVersion
    })

    const extrinsicPayload = api.createType(
      'ExtrinsicPayload',
      signer.toPayload(),
      { version: api.extrinsicVersion }
    )

    if (this.keypair == null) {
      this.keypair = new Keyring({ ss58Format: this.networkInfo.ss58Format })
      if (polkadotPrivateKeys.mnemonic != null) {
        this.keypair.addFromUri(polkadotPrivateKeys.mnemonic)
      } else {
        const hex = polkadotPrivateKeys.privateKey.replace(/^0x/i, '')
        const bytes = base16.parse(hex)
        const seed = bytes.length === 32 ? bytes : bytes.subarray(0, 32)
        this.keypair.addFromSeed(seed)
      }
    }

    const signedPayload = extrinsicPayload.sign(
      this.keypair.getPair(this.walletInfo.keys.publicKey)
    )

    transfer.addSignature(
      this.walletInfo.keys.publicKey,
      signedPayload.signature,
      signer.toPayload()
    )

    edgeTransaction.signedTx = transfer.toHex()
    return edgeTransaction
  }

  async broadcastTx(
    edgeTransaction: EdgeTransaction
  ): Promise<EdgeTransaction> {
    try {
      const api = await this.getApi()
      const txid = await api.rpc.author.submitExtrinsic(
        edgeTransaction.signedTx
      )

      edgeTransaction.txid = txid.toHex()
      edgeTransaction.date = Date.now() / 1000
      this.warn(`SUCCESS broadcastTx\n${cleanTxLogs(edgeTransaction)}`)
    } catch (e: any) {
      this.warn('FAILURE broadcastTx failed: ', e)
      throw e
    }

    return edgeTransaction
  }

  // This ensures that local wallets originally created with incorrect ss58 encoding can still get the correct address
  async getFreshAddress(): Promise<EdgeFreshAddress> {
    const keyring = new Keyring()
    const { publicKey } = this.walletInfo.keys
    const decodedAddress = keyring.decodeAddress(publicKey)
    const encodedAddress = keyring.encodeAddress(
      decodedAddress,
      this.networkInfo.ss58Format
    )
    return {
      publicAddress: encodedAddress
    }
  }
}

function makeApiReady(): ApiReady {
  let resolvePromise: (api: ApiPromise) => void = () => {}
  const promise = new Promise<ApiPromise>(resolve => {
    resolvePromise = resolve
  })
  const out: ApiReady = {
    promise,
    resolved: false,
    resolve: api => {
      out.resolved = true
      resolvePromise(api)
    }
  }
  return out
}

export async function makeCurrencyEngine(
  env: PluginEnvironment<PolkadotNetworkInfo>,
  tools: PolkadotTools,
  walletInfo: EdgeWalletInfo,
  opts: EdgeCurrencyEngineOptions
): Promise<EdgeCurrencyEngine> {
  const safeWalletInfo = asSafePolkadotWalletInfo(walletInfo)
  const engine = new PolkadotEngine(env, tools, safeWalletInfo, opts)

  // Do any async initialization necessary for the engine
  await engine.loadEngine()

  return engine
}

export interface LiberlandTxProcessingContext {
  walletId: string
  walletInfo: SafePolkadotWalletInfo
  tokenId: EdgeTokenId
  getCurrencyCode: (tokenId: EdgeTokenId) => string | undefined
  getDenomination: (tokenId: EdgeTokenId) => EdgeDenomination | undefined
}

// Not quite collision-proof but good enough for now
const getHash = (tx: LiberlandTransfer): string => {
  const id = tx.id
  for (const node of tx.block.extrinsics.nodes) {
    for (const event of node.events.nodes) {
      if (event.id === id) {
        return node.hash
      }
    }
  }
  throw new Error('No matching hash found')
}

export function processLiberlandTransaction(
  context: LiberlandTxProcessingContext,
  tx: LiberlandTransfer
): EdgeTransaction | undefined {
  const { fromId, value, block, id: extrinsicId } = tx
  const { tokenId } = context

  const blockHeight = parseInt(block.number)
  const date = new Date(block.timestamp + 'Z').getTime() / 1000 // Convert timestamp to epoch seconds

  const ourReceiveAddresses = []

  let nativeAmount = value
  const denom = context.getDenomination(tokenId)
  if (denom == null) return

  if (fromId === context.walletInfo.keys.publicKey) {
    nativeAmount = `-${nativeAmount}`
  } else {
    ourReceiveAddresses.push(context.walletInfo.keys.publicKey)
  }

  const currencyCode = context.getCurrencyCode(tokenId)
  if (currencyCode == null) return

  const edgeTransaction: EdgeTransaction = {
    blockHeight,
    confirmations: 'confirmed',
    currencyCode,
    date,
    isSend: nativeAmount.startsWith('-'),
    memos: [],
    nativeAmount,
    networkFee: '0', // Fee data not provided by current `liberlandScanUrl`
    networkFees: [],
    ourReceiveAddresses,
    signedTx: '',
    tokenId,
    txid: getHash(tx),
    walletId: context.walletId,
    otherParams: {
      // HACK: Liberland explorer can't search by hashed txid, so use the extrinsicId
      explorerPath:
        tokenId == null ? `transfer/${extrinsicId}` : `merit/${extrinsicId}`
    }
  }
  return edgeTransaction
}
