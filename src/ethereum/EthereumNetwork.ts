import { add, div, lte, max } from 'biggystring'
import {
  asArray,
  asMaybe,
  asObject,
  asOptional,
  asString,
  asUnknown
} from 'cleaners'
import { EdgeTokenId, EdgeTransaction } from 'edge-core-js/types'
import AggregateError from 'es-aggregate-error'

import { getRandomDelayMs } from '../common/network'
import { makePeriodicTask, PeriodicTask } from '../common/periodicTask'
import {
  asyncWaterfall,
  formatAggregateError,
  promiseAny
} from '../common/promiseUtils'
import { asMaybeOtherParamsLastSeenTime } from '../common/types'
import { cleanTxLogs, normalizeAddress } from '../common/utils'
import { WEI_MULTIPLIER } from './ethereumConsts'
import { EthereumEngine } from './EthereumEngine'
import { DecoyAddressConfig, EthereumNetworkInfo } from './ethereumTypes'
import { EvmTxDetails, makeFailedSend } from './evmTxDetails'
import { AlchemyAdapter } from './networkAdapters/AlchemyAdapter'
import { AmberdataAdapter } from './networkAdapters/AmberdataAdapter'
import { BlockbookAdapter } from './networkAdapters/BlockbookAdapter'
import { BlockbookWsAdapter } from './networkAdapters/BlockbookWsAdapter'
import { BlockchairAdapter } from './networkAdapters/BlockchairAdapter'
import { BlockscoutAdapter } from './networkAdapters/BlockscoutAdapter'
import {
  EvmScanAdapter,
  mergeEdgeTransactions
} from './networkAdapters/EvmScanAdapter'
import { FilfoxAdapter } from './networkAdapters/FilfoxAdapter'
import {
  findBroadcastRejections,
  GetTxsParams,
  NetworkAdapter,
  NetworkAdapterConfig,
  NetworkAdapterUpdateMethod,
  TxLookup
} from './networkAdapters/networkAdapterTypes'
import { PulsechainScanAdapter } from './networkAdapters/PulsechainScanAdapter'
import { RpcAdapter } from './networkAdapters/RpcAdapter'

const BLOCKHEIGHT_POLL_MILLISECONDS = getRandomDelayMs(20000)
const NEEDS_LOOP_INTERVAL = 1000
const NONCE_POLL_MILLISECONDS = getRandomDelayMs(20000)
const PENDING_TX_POLL_MILLISECONDS = getRandomDelayMs(20000)

/** How many polls have to come up empty to drop a transaction */
const POLLS_TO_DROP = 3
/**
 * About an hour of polls that do not settle a transaction, because no server
 * answers or none has its receipt. The 24 hour timeout applies again after
 * that, so a chain whose servers are gone cannot block forever.
 */
const UNSETTLED_POLLS_TO_DROP = 180
const TXID_REGEX = /^0x[0-9a-f]{64}$/i
/** A new transaction can take this long to reach every server */
const MIN_DROP_AGE_SEC = 10 * 60
/** How stale `lastSeenTime` gets before a live transaction refreshes it */
const LAST_SEEN_REFRESH_SEC = 60 * 60
/**
 * How long a mined transaction outranks a lower nonce from the nonce poll. A
 * server that lags catches up sooner, and a reorg can need the nonce again.
 */
const MIN_NONCE_MILLISECONDS = 10 * 60 * 1000

const ADDRESS_QUERY_LOOKBACK_SEC = 2 * 60 // ~ 2 minutes

interface EthereumNeeds {
  /**
   * Address network synchronization needs.
   *
   * This is only defined for engines with network adapters that support
   * address synchronization through the `subscribeAddressSync` method. If this
   * is not defined, then the engine will always pull for address data; it
   * assume all needs are true.
   */
  addressSync: {
    // This should be true immediately after connecting to a network adapter.
    needsInitialSync: boolean
    // These are the txids that need to be checked from the
    // subscribeAddressSync handler.
    needsTxids: string[]
  }
}

/** How the polls for one pending transaction have gone this session */
interface PendingTxPolls {
  /** How many polls found a server that does not know it, and none that does */
  missing: number
  total: number
  /** How many of the latest polls in a row found no server that knows it */
  unknown: number
}

type NotNull<T> = { [P in keyof T]: Exclude<T[P], null> }

export interface EdgeTransactionsBlockHeightTuple {
  blockHeight: number
  edgeTransactions: EdgeTransaction[]
  /**
   * Set by a native-asset `fetchTxs` whose rows already carry internal
   * transactions, so the engine skips `fetchInternalTxs` for that pass
   * instead of counting the same value twice.
   */
  includesInternal?: boolean
  /**
   * Set when the internal-transaction source failed for this pass. The rows
   * are external-only, so the engine applies just the ones it has never seen
   * (or still holds as unconfirmed) and keeps the query window open, letting
   * a later complete pass re-cover the range with merged rows.
   */
  partial?: boolean
}

export interface EthereumNetworkUpdate {
  blockHeight?: number
  newNonce?: string
  tokenBal?: Map<EdgeTokenId, string>
  tokenTxs?: Map<EdgeTokenId, EdgeTransactionsBlockHeightTuple>
  detectedTokenIds?: string[]
  server?: string
}

export type RpcMethod =
  | 'eth_call'
  | 'eth_getTransactionReceipt'
  | 'eth_estimateGas'
  | 'eth_getBlockByNumber'
  | 'eth_getCode'
  | 'eth_getTransactionCount'

export interface BroadcastResults {
  result: {
    incrementNonce: boolean
    decrementNonce: boolean
  }
  server: string
}

/**
 * Builds the `feeRateUsed` object for an Ethereum transaction.
 * Usually, a valid output will be consumed by the GUI for display purposes.
 * Failure to construct the object will return an empty object.
 *
 * An example of the object returned:
 * ```js
 * getFeeRateUsed(gasPrice: '33000000000', gasUsed: '20000', gasLimit: '21000') => {
 *  gasPrice: '33',
 *  gasUsed: '20000',
 *  gasLimit: '21000'
 * }
 * ```
 *
 * An example usage:
 * ```js
 * const edgeTransaction: EdgeTransaction = {
 * ...
 * feeRateUsed: this.getFeeRateUsed(...),
 * ...
 * }
 * ```
 *
 * @param {string} gasPrice - The gas price of the transaction, in ***wei***.
 * @param {string} gasLimit - The gas limit of the transaction, in units of gas. If the
 *                            limit was not customly set, it will default to 21000.
 * @param {void | string} gasUsed - The amount of gas used in a transaction, in units of gas.
 * @param {void | string} minerTip – The gas price of the transaction in ***wei*** to pay to the miner for EIP-1559 txs.
 * @returns {any} A `feeRateUsed` object to be included in an `EdgeTransaction`
 */
export const getFeeRateUsed = (
  gasPrice: string,
  gasLimit: string,
  gasUsed?: string,
  minerTip?: string
): any => {
  let feeRateUsed = {}

  feeRateUsed = {
    // Convert gasPrice from wei to gwei
    gasPrice: div(
      add(gasPrice, '0', 10),
      WEI_MULTIPLIER.toString(),
      WEI_MULTIPLIER.toString().length - 1,
      10
    ),
    ...(gasUsed !== undefined ? { gasUsed } : {}),
    ...(minerTip !== undefined
      ? {
          minerTip: div(
            add(minerTip, '0', 10),
            WEI_MULTIPLIER.toString(),
            WEI_MULTIPLIER.toString().length - 1,
            10
          )
        }
      : {}),
    gasLimit: gasLimit
  }

  return feeRateUsed
}

export class EthereumNetwork {
  ethNeeds: EthereumNeeds
  ethEngine: EthereumEngine
  walletId: string
  needsLoopTask: PeriodicTask
  networkAdapters: NetworkAdapter[]

  /** By txid, for the transactions that polls look up */
  private readonly pendingTxPolls = new Map<string, PendingTxPolls>()

  /** One past the highest nonce that lookups have just seen the wallet use */
  private minNextNonce = '0'
  private minNextNonceExpires = 0

  // Add properties to manage websocket connections and retries
  private readonly adapterConnections: Map<
    NetworkAdapter,
    'connected' | 'disconnected'
  > = new Map()

  constructor(ethEngine: EthereumEngine) {
    this.ethEngine = ethEngine
    this.ethNeeds = {
      addressSync: {
        needsInitialSync: true,
        needsTxids: []
      }
    }
    this.needsLoopTask = makePeriodicTask(
      this.needsLoop.bind(this),
      NEEDS_LOOP_INTERVAL,
      {
        onError: error => {
          this.ethEngine.log.warn('needsLoopTask error:', error)
        }
      }
    )
    this.networkAdapters = this.buildNetworkAdapters(this.ethEngine.networkInfo)
    this.walletId = ethEngine.walletInfo.id
  }

  private setupAdapterSubscriptions(): void {
    const handleSubscribeAddressSync = (txid?: string): void => {
      if (txid != null) {
        this.ethNeeds.addressSync.needsTxids.push(txid)
      }
    }
    const adapters = this.qualifyNetworkAdapters('subscribeAddressSync')
    adapters.forEach(adapter => {
      adapter.subscribeAddressSync(
        this.ethEngine.walletLocalData.publicKey,
        handleSubscribeAddressSync
      )
    })
  }

  async broadcastTx(
    edgeTransaction: EdgeTransaction
  ): Promise<BroadcastResults> {
    const promises = this.qualifyNetworkAdapters('broadcast').map(
      async adapter => await adapter.broadcast(edgeTransaction)
    )

    const broadcastResults = await formatAggregateError(
      promiseAny(promises),
      'Broadcast failed:'
    ).catch((error: unknown) => {
      // The routes race, so a losing route often refuses a copy another route
      // already delivered, as a duplicate or a stale nonce. A refusal matters
      // only when no route succeeds:
      const rejections = findBroadcastRejections(error)
      for (const rejection of rejections) {
        this.ethEngine.error(
          `FAILURE ${rejection.server}\n${rejection.response}\n${cleanTxLogs(
            edgeTransaction
          )}`
        )
      }
      if (rejections.length === 0) throw error

      // Each adapter nests its servers in an aggregate of its own, so the
      // node's reason sits several lines into the message. The send scene
      // shows only the first lines, so lead with the reasons:
      const reasons = [
        ...new Set(rejections.map(rejection => rejection.message))
      ]
      const details =
        error instanceof Error ? error.message.split('\n').slice(1) : []
      const errors = asMaybe(asObject({ errors: asArray(asUnknown) }))(error)
        ?.errors ?? [error]
      throw new AggregateError(
        errors,
        [`Broadcast failed: ${reasons.join('; ')}`, ...details].join('\n')
      )
    })
    this.ethEngine.log(
      `${this.ethEngine.currencyInfo.pluginId} broadcastTx ${broadcastResults.server} won`
    )
    return broadcastResults
  }

  multicastRpc = async (method: RpcMethod, params: any[]): Promise<any> => {
    const funcs = this.qualifyNetworkAdapters('multicastRpc').map(
      adapter => async () => {
        return await adapter.multicastRpc(method, params)
      }
    )

    const out: { result: any; server: string } = await asyncWaterfall(funcs)
    return out
  }

  batchMulticastRpc = async (
    requests: Array<{ method: RpcMethod; params: any[] }>
  ): Promise<any> => {
    const funcs = this.qualifyNetworkAdapters('batchMulticastRpc').map(
      adapter => async () => {
        return await adapter.batchMulticastRpc(requests)
      }
    )

    const out: { result: any; server: string } = await asyncWaterfall(funcs)
    return out
  }

  /*
   * @returns Hex string representation of the base fee or undefined if
   * the network does not support EIP-1559.
   */
  getBaseFeePerGas = async (): Promise<string | undefined> => {
    const promises = this.qualifyNetworkAdapters('getBaseFeePerGas').map(
      adapter => async () => await adapter.getBaseFeePerGas()
    )
    return await asyncWaterfall(promises)
  }

  async check(
    method: NetworkAdapterUpdateMethod,
    ...args: any[]
  ): Promise<EthereumNetworkUpdate> {
    return await asyncWaterfall(
      this.qualifyNetworkAdapters(method).map(
        adapter => async () => await adapter[method](...args)
      )
    )
  }

  start(): void {
    // this.connectNetworkAdapters()
    // this.setupAdapterSubscriptions()
    this.needsLoopTask.start()
  }

  stop(): void {
    this.needsLoopTask.stop()
    // this.disconnectNetworkAdapters()
    // TODO: Abort all in-flight network sync requests
  }

  acquireBlockHeight = makeThrottledFunction(
    BLOCKHEIGHT_POLL_MILLISECONDS,
    async (): Promise<void> => {
      const update = await this.check('fetchBlockheight')
      return this.processEthereumNetworkUpdate(update)
    }
  )

  acquireNonce = makeThrottledFunction(
    NONCE_POLL_MILLISECONDS,
    async (): Promise<void> => {
      const update = await this.check('fetchNonce')
      return this.processEthereumNetworkUpdate(update)
    }
  )

  acquirePendingTxs = makeThrottledFunction(
    PENDING_TX_POLL_MILLISECONDS,
    async (): Promise<void> => await this.checkPendingTxs()
  )

  /**
   * Settles pending transactions that history sync may never report: ones
   * that reverted, which token history leaves out, and ones the network lost.
   */
  async checkPendingTxs(): Promise<void> {
    if (!this.ethEngine.engineOn) return
    const [adapter] = this.qualifyNetworkAdapters('fetchTxLookup')
    const txids = new Set(
      this.getTxsToCheck()
        .map(tx => tx.txid)
        .filter(txid => TXID_REGEX.test(txid))
    )
    for (const txid of this.pendingTxPolls.keys()) {
      if (!txids.has(txid)) this.pendingTxPolls.delete(txid)
    }

    const lookups = new Map<string, TxLookup>()
    if (adapter != null) {
      await Promise.all(
        [...txids].map(async txid => {
          lookups.set(txid, await adapter.fetchTxLookup(txid))
        })
      )
    }
    // The wallet may have logged out in the meantime
    if (!this.ethEngine.engineOn) return

    for (const [txid, lookup] of lookups) {
      const { missing, total, unknown } = this.getPendingTxPolls(txid)
      const isMissing =
        lookup.status === 'unavailable'
          ? lookup.isMissing
          : lookup.status === 'unknown'
      this.pendingTxPolls.set(txid, {
        missing: isMissing ? missing + 1 : missing,
        total: total + 1,
        unknown: lookup.status === 'unknown' ? unknown + 1 : 0
      })
      if (lookup.status === 'mined' && lookup.details != null) {
        this.raiseNextNonce(lookup.details)
      }
    }
    // Other updates can settle a row during the lookups, so read them only now
    for (const row of this.getTxsToCheck()) {
      const lookup = lookups.get(row.txid)
      const settled =
        (lookup == null ? undefined : this.settlePendingTx(row, lookup)) ??
        this.timeOutPendingTx(row)
      if (settled != null) {
        this.ethEngine.replaceTransaction(row.tokenId, settled)
      }
    }
    this.ethEngine.sendTransactionEvents()
  }

  /**
   * Whether enough polls have looked for a transaction to let the 24 hour
   * timeout drop it. A wallet that was closed for a day has to ask what became
   * of its pending transactions first.
   */
  hasPolledPendingTx(txid: string): boolean {
    const { missing, total } = this.getPendingTxPolls(txid)
    return (
      !TXID_REGEX.test(txid) ||
      this.qualifyNetworkAdapters('fetchTxLookup').length === 0 ||
      missing >= POLLS_TO_DROP ||
      total >= UNSETTLED_POLLS_TO_DROP
    )
  }

  /** Forgets the nonces seen so far, for a resync to start from the chain's */
  resetNextNonce(): void {
    this.minNextNonce = '0'
  }

  /**
   * The pending transactions, and the ones they replaced. Accelerating drops
   * the original at once, yet it can still be the one that gets mined.
   */
  private getTxsToCheck(): EdgeTransaction[] {
    const out = new Set(this.ethEngine.getUnconfirmedTxs())
    // The loop also visits what it adds, so it follows repeated replacements
    for (const { otherParams, tokenId } of out) {
      const replacedTxid = asMaybe(asReplacement)(otherParams)?.replacedTxid
      if (replacedTxid == null) continue
      const index = this.ethEngine.findTransaction(
        tokenId,
        normalizeAddress(replacedTxid)
      )
      const replaced = this.ethEngine.transactionList[tokenId ?? '']?.[index]
      if (replaced?.confirmations === 'dropped') out.add(replaced)
    }
    return [...out]
  }

  private getPendingTxPolls(txid: string): PendingTxPolls {
    return this.pendingTxPolls.get(txid) ?? { missing: 0, total: 0, unknown: 0 }
  }

  /**
   * Applies the 24 hour timeout. Block height updates do so too, but those
   * skip disabled tokens and stop when no server answers.
   */
  private timeOutPendingTx(row: EdgeTransaction): EdgeTransaction | undefined {
    const timedOut = { ...row }
    if (this.ethEngine.updateConfirmations(timedOut)) return timedOut
  }

  /** Returns the new version of a row, or undefined to keep it */
  private settlePendingTx(
    row: EdgeTransaction,
    lookup: TxLookup
  ): EdgeTransaction | undefined {
    const now = Date.now() / 1000

    // A replaced original only changes if it was mined and reverted. History
    // sync brings it back if it succeeded.
    if (
      row.confirmations === 'dropped' &&
      (lookup.status !== 'mined' || lookup.succeeded !== false)
    ) {
      return
    }

    if (lookup.status === 'pending') {
      // Keep the 24 hour timeout from dropping a transaction that is still
      // waiting to be mined
      const lastSeenTime = asMaybeOtherParamsLastSeenTime(
        row.otherParams
      )?.lastSeenTime
      if (lastSeenTime == null || now - lastSeenTime < LAST_SEEN_REFRESH_SEC) {
        return
      }
      return {
        ...row,
        otherParams: { ...row.otherParams, lastSeenTime: Math.round(now) }
      }
    }

    if (lookup.status === 'unknown') {
      if (this.getPendingTxPolls(row.txid).unknown < POLLS_TO_DROP) return
      if (now - row.date < MIN_DROP_AGE_SEC) return
      return { ...row, confirmations: 'dropped', nativeAmount: '0' }
    }

    if (lookup.status !== 'mined') return
    const { blockHeight, details, succeeded } = lookup
    // Without the body there is no telling who paid the fee, or which nonce
    // the next send has to follow, so wait
    if (row.isSend && details == null) return
    if (succeeded === false) {
      if (!row.isSend || details == null) {
        return {
          ...row,
          blockHeight,
          confirmations: 'failed',
          nativeAmount: '0'
        }
      }
      return makeFailedSend(
        row,
        details,
        this.ethEngine.walletLocalData.publicKey
      )
    }

    // History sync fills in the final amounts
    const confirmed: EdgeTransaction = {
      ...row,
      blockHeight,
      confirmations: 'unconfirmed'
    }
    this.ethEngine.updateConfirmations(confirmed)
    return confirmed
  }

  /**
   * Keeps the next send from reusing the nonce of a transaction that was just
   * mined, before the nonce poll catches up.
   */
  private raiseNextNonce(details: EvmTxDetails): void {
    const { otherData, walletLocalData } = this.ethEngine
    const isOurs =
      normalizeAddress(details.from) ===
      normalizeAddress(walletLocalData.publicKey)
    if (!isOurs) return
    this.minNextNonce = max(this.minNextNonce, add(details.nonce, '1'))
    this.minNextNonceExpires = Date.now() + MIN_NONCE_MILLISECONDS
    if (lte(this.minNextNonce, otherData.nextNonce)) return
    otherData.nextNonce = this.minNextNonce
    this.ethEngine.walletLocalDataDirty = true
  }

  acquireTokenBalance = async (tokenId: EdgeTokenId): Promise<void> => {
    const update = await this.check('fetchTokenBalance', tokenId)
    return this.processEthereumNetworkUpdate(update)
  }

  acquireTokenBalances = async (): Promise<void> => {
    const update = await this.check('fetchTokenBalances')
    return this.processEthereumNetworkUpdate(update)
  }

  acquireTxs = async (tokenId: EdgeTokenId): Promise<void> => {
    const safeTokenId = tokenId ?? ''
    const lastTransactionQueryHeight =
      this.ethEngine.walletLocalData.lastTransactionQueryHeight[safeTokenId] ??
      0
    const lastTransactionDate =
      this.ethEngine.walletLocalData.lastTransactionDate[safeTokenId] ?? 0
    const addressQueryLookbackBlocks =
      this.ethEngine.networkInfo.addressQueryLookbackBlocks
    const params = {
      // Only query for transactions as far back as ADDRESS_QUERY_LOOKBACK_BLOCKS from the last time we queried transactions
      startBlock: Math.max(
        lastTransactionQueryHeight - addressQueryLookbackBlocks,
        0
      ),
      // Only query for transactions as far back as ADDRESS_QUERY_LOOKBACK_SEC from the last time we queried transactions
      startDate: Math.max(lastTransactionDate - ADDRESS_QUERY_LOOKBACK_SEC, 0),
      tokenId
    }

    // Send an empty tokenTxs network update if no network adapters
    // qualify for 'fetchTxs':
    if (
      this.qualifyNetworkAdapters('fetchTxs').length === 0 ||
      this.ethEngine.lightMode
    ) {
      const tokenTxs: Map<EdgeTokenId, EdgeTransactionsBlockHeightTuple> =
        new Map()
      tokenTxs.set(null, {
        blockHeight: params.startBlock,
        edgeTransactions: []
      })
      for (const tid of Object.keys(this.ethEngine.allTokensMap)) {
        tokenTxs.set(tid, {
          blockHeight: params.startBlock,
          edgeTransactions: []
        })
      }
      return this.processEthereumNetworkUpdate({
        tokenTxs,
        server: 'none'
      })
    }

    const update = await this.check('fetchTxs', params)
    if (tokenId == null) await this.mergeInternalTxs(update, params)
    return this.processEthereumNetworkUpdate(update)
  }

  /**
   * Adds internal transactions from a `fetchInternalTxs` adapter to a
   * native-asset history update whose source did not include them.
   *
   * The merge has to happen inside one pass: the engine's addTransaction
   * replaces a known transaction whose amount changed, so the external and
   * internal parts of one transaction must reach it as a single row, the way
   * `EvmScanAdapter` merges txlist and txlistinternal itself.
   */
  private async mergeInternalTxs(
    update: EthereumNetworkUpdate,
    params: GetTxsParams
  ): Promise<void> {
    const tuple = update.tokenTxs?.get(null)
    if (tuple == null || tuple.includesInternal === true) return
    if (this.qualifyNetworkAdapters('fetchInternalTxs').length === 0) return

    let internalUpdate: EthereumNetworkUpdate
    try {
      internalUpdate = await this.check('fetchInternalTxs', params)
    } catch (error: unknown) {
      // Keep the history the primary source delivered rather than stalling
      // it; the window stays open until internal transactions come back.
      this.ethEngine.warn(
        `fetchInternalTxs failed, applying external rows only: ${String(error)}`
      )
      tuple.partial = true
      return
    }
    const internalTuple = internalUpdate.tokenTxs?.get(null)
    if (internalTuple == null) return

    tuple.edgeTransactions = mergeEdgeTransactions([
      ...tuple.edgeTransactions,
      ...internalTuple.edgeTransactions
    ])
    tuple.includesInternal = true
    update.blockHeight = Math.max(
      update.blockHeight ?? 0,
      internalUpdate.blockHeight ?? 0
    )
    if (internalUpdate.server != null) {
      update.server = `${update.server ?? 'none'} + ${internalUpdate.server}`
    }
  }

  needsLoop = async (): Promise<void> => {
    this.acquireBlockHeight().catch(error => {
      console.error(error)
      this.ethEngine.error('needsLoop acquireBlockHeight', error)
    })

    this.acquireNonce().catch(error => {
      console.error(error)
      this.ethEngine.error('needsLoop acquireNonce', error)
    })

    this.acquirePendingTxs().catch((error: unknown) => {
      console.error(error)
      this.ethEngine.error(
        'needsLoop acquirePendingTxs',
        error instanceof Error ? error : new Error(String(error))
      )
    })
  }

  /**
   * This function gets the balance and transaction updates from the network.
   */
  acquireUpdates = async (): Promise<void> => {
    const updateFuncs = []

    // The engine supports token balances batch queries if an adapter provides
    // the functionality.
    let hasBatchBalances =
      this.networkAdapters.find(
        adapter => adapter.fetchTokenBalances != null
      ) != null

    if (hasBatchBalances) {
      try {
        await this.acquireTokenBalances()
      } catch (error: unknown) {
        // A batch source that cannot answer (such as a balance-checker
        // contract with no code on this chain) must not freeze balances, so
        // this pass checks each token individually instead. The individual
        // checks cover only enabled tokens and report no detectedTokenIds, so
        // token auto-detection stops while the batch keeps failing.
        this.ethEngine.warn(
          `fetchTokenBalances failed, checking each token individually: ${String(
            error
          )}`
        )
        hasBatchBalances = false
      }
    }

    const tokenIds: EdgeTokenId[] = [null, ...this.ethEngine.enabledTokenIds]
    for (const tokenId of tokenIds) {
      if (
        // Only check each code individually if the batch token balance query
        // is unsupported or just failed.
        !hasBatchBalances
      ) {
        updateFuncs.push(async () => await this.acquireTokenBalance(tokenId))
      }

      updateFuncs.push(async () => await this.acquireTxs(tokenId))
    }

    let hasError = false
    let firstError: unknown
    for (const func of updateFuncs) {
      try {
        await func()
      } catch (error: unknown) {
        if (!hasError) {
          firstError = error
          hasError = true
        }
      }
    }
    if (hasError) throw firstError
  }

  private isAnAdapterConnected(): boolean {
    return [...this.adapterConnections.values()].some(
      status => status === 'connected'
    )
  }

  processEthereumNetworkUpdate = (
    ethereumNetworkUpdate: EthereumNetworkUpdate
  ): void => {
    const now = Date.now()
    const preUpdateBlockHeight: number =
      this.ethEngine.walletLocalData.blockHeight
    if (ethereumNetworkUpdate == null) return
    if (ethereumNetworkUpdate.blockHeight != null) {
      this.ethEngine.log(
        `${
          this.ethEngine.currencyInfo.pluginId
        } processEthereumNetworkUpdate blockHeight ${
          ethereumNetworkUpdate.server ?? 'no server'
        } won`
      )
      const blockHeight = ethereumNetworkUpdate.blockHeight
      this.ethEngine.log(`Got block height ${blockHeight}`)
      this.ethEngine.updateBlockHeight(blockHeight)
    }

    if (ethereumNetworkUpdate.newNonce != null) {
      this.ethEngine.log(
        `${
          this.ethEngine.currencyInfo.pluginId
        } processEthereumNetworkUpdate nonce ${
          ethereumNetworkUpdate.server ?? 'no server'
        } won`
      )
      if (now >= this.minNextNonceExpires) this.resetNextNonce()
      // A server that lags behind can still answer with a nonce already used
      this.ethEngine.otherData.nextNonce = max(
        ethereumNetworkUpdate.newNonce,
        this.minNextNonce
      )
      this.ethEngine.walletLocalDataDirty = true
    }

    if (ethereumNetworkUpdate.tokenBal != null) {
      const tokenBal = ethereumNetworkUpdate.tokenBal
      this.ethEngine.log(
        `${
          this.ethEngine.currencyInfo.pluginId
        } processEthereumNetworkUpdate tokenBal ${
          ethereumNetworkUpdate.server ?? 'no server'
        } won`
      )
      for (const [tokenId, bal] of tokenBal) {
        this.ethEngine.updateBalance(tokenId, bal)
      }
      this.ethEngine.currencyEngineCallbacks.onNewTokens(
        ethereumNetworkUpdate.detectedTokenIds ?? []
      )
    }

    if (ethereumNetworkUpdate.tokenTxs != null) {
      const tokenTxs = ethereumNetworkUpdate.tokenTxs
      this.ethEngine.log(
        `${
          this.ethEngine.currencyInfo.pluginId
        } processEthereumNetworkUpdate tokenTxs ${
          ethereumNetworkUpdate.server ?? 'no server'
        } won`
      )
      let highestTxBlockHeight = 0
      const syncedTokenIds: EdgeTokenId[] = []
      for (const [tokenId, tuple] of tokenTxs) {
        const safeTokenId = tokenId ?? ''
        highestTxBlockHeight = Math.max(highestTxBlockHeight, tuple.blockHeight)
        if (tuple.partial === true) {
          // External-only rows: a known confirmed transaction may already
          // carry an internal component these rows lack, so leave it alone.
          // The asset is not reported as synced either; that waits for a
          // pass whose internal source answered.
          for (const tx of tuple.edgeTransactions) {
            const index =
              this.ethEngine.txIdMap[safeTokenId]?.[normalizeAddress(tx.txid)]
            const known =
              index == null
                ? undefined
                : this.ethEngine.transactionList[safeTokenId]?.[index]
            if (known == null || known.blockHeight === 0) {
              this.ethEngine.addTransaction(tokenId, tx)
            }
          }
          continue
        }
        syncedTokenIds.push(tokenId)
        for (const tx of tuple.edgeTransactions) {
          this.ethEngine.addTransaction(tokenId, tx)
        }
        this.ethEngine.walletLocalData.lastTransactionQueryHeight[safeTokenId] =
          preUpdateBlockHeight
        this.ethEngine.walletLocalData.lastTransactionDate[safeTokenId] = now
      }
      this.ethEngine.walletLocalData.highestTxBlockHeight = Math.max(
        this.ethEngine.walletLocalData.highestTxBlockHeight,
        highestTxBlockHeight
      )

      // Update the main blockHeight if we received transactions with a higher blockHeight
      if (highestTxBlockHeight > this.ethEngine.walletLocalData.blockHeight) {
        this.ethEngine.log(
          `Updating blockHeight from transactions: ${this.ethEngine.walletLocalData.blockHeight} -> ${highestTxBlockHeight}`
        )
        this.ethEngine.updateBlockHeight(highestTxBlockHeight)
      }

      this.ethEngine.walletLocalDataDirty = true
      this.ethEngine.syncTracker.setHistoryRatios(syncedTokenIds, 1)

      // Update addressSync state:
      if (
        // Don't update address needs if the engine has not finished it's
        // initial sync.
        this.ethEngine.syncComplete
      ) {
        // Filter the txids that have been processed:
        const updatedNeedsTxIds = this.ethNeeds.addressSync.needsTxids.filter(
          txid => {
            const txidNormal = normalizeAddress(txid)
            const hasTxidBeenProcessed = [...tokenTxs.keys()].some(tokenId => {
              const safeTokenId = tokenId ?? ''
              const txIndex =
                this.ethEngine.txIdMap[safeTokenId][txidNormal] ?? -1
              const edgeTx =
                this.ethEngine.transactionList[safeTokenId][txIndex]
              return edgeTx?.blockHeight > 0
            })
            return !hasTxidBeenProcessed
          }
        )
        this.ethNeeds.addressSync.needsTxids = updatedNeedsTxIds
        // Since we've processed all the txids, we can set needsSync to false
        // because we've done a sync. However, the engine will still poll for
        // address data if there remains txids in the `needsTxIds`.
        this.ethNeeds.addressSync.needsInitialSync = false
      }
    }

    this.ethEngine.sendTransactionEvents()
  }

  buildNetworkAdapters(settings: EthereumNetworkInfo): NetworkAdapter[] {
    const { networkAdapterConfigs } = settings
    const networkAdapters: NetworkAdapter[] = networkAdapterConfigs.map(
      config => makeNetworkAdapter(config, this.ethEngine)
    )

    return networkAdapters
  }

  connectNetworkAdapters(): void {
    this.qualifyNetworkAdapters('connect').forEach(adapter => {
      adapter.connect(isConnected => {
        if (isConnected) {
          this.ethEngine.log('Adapter connected')
          this.adapterConnections.set(adapter, 'connected')
        } else {
          this.ethEngine.log('Adapter disconnected')
          this.adapterConnections.set(adapter, 'disconnected')
          // This allows for the engine to poll from addresses once again when an
          // adapter reconnects.
          this.ethNeeds.addressSync.needsInitialSync = true
        }
      })
    })
  }

  disconnectNetworkAdapters(): void {
    this.qualifyNetworkAdapters('disconnect').forEach(adapter => {
      adapter.disconnect()
    })
  }

  /**
   * Returns only the network adapters that contain the requested method.
   */
  qualifyNetworkAdapters<Method extends keyof NetworkAdapter>(
    ...methods: Method[]
  ): Array<NotNull<Pick<NetworkAdapter, Method>> & NetworkAdapter> {
    return this.networkAdapters.filter(
      (
        adapter
      ): adapter is NotNull<Pick<NetworkAdapter, Method>> & NetworkAdapter =>
        methods.every(method => adapter[method] != null)
    )
  }

  /**
   * Finds one decoy address by randomly selecting a block and finding
   * an eligible EOA address with transaction count in the specified range.
   * Returns null if no eligible address is found.
   */
  async findDecoyAddresses(
    decoyAddressConfig: DecoyAddressConfig,
    currentBlockHeight: number
  ): Promise<string[]> {
    try {
      // Randomly select a block number within the lookback range
      // Look back half the blockchain height, but cap at 1,000,000 blocks
      const lookbackBlocks = Math.min(
        Math.floor(currentBlockHeight / 2),
        1_000_000
      )
      const minBlock = Math.max(1, currentBlockHeight - lookbackBlocks)
      const maxBlock = currentBlockHeight - 1
      const randomBlockNumber =
        Math.floor(Math.random() * (maxBlock - minBlock + 1)) + minBlock
      const randomBlockNumberHex = '0x' + randomBlockNumber.toString(16)

      // Fetch block with transactions using first available RpcAdapter
      const blockResponseRaw = await this.multicastRpc('eth_getBlockByNumber', [
        randomBlockNumberHex,
        true
      ])
      const blockResponse = asBlockResponse(blockResponseRaw)
      const block = blockResponse.result.result

      if (block == null || block.transactions == null) {
        return []
      }

      // Extract unique addresses from transactions
      const addressSet = new Set<string>()
      for (const tx of block.transactions) {
        if (tx.from != null) {
          addressSet.add(normalizeAddress(tx.from))
        }
        if (tx.to != null) {
          addressSet.add(normalizeAddress(tx.to))
        }
      }

      const addresses = Array.from(addressSet)
      if (addresses.length === 0) {
        return []
      }

      // Batch all eth_getCode calls
      const codeRequests = addresses.map(addr => ({
        method: 'eth_getCode' as RpcMethod,
        params: [`0x${addr}`, 'latest']
      }))

      const codeResults = await this.batchMulticastRpc(codeRequests)
      const codeResponses = codeResults.result

      // Filter to EOAs only
      const eoaAddresses: string[] = []
      for (let i = 0; i < addresses.length; i++) {
        const code = codeResponses[i].result
        if (code === '0x' || code === '0x0') {
          eoaAddresses.push(addresses[i])
        }
      }

      if (eoaAddresses.length === 0) {
        return []
      }

      // Batch all eth_getTransactionCount calls for EOAs
      const nonceRequests = eoaAddresses.map(addr => ({
        method: 'eth_getTransactionCount' as RpcMethod,
        params: [`0x${addr}`, 'latest']
      }))

      const nonceResultsRaw = await this.batchMulticastRpc(nonceRequests)
      const nonceResults = asNonceResponses(nonceResultsRaw)
      const nonceResponses = nonceResults.result

      // Filter by transaction count
      const eligibleAddresses: string[] = []

      const minTxCount = decoyAddressConfig.minTransactionCount
      const maxTxCount = decoyAddressConfig.maxTransactionCount

      for (let i = 0; i < eoaAddresses.length; i++) {
        try {
          const nonceHex = nonceResponses[i].result
          const transactionCount = parseInt(nonceHex, 16)

          if (
            transactionCount >= minTxCount &&
            transactionCount <= maxTxCount
          ) {
            eligibleAddresses.push(`0x${eoaAddresses[i]}`)
          }
        } catch (e: any) {
          this.ethEngine.warn(
            `Error processing transaction count for address ${
              eoaAddresses[i]
            }: ${String(e)}`
          )
          continue
        }
      }

      return eligibleAddresses
    } catch (e: any) {
      this.ethEngine.warn(`Error generating decoy addresses: ${String(e)}`)
      return []
    }
  }
}

const makeNetworkAdapter = (
  config: NetworkAdapterConfig,
  ethEngine: EthereumEngine
): NetworkAdapter => {
  switch (config.type) {
    case 'alchemy':
      return new AlchemyAdapter(ethEngine, config)
    case 'amberdata-rpc':
      return new AmberdataAdapter(ethEngine, config)
    case 'blockbook':
      return new BlockbookAdapter(ethEngine, config)
    case 'blockbook-ws':
      return new BlockbookWsAdapter(ethEngine, config)
    case 'blockchair':
      return new BlockchairAdapter(ethEngine, config)
    case 'blockscout':
      return new BlockscoutAdapter(ethEngine, config)
    case 'evmscan':
      return new EvmScanAdapter(ethEngine, config)
    case 'filfox':
      return new FilfoxAdapter(ethEngine, config)
    case 'pulsechain-scan':
      return new PulsechainScanAdapter(ethEngine, config)
    case 'rpc':
      return new RpcAdapter(ethEngine, config)
  }
}

function makeThrottledFunction<Args extends any[], Rtn>(
  gapMs: number,
  fn: (...args: Args) => Promise<Rtn>
): () => Promise<Rtn> {
  let lastTime = 0
  let lastTimeout: NodeJS.Timeout | undefined
  return async (...args: Args) => {
    return await new Promise((resolve, reject) => {
      const timeSinceLast = Date.now() - lastTime
      const timeRemaining = Math.max(0, gapMs - timeSinceLast)
      if (lastTimeout == null) {
        lastTimeout = setTimeout(() => {
          fn(...args)
            .then(resolve, reject)
            .finally(() => {
              lastTime = Date.now()
              lastTimeout = undefined
            })
        }, timeRemaining)
      }
    })
  }
}

const asBlockResponse = asObject({
  result: asObject({
    result: asObject({
      transactions: asOptional(
        asArray(
          asObject({
            from: asString,
            to: asString
          })
        )
      )
    })
  })
})

const asReplacement = asObject({ replacedTxid: asString })

const asNonceResponses = asObject({
  result: asArray(
    asObject({
      result: asString
    })
  )
})
