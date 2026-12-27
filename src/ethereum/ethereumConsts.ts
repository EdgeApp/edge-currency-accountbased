export const WEI_MULTIPLIER = 1000000000
export const GAS_PRICE_SANITY_CHECK = 30000 // 3000 Gwei (ethgasstation api reports gas prices with additional decimal place)
export const OPTIMAL_FEE_HIGH_MULTIPLIER = 0.75
export const NETWORK_FEES_POLL_MILLISECONDS = 60 * 10 * 1000 // 10 minutes
export const ROLLUP_FEE_PARAMS = 5 * 60 * 1000 // 5 minutes

/**
 * How many times a refresh retries a rate-limited call. `serialServers` repeats
 * the call at once and then waits 1, 2 and 4 seconds, so one refused call takes
 * 7 seconds, and calls made in sequence add up. The balance checker hands the
 * count to ethers, which spaces its retries itself.
 */
export const REFRESH_RATE_LIMIT_RETRIES = 3
