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
  EdgeFetchResponse,
  EdgeFreshAddress,
  EdgeSpendInfo,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTxAmount,
  EdgeWalletInfo,
  InsufficientFundsError,
  JsonObject,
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

/** Enough of a failed reply to name the problem, but not a whole HTML page. */
const ERROR_TEXT_LENGTH = 200

/** How many transfers older versions asked Subscan for in one page. */
const NEWEST_FIRST_PAGE_SIZE = 100

/** Throws a failed reply's status and the start of its text. */
async function checkResponse(
  response: EdgeFetchResponse,
  label: string
): Promise<void> {
  if (response.ok) return
  const text = await response.text()
  throw new Error(
    `${label} failed with ${response.status}: ${text.slice(
      0,
      ERROR_TEXT_LENGTH
    )}`
  )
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
  private queryTxMutex = makeMutex()

  /** Goes up each time the engine stops, so older work knows to quit. */
  private syncGeneration = 0

  private nodeApi: ApiPromise | undefined

  /** True once the node has told us this wallet's nonce. */
  private isNonceLoaded = false

  /** Subscan's count includes transfers that no longer fit in the list. */
  protected keepsNewestTransactions = true

  /** True once a pass has read the whole transaction history. */
  private isHistoryLoaded = false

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

  /**
   * The node connection, for spending. Throws until this wallet's balance
   * loads, since a spend also needs our own nonce.
   */
  get api(): ApiPromise {
    if (this.nodeApi == null || !this.isNonceLoaded) {
      throw new Error('Polkadot node is not connected')
    }
    return this.nodeApi
  }

  setOtherData(raw: any): void {
    this.otherData = asPolkadotWalletOtherData(raw)
  }

  getRecipientBalance = async (recipient: string): Promise<string> => {
    try {
      const account = await this.api.query.system.account(recipient)
      return account.data.free.toString()
    } catch (e: any) {
      // API returns valid response for empty accounts. For other errors just assume the recipient's account is sufficient.
      return this.minimumAddressBalance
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
    const label = `Liberland ${operationName} at ${endpoint}`
    await checkResponse(response, label)
    const out = await response.json()
    // GraphQL reports its own errors in a successful reply:
    if (out?.errors != null) {
      throw new Error(`${label} failed: ${JSON.stringify(out.errors)}`)
    }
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
    const uri = baseSubscanUrl + endpoint
    const response = await this.engineFetch(uri, options)
    await checkResponse(response, `Subscan ${uri}`)
    const out = asSubscanResponse(await response.json())
    if (out.code !== 0) {
      throw new Error(
        `Subscan ${uri} failed with code ${out.code}: ${out.message}`
      )
    }
    return out
  }

  /** Runs a query, and logs a lasting failure once. */
  private async runQuery(
    name: string,
    query: (generation: number) => Promise<void>
  ): Promise<void> {
    const generation = this.syncGeneration
    try {
      await query(generation)
      if (generation === this.syncGeneration) this.failureLog.clear(name)
    } catch (error: unknown) {
      // Stopping the engine can close the connection under a query:
      if (generation === this.syncGeneration)
        this.failureLog.report(name, error)
    }
  }

  async queryBalance(): Promise<void> {
    await this.runQuery('queryBalance', async generation => {
      if (this.nodeApi == null) return
      await this.loadBalance(this.nodeApi, generation)
    })
  }

  private async loadBalance(
    api: ApiPromise,
    generation: number
  ): Promise<void> {
    const accountBalanceRes = await api.query.system.account(
      this.walletInfo.keys.publicKey
    )
    if (generation !== this.syncGeneration) return
    this.nonce = accountBalanceRes.nonce.toNumber()
    // Set this first, since a full sync tells the user they can spend:
    this.isNonceLoaded = true
    this.updateBalance(null, accountBalanceRes.data.free.toString())

    for (const tokenId of this.enabledTokenIds) {
      const token = this.allTokensMap[tokenId]
      if (token == null) continue
      const networkLocation = asMaybeContractLocation(token.networkLocation)
      if (networkLocation == null) continue

      const tokenBalanceRes = await api.query.assets.account<
        Option<PalletAssetsAssetAccount>
      >(networkLocation.contractAddress, this.walletInfo.keys.publicKey)
      if (generation !== this.syncGeneration) return

      let tokenBalance = '0'
      if (tokenBalanceRes.isSome) {
        tokenBalance = tokenBalanceRes.unwrap().balance.toString()
      }
      this.updateBalance(tokenId, tokenBalance)
    }
  }

  async queryBlockheight(): Promise<void> {
    await this.runQuery('queryBlockheight', async generation => {
      if (this.nodeApi == null) return
      const response = await this.nodeApi.rpc.chain.getBlock()
      if (generation !== this.syncGeneration) return
      const height = response.block.header.number.toNumber()
      this.updateBlockHeight(height)
    })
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
    await this.runQuery('Liberland history', async generation => {
      await this.loadLiberlandTransactions(generation)
    })
  }

  private async loadLiberlandTransactions(generation: number): Promise<void> {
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

      const transfersResponse = await this.fetchLiberlandScan(
        endpoint,
        transfersOperationName,
        transfersQuery,
        {
          userId,
          cursor: endCursor
        }
      )
      if (generation !== this.syncGeneration) return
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

      const meritsResponses = await this.fetchLiberlandScan(
        endpoint,
        meritsOperationName,
        meritsQuery,
        {
          userId,
          cursor: endCursor
        }
      )
      if (generation !== this.syncGeneration) return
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
          if (this.otherData.newestTxid[llmTokenId] === edgeTransaction.txid) {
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
    }

    this.isHistoryLoaded = true
    this.syncTracker.updateHistoryRatio(llmTokenId, 1)
    this.sendTransactionEvents()
    // The sync may have completed before the history did:
    if (this.syncComplete) this.updateSeenTxCheckpoint()
  }

  /**
   * Reporting transactions normally moves the checkpoint past them. The first
   * sync reads history oldest first, so moving it partway through would make
   * the rest of the old history look new. Wait for the end instead.
   */
  updateSeenTxCheckpoint(): void {
    if (this.seenTxCheckpoint == null && !this.isHistoryLoaded) return
    super.updateSeenTxCheckpoint()
  }

  async queryTransactions(): Promise<void> {
    const generation = this.syncGeneration
    return await this.queryTxMutex(async () => {
      if (generation !== this.syncGeneration) return
      this.upgradeTransferCounts()

      // The last subscan url in the array will be the active one where the transactions can be appropriately compared to the network blockheight.
      // Legacy chains have different heights and their transactions will be marked confirmed
      const { subscanBaseUrls } = this.networkInfo
      const { subscanUrlMap } = this.otherData

      let hasFailed = false
      for (let i = 0; i < subscanBaseUrls.length; i++) {
        const subscanBaseUrl = subscanBaseUrls[i]
        const isActiveChain = i === subscanBaseUrls.length - 1
        const queryName = `History from ${subscanBaseUrl}`

        // A legacy chain gets no new transfers, so read it only until done.
        // An entry for the next chain means an older version finished this one:
        const isStarted = subscanUrlMap[subscanBaseUrls[i + 1]] != null
        const { isUnfinished = false, txCount = 0 } =
          subscanUrlMap[subscanBaseUrl] ?? {}
        if (!isActiveChain && isStarted && !isUnfinished) continue

        const isNew = subscanUrlMap[subscanBaseUrl] == null
        if (isNew || (!isActiveChain && !isUnfinished)) {
          subscanUrlMap[subscanBaseUrl] = { isUnfinished: true, txCount }
          this.walletLocalDataDirty = true
        }

        try {
          await this.queryTransactionsInner(
            subscanBaseUrl,
            isActiveChain,
            generation
          )
        } catch (error: unknown) {
          if (generation !== this.syncGeneration) return
          // One chain failing should not hide the other's transfers:
          this.failureLog.report(queryName, error)
          hasFailed = true
          continue
        }
        if (generation !== this.syncGeneration) return
        this.failureLog.clear(queryName)
        if (subscanUrlMap[subscanBaseUrl].isUnfinished) {
          subscanUrlMap[subscanBaseUrl].isUnfinished = false
          this.walletLocalDataDirty = true
        }
      }

      // Show what we did find, even if we have to come back for the rest:
      if (hasFailed) {
        this.sendTransactionEvents()
        return
      }

      this.isHistoryLoaded = true
      this.syncTracker.updateHistoryRatio(null, 1)
      this.sendTransactionEvents()
    })
  }

  /**
   * Forgets transfer counts that an older version may have gotten wrong.
   *
   * Older versions read pages newest first, and skipped pages based on the
   * count. Past the first page this could miss transfers but count them
   * anyway, so read those histories again. Smaller counts are correct.
   */
  private upgradeTransferCounts(): void {
    if (this.otherData.countsOldestFirst) return
    const counts = Object.values(this.otherData.subscanUrlMap)
    if (counts.some(({ txCount }) => txCount >= NEWEST_FIRST_PAGE_SIZE)) {
      this.log('Reading history again, since saved counts may be wrong')
      this.otherData.subscanUrlMap = {}
    }
    this.otherData.countsOldestFirst = true
    this.walletLocalDataDirty = true
  }

  /**
   * Reads one chain's new transfers.
   * Returns early, writing nothing more, if the engine stops meanwhile.
   */
  private async queryTransactionsInner(
    subscanBaseUrl: string,
    isActiveChain: boolean,
    generation: number
  ): Promise<void> {
    // Pages run oldest first, so new transfers land at the end and a pass
    // resumes at the page holding the first transfer it has not seen:
    let page = Math.floor(
      this.otherData.subscanUrlMap[subscanBaseUrl].txCount /
        this.networkInfo.subscanQueryLimit
    )

    let retries = 0
    while (true) {
      const payload = {
        row: this.networkInfo.subscanQueryLimit,
        page,
        address: this.walletInfo.keys.publicKey,
        order: 'asc'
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

        // Stopping here would mark history complete without these transfers:
        const { txCount } = this.otherData.subscanUrlMap[subscanBaseUrl]
        if (transfers.length === 0 && count > txCount) {
          throw new Error(
            `Subscan ${subscanBaseUrl} sent no transfers for page ${page}, but has ${count} and we have read ${txCount}`
          )
        }
      } catch (error: unknown) {
        if (generation !== this.syncGeneration) return
        if (retries >= SUBSCAN_RETRY_LIMIT) {
          const cause = error instanceof Error ? error.message : String(error)
          throw new Error(`${cause} (${retries + 1} tries)`)
        }
        ++retries
        await snooze(SUBSCAN_RETRY_MILLISECONDS)
        if (generation !== this.syncGeneration) return
        continue
      }
      if (generation !== this.syncGeneration) return
      retries = 0

      // count is the total number of transactions ever for an account.
      // If we've already seen all of them, there is nothing new to process:
      if (count === this.otherData.subscanUrlMap[subscanBaseUrl].txCount) break
      if (transfers.length === 0) {
        // Subscan has fewer transfers than we read, so its list shrank. Its
        // next transfer lands at the new end, which our count is past:
        this.log.warn(
          `${subscanBaseUrl} went from ${this.otherData.subscanUrlMap[subscanBaseUrl].txCount} transfers to ${count}`
        )
        this.otherData.subscanUrlMap[subscanBaseUrl].txCount = count
        this.walletLocalDataDirty = true
        break
      }

      // Process txs (oldest first)
      let unreadable = 0
      transfers.forEach(tx => {
        if (tx == null) {
          ++unreadable
          return
        }
        this.processPolkadotTransaction(tx, isActiveChain)
      })
      if (unreadable > 0) {
        this.log.warn(
          `Skipped ${unreadable} transfers in an unknown format on page ${page} of ${subscanBaseUrl}`
        )
      }

      // Save our place, so an interrupted pass resumes after this page:
      this.otherData.subscanUrlMap[subscanBaseUrl].txCount =
        page * this.networkInfo.subscanQueryLimit + transfers.length
      this.walletLocalDataDirty = true

      // Only the current chain counts for progress. The caller reports the
      // end, once every chain is done:
      if (isActiveChain) {
        this.syncTracker.updateHistoryRatio(
          null,
          Math.min(
            0.99,
            this.otherData.subscanUrlMap[subscanBaseUrl].txCount / count
          )
        )
      }

      if (this.otherData.subscanUrlMap[subscanBaseUrl].txCount >= count) break
      page++
    }
  }

  // // ****************************************************************************
  // // Public methods
  // // ****************************************************************************

  async startEngine(): Promise<void> {
    // History does not come from the node, so it must not wait for one:
    this.addToLoop('connectNode', ACCOUNT_POLL_MILLISECONDS)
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
      if (!this.lightMode && this.networkInfo.subscanBaseUrls.length > 0) {
        this.log.warn('No Subscan API key, so there is no transaction history')
      }
      // Liberland reports full progress up front, but still has to load:
      this.isHistoryLoaded =
        this.lightMode || this.networkInfo.liberlandScanUrl == null
      this.syncTracker.setHistoryRatios([null, ...this.enabledTokenIds], 1)
    }
    await super.startEngine()
  }

  /**
   * Connects to a node, and then starts the queries that need one.
   * The loop runs this again if it fails.
   */
  async connectNode(): Promise<void> {
    const generation = this.syncGeneration
    const api = await this.tools.connectApi(this.walletId)
    if (api == null || generation !== this.syncGeneration) return

    await this.runQuery('connectNode', async () => {
      this.minimumAddressBalance =
        api.consts.balances.existentialDeposit.toString()
      this.nodeApi = api
      this.addToLoop('queryBlockheight', BLOCKCHAIN_POLL_MILLISECONDS)
      this.addToLoop('queryBalance', ACCOUNT_POLL_MILLISECONDS)
      this.removeFromLoop('connectNode')
    })
  }

  async killEngine(): Promise<void> {
    // Work already in flight cannot be cancelled, so make it stale. The next
    // start gets fresh loops and a fresh mutex instead of waiting for it:
    ++this.syncGeneration
    this.isHistoryLoaded = false
    this.nodeApi = undefined
    this.isNonceLoaded = false
    this.queryTxMutex = makeMutex()
    await super.killEngine()
    this.clearLoops()
    await this.tools.disconnectApi(this.walletId)
  }

  async resyncBlockchain(): Promise<void> {
    // A kill from outside while we work must win:
    const generation = this.syncGeneration + 1
    await this.killEngine()
    await this.clearBlockchainCache()
    if (generation !== this.syncGeneration) return
    await this.startEngine()
  }

  async getMaxSpendable(spendInfo: EdgeSpendInfo): Promise<string> {
    if (
      spendInfo.spendTargets.length === 0 ||
      spendInfo.spendTargets[0].publicAddress == null
    )
      throw new Error('Missing public address')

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
      this.api.consts.balances.existentialDeposit.toString()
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
      const transfer = await this.api.tx.balances.transferKeepAlive(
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
        this.api.consts.balances.existentialDeposit.toString()
      )

      if (gt(nativeAmount, spendableBalance)) {
        throw new InsufficientFundsError({ tokenId })
      }

      const transfer = await this.api.tx.balances.transferKeepAlive(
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
      const transfer = await this.api.tx.assets.transfer(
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
        this.api.consts.balances.existentialDeposit.toString()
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
        this.getRecipientBalance,
        nativeAmount,
        publicAddress
      )
      transfer = await this.api.tx.balances.transferKeepAlive(
        publicAddress,
        nativeAmount
      )
    } else {
      const nativeAmount = abs(edgeTransaction.nativeAmount)
      transfer = await this.api.tx.assets.transfer(
        parseInt(edgeTransaction.tokenId),
        publicAddress,
        nativeAmount
      )
    }

    const signer = this.api.createType('SignerPayload', {
      method: transfer,
      nonce: this.nonce,
      genesisHash: this.api.genesisHash,
      blockHash: this.api.genesisHash,
      runtimeVersion: this.api.runtimeVersion,
      version: this.api.extrinsicVersion
    })

    const extrinsicPayload = this.api.createType(
      'ExtrinsicPayload',
      signer.toPayload(),
      { version: this.api.extrinsicVersion }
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
      const txid = await this.api.rpc.author.submitExtrinsic(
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
