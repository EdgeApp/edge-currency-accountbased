import { EdgeTokenMap } from 'edge-core-js/types'

/**
 * Migrates transaction data from currency code keys to tokenId keys, if necessary.
 * Old format: keyed by currency codes (e.g., "ETH", "USDC")
 * New format: keyed by tokenIds (e.g., "", "a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48")
 */
export function migrateCurrencyCodeToTokenId<T>(
  data: Record<string, T> | undefined,
  nativeCurrencyCode: string,
  tokenMap: EdgeTokenMap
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

    // Native currency maps to empty string
    if (currencyCode === nativeCurrencyCode) {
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

    migrated[newKey] = value
  }

  return migrated
}
