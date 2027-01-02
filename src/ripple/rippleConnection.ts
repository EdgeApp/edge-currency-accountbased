import type { Client } from 'xrpl'

import { asyncStaggeredRace, timeout } from '../common/promiseUtils'

/**
 * How long a server has to open its socket, to answer our own `server_info`
 * request, or to finish closing. Also the wait before the next server starts.
 */
const CONNECT_TIMEOUT_MS = 5000

/**
 * The `connectionTimeout` for our xrpl clients: the longest delay `setTimeout`
 * accepts. When xrpl's own limit runs out it forgets the socket, and in the
 * app a late answer then opens a socket nobody can close. We enforce
 * `CONNECT_TIMEOUT_MS` ourselves, and `closeClient` ends the handshake.
 */
export const HANDSHAKE_LIMIT_MS = 2147483647

const LOST_RACE = 'Another XRP server was faster'
const LEFT_LIST = 'The XRP server has left the list'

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
  /** The current list, which can change at any time during the attempt. */
  getServers: () => string[]
  makeClient: (server: string) => Client

  /** Hears why each server failed, even when another one connects. */
  onServerError?: (server: string, error: unknown) => void

  /** Delays the first handshake. */
  startAfter?: Promise<void>
}

/**
 * Connects to the first usable server. Servers start in order: the next one
 * starts when the one before it fails, or has not connected
 * in `CONNECT_TIMEOUT_MS`.
 */
export function openRippleConnection(
  opts: RippleConnectionOptions
): RippleConnection {
  const connection: RippleConnection = {
    candidates: new Set(),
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
  const { getServers, makeClient, onServerError, startAfter } = opts
  await startAfter

  const checkOpen = (): void => {
    if (connection.isClosed) throw new Error('The XRP connection was closed')
  }
  const checkListed = (server: string): void => {
    if (!getServers().includes(server)) throw new Error(LEFT_LIST)
  }
  const makeAttempt = (server: string) => async () => {
    checkOpen()
    checkListed(server)
    // The race goes on to the next server when the newest one loses:
    if (connection.client != null) throw new Error(LOST_RACE)
    return await tryServer(
      connection,
      () => makeClient(server),
      () => checkListed(server)
    ).catch(error => {
      // A server we stopped, or that lost the race, did not fail:
      if (!connection.isClosed && connection.client == null) {
        onServerError?.(server, error)
      }
      throw error
    })
  }

  while (true) {
    const servers = getServers()
    if (servers.length === 0) throw new Error('No XRP servers')
    try {
      const client: Client = await asyncStaggeredRace(
        servers.map(makeAttempt),
        CONNECT_TIMEOUT_MS
      )
      checkOpen()
      return client
    } catch (error: unknown) {
      checkOpen()
      // Go on at once if the list has gained a server since:
      if (getServers().every(server => servers.includes(server))) throw error
    }
  }
}

/**
 * Makes the server's client the one in use, if it connects first.
 * Otherwise, closes the client and rejects.
 */
async function tryServer(
  connection: RippleConnection,
  makeClient: () => Client,
  checkListed: () => void
): Promise<Client> {
  const { candidates } = connection
  // Nothing may wait from the `isClosed` check in `raceServers` until the
  // client is in `candidates`, or a stop could miss the client:
  const client = makeClient()
  candidates.add(client)

  let timer: ReturnType<typeof setTimeout> | undefined
  const opening = new Promise<never>((resolve, reject) => {
    timer = setTimeout(() => {
      // An open socket is only waiting for its `server_info` reply:
      if (client.isConnected()) return
      reject(
        new Error(`The XRP server did not answer in ${CONNECT_TIMEOUT_MS}ms`)
      )
    }, CONNECT_TIMEOUT_MS)
  })

  try {
    await Promise.race([connectClient(client), opening])
    checkListed()
    // Whoever closes a candidate also removes it:
    if (!candidates.delete(client)) throw new Error(LOST_RACE)
    connection.client = client
    closeCandidates(connection)
    return client
  } catch (error: unknown) {
    if (candidates.delete(client)) closeClient(client).catch(() => {})
    throw error
  } finally {
    if (timer != null) clearTimeout(timer)
  }
}

/** Connects a client, and rejects unless the server is usable. */
async function connectClient(client: Client): Promise<void> {
  await client.connect()

  // `connect` also resolves when its `server_info` request fails.
  // Some servers leave out one of these fields, or both:
  if (
    client.isConnected() &&
    client.buildVersion == null &&
    client.networkID == null
  ) {
    await timeout(
      client.request({ command: 'server_info' }),
      CONNECT_TIMEOUT_MS
    )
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

  // A second socket can still open after this. When a socket closes while a
  // heartbeat ping waits for its answer, xrpl reconnects in a way
  // `disconnect` does not cancel:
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
    const appSocket = getAppSocket(client)
    disconnect()
    appSocket?.close()
  }
}

/**
 * The browser socket inside xrpl's `WSWrapper`, which the app uses for `ws`.
 * The wrapper's own `close` does nothing while the socket is connecting, and
 * Chromium holds back every later handshake to a server until that one ends.
 * Gives `undefined` in Node, where `disconnect` does end the handshake.
 */
function getAppSocket(client: Client): { close: () => void } | undefined {
  const { ws } = client.connection as unknown as {
    ws: { ws?: { close: () => void } } | null
  }
  return ws?.ws
}
