import { add } from 'biggystring'
import { PendingFundsError } from 'edge-core-js/types'

import {
  ZcashBalances,
  ZcashNetworkInfo,
  ZcashUserSettings
} from './zcashTypes'

type LightwalletdServer = ZcashNetworkInfo['rpcNode']

/**
 * The server a synchronizer should use, or the custom entry that kept one
 * from being chosen.
 */
export type LightwalletdPick =
  | { server: LightwalletdServer; rejectedEntry?: undefined }
  | { server?: undefined; rejectedEntry: string }

/**
 * The spendable balance reported to the GUI: every shielded pool's available
 * value. Transparent funds are excluded (they get autoshielded).
 */
export function computeAvailableZatoshi(balances: ZcashBalances): string {
  return add(
    add(balances.saplingAvailableZatoshi, balances.orchardAvailableZatoshi),
    balances.ironwoodAvailableZatoshi
  )
}

/**
 * Turns a custom server entry (a bare host, host:port, or an http(s) URL with
 * an optional trailing slash) into `<scheme>://<host>:<port>`. An IPv6 host
 * needs brackets. The scheme defaults to https and its port to 443, while http
 * needs an explicit port. Returns undefined for anything else.
 */
export function normalizeLightwalletdUrl(
  entry: string
): { url: string; port: number } | undefined {
  const match = entry
    .trim()
    .match(/^(?:(https?):\/\/)?(\[[\da-f:.]+\]|[^\s/:?#@[\]]+)(?::(\d+))?\/?$/i)
  if (match == null) return

  const [, scheme = 'https', host, portText = '443'] = match
  if (scheme.toLowerCase() === 'http' && match[3] == null) return
  const port = parseInt(portText, 10)
  if (port < 1 || port > 65535) return

  return {
    url: `${scheme.toLowerCase()}://${host.toLowerCase()}:${port}`,
    port
  }
}

/**
 * Chooses the lightwalletd server a synchronizer connects to: the first
 * custom server when custom servers are on with a non-empty list, otherwise
 * `rpcNode` (the built-in default or its info-server override). A custom list
 * never falls back to `rpcNode`: an invalid first entry comes back as
 * `rejectedEntry` with no server, so the caller does not sync until the
 * settings change.
 */
export function pickLightwalletdServer(
  rpcNode: LightwalletdServer,
  settings: ZcashUserSettings
): LightwalletdPick {
  const { enableCustomServers, customServers } = settings
  if (!enableCustomServers || customServers.length === 0) {
    return { server: rpcNode }
  }

  const [entry] = customServers
  const normalized = normalizeLightwalletdUrl(entry)
  if (normalized == null) return { rejectedEntry: entry }

  // zcash-native uses a defaultHost containing "://" as the full indexer URI:
  return {
    server: {
      networkName: rpcNode.networkName,
      defaultHost: normalized.url,
      defaultPort: normalized.port
    }
  }
}

/**
 * The server as `<scheme>://<host>:<port>`, for log lines.
 */
export function describeLightwalletdServer(server: LightwalletdServer): string {
  const { defaultHost, defaultPort } = server
  return defaultHost.includes('://')
    ? defaultHost
    : `https://${defaultHost}:${defaultPort}`
}

/**
 * A pick result for log lines: the server URL, or a note that the entry is
 * invalid. The entry itself is left out, since it can hold credentials.
 */
export function describeLightwalletdPick(pick: LightwalletdPick): string {
  return pick.server != null
    ? describeLightwalletdServer(pick.server)
    : 'invalid custom server entry'
}

/**
 * How long to wait before trying a synchronizer again after `failures`
 * consecutive backoff steps (failed starts or invalid-entry checks): 2 s,
 * doubling per step, at most 60 s.
 */
export function synchronizerRetryDelay(failures: number): number {
  return Math.min(2000 * 2 ** (failures - 1), 60000)
}

/**
 * Error fragments zingolib returns when the wallet cannot build a spend yet
 * because its scan has not finished. Scan progress can read 100% while some
 * ranges are only scanned without witness mapping, so these can still appear
 * after the sync status reports done.
 */
const NOT_YET_SPENDABLE_FRAGMENTS = [
  'No sync data',
  'Sync incomplete',
  'shard store checkpoint not found',
  'Must scan blocks first'
]

/**
 * How zcash-native 0.2.0 reports a migration it cannot plan: zingolib's
 * "Wallet error." with the reason left out. Android passes the text as is,
 * and iOS wraps it as `ZcashError.Internal(message: "Wallet error.")`. A
 * failure of the migration itself keeps its reason after the period, so the
 * match is on the end of the message.
 */
const BARE_WALLET_ERROR = /Wallet error\.("\))?$/

/**
 * Maps a zingolib "not spendable yet" failure to `PendingFundsError`, so the
 * app shows the wait-for-sync message instead of a generic failure. Returns
 * undefined for any other error.
 */
export function asZcashPendingSpendError(
  error: unknown
): PendingFundsError | undefined {
  const message = error instanceof Error ? error.message : String(error)
  const isNotYetSpendable = NOT_YET_SPENDABLE_FRAGMENTS.some(fragment =>
    message.includes(fragment)
  )
  if (!isNotYetSpendable) return undefined
  // No message: the app shows its own localized not-spendable copy for an
  // empty PendingFundsError.
  return new PendingFundsError('')
}

/**
 * `asZcashPendingSpendError` for the Orchard to Ironwood migration calls.
 * Planning a migration fails only for missing scan data, so there the bare
 * wallet error means "not spendable yet" too. On an ordinary send it could be
 * anything, so it stays unmapped.
 */
export function asZcashPendingMigrationError(
  error: unknown
): PendingFundsError | undefined {
  const message = error instanceof Error ? error.message : String(error)
  if (BARE_WALLET_ERROR.test(message)) return new PendingFundsError('')
  return asZcashPendingSpendError(error)
}
