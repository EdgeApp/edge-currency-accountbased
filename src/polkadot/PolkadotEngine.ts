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

/**
 * What the Polkadot provider throws when a socket closes under a call, is
 * already closed, or goes silent. The errors carry no code to match on.
 */
const CONNECTION_ERROR =
  /^(disconnected from |WebSocket is not connected|No response received from RPC endpoint)/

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
  private readonly queryTxMutex = makeMutex()

  /** How long to wait for the node connection. */
  apiConnectWaitMs: number = API_CONNECT_WAIT_MILLISECONDS

  /** Counts `killEngine` calls, to spot a kill during other work. */
  private killCount = 0

  /** The current run of failures of each node poll, to log a cause once. */
  private readonly pollFailures = new Map<
    string,
    { count: number; message: string }
  >()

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
  }

  setOtherData(raw: any): void {
    this.otherData = asPolkadotWalletOtherData(raw)
  }

  async getRecipientBalance(
    api: ApiPromise,
    recipient: string
  ): Promise<string> {
    // The API returns a valid response for empty accounts, so an error means
    // the balance is unknown:
    const account = await this.reportDrop(
      api,
      api.query.system.account(recipient)
    )
    return account.data.free.toString()
  }

  /**
   * Waits a bounded time for a usable node API. Returns undefined if the
   * engine is not started, or while the network is unreachable. The tools log
   * an unreachable network.
   */
  private async waitForApi(): Promise<ApiPromise | undefined> {
    const api = await this.tools.waitForApi(this, this.apiConnectWaitMs)
    if (api != null) {
      this.minimumAddressBalance =
        api.consts.balances.existentialDeposit.toString()
    }
    return api
  }

  /**
   * Returns a usable node API for a spend. The connection opens in
   * `startEngine`, so a spend can arrive before it exists, and its socket can
   * drop while the engine runs.
   */
  private async getApi(): Promise<ApiPromise> {
    const api = await this.waitForApi()
    if (api == null) throw this.makeUnreachableError()
    return api
  }

  private makeUnreachableError(): NetworkError {
    return new NetworkError(
      `Unable to connect to the ${this.currencyInfo.chainDisplayName} network. Wait for the wallet to connect, then try again.`
    )
  }

  /**
   * Reports a node call that lost its connection as a `NetworkError`, and
   * has the tools replace the API if its socket went silent. Passes every
   * other failure through.
   */
  private async reportDrop<T>(
    api: ApiPromise,
    call: Promise<T>,
    networkError?: NetworkError
  ): Promise<T> {
    try {
      return await call
    } catch (error: unknown) {
      if (error instanceof Error && CONNECTION_ERROR.test(error.message)) {
        this.tools.reportLostApi(api, error)
        throw networkError ?? this.makeUnreachableError()
      }
      throw error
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

  /**
   * Runs one poll against the node, once one is usable. A poll that keeps
   * failing for the same reason logs it once.
   */
  private async pollNode(
    name: string,
    query: (api: ApiPromise) => Promise<void>
  ): Promise<void> {
    const api = await this.waitForApi()
    if (api == null) return
    try {
      await query(api)
    } catch (error: unknown) {
      // Stopping the engine closes the connection under the call:
      if (!this.engineOn) return
      const { count, message } = this.pollFailures.get(name) ?? {
        count: 0,
        message: ''
      }
      if (message !== String(error)) {
        this.log.error(`${name} failed with error:`, error)
      }
      this.pollFailures.set(name, { count: count + 1, message: String(error) })
      return
    }
    const failures = this.pollFailures.get(name)
    if (failures == null) return
    this.log(`${name} works after ${failures.count} failures`)
    this.pollFailures.delete(name)
  }

  async queryBalance(): Promise<void> {
    await this.pollNode('queryBalance', async api => {
      const accountBalanceRes = await this.reportDrop(
        api,
        api.query.system.account(this.walletInfo.keys.publicKey)
      )
      if (!this.engineOn) return
      this.updateBalance(null, accountBalanceRes.data.free.toString())

      for (const tokenId of this.enabledTokenIds) {
        const token = this.allTokensMap[tokenId]
        if (token == null) continue
        const networkLocation = asMaybeContractLocation(token.networkLocation)
        if (networkLocation == null) continue

        const tokenBalanceRes = await this.reportDrop(
          api,
          api.query.assets.account<Option<PalletAssetsAssetAccount>>(
            networkLocation.contractAddress,
            this.walletInfo.keys.publicKey
          )
        )
        if (!this.engineOn) return

        let tokenBalance = '0'
        if (tokenBalanceRes.isSome) {
          tokenBalance = tokenBalanceRes.unwrap().balance.toString()
        }
        this.updateBalance(tokenId, tokenBalance)
      }
    })
  }

  async queryBlockheight(): Promise<void> {
    await this.pollNode('queryBlockheight', async api => {
      const response = await this.reportDrop(api, api.rpc.chain.getBlock())
      if (!this.engineOn) return
      this.updateBlockHeight(response.block.header.number.toNumber())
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
    this.tools.connectApi(this)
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
    ++this.killCount
    // Leave the connection before the first await, so that a `startEngine`
    // in the same tick keeps its own place on it:
    const disconnecting = this.tools.disconnectApi(this)
    await super.killEngine()
    await disconnecting
  }

  async resyncBlockchain(): Promise<void> {
    const killing = this.killEngine()
    const { killCount } = this
    await killing
    await this.clearBlockchainCache()
    // A logout or another resync took over while the cache cleared:
    if (this.killCount !== killCount) return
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

    const api = await this.getApi()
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
      const paymentInfo = await this.reportDrop(
        api,
        transfer.paymentInfo(this.walletInfo.keys.publicKey)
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

      const paymentInfo = await this.reportDrop(
        api,
        transfer.paymentInfo(this.walletInfo.keys.publicKey)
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

      const paymentInfo = await this.reportDrop(
        api,
        transfer.paymentInfo(this.walletInfo.keys.publicKey)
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

    // Ask now rather than trust the last poll, which may not have run yet:
    const account = await this.reportDrop(
      api,
      api.query.system.account(this.walletInfo.keys.publicKey)
    )
    const signer = api.createType('SignerPayload', {
      method: transfer,
      nonce: account.nonce,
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
      // The node may have the transaction by the time the connection drops:
      const txid = await this.reportDrop(
        api,
        api.rpc.author.submitExtrinsic(edgeTransaction.signedTx),
        new NetworkError(
          `Lost the connection to the ${this.currencyInfo.chainDisplayName} network while sending. The transaction may still go through.`
        )
      )

      edgeTransaction.txid = txid.toHex()
      edgeTransaction.date = Date.now() / 1000
      this.log(`SUCCESS broadcastTx\n${cleanTxLogs(edgeTransaction)}`)
    } catch (error: unknown) {
      this.log.error('FAILURE broadcastTx failed:', error)
      throw error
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
