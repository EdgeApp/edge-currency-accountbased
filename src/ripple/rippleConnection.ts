import type { Client } from 'xrpl'

import { timeout } from '../common/promiseUtils'

/** How long a server has to open its socket, or to finish closing it. */
const CONNECT_TIMEOUT_MS = 5000

/**
 * The `connectionTimeout` for our xrpl clients: the longest delay `setTimeout`
 * accepts. When xrpl's own limit runs out it forgets the socket, and in the
 * app a late answer then opens a socket nobody can close. We enforce
 * `CONNECT_TIMEOUT_MS` ourselves, and close the late socket in `closeClient`.
 */
export const HANDSHAKE_LIMIT_MS = 2147483647

/** One attempt to connect, and the client it produced. */
export interface RippleConnection {
  /** The client in use, once one connects. */
  client?: Client

  /** The clients that are connecting now. */
  candidates: Set<Client>

  isClosed: boolean

  /** Settles for every attempt, closed ones included. */
  ready: Promise<Client>
}

interface RippleConnectionOptions {
  servers: string[]
  makeClient: (server: string) => Client

  /** Delays the first handshake. */
  startAfter?: Promise<void>

  timeoutMs?: number
}

/**
 * Connects to the first usable server. Servers start in order: the next one
 * starts when the one before it fails, or has not connected in `timeoutMs`.
 */
export function openRippleConnection(
  opts: RippleConnectionOptions
): RippleConnection {
  const candidates = new Set<Client>()
  const connection: RippleConnection = {
    candidates,
    isClosed: false,
    // Replaced below, since the race needs the connection to exist:
    ready: new Promise(() => {})
  }
  connection.ready = raceServers(connection, opts)
  // Nobody has to wait for an attempt:
  connection.ready.catch(() => {})
  return connection
}

/** Closes every socket, including ones that open later. Never rejects. */
export async function closeRippleConnection(
  connection: RippleConnection
): Promise<void> {
  connection.isClosed = true
  closeCandidates(connection)
  if (connection.client != null) await closeClient(connection.client)
}

async function raceServers(
  connection: RippleConnection,
  opts: RippleConnectionOptions
): Promise<Client> {
  const {
    servers,
    makeClient,
    startAfter,
    timeoutMs = CONNECT_TIMEOUT_MS
  } = opts
  await startAfter

  let lastError: unknown = new Error('No XRP servers')
  let onWin = (): void => {}
  const won = new Promise<void>(resolve => {
    onWin = resolve
  })

  const attempts: Array<Promise<void>> = []
  for (const server of servers) {
    if (connection.isClosed || connection.client != null) break
    const attempt = tryServer(
      connection,
      async () => makeClient(server),
      timeoutMs
    ).then(onWin, error => {
      lastError = error
    })
    attempts.push(attempt)
    await timeout(Promise.race([attempt, won]), timeoutMs).catch(() => {})
  }
  await Promise.race([won, Promise.all(attempts)])

  if (connection.isClosed) throw new Error('The XRP connection was closed')
  if (connection.client == null) throw lastError
  return connection.client
}

/**
 * Makes the server's client the one in use, if it connects first.
 * Otherwise, closes the client and rejects.
 */
async function tryServer(
  connection: RippleConnection,
  makeClient: () => Promise<Client>,
  timeoutMs: number
): Promise<void> {
  const { candidates } = connection
  const client = await makeClient()
  candidates.add(client)

  let timer: ReturnType<typeof setTimeout> | undefined
  const opening = new Promise<never>((resolve, reject) => {
    timer = setTimeout(() => {
      // An open socket is only waiting for its `server_info` reply:
      if (client.isConnected()) return
      reject(new Error(`The XRP server did not answer in ${timeoutMs}ms`))
    }, timeoutMs)
  })

  try {
    await Promise.race([connectClient(client, timeoutMs), opening])
    // Whoever closes a candidate also removes it:
    if (!candidates.delete(client)) throw new Error('Another server was faster')
    connection.client = client
    closeCandidates(connection)
  } catch (error: unknown) {
    if (candidates.delete(client)) closeClient(client).catch(() => {})
    throw error
  } finally {
    if (timer != null) clearTimeout(timer)
  }
}

/** Connects a client, and rejects unless the server is usable. */
async function connectClient(client: Client, timeoutMs: number): Promise<void> {
  await client.connect()

  // `connect` also resolves when its `server_info` request fails.
  // Some servers leave out one of these fields, or both:
  if (
    client.isConnected() &&
    client.buildVersion == null &&
    client.networkID == null
  ) {
    await timeout(client.request({ command: 'server_info' }), timeoutMs)
  }
  if (!client.isConnected()) {
    throw new Error('The XRP server closed the connection')
  }
}

function closeCandidates(connection: RippleConnection): void {
  const { candidates } = connection
  for (const client of candidates) closeClient(client).catch(() => {})
  candidates.clear()
}

/**
 * Closes a client for good. Waits only for a socket that is open, since
 * xrpl's `disconnect` may never settle while the client is connecting.
 */
async function closeClient(client: Client): Promise<void> {
  const disconnect = (): void => {
    client.disconnect().catch(() => {})
  }

  // A socket that is still connecting can open later:
  client.connection.on('connected', disconnect)

  // When the server closes the socket with a code of its own, xrpl plans to
  // reconnect right after this event, and `disconnect` cancels the plan:
  client.connection.on('disconnected', () => {
    Promise.resolve()
      .then(disconnect)
      .catch(() => {})
  })

  if (client.isConnected()) {
    await timeout(client.disconnect(), CONNECT_TIMEOUT_MS).catch(() => {})
  } else {
    disconnect()
  }
}
