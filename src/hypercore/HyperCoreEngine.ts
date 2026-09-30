import { abs, add, ceil, div, floor, gt, gte, lt, mul, sub } from 'biggystring'
import { asMaybe, asObject, asOptional, asString, Cleaner } from 'cleaners'
import {
  EdgeAddress,
  EdgeCurrencyEngine,
  EdgeCurrencyEngineOptions,
  EdgeSignMessageOptions,
  EdgeSpendInfo,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTxAmount,
  EdgeWalletInfo,
  InsufficientFundsError,
  JsonObject,
  NoAmountSpecifiedError,
  SpendToSelfError
} from 'edge-core-js/types'
import { signTypedData_v4 } from 'eth-sig-util'
import { ethers } from 'ethers'

import { CurrencyEngine } from '../common/CurrencyEngine'
import { PluginEnvironment } from '../common/innerPlugin'
import { getRandomDelayMs } from '../common/network'
import { makeTokenSyncTracker, TokenSyncTracker } from '../common/SyncTracker'
import { asSafeCommonWalletInfo, SafeCommonWalletInfo } from '../common/types'
import { cleanTxLogs, getOtherParams, makeMutex, snooze } from '../common/utils'
import { HyperCoreTools } from './HyperCoreTools'
import {
  asAccountActivationGasDelta,
  asAllMids,
  asExchangeResponse,
  asHistoryPage,
  asHistoryRowLabel,
  asHyperCorePrivateKeys,
  asHyperCoreSignedTx,
  asHyperCoreSignMessageParams,
  asHyperCoreSpendOtherParams,
  asHyperCoreUnsignedTx,
  asHyperCoreWalletOtherData,
  asLedgerDelta,
  asLedgerUpdate,
  asNonceMappingTypedData,
  asPreTransferCheck,
  asSendAssetTypedData,
  asSpotClearinghouseState,
  asTypedDataTypes,
  asUserFill,
  HyperCoreLedgerUpdate,
  HyperCoreNetworkInfo,
  HyperCoreSendAssetAction,
  HyperCoreSignedTx,
  HyperCoreSpotMeta,
  HyperCoreSpotSendAction,
  HyperCoreTokenLocation,
  HyperCoreUserFill,
  HyperCoreWalletOtherData,
  TypedDataTypes
} from './hypercoreTypes'

const POLL_MILLISECONDS = getRandomDelayMs(20000)

/** Ledger and fill queries never return more entries than this per call. */
const HISTORY_PAGE_SIZE = 2000

/** The HyperCore account that moves HYPE to HyperEVM. */
const HYPE_BRIDGE_ADDRESS = '0x2222222222222222222222222222222222222222'

/** The pair that prices HYPE in USDC. */
const HYPE_USDC_PAIR = '@107'

/** Gas HyperCore charges for moving a token to HyperEVM. */
const BRIDGE_GAS_LIMIT = '200000'

/** Room for the gas price to rise between the estimate and the transfer. */
const BRIDGE_GAS_PRICE_HEADROOM = '2'

/** Long enough for a max amount and the spend built from it to agree. */
const BRIDGE_PRICE_TTL_MS = 60000

/** Wei in one native unit of HYPE, which has 8 decimals on HyperCore. */
const WEI_PER_HYPE_UNIT = '10000000000'

/** How long `broadcastTx` looks for its ledger entry to learn the hash. */
const HASH_LOOKUP_ATTEMPTS = 5
const HASH_LOOKUP_DELAY_MS = 1000

/**
 * HyperCore accepts nonces up to a day ahead of its own clock, so the ledger
 * can date a send from a device that runs fast this long before its nonce.
 */
const MAX_NONCE_LEAD_MS = 24 * 60 * 60 * 1000

/** A problem whose text always changes must not log forever. */
const MAX_LOGGED_CAUSES = 10

const HOUR_MS = 60 * 60 * 1000

/** How many skipped history rows one log line names. */
const MAX_LOGGED_ROWS = 20

/**
 * HyperCore refuses nonces more than two days old. An hour on top leaves room
 * for a device clock that runs fast.
 */
const NONCE_LIFETIME_MS = (2 * 24 + 1) * 60 * 60 * 1000

/** Ledger updates that never touch the spot balance. */
const NON_SPOT_DELTAS = new Set([
  'deposit',
  'internalTransfer',
  'liquidation',
  'subAccountTransfer',
  'vaultCreate',
  'vaultDeposit',
  'vaultDistribution',
  'vaultLeaderCommission',
  'vaultWithdraw',
  'withdraw'
])

/**
 * Txid for a send whose ledger hash was not found in time. Swap plugins that
 * relay a transfer themselves save it under this txid too, so history can
 * replace it once the ledger entry appears.
 */
const placeholderTxid = (nonce: number | string): string =>
  `hypercore-nonce-${nonce}`
const PLACEHOLDER_TXID = /^hypercore-nonce-(\d+)$/

const SPOT_SEND_TYPES = {
  EIP712Domain: [
    { name: 'name', type: 'string' },
    { name: 'version', type: 'string' },
    { name: 'chainId', type: 'uint256' },
    { name: 'verifyingContract', type: 'address' }
  ],
  'HyperliquidTransaction:SpotSend': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'destination', type: 'string' },
    { name: 'token', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'time', type: 'uint64' }
  ]
}

const SEND_ASSET_TYPES = {
  EIP712Domain: SPOT_SEND_TYPES.EIP712Domain,
  'HyperliquidTransaction:SendAsset': [
    { name: 'hyperliquidChain', type: 'string' },
    { name: 'destination', type: 'string' },
    { name: 'sourceDex', type: 'string' },
    { name: 'destinationDex', type: 'string' },
    { name: 'token', type: 'string' },
    { name: 'amount', type: 'string' },
    { name: 'fromSubAccount', type: 'string' },
    { name: 'nonce', type: 'uint64' }
  ]
}

/** Relay's link from a HyperCore transfer nonce to the request it pays. */
const NONCE_MAPPING_TYPES = {
  EIP712Domain: SPOT_SEND_TYPES.EIP712Domain,
  NonceMapping: [
    { name: 'chainId', type: 'string' },
    { name: 'wallet', type: 'address' },
    { name: 'depositor', type: 'address' },
    { name: 'id', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' }
  ]
}

/**
 * The typed data `signMessage` signs, by primary type, with the exact types
 * each must declare: the relay nonce mapping and asset transfer that swap
 * providers submit. The mapping must name this wallet (see
 * `checkNonceMapping`) and the transfer must pass the same checks as
 * `makeSpend` (see `checkSendAsset`). Other Hyperliquid actions (agent keys,
 * orders, withdrawals) could move funds outside `makeSpend`, so they are
 * refused.
 */
const SIGNABLE_TYPES = new Map<string, TypedDataTypes>([
  ['NonceMapping', NONCE_MAPPING_TYPES],
  ['HyperliquidTransaction:SendAsset', SEND_ASSET_TYPES]
])

/** Relay's signing domain for nonce mappings. */
const RELAY_NONCE_DOMAIN = {
  name: 'RelayNonceMapping',
  version: '2',
  chainId: 1,
  verifyingContract: '0x0000000000000000000000000000000000000000'
}

/** True when typed-data `types` declare exactly the expected structs. */
const sameTypes = (types: unknown, expected: TypedDataTypes): boolean => {
  const cleanTypes = asMaybe(asTypedDataTypes)(types)
  if (cleanTypes == null) return false
  const names = Object.keys(cleanTypes)
  return (
    names.length === Object.keys(expected).length &&
    names.every(
      name =>
        JSON.stringify(cleanTypes[name]) === JSON.stringify(expected[name])
    )
  )
}

interface SpotBalance {
  total: string
  hold: string
}

interface TokenAmount {
  tokenName: string
  amount: string
}

/** A history row we could not use, with what can identify it. */
interface SkippedRow {
  error: unknown
  hash?: string
  tid?: number
  time?: number
}

/** History rows we have not added yet. */
interface NewRows<T> {
  rows: T[]
  /** Moves the saved cursor past these rows. */
  saveCursor: () => void
}

/** What one transaction did to our spot account. */
interface HistoryEntry {
  txid: string
  date: number
  /** Balance changes in decimal units, negative for outgoing. */
  changes: TokenAmount[]
  /** Fees we paid on top of `changes`. Negative for a rebate. */
  fees: TokenAmount[]
  /** The hash to look up when the txid is a stand-in. */
  explorerPath?: string
}

/** The rules for sending one token to one destination. */
interface TransferTerms {
  /** Ways to pay the fee, in the order they are used. Empty if it is free. */
  feeOptions: EdgeTxAmount[]
  /** The amount must be a multiple of this many native units. */
  amountStep: string
}

/** Prices for moving a token to HyperEVM. */
interface BridgePrices {
  date: number
  gasPrice: string
  mids: { [pair: string]: string }
}

/** A balance change to our spot account, in the ledger's decimal units. */
interface SpotMovement {
  tokenName: string
  amount: string
  isSend: boolean
  fees: TokenAmount[]
  nonce?: number
}

export class HyperCoreEngine extends CurrencyEngine<
  HyperCoreTools,
  SafeCommonWalletInfo,
  TokenSyncTracker
> {
  networkInfo: HyperCoreNetworkInfo
  otherData!: HyperCoreWalletOtherData

  /** Lowercase, which is how the API reports addresses. */
  address: string

  /** Latest balances, including tokens the user has not enabled. */
  private readonly spotBalances = new Map<EdgeTokenId, SpotBalance>()

  /** Custom tokens resolved against the spot token list, by token id. */
  private readonly customLocations = new Map<string, HyperCoreTokenLocation>()

  private readonly queryTxMutex = makeMutex()

  /** The last nonce this wallet signed with. */
  private lastNonce = 0

  private bridgePrices?: BridgePrices

  /** Problems that have not cleared yet, by topic. */
  private readonly problems = new Map<
    string,
    { causes: Set<string>; count: number }
  >()

  /** Stand-in nonces known to be on the ledger. */
  private readonly settledNonces = new Set<string>()

  /** Tells a resync that the engine was stopped again while it ran. */
  private killCount = 0

  constructor(
    env: PluginEnvironment<HyperCoreNetworkInfo>,
    tools: HyperCoreTools,
    walletInfo: SafeCommonWalletInfo,
    opts: EdgeCurrencyEngineOptions
  ) {
    super(env, tools, walletInfo, opts, makeTokenSyncTracker)
    this.networkInfo = env.networkInfo
    this.address = walletInfo.keys.publicKey.toLowerCase()
  }

  /**
   * The transactions core saved under stand-in txids outlive a resync, so
   * history must keep using those txids when the rest is cleared.
   */
  setOtherData(raw: any): void {
    const unresolvedNonces = this.otherData?.unresolvedNonces
    this.otherData = asHyperCoreWalletOtherData(raw)
    Object.assign(this.otherData.unresolvedNonces, unresolvedNonces)
  }

  /**
   * Logs a problem that can repeat on every pass once per distinct cause.
   */
  private logProblem(
    level: 'warn' | 'error',
    topic: string,
    message: string,
    error?: unknown
  ): void {
    const { causes, count } = this.problems.get(topic) ?? {
      causes: new Set<string>(),
      count: 0
    }
    this.problems.set(topic, { causes, count: count + 1 })

    // Servers are tried in random order, so the URL does not make it new:
    const cause = `${message} ${String(error)}`.replace(/https?:\/\/\S+/g, '')
    if (causes.has(cause) || causes.size >= MAX_LOGGED_CAUSES) return
    causes.add(cause)
    const label = count > 0 ? `${message} (failure ${count + 1})` : message
    this.log[level](label, error ?? '')
  }

  /** Call this when the topic works, so the next problem is logged again. */
  private clearProblem(topic: string): void {
    const problem = this.problems.get(topic)
    if (problem == null) return
    this.problems.delete(topic)
    this.log(`Recovered: ${topic}, after ${problem.count} failures`)
  }

  /** Logs which history rows are missing from the wallet, and why. */
  private logSkippedRows(type: string, rows: SkippedRow[]): void {
    if (rows.length === 0) return
    const labels = rows.slice(0, MAX_LOGGED_ROWS).map(describeRow)
    this.logProblem(
      'warn',
      `skipped ${type}`,
      `Skipped ${rows.length} ${type} rows: ${labels.join(', ')}:`,
      rows[0].error
    )
  }

  /** Also remembers that a send may be among the skipped rows. */
  private skipLedgerRows(type: string, rows: SkippedRow[]): void {
    this.logSkippedRows(type, rows)
    // Rounded up, so a row without a time is not saved again on every poll:
    const soon = Math.ceil(Date.now() / HOUR_MS) * HOUR_MS
    const skippedAt = Math.max(0, ...rows.map(row => row.time ?? soon))
    if (skippedAt <= this.otherData.ledgerSkippedAt) return
    this.otherData.ledgerSkippedAt = skippedAt
    this.walletLocalDataDirty = true
  }

  /** Transfers have no block height, so new ones are told apart by time. */
  getTxCheckpoint(edgeTransaction: EdgeTransaction): string {
    return Math.round(edgeTransaction.date * 1000).toString()
  }

  //
  // Tokens
  //

  private getMultiplier(tokenId: EdgeTokenId): string | undefined {
    const denominations =
      tokenId == null
        ? this.currencyInfo.denominations
        : this.allTokensMap[tokenId]?.denominations
    return denominations?.[0]?.multiplier
  }

  /**
   * Locations for the native currency and every known token. Custom tokens
   * are resolved once through the spot token list, and a token the list lacks
   * is left out. `lookupError` is set when the list could not be read, which
   * leaves out tokens that may well exist.
   */
  private async getLocations(): Promise<{
    locations: Map<EdgeTokenId, HyperCoreTokenLocation>
    lookupError?: Error
  }> {
    // Started together, so all the lookups share one read of the token list:
    const results = await Promise.all(
      Object.entries(this.allTokensMap).map(async ([tokenId, token]) => {
        try {
          const location =
            this.customLocations.get(tokenId) ??
            (await this.tools.getTokenLocation(token))
          return { tokenId, location }
        } catch (error: unknown) {
          return { tokenId, error }
        }
      })
    )

    const locations = new Map<EdgeTokenId, HyperCoreTokenLocation>()
    let lookupError: Error | undefined
    locations.set(null, this.networkInfo.nativeToken)
    for (const { tokenId, location, error } of results) {
      if (error != null) {
        lookupError = error instanceof Error ? error : new Error(String(error))
      } else if (location == null) {
        this.logProblem(
          'warn',
          `token ${tokenId}`,
          `Unknown HyperCore token ${tokenId}`
        )
      } else {
        this.clearProblem(`token ${tokenId}`)
        locations.set(tokenId, location)
        if (this.builtinTokens[tokenId] == null) {
          this.customLocations.set(tokenId, location)
        }
      }
    }
    if (lookupError != null) {
      this.logProblem(
        'error',
        'token list',
        'Cannot look up custom tokens:',
        lookupError
      )
    } else {
      this.clearProblem('token list')
    }
    return { locations, lookupError }
  }

  //
  // Balances
  //

  async queryBalance(): Promise<void> {
    try {
      const { locations, lookupError } = await this.getLocations()
      let balances: Map<EdgeTokenId, SpotBalance>
      try {
        balances = await this.fetchApiBalances(locations)
        this.clearProblem('balance API')
      } catch (error: unknown) {
        this.logProblem(
          'error',
          'balance API',
          'queryBalance API error, using HyperEVM:',
          error
        )
        balances = await this.fetchEvmBalances(locations)
      }
      if (!this.engineOn) return

      const detectedTokenIds: string[] = []
      for (const tokenId of locations.keys()) {
        const balance = balances.get(tokenId) ?? { total: '0', hold: '0' }
        this.spotBalances.set(tokenId, balance)
        // Detected tokens need their balance before core enables them:
        this.updateBalance(tokenId, this.getSpendable(tokenId))

        if (
          tokenId != null &&
          !this.enabledTokenIds.includes(tokenId) &&
          gt(balance.total, '0')
        ) {
          detectedTokenIds.push(tokenId)
        }
      }

      if (detectedTokenIds.length > 0) {
        this.currencyEngineCallbacks.onNewTokens(detectedTokenIds)
      }
      // A token we failed to look up still shows its last known balance:
      this.syncTracker.setBalanceRatios(
        [null, ...this.enabledTokenIds].filter(
          tokenId => lookupError == null || locations.has(tokenId)
        ),
        1
      )
      this.clearProblem('balance')
    } catch (error: unknown) {
      this.logProblem('error', 'balance', 'queryBalance error:', error)
    }
  }

  private async fetchApiBalances(
    locations: Map<EdgeTokenId, HyperCoreTokenLocation>
  ): Promise<Map<EdgeTokenId, SpotBalance>> {
    const state = await this.tools.fetchInfo(
      { type: 'spotClearinghouseState', user: this.address },
      asSpotClearinghouseState
    )
    const out = new Map<EdgeTokenId, SpotBalance>()
    for (const [tokenId, location] of locations) {
      const multiplier = this.getMultiplier(tokenId)
      const row = state.balances.find(b => b.token === location.index)
      if (row == null || multiplier == null) continue
      out.set(tokenId, {
        total: decimalToNative(row.total, multiplier),
        hold: decimalToNative(row.hold, multiplier)
      })
    }
    return out
  }

  /** Reads the same balances through the HyperEVM balance checker. */
  private async fetchEvmBalances(
    locations: Map<EdgeTokenId, HyperCoreTokenLocation>
  ): Promise<Map<EdgeTokenId, SpotBalance>> {
    const entries = [...locations.entries()]
    const rows = await this.tools.fetchEvmBalances(
      this.address,
      entries.map(([, location]) => location.index)
    )
    const out = new Map<EdgeTokenId, SpotBalance>()
    entries.forEach(([tokenId, { weiDecimals }], i) => {
      const { total, hold } = rows[i]
      if (weiDecimals == null) {
        out.set(tokenId, { total, hold })
        return
      }
      // The contract counts in the network's decimals, not the token's own:
      const multiplier = this.getMultiplier(tokenId)
      if (multiplier == null) return
      const networkMultiplier = '1' + '0'.repeat(weiDecimals)
      const convert = (amount: string): string =>
        decimalToNative(nativeToDecimal(amount, networkMultiplier), multiplier)
      out.set(tokenId, { total: convert(total), hold: convert(hold) })
    })
    return out
  }

  /**
   * Balance not locked in open orders, which is what the wallet reports.
   * Orders placed elsewhere change it, so this needs a live read first.
   */
  private getSpendable(tokenId: EdgeTokenId): string {
    const balance = this.spotBalances.get(tokenId)
    if (balance == null) {
      throw new Error('HyperCoreEngine: the balance has not loaded yet')
    }
    const spendable = sub(balance.total, balance.hold)
    return lt(spendable, '0') ? '0' : spendable
  }

  //
  // History
  //

  async queryTransactions(): Promise<void> {
    return await this.queryTxMutex(async () => {
      // A pass queued behind the mutex can land here after `killEngine`:
      if (!this.engineOn) return
      try {
        await this.queryTransactionsInner()
        if (this.engineOn) {
          this.syncTracker.setHistoryRatios([null, ...this.enabledTokenIds], 1)
        }
        this.clearProblem('history')
      } catch (error: unknown) {
        this.logProblem('error', 'history', 'queryTransactions error:', error)
      }
      this.sendTransactionEvents()
    })
  }

  private async queryTransactionsInner(): Promise<void> {
    const { locations, lookupError } = await this.getLocations()
    // Entries for a token we failed to look up would be skipped for good:
    if (lookupError != null) throw lookupError
    this.coverTokens([...locations.keys()])
    const tokenIdsByName = new Map<string, EdgeTokenId>()
    for (const [tokenId, location] of locations) {
      tokenIdsByName.set(location.name, tokenId)
    }

    const isFirstRead = this.otherData.ledgerCursor === 0
    const ledger = await this.readNewRows(
      'ledgerCursor',
      'userNonFundingLedgerUpdates',
      asLedgerUpdate
    )
    if (ledger == null) return

    let fills: NewRows<HyperCoreUserFill> | undefined
    let pairs = new Map<string, string[]>()
    let fillError: Error | undefined
    try {
      const newFills = await this.readNewRows(
        'fillCursor',
        'userFillsByTime',
        asUserFill
      )
      if (newFills != null && newFills.rows.length > 0) {
        pairs = await this.getFillPairs(newFills.rows)
      }
      fills = newFills
    } catch (error: unknown) {
      // A long history of transfers would leave no room for newer trades, so
      // the first read needs both. Later on, transfers can go ahead:
      if (isFirstRead) throw error
      fillError = error instanceof Error ? error : new Error(String(error))
    }
    if (!this.engineOn) return

    this.addHistoryEntries(
      [
        ...this.parseLedgerUpdates(ledger.rows),
        ...this.parseFills(fills?.rows ?? [], pairs)
      ],
      tokenIdsByName
    )
    ledger.saveCursor()
    fills?.saveCursor()
    await this.failExpiredSends()
    if (fillError != null) throw fillError
  }

  /** The spot pairs, read again if a fill's pair is newer than our list. */
  private async getFillPairs(
    fills: HyperCoreUserFill[]
  ): Promise<Map<string, string[]>> {
    const pairs = getSpotPairs(await this.tools.getSpotMeta())
    return fills.some(({ coin }) => !isPerp(coin) && !pairs.has(coin))
      ? getSpotPairs(await this.tools.getSpotMeta(0))
      : pairs
  }

  /**
   * History skips entries for tokens we do not know, so a token the last pass
   * did not cover needs it read again from the start.
   */
  private coverTokens(locatedTokenIds: EdgeTokenId[]): void {
    const tokenIds = locatedTokenIds.flatMap(tokenId => tokenId ?? [])
    const covered = new Set(this.otherData.historyTokenIds)
    const hasNewToken = tokenIds.some(tokenId => !covered.has(tokenId))
    if (!hasNewToken && tokenIds.length === covered.size) return

    if (hasNewToken) {
      this.otherData.ledgerCursor = 0
      this.otherData.fillCursor = 0
      this.otherData.newestRows = {}
    }
    this.otherData.historyTokenIds = tokenIds
    this.walletLocalDataDirty = true
  }

  /**
   * Reads the rows a history query has added since its saved cursor, or returns
   * nothing if the engine stops first. The caller saves the cursor once it has
   * added the rows.
   */
  private async readNewRows<T extends { time: number }>(
    cursorName: 'ledgerCursor' | 'fillCursor',
    type: string,
    asRow: Cleaner<T>
  ): Promise<NewRows<T> | undefined> {
    const history = await this.readHistory(
      type,
      this.otherData[cursorName],
      asRow,
      () => !this.engineOn
    )
    if (history == null) return
    const { cursor, rows, skipped } = history
    if (cursorName === 'ledgerCursor') this.skipLedgerRows(type, skipped)
    else this.logSkippedRows(type, skipped)

    // An idle account answers every poll with its newest rows:
    if (
      rows.length === 0 ||
      JSON.stringify(rows) === this.otherData.newestRows[cursorName]
    ) {
      return { rows: [], saveCursor: () => {} }
    }
    return {
      rows,
      saveCursor: () => {
        this.otherData.newestRows[cursorName] = JSON.stringify(
          rows.filter(row => row.time === cursor)
        )
        this.otherData[cursorName] = cursor
        this.walletLocalDataDirty = true
      }
    }
  }

  /**
   * Reads a history query from `startTime` to its end, or returns nothing if
   * `isStopped` turns true first.
   */
  private async readHistory<T extends { time: number }>(
    type: string,
    startTime: number,
    asRow: Cleaner<T>,
    isStopped: () => boolean = () => false
  ): Promise<{ cursor: number; rows: T[]; skipped: SkippedRow[] } | undefined> {
    const skipped: SkippedRow[] = []
    let cursor = startTime
    let rows: T[] = []
    while (true) {
      const page = await this.tools.fetchInfo(
        { type, user: this.address, startTime: cursor },
        asHistoryPage
      )
      if (isStopped()) return

      const pageRows: T[] = []
      for (const raw of page) {
        try {
          pageRows.push(asRow(raw))
        } catch (error: unknown) {
          skipped.push({ ...asMaybe(asHistoryRowLabel)(raw), error })
        }
      }
      const isFull = page.length >= HISTORY_PAGE_SIZE
      const last = pageRows[pageRows.length - 1]
      if (last == null) {
        if (isFull) {
          const row = skipped[skipped.length - 1]
          throw new Error(
            `HyperCore ${type} rows are unreadable, such as ${describeRow(
              row
            )}: ${String(row.error)}`
          )
        }
        break
      }
      // Pages start at their `startTime` inclusively, so each one repeats the
      // last millisecond of the page before it:
      rows = [...rows.filter(row => row.time < cursor), ...pageRows]
      // A full page inside one millisecond would repeat forever:
      cursor = isFull && last.time <= cursor ? cursor + 1 : last.time
      if (!isFull) break
    }
    return { cursor, rows, skipped }
  }

  /**
   * Fails sends whose outcome stayed unknown until HyperCore could no longer
   * accept them. The ledger was just read to its end, so a transfer it lacks
   * never happened, unless we skipped a row that could be it.
   */
  private async failExpiredSends(): Promise<void> {
    const { ledgerSkippedAt, unresolvedNonces } = this.otherData
    const now = Date.now()
    const unsettled = Object.keys(unresolvedNonces).filter(
      nonce =>
        Number(nonce) + NONCE_LIFETIME_MS < now &&
        !this.settledNonces.has(nonce)
    )
    const expired = unsettled.filter(
      nonce => ledgerSkippedAt < Number(nonce) - MAX_NONCE_LEAD_MS
    )
    const unclear = unsettled.filter(nonce => !expired.includes(nonce))
    if (unclear.length > 0) {
      this.logProblem(
        'warn',
        'expired sends',
        `Skipped ledger rows hide what happened to ${
          unclear.length
        } sends, with nonces ${unclear.slice(0, MAX_LOGGED_ROWS).join(', ')}`
      )
    } else {
      this.clearProblem('expired sends')
    }
    if (expired.length === 0) return

    await this.loadTransactions()
    for (const nonce of expired) {
      const txid = unresolvedNonces[nonce]
      const matches = Object.keys(this.transactionList).flatMap(safeTokenId => {
        const index = this.transactionList[safeTokenId].findIndex(
          tx => tx.txid === txid
        )
        return index < 0 ? [] : [{ safeTokenId, index }]
      })
      const isOnLedger = matches.some(
        ({ safeTokenId, index }) =>
          this.transactionList[safeTokenId][index].confirmations === 'confirmed'
      )
      if (isOnLedger) {
        // A resync still needs its stand-in txid, so only stop checking it:
        this.settledNonces.add(nonce)
        continue
      }

      for (const { safeTokenId, index } of matches) {
        const tx = this.transactionList[safeTokenId][index]
        if (tx.confirmations === 'failed') continue
        this.updateTransaction(
          safeTokenId === '' ? null : safeTokenId,
          { ...tx, confirmations: 'failed' },
          index
        )
      }
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete unresolvedNonces[nonce]
      this.walletLocalDataDirty = true
    }
  }

  parseLedgerUpdates(updates: HyperCoreLedgerUpdate[]): HistoryEntry[] {
    const entries = new Map<string, HistoryEntry>()
    const skipped: SkippedRow[] = []
    for (const { delta, hash, time } of updates) {
      // Staking transfers all share an all-zero hash:
      const ledgerId = isZeroHash(hash) ? `hypercore-ledger-${time}` : hash

      // An account first funded from HyperEVM pays its activation fee out of
      // the transfer, in a separate update with the same hash:
      const activation = asMaybe(asAccountActivationGasDelta)(delta)
      if (activation != null) {
        const { amount, token } = activation
        getEntry(entries, ledgerId, time).fees.push({
          tokenName: token,
          amount
        })
        continue
      }

      let movement: SpotMovement | undefined
      try {
        movement = this.parseDelta(delta)
      } catch (error: unknown) {
        skipped.push({ hash, time, error })
      }
      if (movement == null) continue
      const { amount, fees, isSend, nonce, tokenName } = movement
      const placeholder =
        nonce != null
          ? this.otherData.unresolvedNonces[String(nonce)]
          : undefined
      const entry = getEntry(entries, placeholder ?? ledgerId, time)
      if (placeholder != null) {
        entry.explorerPath = hash
        this.settledNonces.add(String(nonce))
      }
      entry.changes.push({ tokenName, amount: isSend ? `-${amount}` : amount })
      entry.fees.push(...fees)
    }
    this.skipLedgerRows('ledger update', skipped)
    // The activation fee of a transfer into the perp balance is not ours:
    return [...entries.values()].filter(entry => entry.changes.length > 0)
  }

  /**
   * Reads spot trades placed with this account elsewhere. One order can fill
   * in several parts under one hash, which become one transaction.
   */
  parseFills(
    fills: HyperCoreUserFill[],
    pairs: Map<string, string[]>
  ): HistoryEntry[] {
    const entries = new Map<string, HistoryEntry>()
    const skipped: SkippedRow[] = []
    for (const fill of fills) {
      if (isPerp(fill.coin)) continue
      const pair = pairs.get(fill.coin)
      if (pair == null) {
        const { hash, tid, time } = fill
        const error = new Error(`Unknown spot pair ${fill.coin}`)
        skipped.push({ hash, tid, time, error })
        continue
      }

      // Resting orders and dust sweeps have no hash, and dust sweeps all have
      // trade id 0:
      const txid = isZeroHash(fill.hash)
        ? `hypercore-fill-${fill.time}-${fill.tid}`
        : fill.hash
      const entry = getEntry(entries, txid, fill.time)

      const [baseName, quoteName] = pair
      const quoteAmount = mul(fill.px, fill.sz)
      const isBuy = fill.side === 'B'
      entry.changes.push(
        { tokenName: baseName, amount: isBuy ? fill.sz : `-${fill.sz}` },
        {
          tokenName: quoteName,
          amount: isBuy ? `-${quoteAmount}` : quoteAmount
        }
      )
      entry.fees.push({ tokenName: fill.feeToken, amount: fill.fee })
    }
    this.logSkippedRows('fill', skipped)
    return [...entries.values()]
  }

  /**
   * The wallet stops adding transactions at a fixed count, so a long history
   * must fill it from the newest end.
   */
  addHistoryEntries(
    entries: HistoryEntry[],
    tokenIdsByName: Map<string, EdgeTokenId>
  ): void {
    const newestFirst = [...entries].reverse().sort((a, b) => b.date - a.date)
    for (const entry of newestFirst) {
      this.addHistoryEntry(entry, tokenIdsByName)
    }
  }

  /**
   * Adds one transaction per token whose balance changed, all under the same
   * txid. A fee is part of the amount of the token that paid it, so a fee in
   * a token that did not otherwise move gets an entry of its own.
   */
  private addHistoryEntry(
    entry: HistoryEntry,
    tokenIdsByName: Map<string, EdgeTokenId>
  ): void {
    const { changes, date, explorerPath, fees, txid } = entry

    const feeTotals = new Map<string, string>()
    for (const { tokenName, amount } of fees) {
      feeTotals.set(tokenName, add(feeTotals.get(tokenName) ?? '0', amount))
    }
    const totals = new Map<string, string>()
    for (const { tokenName, amount } of changes) {
      totals.set(tokenName, add(totals.get(tokenName) ?? '0', amount))
    }
    for (const [tokenName, amount] of feeTotals) {
      totals.set(tokenName, sub(totals.get(tokenName) ?? '0', amount))
    }

    const networkFees: EdgeTxAmount[] = []
    for (const [tokenName, amount] of feeTotals) {
      const tokenId = tokenIdsByName.get(tokenName)
      if (tokenId === undefined || !gt(amount, '0')) continue
      const multiplier = this.getMultiplier(tokenId)
      if (multiplier == null) continue
      networkFees.push({
        tokenId,
        nativeAmount: decimalToNative(amount, multiplier)
      })
    }

    for (const [tokenName, total] of totals) {
      const tokenId = tokenIdsByName.get(tokenName)
      if (tokenId === undefined) continue
      const multiplier = this.getMultiplier(tokenId)
      const currencyCode = this.getCurrencyCode(tokenId)
      if (multiplier == null || currencyCode == null) continue

      const nativeTotal = decimalToNative(abs(total), multiplier)
      if (nativeTotal === '0') continue
      const isSend = lt(total, '0')
      this.addTransaction(tokenId, {
        blockHeight: 1,
        confirmations: 'confirmed',
        currencyCode,
        date,
        isSend,
        memos: [],
        nativeAmount: isSend ? `-${nativeTotal}` : nativeTotal,
        ...(isSend
          ? getFeeFields(tokenId, networkFees)
          : { networkFee: '0', networkFees: [] }),
        otherParams: explorerPath != null ? { explorerPath } : {},
        ourReceiveAddresses: isSend ? [] : [this.walletInfo.keys.publicKey],
        signedTx: '',
        tokenId,
        txid,
        walletId: this.walletId
      })
    }
  }

  /**
   * Reduces a ledger delta to its effect on our spot balances. Deltas that
   * only touch perp or staking balances return undefined, and ones we cannot
   * read throw.
   */
  parseDelta(raw: unknown): SpotMovement | undefined {
    const type = asMaybe(asObject({ type: asString }))(raw)?.type
    if (type != null && NON_SPOT_DELTAS.has(type)) return undefined
    const delta = asLedgerDelta(raw)

    const nativeName = this.networkInfo.nativeToken.name
    switch (delta.type) {
      case 'spotTransfer':
      case 'send': {
        const fromSpot =
          delta.type === 'spotTransfer' || isSpotDex(delta.sourceDex)
        const toSpot =
          delta.type === 'spotTransfer' || isSpotDex(delta.destinationDex)
        const isOut = delta.user.toLowerCase() === this.address && fromSpot
        const isIn = delta.destination.toLowerCase() === this.address && toSpot
        if (isOut === isIn) return undefined

        const fees = []
        if (gt(delta.fee, '0')) {
          fees.push({
            tokenName: delta.feeToken === '' ? 'USDC' : delta.feeToken,
            amount: delta.fee
          })
        }
        if (gt(delta.nativeTokenFee, '0')) {
          fees.push({ tokenName: nativeName, amount: delta.nativeTokenFee })
        }
        return {
          tokenName: delta.token,
          amount: delta.amount,
          isSend: isOut,
          fees: isOut ? fees : [],
          nonce: isOut ? delta.nonce : undefined
        }
      }
      case 'rewardsClaim':
      case 'spotGenesis':
        return {
          tokenName: delta.token,
          amount: delta.amount,
          isSend: false,
          fees: []
        }
      case 'cStakingTransfer':
        return {
          tokenName: delta.token,
          amount: delta.amount,
          isSend: delta.isDeposit,
          fees: []
        }
      case 'accountClassTransfer':
        return {
          tokenName: 'USDC',
          amount: delta.usdc,
          isSend: delta.toPerp,
          fees: []
        }
    }
  }

  //
  // Engine lifecycle
  //

  async startEngine(): Promise<void> {
    this.addToLoop('queryBalance', POLL_MILLISECONDS)
    this.addToLoop('queryTransactions', POLL_MILLISECONDS)
    await super.startEngine()
  }

  async killEngine(): Promise<void> {
    ++this.killCount
    await super.killEngine()
    // Let a running history pass finish before a resync resets its cursor:
    await this.queryTxMutex(async () => {})
  }

  async resyncBlockchain(): Promise<void> {
    const killed = this.killEngine()
    const { killCount } = this
    await killed
    // The save inside the clear reads transactions that are not loaded yet
    // back in, so load them first for the clear to drop:
    await this.loadTransactions()
    await this.clearBlockchainCache()
    this.spotBalances.clear()
    // Core may have closed the wallet meanwhile:
    if (this.killCount !== killCount) return
    await this.startEngine()
  }

  //
  // Spending
  //

  /** Finds what sending a token to a lowercase address costs. */
  private async getTransferTerms(
    tokenId: EdgeTokenId,
    destination: string
  ): Promise<TransferTerms> {
    if (isBridgeAddress(destination)) {
      return await this.getBridgeTerms(tokenId, destination)
    }

    // The sender pays a one-time fee on the first transfer to an account that
    // does not exist yet:
    const { fee, isSanctioned } = await this.tools.fetchInfo(
      { type: 'preTransferCheck', user: destination, source: this.address },
      asPreTransferCheck
    )
    if (isSanctioned) {
      throw new Error('HyperCore does not allow transfers to this address')
    }
    return {
      feeOptions: gt(fee, '0') ? this.getDollarFees(fee) : [],
      amountStep: '1'
    }
  }

  /**
   * Each token has one system address that moves it to our account on
   * HyperEVM. Any other token sent there would be lost.
   */
  private async getBridgeTerms(
    tokenId: EdgeTokenId,
    destination: string
  ): Promise<TransferTerms> {
    // HYPE moves for free:
    if (tokenId == null && destination === HYPE_BRIDGE_ADDRESS) {
      return { feeOptions: [], amountStep: '1' }
    }
    const location = await this.tools.getTokenLocation(
      tokenId == null ? undefined : this.allTokensMap[tokenId]
    )
    const { tokens } = await this.tools.getSpotMeta()
    const { evmContract } =
      tokens.find(token => token.index === location?.index) ?? {}
    if (
      tokenId == null ||
      location == null ||
      destination !== getBridgeAddress(location.index) ||
      evmContract == null
    ) {
      throw new Error(
        `HyperCoreEngine: ${destination} does not accept ${
          location?.name ?? String(tokenId)
        }`
      )
    }

    const { gasPrice, mids } = await this.getBridgePrices()
    const hypeFee = ceil(
      div(
        mul(mul(gasPrice, BRIDGE_GAS_PRICE_HEADROOM), BRIDGE_GAS_LIMIT),
        WEI_PER_HYPE_UNIT,
        1
      ),
      0
    )
    const feeOptions: EdgeTxAmount[] = [
      { tokenId: null, nativeAmount: hypeFee }
    ]
    // A dollar token pays for itself when there is no HYPE:
    const hypePrice = mids[HYPE_USDC_PAIR]
    if (hypePrice != null) {
      const { multiplier } = this.currencyInfo.denominations[0]
      const dollarFee = mul(nativeToDecimal(hypeFee, multiplier), hypePrice)
      feeOptions.push(
        ...this.getDollarFees(dollarFee).filter(fee => fee.tokenId === tokenId)
      )
    }
    const { evm_extra_wei_decimals: extraDecimals } = evmContract
    return {
      feeOptions,
      amountStep: '1' + '0'.repeat(Math.max(0, -extraDecimals))
    }
  }

  private async getBridgePrices(): Promise<BridgePrices> {
    const now = Date.now()
    if (
      this.bridgePrices == null ||
      now - this.bridgePrices.date > BRIDGE_PRICE_TTL_MS
    ) {
      const [gasPrice, mids] = await Promise.all([
        this.tools.fetchEvmGasPrice(),
        this.tools.fetchInfo({ type: 'allMids' }, asAllMids)
      ])
      this.bridgePrices = { date: now, gasPrice, mids }
    }
    return this.bridgePrices
  }

  /** A dollar amount in each token that can pay network fees. */
  private getDollarFees(dollars: string): EdgeTxAmount[] {
    const out: EdgeTxAmount[] = []
    for (const tokenId of this.networkInfo.feeTokenIds) {
      const multiplier = this.getMultiplier(tokenId)
      if (multiplier == null) continue
      out.push({ tokenId, nativeAmount: ceil(mul(dollars, multiplier), 0) })
    }
    return out
  }

  /**
   * Picks the first fee we can pay on top of `amount` of `tokenId`. Returns
   * nothing if the transfer is free.
   */
  private pickFee(
    feeOptions: EdgeTxAmount[],
    tokenId: EdgeTokenId,
    amount: string
  ): EdgeTxAmount | undefined {
    if (feeOptions.length === 0) return
    for (const fee of feeOptions) {
      const spendable = this.getSpendable(fee.tokenId)
      const available =
        fee.tokenId === tokenId ? sub(spendable, amount) : spendable
      if (gte(available, fee.nativeAmount)) return fee
    }
    // Sending less helps if the sent token could pay the fee by itself:
    const ownFee = feeOptions.find(
      fee =>
        fee.tokenId === tokenId &&
        gt(this.getSpendable(tokenId), fee.nativeAmount)
    )
    const { nativeAmount: networkFee, tokenId: feeTokenId } =
      ownFee ?? feeOptions[0]
    throw new InsufficientFundsError({ tokenId: feeTokenId, networkFee })
  }

  /**
   * Checks a transfer against its terms, and returns the fee it pays.
   * `skipChecks` leaves out what depends on our own balance.
   */
  private async checkTransfer(
    tokenId: EdgeTokenId,
    destination: string,
    amount: string,
    skipChecks: boolean = false
  ): Promise<EdgeTxAmount | undefined> {
    if (!skipChecks && gt(amount, this.getSpendable(tokenId))) {
      throw new InsufficientFundsError({ tokenId })
    }
    const { amountStep, feeOptions } = await this.getTransferTerms(
      tokenId,
      destination
    )
    if (roundDown(amount, amountStep) !== amount) {
      throw new Error(
        'HyperCoreEngine: the amount has more decimals than HyperEVM holds'
      )
    }
    if (skipChecks) return feeOptions[0]
    return this.pickFee(feeOptions, tokenId, amount)
  }

  async getMaxSpendable(spendInfo: EdgeSpendInfo): Promise<string> {
    const { tokenId } = spendInfo
    const publicAddress = spendInfo.spendTargets[0]?.publicAddress
    if (publicAddress == null) throw new Error('Missing publicAddress')

    const { amountStep, feeOptions } = await this.getTransferTerms(
      tokenId,
      publicAddress.toLowerCase()
    )
    let maxAmount = this.getSpendable(tokenId)
    // Prefer paying the fee from another token over shrinking the send:
    const otherOptions = feeOptions.filter(fee => fee.tokenId !== tokenId)
    const ownOption = feeOptions.find(fee => fee.tokenId === tokenId)
    const canOthersPay = otherOptions.some(fee =>
      gte(this.getSpendable(fee.tokenId), fee.nativeAmount)
    )
    if (ownOption != null && !canOthersPay) {
      maxAmount = sub(maxAmount, ownOption.nativeAmount)
    }
    maxAmount = roundDown(maxAmount, amountStep)
    if (!gt(maxAmount, '0')) throw new InsufficientFundsError({ tokenId })

    spendInfo.spendTargets[0].nativeAmount = maxAmount
    await this.makeSpend(spendInfo)
    return maxAmount
  }

  async makeSpend(edgeSpendInfoIn: EdgeSpendInfo): Promise<EdgeTransaction> {
    const { edgeSpendInfo, currencyCode, skipChecks } =
      this.makeSpendCheck(edgeSpendInfoIn)
    const { memos = [], tokenId } = edgeSpendInfo
    const { destinationDex } =
      asOptional(asHyperCoreSpendOtherParams)(edgeSpendInfo.otherParams) ?? {}

    if (edgeSpendInfo.spendTargets.length !== 1) {
      throw new Error('Error: only one output allowed')
    }
    const { nativeAmount: amount, publicAddress } =
      edgeSpendInfo.spendTargets[0]
    if (publicAddress == null)
      throw new Error('makeSpend Missing publicAddress')
    if (amount == null) throw new NoAmountSpecifiedError()
    if (!ethers.utils.isAddress(publicAddress)) {
      throw new Error('InvalidPublicAddressError')
    }
    const destination = publicAddress.toLowerCase()
    if (!skipChecks && destination === this.address) {
      throw new SpendToSelfError()
    }

    const location =
      tokenId == null
        ? this.networkInfo.nativeToken
        : await this.tools.getTokenLocation(this.allTokensMap[tokenId])
    const multiplier = this.getMultiplier(tokenId)
    if (location == null || multiplier == null) {
      throw new Error('Unknown token')
    }

    const fee = await this.checkTransfer(
      tokenId,
      destination,
      amount,
      skipChecks
    )
    const feeFields = getFeeFields(tokenId, fee != null ? [fee] : [])

    const unsignedTx = asHyperCoreUnsignedTx({
      destination,
      token: `${location.name}:${location.contractAddress}`,
      amount: nativeToDecimal(amount, multiplier),
      destinationDex
    })

    return {
      blockHeight: 0,
      currencyCode,
      date: 0,
      isSend: true,
      memos,
      nativeAmount: `-${add(amount, feeFields.networkFee)}`,
      ...feeFields,
      otherParams: unsignedTx,
      ourReceiveAddresses: [],
      signedTx: '',
      tokenId,
      txid: '',
      walletId: this.walletId
    }
  }

  /**
   * Signs a `spotSend`, or a `sendAsset` when the spend names a destination
   * dex. HyperCore requires nonces to be recent and unique per account, so the
   * nonce is the signing time, moved forward if that was already used.
   */
  async signTx(
    edgeTransaction: EdgeTransaction,
    privateKeys: JsonObject
  ): Promise<EdgeTransaction> {
    const unsignedTx = asHyperCoreUnsignedTx(getOtherParams(edgeTransaction))
    const { privateKey } = asHyperCorePrivateKeys(this.currencyInfo.pluginId)(
      privateKeys
    )
    const { hyperliquidChain, signatureChainId } = this.networkInfo
    const { destination, token, amount, destinationDex } = unsignedTx
    const time = Math.max(Date.now(), this.lastNonce + 1)
    this.lastNonce = time
    const domain = {
      name: 'HyperliquidSignTransaction',
      version: '1',
      chainId: parseInt(signatureChainId, 16),
      verifyingContract: '0x0000000000000000000000000000000000000000'
    }
    const key = Buffer.from(privateKey.replace(/^0x/, ''), 'hex')

    let action: HyperCoreSpotSendAction | HyperCoreSendAssetAction
    let signature: string
    if (destinationDex == null) {
      action = {
        type: 'spotSend',
        hyperliquidChain,
        signatureChainId,
        destination,
        token,
        amount,
        time
      }
      signature = signTypedData_v4(key, {
        data: {
          domain,
          types: SPOT_SEND_TYPES,
          primaryType: 'HyperliquidTransaction:SpotSend',
          message: { hyperliquidChain, destination, token, amount, time }
        }
      })
    } else {
      action = {
        type: 'sendAsset',
        hyperliquidChain,
        signatureChainId,
        destination,
        sourceDex: 'spot',
        destinationDex,
        token,
        amount,
        fromSubAccount: '',
        nonce: time
      }
      const { type, signatureChainId: _, ...message } = action
      signature = signTypedData_v4(key, {
        data: {
          domain,
          types: SEND_ASSET_TYPES,
          primaryType: 'HyperliquidTransaction:SendAsset',
          message
        }
      })
    }
    const signedTx: HyperCoreSignedTx = {
      action,
      nonce: time,
      signature: splitSignature(signature)
    }
    edgeTransaction.signedTx = JSON.stringify(signedTx)
    return edgeTransaction
  }

  async broadcastTx(
    edgeTransaction: EdgeTransaction
  ): Promise<EdgeTransaction> {
    let nonce: number | undefined
    try {
      const signedTx = asHyperCoreSignedTx(JSON.parse(edgeTransaction.signedTx))
      nonce = signedTx.nonce
      edgeTransaction.txid = await this.submitTransfer(
        signedTx,
        edgeTransaction.tokenId
      )
      edgeTransaction.date = Date.now() / 1000
      this.log(`SUCCESS broadcastTx\n${cleanTxLogs(edgeTransaction)}`)
      return edgeTransaction
    } catch (error: unknown) {
      this.error(
        `FAILURE broadcastTx nonce ${String(nonce)}:`,
        error instanceof Error ? error : new Error(String(error))
      )
      throw error
    }
  }

  /**
   * Submits a signed transfer and returns its txid. That is a stand-in when
   * the ledger does not list the transfer in time, which history reuses. Only
   * a refusal throws: after a lost reply the transfer can still land, and the
   * user may answer an error with a second send.
   */
  private async submitTransfer(
    signedTx: HyperCoreSignedTx,
    tokenId: EdgeTokenId
  ): Promise<string> {
    const { nonce } = signedTx
    // A history pass can list the transfer before we know its hash:
    const standInTxid = await this.reserveTxid(nonce)
    let reply: ReturnType<typeof asExchangeResponse> | undefined
    try {
      reply = asExchangeResponse(await this.tools.postExchange(signedTx))
    } catch (error: unknown) {
      this.log.error(
        `No clear reply to the transfer with nonce ${nonce}:`,
        error
      )
    }
    if (reply != null && reply.status !== 'ok') {
      this.releaseTxid(nonce)
      throw new Error(
        `HyperCore rejected the transfer: ${String(reply.response)}`
      )
    }
    const hash = await this.findHashByNonce(nonce)
    if (hash == null || this.findTransaction(tokenId, standInTxid) >= 0) {
      return standInTxid
    }
    this.releaseTxid(nonce)
    return hash
  }

  /**
   * Makes history file the transfer with this nonce under a stand-in txid.
   * Saved at once, since the app can close as soon as the transfer is out.
   */
  private async reserveTxid(nonce: number | string): Promise<string> {
    const txid = placeholderTxid(nonce)
    if (this.otherData.unresolvedNonces[String(nonce)] === txid) return txid
    this.otherData.unresolvedNonces[String(nonce)] = txid
    this.walletLocalDataDirty = true
    try {
      await this.saveWalletLoop()
    } catch (error: unknown) {
      // The save loop tries again, and the transfer does not depend on it:
      this.log.warn(`Could not save the txid for nonce ${nonce}:`, error)
    }
    return txid
  }

  private releaseTxid(nonce: number): void {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete this.otherData.unresolvedNonces[String(nonce)]
    this.walletLocalDataDirty = true
  }

  /**
   * Signs EIP-712 typed data, such as the Hyperliquid user actions a swap
   * provider submits on our behalf.
   */
  async signMessage(
    message: string,
    privateKeys: JsonObject,
    opts: EdgeSignMessageOptions
  ): Promise<string> {
    const { typedData } = asHyperCoreSignMessageParams(opts.otherParams)
    if (!typedData) {
      throw new Error('HyperCoreEngine: signMessage() only signs typed data')
    }
    const data = JSON.parse(message)
    const expectedTypes = SIGNABLE_TYPES.get(data.primaryType)
    if (expectedTypes == null) {
      throw new Error(
        `HyperCoreEngine: signMessage() does not sign ${String(
          data.primaryType
        )}`
      )
    }
    // The signature covers the types, so a caller could drop a checked field:
    if (!sameTypes(data.types, expectedTypes)) {
      throw new Error(
        `HyperCoreEngine: unexpected ${String(data.primaryType)} types`
      )
    }
    if (data.primaryType === 'NonceMapping') {
      this.checkNonceMapping(data)
    } else {
      await this.checkSendAsset(data)
    }
    const { privateKey } = asHyperCorePrivateKeys(this.currencyInfo.pluginId)(
      privateKeys
    )
    return signTypedData_v4(Buffer.from(privateKey.replace(/^0x/, ''), 'hex'), {
      data
    })
  }

  /**
   * Holds a relay nonce mapping to Relay's domain and to this wallet, so the
   * transfer it maps can only be credited from our own account.
   */
  private checkNonceMapping(data: unknown): void {
    const { domain, message } = asNonceMappingTypedData(data)
    if (
      domain.name !== RELAY_NONCE_DOMAIN.name ||
      domain.version !== RELAY_NONCE_DOMAIN.version ||
      Number(domain.chainId) !== RELAY_NONCE_DOMAIN.chainId ||
      domain.verifyingContract !== RELAY_NONCE_DOMAIN.verifyingContract ||
      message.chainId !== 'hyperliquid'
    ) {
      throw new Error('HyperCoreEngine: nonce mapping is for another network')
    }
    if (
      message.wallet.toLowerCase() !== this.address ||
      message.depositor.toLowerCase() !== this.address
    ) {
      throw new Error('HyperCoreEngine: nonce mapping is for another wallet')
    }
  }

  /**
   * Holds a `sendAsset` from a swap provider to the limits `makeSpend` sets:
   * this network, our own spot balance, a valid destination other than us,
   * a known token, and no more than we can spend.
   */
  private async checkSendAsset(data: unknown): Promise<void> {
    const { domain, message } = asSendAssetTypedData(data)
    const { hyperliquidChain, providerSignatureChainIds, signatureChainId } =
      this.networkInfo
    if (
      domain.name !== 'HyperliquidSignTransaction' ||
      ![signatureChainId, ...providerSignatureChainIds].some(
        chainId => parseInt(chainId, 16) === Number(domain.chainId)
      ) ||
      message.hyperliquidChain !== hyperliquidChain
    ) {
      throw new Error('HyperCoreEngine: sendAsset is for another network')
    }
    // An empty sourceDex is the default perp DEX, not the spot balance:
    if (message.sourceDex !== 'spot' || message.fromSubAccount !== '') {
      throw new Error('HyperCoreEngine: sendAsset must spend our spot balance')
    }
    const destination = message.destination.toLowerCase()
    if (!ethers.utils.isAddress(destination)) {
      throw new Error('InvalidPublicAddressError')
    }
    if (destination === this.address) throw new SpendToSelfError()

    const token = message.token.toLowerCase()
    const { locations, lookupError } = await this.getLocations()
    for (const [tokenId, location] of locations) {
      if (
        `${location.name}:${location.contractAddress}`.toLowerCase() !== token
      )
        continue
      const multiplier = this.getMultiplier(tokenId)
      if (multiplier == null) break
      // `decimalToNative` would truncate extra places or keep a minus sign,
      // checking a different amount than the one we sign:
      if (!isDecimalAmount(message.amount, multiplier.length - 1)) {
        throw new Error(
          `HyperCoreEngine: invalid sendAsset amount ${message.amount}`
        )
      }
      await this.checkTransfer(
        tokenId,
        destination,
        decimalToNative(message.amount, multiplier)
      )
      // The provider submits this transfer, and history may show it before the
      // swap is saved. The plugin saves it under this same txid:
      await this.reserveTxid(message.nonce)
      return
    }
    if (lookupError != null) throw lookupError
    throw new Error(`HyperCoreEngine: unknown sendAsset token ${message.token}`)
  }

  async saveTx(edgeTransaction: EdgeTransaction): Promise<void> {
    const match = PLACEHOLDER_TXID.exec(edgeTransaction.txid)
    if (match != null) {
      await this.reserveTxid(match[1])
    }
    await super.saveTx(edgeTransaction)
  }

  /** Finds the ledger hash of our transfer with this nonce. */
  private async findHashByNonce(nonce: number): Promise<string | undefined> {
    let lastError: unknown
    let startTime = nonce - MAX_NONCE_LEAD_MS
    for (let attempt = 0; attempt < HASH_LOOKUP_ATTEMPTS; ++attempt) {
      if (attempt > 0) await snooze(HASH_LOOKUP_DELAY_MS)
      try {
        const history = await this.readHistory(
          'userNonFundingLedgerUpdates',
          startTime,
          asLedgerUpdate
        )
        lastError = undefined
        if (history != null) startTime = history.cursor
        const update = history?.rows.find(({ delta }) => {
          try {
            return this.parseDelta(delta)?.nonce === nonce
          } catch (error: unknown) {
            return false // The next history pass logs unreadable updates
          }
        })
        if (update != null) return update.hash
      } catch (error: unknown) {
        lastError = error
      }
    }
    this.log.warn(
      `No ledger entry for nonce ${nonce} after ${HASH_LOOKUP_ATTEMPTS} tries:`,
      lastError ?? 'not listed'
    )
  }

  async getAddresses(): Promise<EdgeAddress[]> {
    return [
      {
        addressType: 'publicAddress',
        publicAddress: this.walletInfo.keys.publicKey
      }
    ]
  }
}

/** Splits a 65-byte `r || s || v` signature the way the API expects it. */
const splitSignature = (
  signature: string
): { r: string; s: string; v: number } => {
  const hex = signature.replace(/^0x/, '')
  const v = parseInt(hex.slice(128, 130), 16)
  return {
    r: `0x${hex.slice(0, 64)}`,
    s: `0x${hex.slice(64, 128)}`,
    v: v < 27 ? v + 27 : v
  }
}

/** The system address that moves a token other than HYPE to HyperEVM. */
const getBridgeAddress = (tokenIndex: number): string =>
  `0x20${tokenIndex.toString(16).padStart(38, '0')}`

/** True for any token's system address, whether or not the token exists. */
const isBridgeAddress = (address: string): boolean =>
  address === HYPE_BRIDGE_ADDRESS || /^0x200{22}/.test(address)

/** Rounds an integer down to a multiple of `step`. */
const roundDown = (amount: string, step: string): string =>
  mul(div(amount, step), step)

/** Finds or starts the history entry for a txid. */
const getEntry = (
  entries: Map<string, HistoryEntry>,
  txid: string,
  time: number
): HistoryEntry => {
  const entry = entries.get(txid) ?? {
    txid,
    date: time / 1000,
    changes: [],
    fees: []
  }
  entries.set(txid, entry)
  return entry
}

const describeRow = ({ hash, tid, time }: SkippedRow): string =>
  `${hash ?? 'no hash'}${tid != null ? ` tid ${tid}` : ''} at ${
    time ?? 'no time'
  }`

const isZeroHash = (hash: string): boolean => /^0x0*$/.test(hash)

/**
 * Spreads fees over the transaction fields that can name their asset. A fee
 * in some other token is only listed in `networkFees`.
 */
const getFeeFields = (
  tokenId: EdgeTokenId,
  networkFees: EdgeTxAmount[]
): Pick<EdgeTransaction, 'networkFee' | 'networkFees' | 'parentNetworkFee'> => {
  const own = networkFees.find(fee => fee.tokenId === tokenId)
  const parent = networkFees.find(fee => fee.tokenId === null)
  return {
    networkFee: own?.nativeAmount ?? '0',
    networkFees,
    ...(tokenId !== null && parent != null
      ? { parentNetworkFee: parent.nativeAmount }
      : {})
  }
}

/**
 * Perps go by a plain name, such as `BTC` or `xyz:GOLD`, and spot pairs by
 * `@107` or `PURR/USDC`.
 */
const isPerp = (coin: string): boolean => /^[\w:-]+$/.test(coin)

/** The base and quote token names of each spot pair. */
const getSpotPairs = ({
  tokens,
  universe
}: HyperCoreSpotMeta): Map<string, string[]> => {
  const names = new Map(tokens.map(token => [token.index, token.name]))
  return new Map(
    universe.map(({ name, tokens: indexes }) => [
      name,
      indexes.map(index => names.get(index) ?? '')
    ])
  )
}

/** The perp dex is named by an empty string. */
const isSpotDex = (dex: string): boolean => dex === 'spot'

/** True for a non-negative decimal with no more than `decimals` places. */
const isDecimalAmount = (amount: string, decimals: number): boolean => {
  const match = /^\d+(?:\.(\d+))?$/.exec(amount)
  return match != null && (match[1] ?? '').replace(/0+$/, '').length <= decimals
}

/** Converts an API decimal string to integer native units. */
export const decimalToNative = (amount: string, multiplier: string): string =>
  floor(mul(amount, multiplier), 0)

/** Converts integer native units to the API's decimal string. */
export const nativeToDecimal = (amount: string, multiplier: string): string =>
  div(amount, multiplier, multiplier.length - 1)

export async function makeCurrencyEngine(
  env: PluginEnvironment<HyperCoreNetworkInfo>,
  tools: HyperCoreTools,
  walletInfo: EdgeWalletInfo,
  opts: EdgeCurrencyEngineOptions
): Promise<EdgeCurrencyEngine> {
  const safeWalletInfo = asSafeCommonWalletInfo(walletInfo)
  const engine = new HyperCoreEngine(env, tools, safeWalletInfo, opts)
  await engine.loadEngine()
  return engine
}
