import {
  asArray,
  asBoolean,
  asEither,
  asJSON,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
  Cleaner
} from 'cleaners'
import {
  EdgeConfirmationState,
  EdgeLog,
  EdgeMemo,
  EdgeTableSpec,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTx,
  EdgeTxDatabase,
  EdgeTxTokenData,
  fromEdgeTx,
  toEdgeTx
} from 'edge-core-js/types'

/**
 * Where this engine's transactions live.
 *
 * `EdgeTx` is one document per transaction with the per-asset parts keyed,
 * while this engine has always held one `EdgeTransaction` per asset -- so a
 * token transfer that was two objects in the old JSON file is one row here,
 * and the core's converters do the widening and the projecting.
 *
 * What they cannot carry is the residue: `otherParams` is free-form and
 * plugin-controlled, and the engine's own `confirmations` verdict is not
 * derivable from a block height. Those live in this table, beside the
 * transaction rather than inside it.
 */

/*
 * Every table this engine owns, declared together.
 *
 * Bumping the version **drops all of them**, so the declaration names what
 * the engine will want rather than only what it writes today: adding a table
 * later would take the rows in the others with it.
 */
export const txStoreTables: EdgeTableSpec = {
  version: 1,
  tables: {
    /** The wallet state that used to be a JSON file, and the import's own. */
    meta: { key: ['id'] },
    txDetail: { key: ['txid'] }
  }
}

const asEdgeMemo = asObject<EdgeMemo>({
  type: asValue('text', 'number', 'hex'),
  value: asString,
  hidden: asOptional(asBoolean),
  memoName: asOptional(asString)
})

const asConfirmations = asEither(
  asNumber,
  asValue<EdgeConfirmationState[]>(
    'confirmed',
    'dropped',
    'failed',
    'syncing',
    'unconfirmed'
  )
)

/** The part of one asset's `EdgeTransaction` that `EdgeTx` has no room for. */
const asTxAssetDetail = asObject({
  /**
   * Resolving a `tokenId` needs the wallet's token map, and a token the user
   * has since removed is no longer in it -- so this is recorded rather than
   * looked up again.
   */
  currencyCode: asString,

  /**
   * 'dropped' and 'failed' are verdicts, not heights: nothing in the stored
   * transaction implies either one, so losing this would resurrect a dropped
   * transaction as merely unconfirmed on every restart.
   */
  confirmations: asOptional(asConfirmations),

  otherParams: asOptional(asObject(raw => raw)),

  /**
   * `EdgeTx` keeps one copy of these for the whole transaction, but the two
   * sides of a token transfer can differ: receiving a token in a transaction
   * this wallet paid the fee for is a send on one asset and a receive on the
   * other. `isSend` is always written, so a row without it was not written
   * by this engine and leaves all four to the shared copy.
   */
  isSend: asOptional(asBoolean),
  memos: asOptional(asArray(asEdgeMemo)),
  ourReceiveAddresses: asOptional(asArray(asString)),
  signedTx: asOptional(asString)
})
export type TxAssetDetail = ReturnType<typeof asTxAssetDetail>

/**
 * One row per transaction, holding every asset's residue.
 *
 * Keyed by txid alone, because `putRows` replaces a row rather than merging
 * it: a per-asset key would mean the token write erasing what the chain write
 * put there. The engine has the whole transaction in memory, so it writes the
 * whole row.
 */
const asTxDetail = asObject({
  txid: asString,
  /** Keyed the way this engine has always spelled a `tokenId` in JSON. */
  assets: asObject(asTxAssetDetail)
})
export type TxDetail = ReturnType<typeof asTxDetail>

/**
 * Reads transactions' rows, in the order asked for. A damaged one is logged,
 * and left out like one that is not there.
 */
export async function readTxDetails(
  db: EdgeTxDatabase,
  log: EdgeLog,
  txids: string[]
): Promise<Array<TxDetail | undefined>> {
  const [{ rows }] = await db.getRows([{ table: 'txDetail', keys: txids }])
  return txids.map((txid, i) => {
    if (rows[i] == null) return undefined
    try {
      return asTxDetail(rows[i])
    } catch (error: unknown) {
      log.error(`Could not read the stored detail of ${txid}:`, error)
      return undefined
    }
  })
}

/**
 * The residue of one asset's view of a transaction. A field it does not know
 * is missing rather than undefined, so a merge keeps the stored value.
 */
export function assetDetail(tx: EdgeTransaction): TxAssetDetail {
  const { currencyCode, isSend } = tx
  const out: Partial<TxAssetDetail> = { currencyCode, isSend }
  if (tx.confirmations != null) out.confirmations = tx.confirmations
  if (tx.otherParams != null) out.otherParams = tx.otherParams
  if (tx.memos.length > 0) out.memos = tx.memos
  if (tx.ourReceiveAddresses.length > 0) {
    out.ourReceiveAddresses = tx.ourReceiveAddresses
  }
  if (tx.signedTx !== '') out.signedTx = tx.signedTx
  return out as TxAssetDetail
}

/**
 * A stored row with a newer one on top. A report leaves out the fields it
 * does not know, so those keep their stored values.
 */
export function mergeTxDetail(
  old: TxDetail | undefined,
  detail: TxDetail
): TxDetail {
  const assets = { ...old?.assets }
  for (const [safeTokenId, asset] of Object.entries(detail.assets)) {
    const oldAsset = assets[safeTokenId]
    assets[safeTokenId] = { ...oldAsset, ...asset }
    if (oldAsset?.otherParams != null) {
      // Each pending report has a time of its own, and a confirmed one has
      // none. An old one kept there would make every later report a change:
      const { lastSeenTime, ...otherParams } = oldAsset.otherParams
      assets[safeTokenId].otherParams = { ...otherParams, ...asset.otherParams }
    }
  }
  return { ...detail, assets }
}

/** One transaction, as the database takes it. */
export interface SplitTransaction {
  txs: EdgeTx[]
  detail: TxDetail
}

/**
 * Turns one transaction into what the database takes.
 *
 * Every asset becomes its own `EdgeTx`; the write path merges them back into
 * one document under the txid, which is the same merge that lets two separate
 * sync passes agree.
 */
export function splitTransaction(
  assets: Array<[string, EdgeTransaction]>,
  pluginId: string
): SplitTransaction {
  const txs: EdgeTx[] = []

  /*
   * The txid as the transaction spells it, which is *not* how the engine
   * keys its own maps -- `normalizeAddress` strips an EVM `0x`. Keying the
   * row the engine's way would make it unreachable from a stored `EdgeTx`,
   * and the miss is silent: the join falls back and the transaction comes
   * back looking fine, minus everything this row was holding.
   */
  const detail: TxDetail = { txid: assets[0][1].txid, assets: {} }

  for (const [safeTokenId, tx] of assets) {
    txs.push(toEdgeTx(tx, pluginId))
    detail.assets[safeTokenId] = assetDetail(tx)
  }
  return { txs, detail }
}

/**
 * One asset's view of a stored transaction, put back together.
 *
 * Returns nothing when the asset cannot be named: an `EdgeTransaction`
 * requires a `currencyCode`, and inventing one would put a transaction in the
 * list under an asset that does not exist.
 */
export function joinTransaction(
  tx: EdgeTx,
  tokenId: EdgeTokenId,
  detail: TxDetail | undefined,
  fallbackCurrencyCode: (tokenId: EdgeTokenId) => string | undefined
): EdgeTransaction | undefined {
  const asset = detail?.assets?.[tokenId ?? '']
  const currencyCode = asset?.currencyCode ?? fallbackCurrencyCode(tokenId)
  if (currencyCode == null) return

  const out = fromEdgeTx(tx, tokenId, currencyCode)
  if (asset?.confirmations != null) out.confirmations = asset.confirmations
  if (asset?.otherParams != null) out.otherParams = asset.otherParams
  if (asset?.isSend != null) {
    out.isSend = asset.isSend
    out.memos = asset.memos ?? []
    out.ourReceiveAddresses = asset.ourReceiveAddresses ?? []
    out.signedTx = asset.signedTx ?? ''
  }
  return out
}

/** A `Map` keyed by token id, from the JSON object the document holds. */
function asTokenMap<T>(asValue: Cleaner<T>): Cleaner<Map<EdgeTokenId, T>> {
  const asEntries = asObject(asValue)
  return raw =>
    new Map(
      Object.entries(asEntries(raw)).map(([key, value]) => [
        key === '' ? null : key,
        value
      ])
    )
}

/** ISO 8601, and it has to parse. */
const asIsoDate: Cleaner<string> = raw => {
  const text = asString(raw)
  if (isNaN(Date.parse(text))) {
    throw new TypeError(`Expected an ISO 8601 date, got ${JSON.stringify(raw)}`)
  }
  return text
}

/**
 * A `tx_chain` document. The core checked every field as it was written, so
 * this turns the per-asset objects back into the maps `EdgeTx` has, and names
 * the fields every transaction needs, which finds a row damaged since.
 */
const asChainDocument = asJSON(
  asObject({
    walletId: asString,
    txid: asString,
    pluginId: asString,
    date: asIsoDate,
    blockHeight: asNumber,
    isSend: asBoolean,
    nativeAmounts: asTokenMap(asString),
    networkFees: asTokenMap(asString),
    ourReceiveAddresses: asArray(asString),
    memos: asArray(asEdgeMemo),
    tokenData: asTokenMap<EdgeTxTokenData>(asObject(raw => raw))
  }).withRest
)

interface ChainRow {
  txid: string
  date: number
  doc: string
}

/** Transactions read from the database at once. */
export const PAGE_SIZE = 500

function parseChainRows(rows: ChainRow[], log: EdgeLog): EdgeTx[] {
  const out: EdgeTx[] = []
  for (const { doc, txid } of rows) {
    try {
      out.push(asChainDocument(doc))
    } catch (error: unknown) {
      log.error(`Could not read stored transaction ${txid}:`, error)
    }
  }
  return out
}

/** What a walk needs to choose the transactions it reads in full. */
export interface ChainIndexEntry {
  txid: string
  date: number
  blockHeight: number
  /** By asset, as this engine spells one. Empty when the row is damaged. */
  nativeAmounts: { [safeTokenId: string]: string }
  networkFees: { [safeTokenId: string]: string }
  /** False for one the core stored and this engine never saved. */
  hasDetail: boolean
}

interface ChainIndexRow {
  txid: string
  date: number
  blockHeight: number
  nativeAmounts: string | null
  networkFees: string | null
  hasDetail: number
}

const asIndexAmounts = asMaybe(asJSON(asObject(asString)), () => ({}))

/**
 * Lists this wallet's transactions, newest first, without their documents.
 *
 * The table's only key is the txid, so the pages follow that and the sort is
 * done here. `date` comes out of the document, so a page by date would read
 * and sort the whole wallet each time.
 */
export async function readChainIndex(
  db: EdgeTxDatabase
): Promise<ChainIndexEntry[]> {
  const out: ChainIndexEntry[] = []
  let after = ''
  while (true) {
    const rows = await db.runSql<ChainIndexRow>`
      SELECT txid, date, block_height AS blockHeight,
        json_extract(doc, '$.nativeAmounts') AS nativeAmounts,
        json_extract(doc, '$.networkFees') AS networkFees,
        txid IN (SELECT key FROM ${db.txDetail}) AS hasDetail
      FROM ${db.tx_chain}
      WHERE txid > ${after}
      ORDER BY txid
      LIMIT ${PAGE_SIZE}`
    for (const row of rows) {
      out.push({
        txid: row.txid,
        date: row.date,
        blockHeight: row.blockHeight,
        hasDetail: row.hasDetail === 1,
        nativeAmounts: asIndexAmounts(row.nativeAmounts),
        networkFees: asIndexAmounts(row.networkFees)
      })
    }
    if (rows.length < PAGE_SIZE) break
    after = rows[rows.length - 1].txid
  }
  // The sort is stable, so equal dates keep the txid order:
  return out.reverse().sort((a, b) => b.date - a.date)
}

/**
 * Reads transactions as the chain reported them, newest first.
 *
 * The core's own queries put the user's metadata, saved action and date on
 * top of these. An engine compares what it loads with the network and writes
 * it back, so it needs the document without them.
 */
export async function readChainTransactions(
  db: EdgeTxDatabase,
  log: EdgeLog,
  txids: string[]
): Promise<EdgeTx[]> {
  if (txids.length === 0) return []
  const rows = await db.runSql<ChainRow>`
    SELECT txid, date, json(doc) AS doc FROM ${db.tx_chain}
    WHERE txid IN (SELECT value FROM json_each(${JSON.stringify(txids)}))
    ORDER BY date DESC, txid DESC`
  return parseChainRows(rows, log)
}

/**
 * This wallet's transactions with no block, and those at or above a height,
 * as the chain reported them.
 */
export async function readUnsettledChain(
  db: EdgeTxDatabase,
  log: EdgeLog,
  minBlockHeight: number
): Promise<EdgeTx[]> {
  const rows = await db.runSql<ChainRow>`
    SELECT txid, date, json(doc) AS doc FROM ${db.tx_chain}
    WHERE block_height <= 0 OR block_height >= ${minBlockHeight}
    ORDER BY date DESC, txid DESC`
  return parseChainRows(rows, log)
}

/** A transaction the database will not take, and why. */
export interface RefusedTransaction {
  txid: string
  error: unknown
}

/**
 * Writes transactions together, and one at a time when that fails.
 *
 * The core checks every transaction in a batch, so a single malformed one
 * refuses all of them. Returns the ones it refuses alone. Throws when the
 * database itself is failing, which says nothing about any transaction: a
 * plain write to `meta` tells the two apart.
 */
export async function writeTransactions(
  db: EdgeTxDatabase,
  log: EdgeLog,
  items: SplitTransaction[],
  write: (items: SplitTransaction[]) => Promise<void>
): Promise<RefusedTransaction[]> {
  if (items.length === 0) return []
  try {
    await write(items)
    return []
  } catch (batchError: unknown) {
    const refused: RefusedTransaction[] = []
    for (const item of items) {
      try {
        await write([item])
      } catch (error: unknown) {
        await db.putRows([{ table: 'meta', rows: [{ id: PROBE_KEY }] }])
        // The database works now, so a failure that has passed gets the
        // transaction another chance:
        try {
          await write([item])
        } catch (error: unknown) {
          refused.push({ txid: item.detail.txid, error })
        }
      }
    }
    // Only here, since a database that fails throws above, and the caller
    // logs that. Otherwise a batch that always fails would only look slow:
    log.warn(
      `Could not write ${items.length} transactions together, so wrote each alone:`,
      batchError
    )
    return refused
  }
}

/** The `meta` row written only to see whether the database takes a write. */
const PROBE_KEY = 'probe'

/** The `meta` row that holds the engine's own state. */
export const WALLET_META_KEY = 'wallet'

/**
 * The engine's own state, as a row.
 *
 * `WalletLocalData` is a blob and stays one: it is a few kilobytes of
 * counters and per-chain cursors that change together, so splitting it into
 * columns would buy nothing and cost a migration every time an engine adds a
 * field.
 */
export interface WalletMetaRow {
  id: string
  wallet: unknown
}
