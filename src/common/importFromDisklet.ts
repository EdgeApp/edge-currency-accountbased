import { toFixed } from 'biggystring'
import { asJSON, asMaybe, asNumber, asObject, asUnknown } from 'cleaners'
import { Disklet } from 'disklet'
import {
  EdgeLog,
  EdgeTransaction,
  EdgeTxDatabase,
  JsonObject
} from 'edge-core-js/types'

import {
  RefusedTransaction,
  SplitTransaction,
  splitTransaction,
  txStoreTables,
  WALLET_META_KEY,
  writeTransactions
} from './txStore'
import {
  asWalletLocalData,
  DATA_STORE_FILE,
  TRANSACTION_STORE_FILE,
  TXID_LIST_FILE,
  TXID_MAP_FILE
} from './types'

/**
 * Moving a wallet's JSON files into its rows, once.
 *
 * The only module that knows the files' shapes. It runs before the engine
 * loads anything, and writes a marker row when it is done; with the marker
 * there, the files are never read again. An entry that cannot be stored is
 * logged and left out, and never keeps the wallet from starting. They are never written either --
 * the core hands them out read-only -- and a resync deletes them, through
 * `deleteLegacyFiles`, so a forgotten history cannot come back.
 *
 * The files stay on disk after the import. A login can get a temporary
 * database, which is deleted at logout, and deleting the files then would
 * lose what the wallet's own database has not imported. A database that has
 * to be rebuilt reads them again too, and for memos and transaction keys
 * recorded at broadcast there is no other copy on this device. The balances
 * and cursors in them are old by then, and the next sync brings them up to
 * date.
 */

/** The `meta` row whose presence means the import has run. */
export const IMPORT_KEY = 'import'
const IMPORT_VERSION = 1

/** The `meta` row counting the starts that could not read the files. */
const ATTEMPTS_KEY = 'importAttempts'
const asAttemptsRow = asObject({ count: asNumber })

/**
 * Starts that may fail on an unreadable file. The last one goes on without
 * it, so a damaged file cannot keep a wallet from ever starting.
 */
const MAX_READ_ATTEMPTS = 3

const DEFAULT_CHUNK_SIZE = 250
const MAX_LOGGED_LOSSES = 20

export interface ImportFromDiskletOptions {
  txDatabase: EdgeTxDatabase
  legacyDisklet: Disklet
  log: EdgeLog
  pluginId: string

  /**
   * The key a file's asset maps to, for files from before transactions were
   * keyed by token id: the currency code becomes `''` or the token's id, and
   * a code with no token here becomes nothing, and is dropped.
   */
  tokenKeyFor: (currencyCode: string) => string | undefined

  /** True for the id of a token this wallet knows. */
  isTokenId: (key: string) => boolean

  /** Changes a transaction before it is stored, to leave something behind. */
  prepareTransaction?: (transaction: EdgeTransaction) => EdgeTransaction

  /**
   * Picks what stays of the state's `otherData` when an entry was lost and
   * the rest of the state starts over. Never a query cursor.
   */
  keepOtherData?: (otherData: unknown) => JsonObject | undefined

  /** Transactions written per database transaction. */
  chunkSize?: number

  /**
   * Files to delete once the import is done, for an engine whose files hold
   * something that must not outlive it. Deleted on every load until they are
   * gone, so a kill between the marker and the delete cannot leave them.
   */
  deleteAfterImport?: string[]
}

/** Something the files held that did not reach the rows. */
interface Loss {
  what: string
  reason: unknown
}

export async function importFromDisklet(
  opts: ImportFromDiskletOptions
): Promise<void> {
  const {
    txDatabase: db,
    legacyDisklet,
    log,
    pluginId,
    prepareTransaction = transaction => transaction,
    keepOtherData = () => undefined,
    chunkSize = DEFAULT_CHUNK_SIZE,
    deleteAfterImport = []
  } = opts

  const deleteImported = async (): Promise<void> => {
    if (deleteAfterImport.length === 0) return
    // The history is safe by now, so a failure here does not stop the wallet
    // from starting. The next load tries again:
    try {
      const listing = await legacyDisklet.list('txEngineFolder')
      await Promise.all(
        deleteAfterImport
          .filter(path => path in listing)
          .map(async path => await legacyDisklet.delete(path))
      )
    } catch (error: unknown) {
      log.error('Could not delete imported files:', error)
    }
  }

  await db.defineTables(txStoreTables)
  const [marker] = await db.getRows([
    { table: 'meta', keys: [IMPORT_KEY, ATTEMPTS_KEY] }
  ])
  if (marker.rows[0] != null) return await deleteImported()

  const attempt = (asMaybe(asAttemptsRow)(marker.rows[1])?.count ?? 0) + 1
  const losses: Loss[] = []

  /**
   * A disk that cannot be read is not a wallet with no files, so let the
   * error out before the marker is written, and the next start tries again.
   * On the last attempt, the file counts as lost instead.
   */
  const readOrRetry = async <T>(
    what: string,
    read: () => Promise<T>
  ): Promise<T | undefined> => {
    try {
      return await read()
    } catch (error: unknown) {
      if (attempt >= MAX_READ_ATTEMPTS) {
        losses.push({ what, reason: error })
        return
      }
      // First, since the count below can fail too, with an error of its own:
      log.error(
        `Could not read ${what} on attempt ${attempt} of ${MAX_READ_ATTEMPTS}:`,
        error
      )
      await db.putRows([
        { table: 'meta', rows: [{ id: ATTEMPTS_KEY, count: attempt }] }
      ])
      throw error
    }
  }

  const listing = await readOrRetry(
    'txEngineFolder',
    async () => await legacyDisklet.list('txEngineFolder')
  )

  /** One file, cleaned in its own `try`, so a torn one blocks nothing else. */
  const readFile = async <T>(
    path: string,
    clean: (text: string) => T
  ): Promise<T | undefined> => {
    if (listing == null || !(path in listing)) return
    const text = await readOrRetry(
      path,
      async () => await legacyDisklet.getText(path)
    )
    if (text == null) return
    try {
      return clean(text)
    } catch (error: unknown) {
      losses.push({ what: path, reason: error })
    }
  }

  const walletLocalData = await readFile(
    DATA_STORE_FILE,
    asJSON(asWalletLocalData)
  )
  // `txidList.json` and `txidMap.json` are indexes of this one, rebuilt from
  // the rows on load, so nothing reads them:
  const file = await readFile(TRANSACTION_STORE_FILE, asJSON(asUnknown))
  const { groups, unknownCodes } = groupByTxid(file, opts, losses)

  const refuse = ({ txid, error }: RefusedTransaction): void => {
    losses.push({ what: txid, reason: error })
  }
  let imported = 0
  for (let start = 0; start < groups.length; start += chunkSize) {
    const items: SplitTransaction[] = []
    for (const assets of groups.slice(start, start + chunkSize)) {
      try {
        items.push(
          splitTransaction(
            assets.map(([safeTokenId, tx]) => [
              safeTokenId,
              prepareTransaction(tx)
            ]),
            pluginId
          )
        )
      } catch (error: unknown) {
        refuse({ txid: assets[0][1].txid, error })
      }
    }

    const refused = await writeTransactions(db, log, items, async batch => {
      await db.batchWrite({
        saveTxs: batch.flatMap(item => item.txs),
        // Only under keys that have none: a kill and a retry must not
        // overwrite what the engine wrote in between.
        putRowsIfAbsent: [
          { table: 'txDetail', rows: batch.map(item => item.detail) }
        ]
      })
    })
    refused.forEach(refuse)
    imported += items.length - refused.length
  }

  // The state holds each chain's query cursors, which say everything before
  // them is stored. With something lost that is not true, so leave the state
  // out: the wallet starts as after a resync, and the network fills the gap.
  const keepState = walletLocalData != null && losses.length === 0
  let wallet = keepState ? walletLocalData : undefined
  if (walletLocalData != null && !keepState) {
    const otherData = keepOtherData(walletLocalData.otherData)
    if (otherData != null) wallet = asWalletLocalData({ otherData })
  }
  await db.batchWrite({
    putRowsIfAbsent:
      wallet == null
        ? []
        : [{ table: 'meta', rows: [{ id: WALLET_META_KEY, wallet }] }],
    // Only now, with every transaction that can be stored in its row:
    putRows: [
      { table: 'meta', rows: [{ id: IMPORT_KEY, version: IMPORT_VERSION }] }
    ],
    removeRows: [{ table: 'meta', keys: [ATTEMPTS_KEY] }]
  })

  if (imported > 0 || keepState) {
    log(`Imported ${imported} transactions from disk`)
  }
  for (const [code, count] of unknownCodes) {
    // No network query can bring these back, so they do not reset the state:
    log.error(
      `Could not import ${count} transactions of ${code}, which is not a token here`
    )
  }
  if (losses.length > 0) {
    log.error(
      `Could not import ${losses.length} legacy entries, so the wallet syncs from the start:`,
      ...losses
        .slice(0, MAX_LOGGED_LOSSES)
        .flatMap(({ what, reason }) => [`${what}:`, reason])
    )
  }

  // Only now that the marker is down, so the file is never needed again:
  await deleteImported()
}

/**
 * Makes the legacy files unreachable, for a resync.
 *
 * All four, and `walletLocalData.json` most of all: it holds each chain's
 * query cursors, and handing those back to a resynced wallet would claim
 * progress over an empty store.
 */
export async function deleteLegacyFiles(legacyDisklet: Disklet): Promise<void> {
  await Promise.all(
    [
      TRANSACTION_STORE_FILE,
      TXID_LIST_FILE,
      TXID_MAP_FILE,
      DATA_STORE_FILE
    ].map(async path => await legacyDisklet.delete(path))
  )
}

interface LegacyTransactions {
  /** One list of assets per transaction. */
  groups: Array<Array<[string, EdgeTransaction]>>
  /** How many transactions each unknown currency code held. */
  unknownCodes: Map<string, number>
}

/**
 * The transaction file, as one list of assets per transaction.
 *
 * The file holds one `EdgeTransaction` per asset, keyed by token id -- or by
 * currency code, in files older than that -- and a row holds them all.
 */
function groupByTxid(
  file: unknown,
  opts: ImportFromDiskletOptions,
  losses: Loss[]
): LegacyTransactions {
  const { isTokenId, tokenKeyFor } = opts
  const unknownCodes = new Map<string, number>()
  if (file === undefined) return { groups: [], unknownCodes }
  if (file === null || typeof file !== 'object' || Array.isArray(file)) {
    losses.push({ what: TRANSACTION_STORE_FILE, reason: 'not an object' })
    return { groups: [], unknownCodes }
  }

  const out = new Map<string, Array<[string, EdgeTransaction]>>()
  for (const [key, list] of Object.entries(file)) {
    if (!Array.isArray(list)) {
      losses.push({
        what: `${TRANSACTION_STORE_FILE}: "${key}"`,
        reason: 'not a list'
      })
      continue
    }

    // A file with a `''` list is keyed by token id. One without is older and
    // keyed by currency code, or holds token transactions alone:
    const isTokenKey =
      '' in file ||
      isTokenId(key) ||
      list.some((tx: Partial<EdgeTransaction> | null) => tx?.tokenId === key)
    const safeTokenId = isTokenKey ? key : tokenKeyFor(key)
    if (safeTokenId == null) {
      if (list.length > 0) unknownCodes.set(key, list.length)
      continue
    }

    // An engine could file a token's transactions under an address of the
    // token instead of its id. Those carry the id themselves:
    const isKnownKey = safeTokenId === '' || isTokenId(safeTokenId)

    for (const tx of list as Array<EdgeTransaction | null>) {
      if (typeof tx?.txid !== 'string') {
        losses.push({
          what: `${TRANSACTION_STORE_FILE}: "${key}"`,
          reason: 'a transaction has no txid'
        })
        continue
      }
      const assetId =
        !isKnownKey && tx.tokenId != null && isTokenId(tx.tokenId)
          ? tx.tokenId
          : safeTokenId
      const assets = out.get(tx.txid) ?? []
      assets.push([assetId, fillLegacyTransaction(tx, assetId)])
      out.set(tx.txid, assets)
    }
  }
  return { groups: [...out.values()], unknownCodes }
}

/**
 * An amount in whole units. Older engines could record a part of one, which
 * no chain has and the database refuses.
 */
function wholeAmount<T>(amount: T): T | string {
  return typeof amount === 'string' && /^-?\d*\.\d+$/.test(amount)
    ? toFixed(amount, 0, 0)
    : amount
}

/**
 * Fills in what an older engine did not write.
 *
 * The file held whatever `EdgeTransaction` was at the time it was saved, and
 * the old load path used it as it was. `networkFees`, `memos`,
 * `ourReceiveAddresses`, `isSend` and `tokenId` all arrived later, and the
 * conversion to rows needs them.
 */
function fillLegacyTransaction(
  tx: EdgeTransaction,
  safeTokenId: string
): EdgeTransaction {
  const raw = tx as Partial<EdgeTransaction>
  return {
    ...tx,
    nativeAmount: wholeAmount(tx.nativeAmount),
    networkFee: wholeAmount(tx.networkFee),
    parentNetworkFee: wholeAmount(tx.parentNetworkFee),
    // Where `groupByTxid` files it decides:
    tokenId: safeTokenId === '' ? null : safeTokenId,
    isSend:
      typeof raw.isSend === 'boolean'
        ? tx.isSend
        : String(raw.nativeAmount ?? '').startsWith('-'),
    memos: Array.isArray(raw.memos) ? tx.memos : [],
    signedTx: raw.signedTx ?? '',
    networkFees: Array.isArray(raw.networkFees) ? tx.networkFees : [],
    ourReceiveAddresses: Array.isArray(raw.ourReceiveAddresses)
      ? tx.ourReceiveAddresses
      : []
  }
}
