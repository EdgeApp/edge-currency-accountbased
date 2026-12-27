import { EdgeFetchFunction } from 'edge-core-js/types'
import { ethers } from 'ethers'
import parse from 'url-parse'

const DRPC_HOSTNAME = 'lb.drpc.org'

/**
 * Where to send a request, and what must go in its headers.
 * Matches the `ConnectionInfo` type an ethers provider accepts.
 */
export interface RpcConnection {
  url: string
  headers?: { [header: string]: string }
}

/**
 * Moves the dRPC API key from the server URL to the header dRPC reads it from,
 * so the key stays out of anything that records URLs. Other servers are
 * returned as is.
 */
export function getRpcConnection(server: string): RpcConnection {
  const parsed = parse(server, {}, true)
  const { dkey, ...query } = parsed.query
  if (parsed.hostname !== DRPC_HOSTNAME || dkey == null) return { url: server }

  parsed.set('query', query)
  return { url: parsed.toString(), headers: { 'Drpc-Key': dkey } }
}

/**
 * Makes an ethers provider for an EVM server. Every provider must come from
 * here, since a plain server URL would put the dRPC key back in requests.
 * With a chain ID, the provider refuses replies from a server on another chain.
 * Without one, it asks the server for its chain once.
 */
export function makeRpcProvider(
  server: string,
  chainId?: number
): ethers.providers.JsonRpcProvider {
  const connection = getRpcConnection(server)
  return chainId == null
    ? new ethers.providers.StaticJsonRpcProvider(connection)
    : new ethers.providers.JsonRpcProvider(connection, chainId)
}

/**
 * Wraps a fetch function for EVM servers, so the dRPC key travels in a header.
 */
export function makeEvmFetch(
  engineFetch: EdgeFetchFunction
): EdgeFetchFunction {
  return async (input, init) => {
    if (typeof input !== 'string') return await engineFetch(input, init)

    const { url, headers } = getRpcConnection(input)
    return await engineFetch(
      url,
      headers == null
        ? init
        : { ...init, headers: { ...init?.headers, ...headers } }
    )
  }
}
