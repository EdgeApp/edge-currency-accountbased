import { EdgeTokenMap, EdgeTransaction } from 'edge-core-js/types'

import { normalizeAddress } from './utils'

/**
 * Migrates transaction data from currency code keys to tokenId keys, if necessary.
 * Old format: keyed by currency codes (e.g., "ETH", "USDC")
 * New format: keyed by tokenIds (e.g., "", "a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48")
 *
 * `renamedCurrencyCodes` maps codes the network used before a rename to
 * the tokenId ("" for the native asset) whose data they hold, so data saved
 * under an old code is not dropped, and data saved under a code another
 * token took later is not handed to that token.
 *
 * A store written across a rename can hold the same asset under both codes.
 * `merge` combines the two values for that tokenId; without it the later
 * code's value replaces the earlier one.
 */
export function migrateCurrencyCodeToTokenId<T>(
  data: Record<string, T> | undefined,
  nativeCurrencyCode: string,
  tokenMap: EdgeTokenMap,
  renamedCurrencyCodes: { [currencyCode: string]: string } = {},
  merge?: (existing: T, incoming: T, tokenId: string) => T
): Record<string, T> | undefined {
  if (data == null) {
    return data
  }

  // Check if migration is needed - if data already has empty string key, it's already migrated
  if (data[''] != null) {
    return data
  }

  const migrated: Record<string, T> = {}

  for (const [currencyCode, value] of Object.entries(data)) {
    let newKey: string

    const renamedTokenId = renamedCurrencyCodes[currencyCode]
    if (renamedTokenId != null) {
      newKey = renamedTokenId
    } else if (currencyCode === nativeCurrencyCode) {
      // Native currency maps to empty string
      newKey = ''
    } else {
      // Find tokenId in tokenMap that matches this currency code
      const tokenId = Object.keys(tokenMap).find(
        tid => tokenMap[tid]?.currencyCode === currencyCode
      )

      if (tokenId != null) {
        newKey = tokenId
      } else {
        // No matching token found
        continue
      }
    }

    const existing = migrated[newKey]
    migrated[newKey] =
      existing != null && merge != null ? merge(existing, value, newKey) : value
  }

  return migrated
}

export interface TransactionStore {
  txIdList?: { [tokenId: string]: string[] }
  txIdMap?: { [tokenId: string]: { [txid: string]: number } }
  transactionList?: { [tokenId: string]: EdgeTransaction[] }
}

/**
 * Migrates a wallet's saved transaction list and txid indexes from currency
 * code keys to tokenId keys.
 *
 * When two codes map to one tokenId, their transaction lists are merged and
 * that token's indexes are rebuilt from the merged list, since each code's
 * indexes pointed into its own list. A token whose indexes collided but
 * whose list was not saved loses those indexes, so they never describe a
 * list the wallet does not hold.
 */
export function migrateTransactionStore(
  store: TransactionStore,
  nativeCurrencyCode: string,
  tokenMap: EdgeTokenMap,
  renamedCurrencyCodes: { [currencyCode: string]: string }
): TransactionStore {
  const collidedTokenIds = new Set<string>()
  const keepLater = <T>(existing: T, incoming: T, tokenId: string): T => {
    collidedTokenIds.add(tokenId)
    return incoming
  }

  const txIdList = migrateCurrencyCodeToTokenId(
    store.txIdList,
    nativeCurrencyCode,
    tokenMap,
    renamedCurrencyCodes,
    keepLater
  )
  const txIdMap = migrateCurrencyCodeToTokenId(
    store.txIdMap,
    nativeCurrencyCode,
    tokenMap,
    renamedCurrencyCodes,
    keepLater
  )
  const transactionList = migrateCurrencyCodeToTokenId(
    store.transactionList,
    nativeCurrencyCode,
    tokenMap,
    renamedCurrencyCodes,
    (existing, incoming, tokenId) => {
      collidedTokenIds.add(tokenId)
      return [...existing, ...incoming]
    }
  )

  const droppedTokenIds = new Set<string>()
  for (const tokenId of collidedTokenIds) {
    const transactions: EdgeTransaction[] | undefined =
      transactionList?.[tokenId]
    if (transactionList == null || transactions == null) {
      droppedTokenIds.add(tokenId)
      continue
    }
    const index = indexTransactions(transactions)
    transactionList[tokenId] = index.transactions
    if (txIdList != null) txIdList[tokenId] = index.txIdList
    if (txIdMap != null) txIdMap[tokenId] = index.txIdMap
  }

  return {
    txIdList: omitKeys(txIdList, droppedTokenIds),
    txIdMap: omitKeys(txIdMap, droppedTokenIds),
    transactionList
  }
}

export interface TransactionIndex {
  transactions: EdgeTransaction[]
  txIdList: string[]
  txIdMap: { [txid: string]: number }
}

/**
 * Builds a token's saved transaction list and its txid indexes from a list
 * that may repeat a txid, such as one merged from two currency codes.
 * A repeated txid keeps the copy with the higher block height; on a tie the
 * later copy wins, since a merge lists the later code's save last. The list
 * is ordered newest first, matching the engine's own sort.
 */
export function indexTransactions(
  transactions: EdgeTransaction[]
): TransactionIndex {
  const byTxid = new Map<string, EdgeTransaction>()
  for (const tx of transactions) {
    const txid = normalizeAddress(tx.txid)
    const saved = byTxid.get(txid)
    if (saved == null || tx.blockHeight >= saved.blockHeight) {
      byTxid.set(txid, tx)
    }
  }

  const sorted = [...byTxid.values()].sort((a, b) => b.date - a.date)
  const txIdList = sorted.map(tx => normalizeAddress(tx.txid))
  const txIdMap: { [txid: string]: number } = {}
  txIdList.forEach((txid, index) => {
    txIdMap[txid] = index
  })
  return { transactions: sorted, txIdList, txIdMap }
}

const omitKeys = <T>(
  data: { [key: string]: T } | undefined,
  keys: Set<string>
): { [key: string]: T } | undefined => {
  if (data == null || keys.size === 0) return data
  const out: { [key: string]: T } = {}
  for (const [key, value] of Object.entries(data)) {
    if (!keys.has(key)) out[key] = value
  }
  return out
}
