import type { ApiPromise } from '@polkadot/api'
import { EventEmitter } from 'events'

export interface FakePolkadotNode {
  api: ApiPromise
  /** Opens the socket and loads the API, as when the node answers. */
  connect: () => void
  /** Closes the socket from the node's side. */
  drop: () => void
  /** Opens the socket without loading the API. */
  openSocket: () => void
  /** Reports an error, as polkadot.js does for a socket or a failed load. */
  fail: (error: Error) => void
  /** True once something closed this API. */
  isDisconnected: () => boolean
}

/**
 * A stand-in for `ApiPromise` with its connection state and events. A test
 * adds the node calls it needs through `methods`.
 */
export function makeFakePolkadotNode(methods: object = {}): FakePolkadotNode {
  const emitter = new EventEmitter()
  let isConnected = false
  let isDisconnected = false
  let isLoaded = false

  const drop = (): void => {
    isConnected = false
    emitter.emit('disconnected')
  }
  const openSocket = (): void => {
    isConnected = true
    emitter.emit('connected')
  }
  const api = {
    consts: {
      balances: { existentialDeposit: { toString: () => '1000000000' } }
    },
    get isConnected() {
      return isConnected
    },
    on: (type: string, listener: () => void) => emitter.on(type, listener),
    disconnect: async () => {
      isDisconnected = true
      if (isConnected) drop()
    }
  }
  Object.assign(api, methods)

  return {
    api: api as unknown as ApiPromise,
    connect() {
      openSocket()
      if (isLoaded) return
      isLoaded = true
      emitter.emit('ready')
    },
    drop,
    fail: error => emitter.emit('error', error),
    isDisconnected: () => isDisconnected,
    openSocket
  }
}
