import { Socket } from 'net'

/**
 * Keeps a test that runs the core on this machine.
 *
 * The core opens its change-server socket with the global `WebSocket`, so
 * this replaces that with one that supports no subscriptions, which makes
 * the core poll instead. Any other connection has to be to a local server:
 * the rest are refused and listed.
 */
export function installNetworkGuard(): {
  refused: string[]
  restore: () => void
} {
  const refused: string[] = []
  const realConnect = Socket.prototype.connect
  const realWebSocket = globalThis.WebSocket

  function guardedConnect(this: Socket, ...args: any[]): Socket {
    // Node passes its own pre-parsed arguments as one array:
    const [first, second] = Array.isArray(args[0]) ? args[0] : args
    const host: unknown =
      typeof first === 'object' ? first.host ?? 'localhost' : second
    if (typeof host === 'string' && !/^(127\.|localhost$|::1$)/.test(host)) {
      refused.push(host)
      throw new Error(`This test may not connect to ${host}`)
    }
    return Reflect.apply(realConnect, this, args)
  }
  Socket.prototype.connect = guardedConnect
  const fakeWebSocket: any = FakeChangeSocket
  globalThis.WebSocket = fakeWebSocket

  return {
    refused,
    restore() {
      Socket.prototype.connect = realConnect
      globalThis.WebSocket = realWebSocket
    }
  }
}

class FakeChangeSocket extends EventTarget {
  binaryType = 'arraybuffer'

  constructor() {
    super()
    setTimeout(() => this.dispatchEvent(new Event('open')), 0)
  }

  send(text: string): void {
    const { id, method, params } = JSON.parse(text)
    const result =
      method === 'subscribe' ? params.map(() => NOT_SUPPORTED) : undefined
    const data = JSON.stringify({ jsonrpc: '2.0', id, result })
    setTimeout(
      () => this.dispatchEvent(new MessageEvent('message', { data })),
      0
    )
  }

  close(): void {
    this.dispatchEvent(new Event('close'))
  }
}

/** The change server's answer for an address it cannot watch. */
const NOT_SUPPORTED = -1
