import { abs, add, div, eq, gt, gte, lt, sub } from 'biggystring'
import { asJSON, asUnknown } from 'cleaners'
import { Disklet } from 'disklet'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeCurrencyInfo,
  EdgeCurrencyTools,
  EdgeDataDump,
  EdgeDenomination,
  EdgeEnginePrivateKeyOptions,
  EdgeFreshAddress,
  EdgeGetTransactionsOptions,
  EdgeIo,
  EdgeLog,
  EdgeMetaToken,
  EdgeSpendInfo,
  EdgeSubscribedAddress,
  EdgeSyncStatus,
  EdgeToken,
  EdgeTokenId,
  EdgeTokenIdOptions,
  EdgeTokenMap,
  EdgeTransaction,
  EdgeTransactionEvent,
  EdgeTx,
  EdgeTxDatabase,
  InsufficientFundsError,
  JsonObject,
  SpendToSelfError
} from 'edge-core-js/types'

import { deleteLegacyFiles, importFromDisklet } from './importFromDisklet'
import { PluginEnvironment } from './innerPlugin'
import { makePeriodicTask, PeriodicTask } from './periodicTask'
import { timeout } from './promiseUtils'
import type { SyncEngine, SyncTracker } from './SyncTracker'
import { makeMetaTokens, validateToken } from './tokenHelpers'
import {
  assetDetail,
  joinTransaction,
  mergeTxDetail,
  PAGE_SIZE,
  readChainIndex,
  readChainTransactions,
  readTxDetails,
  readUnsettledChain,
  RefusedTransaction,
  SplitTransaction,
  splitTransaction,
  WALLET_META_KEY,
  WalletMetaRow,
  writeTransactions
} from './txStore'
import {
  asMaybeOtherParamsLastSeenTime,
  asWalletLocalData,
  EdgeTransactionHelperAmounts,
  SafeCommonWalletInfo,
  WalletLocalData
} from './types'
import {
  cleanTxLogs,
  makeMutex,
  matchJson,
  normalizeAddress,
  safeErrorMessage
} from './utils'
import { validateMemos } from './validateMemos'

const SAVE_DATASTORE_MILLISECONDS = 10000
const MAX_TRANSACTIONS = 2500
const SAVE_BATCH_SIZE = 250
const DROPPED_TX_TIME_GAP = 3600 * 24 // 1 Day

const SETTLE_TIMEOUT_MILLISECONDS = 30000
const STATUS_SETTLE_TIMEOUT_MILLISECONDS = 5000

interface TxidList {
  [tokenId: string]: string[]
}
interface TxidMap {
  [tokenId: string]: { [txid: string]: number }
}
interface TransactionList {
  [tokenId: string]: EdgeTransaction[]
}

/** The parts of a transaction that make a new report of it news. */
type ReportedParts = Pick<
  EdgeTransaction,
  'blockHeight' | 'date' | 'nativeAmount' | 'networkFee' | 'otherParams'
>

export class CurrencyEngine<
  Tools extends EdgeCurrencyTools & {
    io: EdgeIo
    currencyInfo: EdgeCurrencyInfo
  },
  SafeWalletInfo extends SafeCommonWalletInfo,
  SyncTrackerT extends SyncTracker
> implements EdgeCurrencyEngine
{
  tools: Tools
  walletInfo: SafeWalletInfo
  currencyEngineCallbacks: EdgeCurrencyEngineCallbacks

  /**
   * The JSON files this engine kept before the database, read-only.
   *
   * Read once, by the import, and deleted by a resync. Nothing writes them.
   */
  legacyDisklet: Disklet

  /**
   * Legacy files the import deletes as soon as it is done, rather than
   * leaving them for a resync. For files holding something that must not
   * stay on disk.
   */
  protected deleteAfterImport: string[] = []
  engineOn: boolean
  syncComplete: boolean
  syncTracker: SyncTrackerT
  walletLocalData: WalletLocalData
  walletLocalDataDirty: boolean

  /** The official core new-tx checkpoint, saved to synced storage. */
  seenTxCheckpoint: string | undefined
  subscribedAddresses: EdgeSubscribedAddress[]

  /**
   * The highest transaction checkpoint we have seen.
   * This will be saved to `seenTxCheckpoint` once we finish syncing.
   */
  highestSeenCheckpoint: string | undefined

  /**
   * True once memory holds the wallet's history. Until then it holds only
   * the transactions that can still change, and what the network reported.
   */
  transactionsLoaded: boolean
  private transactionsLoading: Promise<void> | undefined

  /**
   * Transactions the network reported before the history was loaded, by
   * asset, so nothing has compared them with a stored copy yet.
   */
  private readonly uncomparedTxids: Map<string, Set<string>> = new Map()

  /** Transactions the database refused this session, each logged once. */
  private readonly refusedTxids: Set<string> = new Set()

  /**
   * Transactions by asset that are in a block and stored, but not in memory
   * because the list is full. A network that reports the whole history on
   * every pass would otherwise make each of them look new every time. What
   * is stored is kept beside the txid, so a whole report can correct it.
   */
  private readonly storedOnly: Map<string, Map<string, ReportedParts>> =
    new Map()

  /**
   * Transactions by asset whose stored copy has none of the detail this
   * engine writes. The core stores a report as soon as it hears of one, so a
   * stop before the next save leaves only the core's copy. The next report
   * has the detail, and is worth taking even when it changes nothing else.
   */
  private readonly undetailedTxids: Map<string, Set<string>> = new Map()

  /**
   * The length at which a list that has been trimmed is worth trimming
   * again, by asset.
   */
  private readonly trimLimits: Map<string, number> = new Map()

  /** Transactions a save is writing, which have to stay in memory for it. */
  private savingTxids: Set<string> = new Set()

  /** The save failure last logged, so a lasting one is logged only once. */
  private lastSaveError: string | undefined
  private failedSaves = 0

  /** Runs saves and resyncs one at a time, so neither lands inside another. */
  private readonly runStoreTask = makeMutex()

  /**
   * Runs resyncs and settings changes one at a time. Both stop the engine and
   * start it again, and the core deletes the stored transactions before each
   * resync it asks for, so a second one has to run in full after the first.
   */
  protected readonly runRestartQueued = makeMutex()

  /**
   * True from a start until the next kill, even when the start fails. An
   * engine that connects before it calls `super.startEngine` sets this first,
   * so a resync can tell a failed start from a stop the core asked for.
   */
  startRequested = false

  /**
   * How many times this engine has been killed. Work that awaits compares it
   * before and after: a different count means the state it started from may
   * have been cleared, so what it holds must not be written.
   */
  killCount = 0

  /** The longest a resync waits for sync passes that are still running. */
  protected settleTimeout = SETTLE_TIMEOUT_MILLISECONDS

  /** The same for the tasks that only read a status, which can hang. */
  protected statusSettleTimeout = STATUS_SETTLE_TIMEOUT_MILLISECONDS

  /**
   * True for an engine whose transaction history passes compare `killCount`
   * before they write. A stale cursor or row from one still running at a
   * resync would leave a gap in the new history. A balance or height that
   * arrives late does no harm, so those passes need not compare it.
   */
  protected readonly dropsStalePasses: boolean = false

  transactionList: TransactionList
  txIdMap: TxidMap // Maps txid to index of tx in
  txIdList: TxidList // Map of array of txids in chronological order

  /**
   * This wallet's own storage.
   *
   * Required: `loadEngine` refuses to start without one. The type allows
   * undefined only because the core's option does; read it through `db`.
   */
  txDatabase: EdgeTxDatabase | undefined

  /**
   * Transactions changed since the last save.
   *
   * The whole point of writing through the database: the three JSON files
   * were rewritten entire on every pass, so one new transaction in a
   * 2500-transaction wallet cost megabytes of disk writes.
   */
  dirtyTxids: Set<string>
  transactionEvents: EdgeTransactionEvent[] // Transaction events when new transactions are added or have changed
  currencyInfo: EdgeCurrencyInfo
  currentSettings: any
  private readonly tasks = new Map<string, PeriodicTask>()

  /** The delays of the tasks a resync waits for only briefly, by name. */
  private readonly statusTasks = new Map<string, number>()
  // How to make each task again, by name:
  private readonly taskMakers = new Map<string, () => PeriodicTask>()

  walletId: string
  log: EdgeLog
  warn: (message: string, e?: Error) => void
  error: (message: string, e?: Error) => void
  otherData: unknown
  minimumAddressBalance: string

  // Tokens:
  allTokens: EdgeMetaToken[] = []
  allTokensMap: EdgeTokenMap = {}
  builtinTokens: EdgeTokenMap = {}
  customTokens: EdgeTokenMap = {}
  enabledTokenIds: string[] = []

  // Helpers
  checkBalances: (
    amounts: EdgeTransactionHelperAmounts,
    tokenId: EdgeTokenId
  ) => void

  makeEdgeTransactionAmounts: (
    nativeAmountSend: string,
    nativeAmountFee: string,
    tokenId: EdgeTokenId
  ) => EdgeTransactionHelperAmounts

  constructor(
    env: PluginEnvironment<{}>,
    tools: Tools,
    walletInfo: SafeWalletInfo,
    opts: EdgeCurrencyEngineOptions,
    makeSyncTracker: (engine: SyncEngine) => SyncTrackerT
  ) {
    const { builtinTokens, currencyInfo } = env
    const { callbacks, customTokens, enabledTokenIds, legacyDisklet, log } =
      opts

    this.tools = tools
    this.log = log
    this.warn = (message, e?) => this.log.warn(message + safeErrorMessage(e))
    this.error = (message, e?) => this.log.error(message + safeErrorMessage(e))
    this.engineOn = false
    this.syncComplete = false
    this.syncTracker = makeSyncTracker(this)
    this.walletLocalDataDirty = false
    this.seenTxCheckpoint = opts.seenTxCheckpoint
    // Sync in-memory decoy addresses with what core has saved
    this.subscribedAddresses = opts.subscribedAddresses ?? []
    this.transactionEvents = []
    this.txDatabase = opts.txDatabase
    this.dirtyTxids = new Set()
    this.transactionsLoaded = false
    this.walletInfo = walletInfo
    this.walletId = walletInfo.id
    this.currencyInfo = currencyInfo
    this.otherData = undefined
    this.minimumAddressBalance = '0'

    // Use empty string null tokenId
    this.transactionList = { '': [] }
    this.txIdMap = { '': {} }
    this.txIdList = { '': [] }

    // Configure tokens:
    this.builtinTokens = builtinTokens
    this.changeCustomTokensSync(customTokens)
    this.changeEnabledTokenIdsSync(enabledTokenIds)

    if (opts.userSettings != null) {
      this.currentSettings = opts.userSettings
    } else {
      this.currentSettings = this.currencyInfo.defaultSettings
    }

    this.currencyEngineCallbacks = callbacks
    this.legacyDisklet = legacyDisklet

    if (typeof this.walletInfo.keys.publicKey !== 'string') {
      this.walletInfo.keys.publicKey = walletInfo.keys.publicKey
    }
    this.walletLocalData = {
      blockHeight: 0,
      highestTxBlockHeight: 0,
      lastAddressQueryHeight: 0,
      lastTransactionQueryHeight: {},
      lastTransactionDate: {},
      publicKey: '',
      totalBalances: {},
      numTransactions: {},
      unactivatedTokenIds: [],
      otherData: undefined
    }
    this.log(
      `Created Wallet Type ${this.walletInfo.type} for Currency Plugin ${this.currencyInfo.pluginId}`
    )

    // Helpers
    this.checkBalances = (
      amounts: EdgeTransactionHelperAmounts,
      tokenId: EdgeTokenId
    ): void => {
      const { nativeAmount, parentNetworkFee } = amounts
      const sendBalance = this.getBalance({ tokenId })
      const feeBalance = this.getBalance({ tokenId: null })

      if (gt(abs(nativeAmount), sendBalance)) {
        throw new InsufficientFundsError({ tokenId })
      }
      if (parentNetworkFee != null && gt(parentNetworkFee, feeBalance)) {
        throw new InsufficientFundsError({
          networkFee: parentNetworkFee,
          tokenId: null
        })
      }
    }
    this.makeEdgeTransactionAmounts = (
      nativeAmountSend: string,
      nativeAmountFee: string,
      tokenId: EdgeTokenId
    ): EdgeTransactionHelperAmounts => {
      let nativeAmount = `-${nativeAmountSend}`
      let networkFee = nativeAmountFee
      let parentNetworkFee

      const isToken = tokenId != null

      if (isToken) {
        parentNetworkFee = networkFee
        networkFee = '0'
      } else {
        nativeAmount = sub(nativeAmount, networkFee)
      }

      return {
        nativeAmount,
        networkFee,
        parentNetworkFee
      }
    }
  }

  getCurrencyCode(tokenId: null): string
  getCurrencyCode(tokenId: EdgeTokenId): string | undefined
  getCurrencyCode(tokenId: EdgeTokenId): string | undefined {
    if (tokenId == null) {
      return this.currencyInfo.currencyCode
    } else {
      return this.allTokensMap[tokenId]?.currencyCode
    }
  }

  getDenomination(tokenId: null): EdgeDenomination
  getDenomination(tokenId: EdgeTokenId): EdgeDenomination | undefined
  getDenomination(tokenId: EdgeTokenId): EdgeDenomination | undefined {
    if (tokenId == null) {
      return this.currencyInfo.denominations[0]
    } else {
      const tokenDenom = this.allTokensMap[tokenId]?.denominations?.[0]
      return tokenDenom
    }
  }

  protected isSpendTx(edgeTransaction: EdgeTransaction): boolean {
    if (edgeTransaction.nativeAmount !== '') {
      if (edgeTransaction.nativeAmount.slice(0, 1) === '-') {
        return true
      }
      if (gt(edgeTransaction.nativeAmount, '0')) {
        return false
      }
    }
    let out = true
    if (edgeTransaction.ourReceiveAddresses.length > 0) {
      for (const addr of edgeTransaction.ourReceiveAddresses) {
        if (addr === this.walletLocalData.publicKey) {
          out = false
        }
      }
    }
    return out
  }

  // This method is protected because it's used in the ZcashEngine to handle unconfirmed txs. It should revert to private once unconfirmed txs are properly handled in the seenTxCheckpoint API
  protected isTransactionNew(edgeTransaction: EdgeTransaction): boolean {
    const txCheckpoint = this.getTxCheckpoint(edgeTransaction)
    if (
      // Undefined seenTxCheckpoint means we're syncing for the very first time
      // and should not emit new transaction notifications.
      this.seenTxCheckpoint != null &&
      // We want the tx checkpoint to be `>` our existing one, not `>=`:
      txCheckpoint !== this.seenTxCheckpoint
    ) {
      // Return true if the transaction's checkpoint is selected
      return (
        this.selectSeenTxCheckpoint(txCheckpoint, this.seenTxCheckpoint) ===
        txCheckpoint
      )
    }
    return false
  }

  protected setOtherData(raw: any): void {}

  /**
   * The token id an old file's currency code stands for, as this engine
   * spells it in JSON: `''` for the chain's own asset, and nothing for a code
   * with no token here.
   */
  protected tokenKeyFor(currencyCode: string): string | undefined {
    if (currencyCode === this.currencyInfo.currencyCode) return ''
    return Object.keys(this.allTokensMap).find(
      tokenId => this.allTokensMap[tokenId]?.currencyCode === currencyCode
    )
  }

  /** The wallet's database, which this engine cannot run without. */
  protected get db(): EdgeTxDatabase {
    const { txDatabase } = this
    if (txDatabase == null) {
      throw new Error(
        'This wallet needs a transaction database, and the core gave it none.'
      )
    }
    return txDatabase
  }

  // Called by EthereumNetwork
  async loadTransactions(): Promise<void> {
    if (this.transactionsLoaded) return
    // Everyone who asks during the load waits for the same one, and a load
    // that fails runs again for the next caller:
    this.transactionsLoading ??= this.loadTransactionsFromDatabase(this.db)
      .then(() => {
        this.transactionsLoaded = true
      })
      .finally(() => {
        this.transactionsLoading = undefined
      })
    await this.transactionsLoading
  }

  /** Reads this wallet's transactions back out of the database. */
  protected async loadTransactionsFromDatabase(
    txDatabase: EdgeTxDatabase
  ): Promise<void> {
    /*
     * Newest first, and capped for each asset: the in-memory list has always
     * been a cache of the recent history rather than all of it --
     * `addTransaction` stops adding at the same bound -- and the database is
     * what holds the rest. The walk goes on past a full asset, because a
     * quieter one can have all of its history further back.
     */
    const stored = new Map<string, EdgeTransaction[]>()
    const unnamed = new Map<string, number>()
    const hasRoom = (safeTokenId: string): boolean =>
      (stored.get(safeTokenId)?.length ?? 0) < MAX_TRANSACTIONS

    const index = await readChainIndex(txDatabase)
    for (let start = 0; start < index.length; start += PAGE_SIZE) {
      const wanted: string[] = []
      for (const entry of index.slice(start, start + PAGE_SIZE)) {
        const { hasDetail, nativeAmounts, networkFees, txid } = entry
        const safeTokenIds = Object.keys(nativeAmounts)
        // A damaged row is read too, which is what logs it:
        if (safeTokenIds.length === 0 || safeTokenIds.some(hasRoom)) {
          wanted.push(txid)
          continue
        }
        for (const safeTokenId of safeTokenIds) {
          this.markDetailed(safeTokenId, txid, hasDetail)
          this.markStoredOnly(safeTokenId, {
            blockHeight: entry.blockHeight,
            date: entry.date,
            nativeAmount: nativeAmounts[safeTokenId],
            networkFee: networkFees[safeTokenId] ?? '0',
            txid
          })
        }
      }
      const transactions = await readChainTransactions(
        txDatabase,
        this.log,
        wanted
      )
      await this.collectStored(stored, unnamed, transactions)
    }
    this.logUnnamed(unnamed)

    // The network runs during the walk, so its reports are already in memory.
    // Merge in one synchronous step, where nothing can be added in between:
    let loaded = 0
    for (const [safeTokenId, transactions] of stored) {
      loaded += transactions.length
      this.mergeStoredTransactions(safeTokenId, transactions)
      this.walletLocalData.numTransactions[safeTokenId] =
        this.transactionList[safeTokenId].length
    }
    this.uncomparedTxids.clear()
    if (loaded > 0) this.log(`Loaded ${loaded} transactions from the database`)
  }

  /**
   * Reads the transactions that can still change: those with no block, and
   * those short of the confirmations this chain requires.
   *
   * A spend counts its pending transactions, and each new block settles or
   * drops them, so an engine needs these from the start even when the rest
   * of its history waits until something asks for it.
   */
  protected async loadUnsettledTransactions(): Promise<void> {
    const { db } = this
    const { blockHeight } = this.walletLocalData
    const { requiredConfirmations = 1 } = this.currencyInfo

    const transactions = await readUnsettledChain(
      db,
      this.log,
      blockHeight > 0
        ? Math.max(1, blockHeight - requiredConfirmations + 1)
        : Number.MAX_SAFE_INTEGER
    )
    const stored = new Map<string, EdgeTransaction[]>()
    const unnamed = new Map<string, number>()
    await this.collectStored(stored, unnamed, transactions)
    this.logUnnamed(unnamed)
    for (const [safeTokenId, list] of stored) {
      this.mergeStoredTransactions(safeTokenId, list)
    }
  }

  /**
   * Compares what the network reported before the history was loaded with the
   * stored copies, so a save does not write a report that changes nothing.
   */
  private async compareWithStored(): Promise<void> {
    // The rows have the txid as the transaction spells it, not as the key:
    const txids = new Map<string, string>()
    for (const [safeTokenId, keys] of this.uncomparedTxids) {
      for (const key of keys) {
        if (txids.size >= SAVE_BATCH_SIZE) break
        const index = this.txIdMap[safeTokenId]?.[key]
        if (index == null) keys.delete(key)
        else txids.set(key, this.transactionList[safeTokenId][index].txid)
      }
    }

    const transactions = await readChainTransactions(this.db, this.log, [
      ...txids.values()
    ])
    // The full load is what logs the ones nothing names:
    const stored = new Map<string, EdgeTransaction[]>()
    await this.collectStored(stored, new Map(), transactions)
    for (const [safeTokenId, list] of stored) {
      this.mergeStoredTransactions(safeTokenId, list)
    }

    for (const [safeTokenId, keys] of this.uncomparedTxids) {
      for (const key of txids.keys()) keys.delete(key)
      if (keys.size === 0) this.uncomparedTxids.delete(safeTokenId)
    }
  }

  /**
   * Joins rows into transactions, and files each under its assets. Counts the
   * ones it has to leave out, which belong to a token nothing names.
   */
  private async collectStored(
    stored: Map<string, EdgeTransaction[]>,
    unnamed: Map<string, number>,
    transactions: EdgeTx[]
  ): Promise<void> {
    if (transactions.length === 0) return
    const details = await readTxDetails(
      this.db,
      this.log,
      transactions.map(tx => tx.txid)
    )

    transactions.forEach((tx, i) => {
      const detail = details[i]

      // The assets this engine reported, and only those. `networkFees`
      // names the chain asset for every token transfer, so reading that
      // too would invent an `EdgeTransaction` the engine never had.
      for (const tokenId of tx.nativeAmounts.keys()) {
        this.markDetailed(
          tokenId ?? '',
          tx.txid,
          detail?.assets?.[tokenId ?? ''] != null
        )
        const edgeTransaction = joinTransaction(tx, tokenId, detail, id =>
          this.getCurrencyCode(id)
        )
        if (edgeTransaction == null) {
          unnamed.set(tokenId ?? '', (unnamed.get(tokenId ?? '') ?? 0) + 1)
          continue
        }
        const list = stored.get(tokenId ?? '') ?? []
        if (list.length >= MAX_TRANSACTIONS) {
          this.markStoredOnly(tokenId ?? '', edgeTransaction)
          continue
        }

        list.push(edgeTransaction)
        stored.set(tokenId ?? '', list)
      }
    })
  }

  /**
   * The stored copies of some transactions, one for each asset this engine
   * has saved. Memory does not hold all of them: a login with a checkpoint
   * loads only the ones that can still change.
   */
  protected async readSavedTransactions(
    txids: string[]
  ): Promise<EdgeTransaction[]> {
    const { db } = this
    const transactions = await readChainTransactions(db, this.log, txids)
    if (transactions.length === 0) return []
    const details = await readTxDetails(
      db,
      this.log,
      transactions.map(tx => tx.txid)
    )

    const out: EdgeTransaction[] = []
    transactions.forEach((tx, i) => {
      const detail = details[i]
      for (const tokenId of tx.nativeAmounts.keys()) {
        // The core stored this one, and the engine has not saved it yet:
        if (detail?.assets?.[tokenId ?? ''] == null) continue
        const edgeTransaction = joinTransaction(tx, tokenId, detail, id =>
          this.getCurrencyCode(id)
        )
        if (edgeTransaction != null) out.push(edgeTransaction)
      }
    })
    return out
  }

  private logUnnamed(unnamed: Map<string, number>): void {
    for (const [tokenId, count] of unnamed) {
      this.log.warn(
        `Left out ${count} stored transactions of ${tokenId}, which is not a token here`
      )
    }
  }

  private markDetailed(
    safeTokenId: string,
    txid: string,
    hasDetail: boolean
  ): void {
    const txids = this.undetailedTxids.get(safeTokenId) ?? new Set()
    if (hasDetail) txids.delete(normalizeAddress(txid))
    else txids.add(normalizeAddress(txid))
    this.undetailedTxids.set(safeTokenId, txids)
  }

  /** One with no block yet is left out, since its block is still news. */
  private markStoredOnly(
    safeTokenId: string,
    transaction: ReportedParts & { txid: string }
  ): void {
    const { blockHeight, date, nativeAmount, networkFee, txid } = transaction
    if (blockHeight <= 0) return
    const known = this.storedOnly.get(safeTokenId) ?? new Map()
    known.set(normalizeAddress(txid), {
      blockHeight,
      date,
      nativeAmount,
      networkFee
    })
    this.storedOnly.set(safeTokenId, known)
  }

  /**
   * True when a report is worth taking over the copy already held: it says
   * something new, or the stored copy has no detail of this engine's.
   */
  private isNews(
    safeTokenId: string,
    known: ReportedParts,
    reported: EdgeTransaction
  ): boolean {
    return (
      hasTransactionChanged(known, reported) ||
      this.addsDetail(safeTokenId, known, reported)
    )
  }

  /**
   * True when the stored copy has no detail of this engine's to lose, and the
   * report is not of an earlier block.
   */
  private addsDetail(
    safeTokenId: string,
    known: ReportedParts,
    reported: EdgeTransaction
  ): boolean {
    const undetailed = this.undetailedTxids.get(safeTokenId)
    return (
      undetailed?.has(normalizeAddress(reported.txid)) === true &&
      reported.blockHeight >= known.blockHeight
    )
  }

  /**
   * Adds stored transactions to what is already in memory.
   *
   * A report that arrived before its stored copy was read is compared with
   * it now, by the rule `addTransaction` follows: the stored copy stays
   * unless the report changes something, or the stored copy has no detail of
   * this engine's. The core can have stored the report's amounts beside the
   * detail of an older one, so the detail is compared as well. Any other copy
   * in memory came from the database, or has been compared, and is the newer
   * one.
   */
  private mergeStoredTransactions(
    safeTokenId: string,
    stored: EdgeTransaction[]
  ): void {
    const list = this.transactionList[safeTokenId] ?? []
    this.transactionList[safeTokenId] = list
    // Sorting and indexing a long list is slow, and a save merges many batches
    // that change nothing in it:
    let needsSort = false
    const uncompared = this.uncomparedTxids.get(safeTokenId)
    const undetailed = this.undetailedTxids.get(safeTokenId)

    for (const transaction of stored) {
      this.highestSeenCheckpoint = this.selectSeenTxCheckpoint(
        this.highestSeenCheckpoint,
        this.getTxCheckpoint(transaction)
      )

      const txid = normalizeAddress(transaction.txid)
      const index = this.txIdMap[safeTokenId]?.[txid]
      if (index == null) {
        if (list.length < MAX_TRANSACTIONS) {
          list.push(transaction)
          needsSort = true
        } else {
          this.markStoredOnly(safeTokenId, transaction)
        }
      } else if (uncompared?.has(txid) === true) {
        // The core's own copy of this same report must not replace it:
        if (undetailed?.delete(txid) === true) continue
        if (
          !hasTransactionChanged(transaction, list[index]) &&
          !hasDetailChanged(transaction, list[index])
        ) {
          if (transaction.date !== list[index].date) needsSort = true
          list[index] = transaction
        }
      }
    }

    // This is what builds `txIdList` and `txIdMap`:
    if (needsSort) this.sortTransactions(safeTokenId)
  }

  /** The engine's own counters and per-chain cursors, from their row. */
  protected async loadWalletLocalData(): Promise<void> {
    const [result] = await this.db.getRows([
      { table: 'meta', keys: [WALLET_META_KEY] }
    ])
    const row = result.rows[0] as WalletMetaRow | undefined
    this.walletLocalData = asWalletLocalData(row?.wallet ?? {})
    this.walletLocalData.publicKey = this.walletInfo.keys.publicKey
    if (row != null) return

    try {
      await this.saveWalletRow(this.snapshotWalletLocalData())
    } catch (error: unknown) {
      this.log.error(
        'Could not save the first state. Engine not started:',
        error
      )
      throw error
    }
  }

  /** The state as it is now, which later changes leave alone. */
  private snapshotWalletLocalData(): unknown {
    this.walletLocalData.otherData = this.otherData
    return asJSON(asUnknown)(JSON.stringify(this.walletLocalData))
  }

  /** Writes a state to its row. */
  private async saveWalletRow(wallet: unknown): Promise<void> {
    const row: WalletMetaRow = { id: WALLET_META_KEY, wallet }
    await this.db.putRows([{ table: 'meta', rows: [row] }])
  }

  /**
   * Changes a transaction from the old files before the import stores it,
   * for an engine whose files hold something that must not reach the rows.
   */
  protected prepareImportedTransaction(
    transaction: EdgeTransaction
  ): EdgeTransaction {
    return transaction
  }

  /**
   * The part of an old file's `otherData` that holds no sync progress, for an
   * engine that needs it even when an entry was lost and the rest of the
   * state starts over.
   */
  protected keepImportedOtherData(otherData: unknown): JsonObject | undefined {
    return undefined
  }

  // Called by engine startup code
  async loadEngine(): Promise<void> {
    const { walletInfo } = this

    if (this.walletInfo.keys.publicKey == null) {
      this.walletInfo.keys.publicKey = walletInfo.keys.publicKey
    }

    // First, and outside the checkpoint gate below: the state and the
    // transactions have to be rows before anything reads them, and a wallet
    // the core hands a checkpoint never loads its transactions here at all.
    await importFromDisklet({
      txDatabase: this.db,
      legacyDisklet: this.legacyDisklet,
      log: this.log,
      pluginId: this.currencyInfo.pluginId,
      tokenKeyFor: code => this.tokenKeyFor(code),
      isTokenId: key => this.allTokensMap[key] != null,
      prepareTransaction: transaction =>
        this.prepareImportedTransaction(transaction),
      keepOtherData: otherData => this.keepImportedOtherData(otherData),
      deleteAfterImport: this.deleteAfterImport
    })

    await this.loadWalletLocalData()
    this.setOtherData(this.walletLocalData.otherData ?? {})
    this.walletLocalDataDirty = !matchJson(
      this.otherData,
      this.walletLocalData.otherData
    )

    this.doInitialBalanceCallback()
    this.doInitialUnactivatedTokenIdsCallback()

    // If we have no checkpoint, load all transactions into memory.
    // This will set up `highestSeenCheckpoint`, which gets copied to
    // `seenTxCheckpoint` when the sync completes.
    if (this.seenTxCheckpoint == null) {
      await this.loadTransactions()
      // We still need an initial checkpoint,
      // even if we don't have any txs:
      if (this.highestSeenCheckpoint == null) {
        this.highestSeenCheckpoint = '0'
      }
    } else {
      await this.loadUnsettledTransactions()
    }
  }

  protected findTransaction(tokenId: EdgeTokenId, txid: string): number {
    const safeTokenId = tokenId ?? ''
    if (this.txIdMap[safeTokenId] != null) {
      const index = this.txIdMap[safeTokenId][txid]
      if (typeof index === 'number') {
        return index
      }
    }
    return -1
  }

  /**
   * True when this wallet has a copy of a transaction that is in a block, or
   * stored at a height below 0 as dropped or failed. One that is dropped for
   * its age or for a replacement keeps height 0, so it does not count. Of the
   * copies that only the database holds, it knows those in a block. The
   * history has to be loaded.
   */
  // Called by EthereumNetwork
  hasSettledCopy(tokenId: EdgeTokenId, txid: string): boolean {
    const safeTokenId = tokenId ?? ''
    const key = normalizeAddress(txid)
    const index = this.findTransaction(tokenId, key)
    return index === -1
      ? this.storedOnly.get(safeTokenId)?.has(key) === true
      : this.transactionList[safeTokenId][index].blockHeight !== 0
  }

  protected sortTxByDate(a: EdgeTransaction, b: EdgeTransaction): number {
    return b.date - a.date
  }

  /**
   * Adds a transaction to `transactionList`, or updates it there.
   *
   * A copy that only the database holds is left alone, unless the report is
   * known to be whole. Many are not: one can have a single transfer of a
   * transaction, only its fee, or a date that stands in for a missing one,
   * and there is no stored copy at hand to complete it from. A copy without
   * any detail of this engine's has none to lose, so it takes any report that
   * is not of an earlier block.
   */
  // Called by EthereumNetwork
  addTransaction(
    tokenId: EdgeTokenId,
    edgeTransaction: EdgeTransaction,
    lastSeenTime?: number,
    isWhole: boolean = false
  ): void {
    // set otherParams if not already set
    if (edgeTransaction.otherParams == null) {
      edgeTransaction.otherParams = {}
    }

    if (edgeTransaction.blockHeight < 1) {
      edgeTransaction.otherParams.lastSeenTime =
        lastSeenTime ?? Math.round(Date.now() / 1000)
    }
    this.updateConfirmations(edgeTransaction)
    const txid = normalizeAddress(edgeTransaction.txid)
    const idx = this.findTransaction(tokenId, txid)

    const safeTokenId = tokenId ?? ''
    const undetailed = this.undetailedTxids.get(safeTokenId)
    // if transaction doesn't exist in memory
    if (idx === -1) {
      const storedOnly = this.storedOnly.get(safeTokenId)
      const stored = storedOnly?.get(txid)
      if (
        stored != null &&
        !(isWhole
          ? this.isNews(safeTokenId, stored, edgeTransaction)
          : this.addsDetail(safeTokenId, stored, edgeTransaction))
      ) {
        return
      }
      storedOnly?.delete(txid)
      undetailed?.delete(txid)
      // if currency's transactionList is uninitialized then initialize
      if (typeof this.transactionList[safeTokenId] === 'undefined') {
        this.transactionList[safeTokenId] = []
      }
      // add transaction to list of tx's, and array of changed transactions
      this.transactionList[safeTokenId].push(edgeTransaction)
      this.dirtyTxids.add(txid)
      this.placeLastTransaction(safeTokenId)
      this.walletLocalData.numTransactions[safeTokenId] =
        this.transactionList[safeTokenId].length
      this.walletLocalDataDirty = true

      if (!this.transactionsLoaded) {
        const uncompared = this.uncomparedTxids.get(safeTokenId) ?? new Set()
        uncompared.add(txid)
        this.uncomparedTxids.set(safeTokenId, uncompared)
      }
      const isNew = stored == null && this.isTransactionNew(edgeTransaction)
      this.transactionEvents.push({ isNew, transaction: edgeTransaction })
      this.highestSeenCheckpoint = this.selectSeenTxCheckpoint(
        this.getTxCheckpoint(edgeTransaction),
        this.highestSeenCheckpoint
      )
      // Before the history is loaded, this may only be new to memory:
      if (this.transactionsLoaded) {
        this.log(
          `addTransaction ${stored == null ? 'new' : 'stored'} tx: ${
            edgeTransaction.txid
          }`
        )
      }
    } else {
      // Already have this tx in memory. See if anything changed
      const transactionsArray = this.transactionList[safeTokenId]
      const edgeTx = transactionsArray[idx]

      if (this.isNews(safeTokenId, edgeTx, edgeTransaction)) {
        undetailed?.delete(txid)
        this.log(
          `addTransaction: update ${edgeTransaction.txid} height:${edgeTransaction.blockHeight}`
        )
        this.walletLocalDataDirty = true
        this.updateTransaction(safeTokenId, edgeTransaction, idx)
        // A list past its limit is put in order when it is trimmed:
        if (
          edgeTx.date !== edgeTransaction.date &&
          transactionsArray.length <= MAX_TRANSACTIONS
        ) {
          this.sortTransactions(safeTokenId)
        }
      }
    }
  }

  /**
   * Puts the transaction at the end of a list in its place.
   *
   * Sorting and indexing the list for each transaction would make a long
   * first sync quadratic. So a list past its limit only grows at the end,
   * where every index stays right, until the next trim puts it in order.
   */
  private placeLastTransaction(safeTokenId: string): void {
    const list = this.transactionList[safeTokenId]
    const last = list.length - 1
    if (list.length > (this.trimLimits.get(safeTokenId) ?? MAX_TRANSACTIONS)) {
      this.trimTransactions(safeTokenId)
    } else if (
      list.length > MAX_TRANSACTIONS ||
      last === 0 ||
      this.sortTxByDate(list[last - 1], list[last]) <= 0
    ) {
      const txid = normalizeAddress(list[last].txid)
      this.txIdMap[safeTokenId] ??= {}
      this.txIdMap[safeTokenId][txid] = last
      this.txIdList[safeTokenId] ??= []
      this.txIdList[safeTokenId].push(txid)
    } else {
      this.sortTransactions(safeTokenId)
    }
  }

  /**
   * Sorts a list, and makes room in a full one by dropping its oldest
   * transactions, which stay in the database. One that is not saved, or has
   * no block, is kept, so the list can pass its limit for a while.
   */
  private trimTransactions(safeTokenId: string): void {
    const list = this.transactionList[safeTokenId]
    let excess = list.length - MAX_TRANSACTIONS

    list.sort(this.sortTxByDate)
    const kept: EdgeTransaction[] = []
    for (let i = list.length - 1; i >= 0; --i) {
      const { blockHeight, txid } = list[i]
      const key = normalizeAddress(txid)
      if (
        excess <= 0 ||
        blockHeight <= 0 ||
        this.dirtyTxids.has(key) ||
        this.savingTxids.has(key) ||
        this.refusedTxids.has(txid)
      ) {
        kept.push(list[i])
        continue
      }
      this.markStoredOnly(safeTokenId, list[i])
      --excess
    }
    // In place, for a caller that holds the list:
    list.length = 0
    for (const tx of kept.reverse()) list.push(tx)
    this.walletLocalData.numTransactions[safeTokenId] = kept.length
    // Never the length it has now, or each further transaction would trim:
    this.trimLimits.set(
      safeTokenId,
      kept.length + (excess > 0 ? MAX_TRANSACTIONS : SAVE_BATCH_SIZE)
    )
    this.sortTransactions(safeTokenId)
  }

  protected sortTransactions(tokenId: EdgeTokenId): void {
    const safeTokenId = tokenId ?? ''
    // Sort
    this.transactionList[safeTokenId].sort(this.sortTxByDate)
    // Add to txidMap
    const txIdList: string[] = []
    let i = 0
    this.txIdMap[safeTokenId] = {}
    for (const tx of this.transactionList[safeTokenId]) {
      this.txIdMap[safeTokenId][normalizeAddress(tx.txid)] = i
      txIdList.push(normalizeAddress(tx.txid))
      i++
    }
    this.txIdList[safeTokenId] = txIdList
  }

  protected getUnconfirmedTxs(): EdgeTransaction[] {
    const transactions: EdgeTransaction[] = []
    for (const tokenId of Object.keys(this.transactionList)) {
      for (const tx of this.transactionList[tokenId]) {
        if (tx.blockHeight === 0) {
          transactions.push(tx)
        }
      }
    }
    return transactions
  }

  // null tokenId to be stored as empty string to maintain JSON compatibility
  getBalance(opts: EdgeTokenIdOptions): string {
    return this.walletLocalData.totalBalances[opts.tokenId ?? ''] ?? '0'
  }

  updateBalance(tokenId: EdgeTokenId, balance: string): void {
    const currentBalance = this.getBalance({ tokenId })

    if (!eq(balance, currentBalance)) {
      this.walletLocalData.totalBalances[tokenId ?? ''] = balance
      this.walletLocalDataDirty = true
      this.warn(`${tokenId}: token Address balance: ${balance}`)
      this.currencyEngineCallbacks.onTokenBalanceChanged(tokenId, balance)
    }
    this.syncTracker.balanceComplete?.(tokenId)
  }

  updateConfirmations(tx: EdgeTransaction): boolean {
    // No update needed for these status
    switch (tx.confirmations) {
      case 'confirmed':
      case 'dropped':
      case 'failed': {
        return false
      }
      // don't use syncing status
      case undefined:
      case 'syncing': {
        tx.confirmations = 'unconfirmed'
        return this.updateConfirmations(tx)
      }
    }

    // Fix negative block heights
    tx.blockHeight = Math.max(0, tx.blockHeight)

    if (
      typeof tx.confirmations === 'number' ||
      (tx.confirmations === 'unconfirmed' && tx.blockHeight > 0)
    ) {
      const numConfirmations = Math.max(
        1,
        this.walletLocalData.blockHeight - tx.blockHeight + 1
      )
      const requiredConfirmations = this.currencyInfo.requiredConfirmations ?? 1

      // confirmations exceed required, mark as confirmed
      if (numConfirmations >= requiredConfirmations) {
        tx.confirmations = 'confirmed'
        return true
      } else if (numConfirmations !== tx.confirmations) {
        // less than required confirmations, update the confirmation count
        tx.confirmations = numConfirmations
        return true
      }
      return false
    }

    // See if the transaction should be dropped
    if (tx.confirmations === 'unconfirmed' && tx.blockHeight === 0) {
      const otherParams = asMaybeOtherParamsLastSeenTime(tx.otherParams)
      if (otherParams != null) {
        const lastSeen = otherParams.lastSeenTime
        if (Date.now() / 1000 - lastSeen > DROPPED_TX_TIME_GAP) {
          tx.confirmations = 'dropped'
          tx.nativeAmount = '0'
          return true
        }
      }
    }

    return false
  }

  updateBlockHeight(blockHeight: number): void {
    if (this.walletLocalData.blockHeight === blockHeight) return

    this.walletLocalData.blockHeight = blockHeight
    this.walletLocalDataDirty = true
    this.currencyEngineCallbacks.onBlockHeightChanged(blockHeight)

    const activeTokenIds = [null, ...this.enabledTokenIds]

    for (const tokenId of activeTokenIds) {
      const txList = this.transactionList[tokenId ?? ''] ?? []
      for (let i = 0; i < txList.length; i++) {
        const tx = txList[i]
        const { confirmations } = tx
        const didUpdate = this.updateConfirmations(tx)
        if (!didUpdate) continue
        if (
          typeof confirmations === 'number' &&
          typeof tx.confirmations === 'number'
        ) {
          // Only the count moved. It follows from the block height, so a save
          // at each block would store nothing that is needed:
          this.transactionEvents.push({ isNew: false, transaction: tx })
        } else {
          this.updateTransaction(tokenId, tx, i)
        }
      }
    }
    this.sendTransactionEvents()
  }

  protected updateTransaction(
    tokenId: EdgeTokenId,
    edgeTransaction: EdgeTransaction,
    idx: number
  ): void {
    const safeTokenId = tokenId ?? ''
    // Update the transaction
    this.transactionList[safeTokenId][idx] = edgeTransaction
    this.dirtyTxids.add(normalizeAddress(edgeTransaction.txid))
    this.transactionEvents.push({ isNew: false, transaction: edgeTransaction })
    this.log(`updateTransaction: ${edgeTransaction.txid}`)
  }

  /**
   * Writes the transactions that changed since the last pass.
   *
   * Throws when the database is failing, which leaves them all dirty for the
   * next pass. One it refuses on its own is set aside instead, so it cannot
   * hold up the rest: it is tried again when it next changes.
   */
  protected async saveTransactionsToDatabase(
    txDatabase: EdgeTxDatabase
  ): Promise<void> {
    const txids = [...this.dirtyTxids]
    this.savingTxids = new Set(txids)
    this.dirtyTxids.clear()

    try {
      // Chunked, because a first sync is the whole wallet, and a batch is one
      // SQL transaction carried across the bridge whole.
      for (let i = 0; i < txids.length; i += SAVE_BATCH_SIZE) {
        await this.saveTransactionBatch(
          txDatabase,
          txids.slice(i, i + SAVE_BATCH_SIZE)
        )
      }
    } catch (error: unknown) {
      for (const txid of txids) this.dirtyTxids.add(txid)
      throw error
    } finally {
      this.savingTxids.clear()
    }

    // What only waited for this save can leave memory now:
    for (const safeTokenId of Object.keys(this.transactionList)) {
      if (this.transactionList[safeTokenId].length > MAX_TRANSACTIONS) {
        this.trimTransactions(safeTokenId)
      }
    }
  }

  private async saveTransactionBatch(
    txDatabase: EdgeTxDatabase,
    txids: string[]
  ): Promise<void> {
    const { pluginId } = this.currencyInfo
    const items: SplitTransaction[] = []

    for (const txid of txids) {
      // Every asset of this transaction in memory:
      const assets: Array<[string, EdgeTransaction]> = []
      for (const safeTokenId of Object.keys(this.transactionList)) {
        const idx = this.txIdMap[safeTokenId]?.[txid]
        if (idx == null) continue
        assets.push([safeTokenId, this.transactionList[safeTokenId][idx]])
      }
      if (assets.length === 0) continue

      try {
        items.push(splitTransaction(assets, pluginId))
      } catch (error: unknown) {
        this.logRefused({ txid: assets[0][1].txid, error })
      }
    }

    const { log } = this
    const refused = await writeTransactions(
      txDatabase,
      log,
      items,
      async batch => {
        // The row is replaced whole, so keep what is stored and not in memory:
        // assets left out by the limit on their list, and fields the latest
        // report of an asset does not have.
        const stored = await readTxDetails(
          txDatabase,
          log,
          batch.map(item => item.detail.txid)
        )
        const rows = batch.map(({ detail }, row) =>
          mergeTxDetail(stored[row], detail)
        )
        await txDatabase.batchWrite({
          saveTxs: batch.flatMap(item => item.txs),
          putRows: [{ table: 'txDetail', rows }]
        })
      }
    )
    for (const item of refused) this.logRefused(item)
  }

  private logRefused({ txid, error }: RefusedTransaction): void {
    if (this.refusedTxids.has(txid)) return
    this.refusedTxids.add(txid)
    this.log.error(`The database refused transaction ${txid}:`, error)
  }

  /**
   * Saves what changed: the transactions, then the state.
   */
  protected async saveWalletLoop(): Promise<void> {
    await this.runStoreTask(async () => await this.saveStore())
  }

  private async saveStore(): Promise<void> {
    let wallet: unknown
    try {
      // Checked right before the snapshot, so nothing is saved uncompared:
      while (!this.transactionsLoaded && this.uncomparedTxids.size > 0) {
        await this.compareWithStored()
      }

      // The state holds the query cursors, which must never pass a
      // transaction that is not stored. So take both in the same step, and
      // write the state only after the transactions:
      if (this.walletLocalDataDirty) {
        wallet = this.snapshotWalletLocalData()
        this.walletLocalDataDirty = false
      }
      await this.saveTransactionsToDatabase(this.db)
      if (wallet != null) await this.saveWalletRow(wallet)
      if (this.failedSaves > 0) {
        this.log(`Saved the wallet after ${this.failedSaves} failed saves`)
      }
      this.lastSaveError = undefined
      this.failedSaves = 0
    } catch (error: unknown) {
      if (wallet != null) this.walletLocalDataDirty = true
      ++this.failedSaves
      const cause = String(error)
      if (cause === this.lastSaveError) return
      this.lastSaveError = cause
      this.log.error('Could not save the wallet, will retry:', error)
    }
  }

  protected doInitialBalanceCallback(): void {
    for (const tokenId of [null, ...this.enabledTokenIds]) {
      try {
        this.currencyEngineCallbacks.onTokenBalanceChanged(
          tokenId,
          this.getBalance({ tokenId })
        )
      } catch (e: any) {
        this.error(`doInitialBalanceCallback Error for tokenId ${tokenId}`, e)
      }
    }
  }

  protected doInitialUnactivatedTokenIdsCallback(): void {
    try {
      if (
        this.walletLocalData.unactivatedTokenIds != null &&
        this.walletLocalData.unactivatedTokenIds.length > 0
      ) {
        this.currencyEngineCallbacks.onUnactivatedTokenIdsChanged(
          this.walletLocalData.unactivatedTokenIds
        )
      }
    } catch (e: any) {
      this.error(`doInitialUnactivatedTokenIdsCallback Error`, e)
    }
  }

  /**
   * Schedule a periodic task.
   * Names are unique. If we already have a task with the same name,
   * scheduling another one won't do anything.
   * If the callback is missing, it will default to calling `this[name]`.
   */
  protected addToLoop(
    name: string,
    msGap: number,
    callback?: () => Promise<void> | undefined
  ): void {
    if (this.tasks.get(name) != null) return
    this.setTask(name, msGap, callback)
  }

  /**
   * Schedules a periodic task that only reads the state of the network or the
   * account, such as a balance, a block height or a fee. A resync goes on past
   * one that hangs, so it must write no transactions, and nothing that says how
   * far the history has been read.
   */
  protected addStatusToLoop(name: string, msGap: number): void {
    if (this.tasks.get(name) != null) return
    this.statusTasks.set(name, msGap)
    this.setTask(name, msGap)
  }

  private setTask(
    name: string,
    msGap: number,
    callback: () => Promise<void> | undefined = async () => {
      // @ts-expect-error
      await this[name]()
    }
  ): void {
    const onError = (error: unknown): void => {
      this.log(name + ': ' + String(error))
    }
    const makeTask = (): PeriodicTask =>
      makePeriodicTask(callback, msGap, { onError })
    const task = makeTask()
    this.taskMakers.set(name, makeTask)
    this.tasks.set(name, task)
    if (this.engineOn) task.start()
  }

  protected removeFromLoop(name: string): void {
    this.tasks.get(name)?.stop()
    this.tasks.delete(name)
    this.taskMakers.delete(name)
    this.statusTasks.delete(name)
  }

  /** Leaves a run that hangs behind, so the task can start again without it. */
  private replaceTask(name: string): void {
    const makeTask = this.taskMakers.get(name)
    if (makeTask == null) return
    this.tasks.get(name)?.stop()
    this.tasks.set(name, makeTask())
  }

  // Called by EthereumNetwork
  getTokenInfo(tokenId: EdgeTokenId): EdgeToken | undefined {
    if (tokenId == null) return undefined
    return this.allTokensMap[tokenId]
  }

  /**
   * Gets a checkpoint from a transaction based on if the checkpoint is
   * block-height.
   *
   * Other currencies can override this method to implement their own logic for
   * picking a checkpoint based on what is stored in the checkpoint.
   */
  getTxCheckpoint(edgeTransaction: EdgeTransaction): string {
    return edgeTransaction.blockHeight.toString()
  }

  /**
   * Picks a checkpoint based on if the checkpoint is a block-height. It always
   * chooses the largest block-height.
   *
   * Other currencies can override this method to implement their own logic for
   * picking a checkpoint based on what is stored in the checkpoint.
   */
  selectSeenTxCheckpoint(
    checkpointA?: string,
    checkpointB?: string
  ): string | undefined {
    // If either is null, return the other one:
    if (checkpointA == null) return checkpointB
    if (checkpointB == null) return checkpointA

    // Pick the bigger one:
    return parseInt(checkpointA) > parseInt(checkpointB)
      ? checkpointA
      : checkpointB
  }

  sendTransactionEvents(): void {
    if (this.transactionEvents.length > 0) {
      this.currencyEngineCallbacks.onTransactions(this.transactionEvents)
      this.transactionEvents = []

      // Once we send transactions to the core, the user might see some
      // notifications. We *never* want to show these notifications again,
      // so update the core's last-seen checkpoint, ignoring sync status:
      this.updateSeenTxCheckpoint()
    }
  }

  // Called by EthereumNetwork
  sendSyncStatus(syncStatus: EdgeSyncStatus): void {
    if (this.syncComplete) {
      return
    }

    if (syncStatus.totalRatio === 1) {
      this.syncComplete = true
    }
    this.log(`${this.walletId} syncRatio of: ${syncStatus.totalRatio}`)

    // note that sometimes callback does not get triggered on Android debug
    if (this.currencyEngineCallbacks.onSyncStatusChanged != null) {
      this.currencyEngineCallbacks.onSyncStatusChanged(syncStatus)
    } else {
      this.currencyEngineCallbacks.onAddressesChecked(syncStatus.totalRatio)
    }

    // Only call the callback if the wallet is fully synced.
    // This ensure that all initial syncs, without a defined seenTxCheckpoint,
    // will not incorrectly update the seenTxCheckpoint in the middle of an
    // initial sync.
    if (this.syncComplete) this.updateSeenTxCheckpoint()
  }

  /**
   * Sync the wallet to 100% no matter what.
   */
  setOneHundoSyncRatio(): void {
    // We need to make sure the wallet state is updated so it never gets a
    // sync ratio of less than 1 from sendSyncStatus. This
    // is coupled logic that you need to know about. Setting this.syncComplete
    // is all that's needed to short circuit the logic in sendSyncStatus.
    // Go read sendSyncStatus to understand.
    this.syncComplete = true

    // Need to sent the sync ratio up the core and to the client (GUI):
    if (this.currencyEngineCallbacks.onSyncStatusChanged != null) {
      this.currencyEngineCallbacks.onSyncStatusChanged({ totalRatio: 1 })
    } else {
      this.currencyEngineCallbacks.onAddressesChecked(1)
    }
  }

  updateSeenTxCheckpoint(): void {
    const bestCheckpoint = this.selectSeenTxCheckpoint(
      this.highestSeenCheckpoint,
      this.seenTxCheckpoint
    )
    if (bestCheckpoint == null) return
    if (bestCheckpoint === this.seenTxCheckpoint) return

    this.seenTxCheckpoint = bestCheckpoint
    this.currencyEngineCallbacks.onSeenTxCheckpoint(this.seenTxCheckpoint)
  }

  /**
   * Forgets everything stored. An engine with storage of its own clears it in
   * `clearMore`, which runs before any history is deleted.
   */
  protected async clearBlockchainCache(
    clearMore: () => Promise<void> = async () => {}
  ): Promise<void> {
    // Queued, so a save already running cannot write back what this clears:
    await this.runStoreTask(async () => {
      try {
        await this.clearStore(clearMore)
      } catch (error: unknown) {
        // The history is still stored, and no longer in memory:
        this.transactionsLoaded = false
        throw error
      }
    })
  }

  private async clearStore(clearMore: () => Promise<void>): Promise<void> {
    const { db } = this

    // A load still running would put the old history back into memory. Its
    // caller gets the error if it fails:
    while (this.transactionsLoading != null) {
      await this.transactionsLoading.catch(() => {})
    }

    this.walletLocalData = asWalletLocalData({
      publicKey: this.walletLocalData.publicKey
    })
    // Stays set, so what a subclass resets after this is saved too:
    this.walletLocalDataDirty = true
    this.syncComplete = false
    this.syncTracker.resetSync()
    this.transactionList = {}
    this.txIdList = {}
    this.txIdMap = {}
    this.dirtyTxids.clear()
    this.uncomparedTxids.clear()
    this.storedOnly.clear()
    this.undetailedTxids.clear()
    this.trimLimits.clear()
    this.refusedTxids.clear()
    this.transactionEvents = []
    // Nothing is stored that memory does not hold:
    this.transactionsLoaded = true
    this.setOtherData({})

    // The reset cursors go first. A kill after this leaves old transactions
    // that the network reports again; a kill with the transactions gone and
    // the old cursors in place would lose the history for good.
    await this.saveWalletRow(this.snapshotWalletLocalData())

    // Then what can fail outside the database, while the history is whole.
    // The files the import read go too, so they cannot come back --
    // `walletLocalData.json` most of all, since its query cursors would claim
    // progress over an empty store:
    await clearMore()
    await deleteLegacyFiles(this.legacyDisklet)

    /*
     * A resync means the chain is the truth again, so the stored copy has
     * to go, or the next start would load every transaction straight back.
     *
     * The view, not the table: it is the only door onto this wallet's own
     * transactions, and the trigger behind it scopes the delete. The details
     * go last, because the core puts its own rows back when a resync fails
     * and cannot do the same for these.
     */
    await db.runSql`DELETE FROM ${db.tx_chain}`
    await db.runSql`DELETE FROM ${db.txDetail}`
  }

  // *************************************
  // Public methods
  // *************************************

  async startEngine(): Promise<void> {
    this.addToLoop('saveWalletLoop', SAVE_DATASTORE_MILLISECONDS)

    this.startRequested = true
    this.engineOn = true
    for (const [, task] of this.tasks) {
      task.start()
    }
  }

  async killEngine(): Promise<void> {
    ++this.killCount
    this.startRequested = false
    this.engineOn = false

    for (const [, task] of this.tasks) {
      task.stop()
    }
  }

  /**
   * Stops the engine, runs a task, and starts the engine again, whether or
   * not the task fails. That includes an engine that is off because its last
   * start failed. One the core stopped stays stopped, and so does one the
   * core kills in the meantime, for a pause or a logout.
   */
  protected async restartAround(
    task: () => Promise<void>,
    kill: () => Promise<void> = async () => await this.killEngine()
  ): Promise<void> {
    const { startRequested, killCount } = this
    const startAgain = async (): Promise<void> => {
      // The kill below counts for one:
      if (startRequested && this.killCount - killCount <= 1) {
        await this.startEngine()
      }
    }

    try {
      await kill()
      await task()
    } catch (error: unknown) {
      // The caller gets the first error, which a failed start must not hide:
      await startAgain().catch((startError: unknown) => {
        this.log.error('Could not start the engine again:', startError)
      })
      throw error
    }
    await startAgain()
  }

  /**
   * Waits for the passes a kill left running, which still write what they
   * find when they finish. A request that hangs holds up a resync no longer
   * than the limit, and then fails it: the pass would write its old cursor
   * into the cleared state, and the history before it would never come back.
   *
   * A late balance, height or fee leaves no such gap, so one that hangs is
   * left behind after a short wait, which keeps the answers of the others out
   * of the cleared state. The status tasks then start over: the resync clears
   * the balance, and a task that hangs would never read it again.
   */
  private async settleTasks(): Promise<void> {
    const hung = new Error('A status request is still running')
    const running = new Set(this.statusTasks.keys())
    try {
      await timeout(
        Promise.all(
          [...running].map(async name => {
            await this.tasks.get(name)?.settled()
            running.delete(name)
          })
        ),
        this.statusSettleTimeout,
        hung
      )
    } catch (error: unknown) {
      if (error !== hung) throw error
      this.log.warn(
        `Status requests are still running, so the status tasks start over: ${[
          ...running
        ].join(', ')}`
      )
      for (const name of this.statusTasks.keys()) this.replaceTask(name)
    }

    const stillRunning = new Error(
      'A sync pass is still running. Try the resync again.'
    )
    const passes = new Set(this.tasks.keys())
    const settled = Promise.all(
      [...this.tasks].map(async ([name, task]) => {
        await task.settled()
        passes.delete(name)
      })
    )
    try {
      await timeout(settled, this.settleTimeout, stillRunning)
    } catch (error: unknown) {
      if (error !== stillRunning || !this.dropsStalePasses) throw error
      this.log.warn('A sync pass is still running, so the resync goes on')
      // It would keep its task from reading the history again:
      for (const name of passes) this.replaceTask(name)
    }
  }

  async changeUserSettings(userSettings: Object): Promise<void> {
    this.currentSettings = userSettings
  }

  getBlockHeight(): number {
    return this.walletLocalData.blockHeight
  }

  private changeCustomTokensSync(customTokens: EdgeTokenMap): void {
    this.customTokens = {}
    for (const tokenId of Object.keys(customTokens)) {
      const token = customTokens[tokenId]
      try {
        validateToken(token)
      } catch (e) {
        this.log.warn(
          `Dropping custom token "${token.currencyCode}" / ${tokenId}`
        )
        continue
      }
      this.customTokens[tokenId] = token
    }

    this.allTokensMap = { ...this.customTokens, ...this.builtinTokens }
    this.allTokens = makeMetaTokens(this.allTokensMap)
  }

  async changeCustomTokens(tokens: EdgeTokenMap): Promise<void> {
    this.changeCustomTokensSync(tokens)
  }

  private changeEnabledTokenIdsSync(tokenIds: string[]): void {
    const codes = new Set<string>()
    const ids = new Set<string>()
    for (const tokenId of tokenIds) {
      const token = this.allTokensMap[tokenId]
      if (token == null) continue

      codes.add(token.currencyCode)
      ids.add(tokenId)
    }

    this.enabledTokenIds = [...ids]
  }

  async changeEnabledTokenIds(tokenIds: string[]): Promise<void> {
    this.changeEnabledTokenIdsSync(tokenIds)
  }

  getNumTransactions(options: EdgeTokenIdOptions): number {
    const safeTokenId = options.tokenId ?? ''
    if (this.walletLocalData.numTransactions[safeTokenId] == null) {
      return 0
    } else {
      return this.walletLocalData.numTransactions[safeTokenId]
    }
  }

  async getTransactions(
    options: EdgeGetTransactionsOptions
  ): Promise<EdgeTransaction[]> {
    const { startDate, endDate, tokenId } = options
    const safeTokenId = tokenId ?? ''

    await this.loadTransactions()

    if (this.transactionList[safeTokenId] == null) {
      return []
    }

    const returnArray = this.transactionList[safeTokenId].filter(tx => {
      return (
        new Date(tx.date) >= (startDate ?? new Date(0)) &&
        new Date(tx.date) <= (endDate ?? new Date())
      )
    })

    return returnArray
  }

  async getFreshAddress(_options: any): Promise<EdgeFreshAddress> {
    return { publicAddress: this.walletLocalData.publicKey }
  }

  async addGapLimitAddresses(_addresses: string[]): Promise<void> {}

  async isAddressUsed(_address: string): Promise<boolean> {
    return false
  }

  /**
   * What a data dump shows for the public key. An engine can mask it.
   */
  protected getDumpPublicKey(): string {
    return this.walletLocalData.publicKey
  }

  async dumpData(): Promise<EdgeDataDump> {
    const dataDump: EdgeDataDump = {
      walletId: this.walletId.split(' - ')[0],
      walletType: this.walletInfo.type,
      data: {
        pluginType: { pluginId: this.currencyInfo.pluginId },
        walletLocalData: {
          ...this.walletLocalData,
          publicKey: this.getDumpPublicKey()
        }
      }
    }
    return dataDump
  }

  makeSpendCheck(edgeSpendInfo: EdgeSpendInfo): {
    edgeSpendInfo: EdgeSpendInfo
    nativeBalance: string
    currencyCode: string
    denom: EdgeDenomination
    skipChecks: boolean
  } {
    const { skipChecks = false, tokenId } = edgeSpendInfo
    validateMemos(edgeSpendInfo, this.currencyInfo)

    for (const st of edgeSpendInfo.spendTargets) {
      if (!skipChecks && st.publicAddress === this.walletLocalData.publicKey) {
        throw new SpendToSelfError()
      }
    }

    if (tokenId != null && !this.enabledTokenIds.includes(tokenId)) {
      throw new Error('Error: Token not enabled')
    }

    const currencyCode = this.getCurrencyCode(tokenId)
    if (currencyCode == null) throw new Error('Unknown tokenId')

    const nativeBalance = this.getBalance({ tokenId })

    // Bucket all spendTarget nativeAmounts by currencyCode
    const spendAmountMap = new Map<EdgeTokenId, string>()
    for (const spendTarget of edgeSpendInfo.spendTargets) {
      const { nativeAmount } = spendTarget
      if (nativeAmount == null) continue
      const currentSpendAmount = spendAmountMap.get(tokenId) ?? '0'
      spendAmountMap.set(tokenId, add(currentSpendAmount, nativeAmount))
    }

    // Check each spend amount against relevant balance
    for (const [tokenId, nativeAmount] of spendAmountMap) {
      const nativeBalance = this.getBalance({ tokenId })
      if (!skipChecks && lt(nativeBalance, nativeAmount)) {
        throw new InsufficientFundsError({ tokenId })
      }
    }

    const denom = this.getDenomination(tokenId)
    if (denom == null) {
      throw new Error('InternalErrorInvalidCurrencyCode')
    }

    return { edgeSpendInfo, nativeBalance, currencyCode, denom, skipChecks }
  }

  async checkRecipientMinimumBalance(
    getBalance: (address: string) => Promise<string>,
    sendAmount: string,
    recipient: string
  ): Promise<void> {
    if (gte(sendAmount, this.minimumAddressBalance)) return

    const balance = await getBalance(recipient)
    if (lt(add(sendAmount, balance), this.minimumAddressBalance)) {
      const denom = this.getDenomination(null)

      const exchangeDenomString = div(
        this.minimumAddressBalance,
        denom.multiplier
      )
      throw new Error(
        `Recipient address not activated. A minimum ${exchangeDenomString} ${this.currencyInfo.currencyCode} transfer is required to send funds to this address`
      )
    }
  }

  // called by GUI after sliding to confirm
  async saveTx(edgeTransaction: EdgeTransaction): Promise<void> {
    // add the transaction to disk and fire off callback (alert in GUI)
    this.addTransaction(edgeTransaction.tokenId, {
      ...edgeTransaction,
      // The core has saved what the user chose, and puts it back on every
      // transaction it reads. This engine stores what the chain knows:
      assetAction: undefined,
      metadata: undefined,
      savedAction: undefined,
      swapData: undefined
    })
    this.transactionEvents.forEach(txEvent =>
      this.warn(
        `executing back in saveTx and this.transactionsChangedArray is: ${cleanTxLogs(
          txEvent.transaction
        )}`
      )
    )

    this.sendTransactionEvents()
  }

  //
  // Virtual functions to be override by extension:
  //

  /** Forgets everything stored, and reads the chain again. */
  async resyncBlockchain(): Promise<void> {
    await this.runRestartQueued(
      async () =>
        await this.restartAround(async () => {
          await this.settleTasks()
          await this.clearBlockchainCache()
        })
    )
  }

  async makeSpend(
    edgeSpendInfoIn: EdgeSpendInfo,
    opts?: EdgeEnginePrivateKeyOptions
  ): Promise<EdgeTransaction> {
    throw new Error('not implemented')
  }

  async signTx(
    edgeTransaction: EdgeTransaction,
    privateKeys: JsonObject
  ): Promise<EdgeTransaction> {
    throw new Error('not implemented')
  }

  async broadcastTx(
    edgeTransaction: EdgeTransaction,
    opts?: EdgeEnginePrivateKeyOptions
  ): Promise<EdgeTransaction> {
    throw new Error('not implemented')
  }
}

/**
 * True when a report says something about a transaction that the copy already
 * held does not.
 */
function hasTransactionChanged(
  known: ReportedParts,
  reported: EdgeTransaction
): boolean {
  const { otherParams: knownParams = {} } = known
  const { otherParams: reportedParams = {} } = reported
  return (
    known.blockHeight < reported.blockHeight ||
    (known.blockHeight === 0 && reported.blockHeight < 0) ||
    (known.blockHeight === reported.blockHeight &&
      (known.networkFee !== reported.networkFee ||
        known.nativeAmount !== reported.nativeAmount ||
        knownParams.lastSeenTime !== reportedParams.lastSeenTime ||
        known.date !== reported.date))
  )
}

/**
 * True when a report has detail that differs from the stored copy's, unless
 * the stored copy is in a later block. Detail the report leaves out is no
 * difference, since a save keeps the stored value.
 */
function hasDetailChanged(
  known: EdgeTransaction,
  reported: EdgeTransaction
): boolean {
  if (known.blockHeight !== reported.blockHeight) return false
  const { otherParams: knownParams = {} } = known
  const {
    confirmations,
    isSend,
    memos = known.memos,
    otherParams = {},
    ourReceiveAddresses = known.ourReceiveAddresses,
    signedTx = known.signedTx
  } = assetDetail(reported)
  return (
    isSend !== known.isSend ||
    signedTx !== known.signedTx ||
    // These two are verdicts. The other states follow from the block height:
    ((confirmations === 'dropped' || confirmations === 'failed') &&
      confirmations !== known.confirmations) ||
    !matchJson(memos, known.memos) ||
    !matchJson(ourReceiveAddresses, known.ourReceiveAddresses) ||
    Object.keys(otherParams).some(
      key =>
        otherParams[key] !== undefined &&
        !matchJson(otherParams[key], knownParams[key])
    )
  )
}
