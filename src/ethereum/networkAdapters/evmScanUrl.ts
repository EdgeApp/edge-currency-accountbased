import parse from 'url-parse'

/**
 * The hostname of Blockscout's hosted API, which indexes many chains behind
 * one origin and bills per API key. Every other Blockscout is an instance
 * someone runs for a single chain, reachable at its own origin without a key.
 */
export const BLOCKSCOUT_PRO_HOST = 'api.blockscout.com'

/**
 * The URL for one evmscan-family command against `server`.
 *
 * The three server shapes differ only in how the chain is named. Etherscan's
 * v2 API multiplexes its chains behind `etherscan.io` and takes `chainid`;
 * Blockscout's hosted API does the same behind `api.blockscout.com` and takes
 * `chain_id`; a self-hosted Blockscout serves one chain from its own origin
 * and takes neither, so its command is the whole query string.
 *
 * `cmd` is the query a caller built, starting with `?`. The multiplexed
 * routes have already opened the query with the chain parameter, so its `?`
 * becomes an `&` there.
 */
export function makeEvmScanUrl(
  server: string,
  cmd: string,
  chainId: number
): string {
  const query = cmd.startsWith('?') ? cmd.replace('?', '&') : cmd

  if (isEtherscanHost(server)) {
    return `${server}/v2/api?chainid=${chainId}${query}`
  }
  if (isBlockscoutProHost(server)) {
    return `${server}/v2/api?chain_id=${chainId}${query}`
  }
  return `${server}/api${cmd}`
}

/**
 * True when `server` is Etherscan itself (`etherscan.io` or one of its
 * subdomains), the only host that issued `etherscanApiKey`. The match is on
 * the parsed hostname, so a lookalike such as `etherscan.io.example.com`
 * does not count.
 */
export function isEtherscanHost(server: string): boolean {
  const hostname = getServerHostname(server)
  return hostname === 'etherscan.io' || hostname.endsWith('.etherscan.io')
}

/**
 * True when `server` is Blockscout's hosted API, the only host that issued
 * `blockscoutApiKey`. A self-hosted Blockscout instance does not count.
 */
export function isBlockscoutProHost(server: string): boolean {
  return getServerHostname(server) === BLOCKSCOUT_PRO_HOST
}

/**
 * The hostname of a configured server. A `cors-` prefix (the marker that
 * routes a request through `engineFetch`) is not part of the URL.
 */
function getServerHostname(server: string): string {
  return parse(server.replace(/^cors-/, '')).hostname.toLowerCase()
}
