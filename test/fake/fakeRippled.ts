import http from 'http'
import { after, afterEach, before, beforeEach } from 'mocha'
import { createRequire } from 'module'
import type { AddressInfo, Socket } from 'net'
import WebSocket, { Server } from 'ws'
import type { Client, ClientOptions } from 'xrpl'

/**
 * How the server treats a new connection:
 *
 * - `answers`: opens the socket and answers requests.
 * - `closes`: opens the socket and closes it right away.
 * - `mute`: opens the socket, but never answers a request.
 * - `refuses`: answers the handshake with an error.
 * - `silent`: accepts the connection, but never answers the handshake.
 */
type FakeRippledMode = 'answers' | 'closes' | 'mute' | 'refuses' | 'silent'

/**
 * A local XRP server for an empty account.
 * Tests can change its public settings at any time.
 */
export class FakeRippled {
  mode: FakeRippledMode = 'answers'
  handshakeDelayMs = 0
  serverInfoDelayMs = 0

  /** The `server_info` fields that identify the server. */
  identity: { build_version?: string; network_id?: number } = {
    build_version: '2.3.0',
    network_id: 0
  }

  /** Every handshake a client has started, whatever became of it. */
  handshakes = 0

  /** Every socket that opened. */
  opened = 0

  /** Every command the server has received. */
  readonly commands: string[] = []

  private readonly pending = new Set<Socket>()
  private readonly sockets = new Set<Socket>()
  private readonly webSockets = new Set<WebSocket>()
  private httpServer: http.Server | undefined
  private port = 0

  get openSockets(): number {
    return this.webSockets.size
  }

  /** Handshakes without an answer that the client has not given up. */
  get pendingHandshakes(): number {
    return this.pending.size
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}`
  }

  /** Listens on a free port, or on the same port as the last time. */
  async start(): Promise<void> {
    const wsServer = new Server({ noServer: true })
    const httpServer = http.createServer()
    httpServer.on('connection', (socket: Socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
      socket.on('error', () => {})
    })
    httpServer.on('upgrade', (request, socket: Socket, head: Buffer) => {
      ++this.handshakes
      this.pending.add(socket)
      socket.on('close', () => this.pending.delete(socket))
      // Node keeps our half of the socket open when the client closes its own:
      socket.on('end', () => {
        if (this.pending.has(socket)) socket.destroy()
      })
      socket.resume()
      if (this.mode === 'silent') return
      if (this.mode === 'refuses') {
        socket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
        return
      }
      const open = (): void => {
        this.pending.delete(socket)
        wsServer.handleUpgrade(request, socket, head, ws => this.onOpen(ws))
      }
      if (this.handshakeDelayMs > 0) setTimeout(open, this.handshakeDelayMs)
      else open()
    })
    await new Promise<void>((resolve, reject) => {
      httpServer.on('error', reject)
      httpServer.listen(this.port, '127.0.0.1', resolve)
    })
    this.port = (httpServer.address() as AddressInfo).port
    this.httpServer = httpServer
  }

  /** Goes down, dropping every socket. `start` brings it back. */
  async stop(): Promise<void> {
    const { httpServer } = this
    if (httpServer == null) return
    this.httpServer = undefined
    const closed = new Promise<void>(resolve => {
      httpServer.close(() => resolve())
    })
    for (const socket of this.sockets) socket.destroy()
    await closed
  }

  /** Closes every open socket with a code of the server's own. */
  dropSockets(): void {
    for (const ws of this.webSockets) ws.close(1008, 'dropped')
  }

  private onOpen(ws: WebSocket): void {
    ++this.opened
    this.webSockets.add(ws)
    ws.on('close', () => this.webSockets.delete(ws))
    ws.on('error', () => {})
    ws.on('message', message => {
      const { id, command } = JSON.parse(String(message))
      this.commands.push(command)
      if (this.mode === 'mute') return
      const reply = (): void => {
        if (ws.readyState !== WebSocket.OPEN) return
        const result = this.getResult(command)
        ws.send(
          JSON.stringify({ id, status: 'success', type: 'response', result })
        )
      }
      if (command === 'server_info' && this.serverInfoDelayMs > 0) {
        setTimeout(reply, this.serverInfoDelayMs)
      } else reply()
    })
    if (this.mode === 'closes') ws.close(1008, 'go away')
  }

  private getResult(command: string): unknown {
    switch (command) {
      case 'account_info':
        return { account_data: { Balance: '0', Sequence: 1 } }
      case 'account_lines':
        return { lines: [] }
      case 'account_tx':
        return { transactions: [] }
      case 'fee':
        return { drops: { open_ledger_fee: '12' } }
      case 'server_info':
        return { info: { ...this.identity, validated_ledger: { seq: 90000 } } }
      default:
        return {}
    }
  }
}

/**
 * Makes servers for one `describe` block,
 * and takes them down after each test.
 */
export function useFakeRippled(): () => Promise<FakeRippled> {
  const servers: FakeRippled[] = []
  afterEach(async function () {
    for (const server of servers.splice(0)) await server.stop()
  })
  return async () => {
    const server = new FakeRippled()
    servers.push(server)
    await server.start()
    return server
  }
}

// The app runs xrpl on another socket than Node does. The `browser` field of
// xrpl's package.json makes our webpack build use xrpl's `WSWrapper` for `ws`.
// To do the same here, we need the copy of `ws` that xrpl itself loads:
const requireFromTest = createRequire(__filename)
const requireFromXrpl = createRequire(requireFromTest.resolve('xrpl'))

let AppClient: typeof Client | undefined

function loadAppClient(): typeof Client {
  const { cache } = requireFromXrpl
  const wsPath = requireFromXrpl.resolve('ws')

  // This needs npm to install that copy inside `node_modules/xrpl`. Otherwise
  // the root would be this repository, and our own modules would match too:
  const xrplRoot = wsPath.slice(0, wsPath.lastIndexOf('node_modules'))
  if (!/node_modules[/\\]xrpl[/\\]$/.test(xrplRoot)) {
    throw new Error(`xrpl has no copy of ws of its own: ${wsPath}`)
  }
  const isXrplModule = (path: string): boolean =>
    path.startsWith(xrplRoot) &&
    !path.slice(xrplRoot.length).startsWith('node_modules')
  requireFromXrpl('ws')

  // Load xrpl a second time, then put the first copy back,
  // so other tests keep the Node client:
  const saved = new Map<string, NodeModule | undefined>()
  saved.set(wsPath, cache[wsPath])
  for (const path of Object.keys(cache)) {
    if (isXrplModule(path)) saved.set(path, cache[path])
  }
  const forgetXrpl = (): void => {
    for (const path of Object.keys(cache)) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      if (isXrplModule(path)) delete cache[path]
    }
  }

  try {
    forgetXrpl()
    const wrapperPath = requireFromXrpl.resolve('./client/WSWrapper')
    requireFromXrpl(wrapperPath)
    // From here, xrpl's `require('ws')` gives the wrapper, as in the app:
    cache[wsPath] = cache[wrapperPath]
    return requireFromXrpl('./client').Client
  } finally {
    forgetXrpl()
    for (const [path, module] of saved) cache[path] = module
  }
}

/**
 * The real xrpl client on xrpl's own browser socket, as it runs in the app.
 * There, xrpl's `disconnect` does nothing to a socket that is connecting.
 * The `describe` block needs `useAppSocket`.
 */
export function makeAppClient(server: string, options?: ClientOptions): Client {
  AppClient ??= loadAppClient()
  const client = new AppClient(server, options)
  client.on('error', () => {})
  return client
}

/** Provides the global `WebSocket` that Node 20 lacks. */
export function useAppSocket(): void {
  const hadWebSocket = 'WebSocket' in global
  before(function () {
    if (!hadWebSocket)
      Object.assign(global, { WebSocket: requireFromXrpl('ws') })
  })
  after(function () {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    if (!hadWebSocket) delete (global as any).WebSocket
  })
}

/**
 * Shortens timers during each test of one `describe` block.
 * Takes one factor for every timer, or the new length for some lengths.
 * The default shortens `RETRY_WAIT_MS` in `RippleTools.ts` (10000) and
 * `REJOIN_MILLISECONDS` in `RippleEngine.ts` (1000). Change it with them.
 */
export function scaleTimers(
  scale: number | { [ms: number]: number } = { 10000: 20, 1000: 2 }
): void {
  const { setInterval, setTimeout } = global
  const scaleMs = (ms: number = 0): number =>
    typeof scale === 'number' ? ms * scale : scale[ms] ?? ms
  const wrap =
    (timer: Function) =>
    (callback: Function, ms?: number, ...args: unknown[]): unknown =>
      timer(callback, scaleMs(ms), ...args)

  beforeEach(function () {
    Object.assign(global, {
      setInterval: wrap(setInterval),
      setTimeout: wrap(setTimeout)
    })
  })
  afterEach(function () {
    Object.assign(global, { setInterval, setTimeout })
  })
}
