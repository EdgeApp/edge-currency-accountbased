import { assert } from 'chai'
import {
  EdgeCurrencyEngine,
  EdgeFetchOptions,
  EdgeFetchResponse,
  JsonObject,
  makeFakeIo
} from 'edge-core-js'
import { afterEach, beforeEach, describe, it } from 'mocha'
import type { WalletEventData } from 'react-native-monero'
import { base64 } from 'rfc4648'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { currencyInfo } from '../../src/monero/moneroInfo'
import {
  makeCurrencyEngine,
  makeCurrencyTools,
  MoneroTools
} from '../../src/monero/MoneroTools'
import {
  EDGE_MONERO_LWS_SERVER,
  EDGE_MONERO_SERVER,
  MoneroNetworkInfo
} from '../../src/monero/moneroTypes'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { makeRecordingLog } from '../fake/fakeLog'

// All values here are made up:
const EDGE_SETTING = 'setting-1'
const BIRTHDAY_HEIGHT = 3000123

// The longest wait between two polls of a wallet that is not open yet:
const RETRY_MS = 5000

/** Lets everything run that waits for no timer. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; ++i) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

interface FakeClock {
  /** Runs each timer that is due in this time, in order. */
  passTime: (ms: number) => Promise<void>
  restore: () => void
}

/** Replaces the timers and `Date.now`, so time passes only in `passTime`. */
function installFakeClock(): FakeClock {
  const { clearTimeout, setTimeout } = global
  const { now } = Date
  const timers = new Map<number, { dueMs: number; callback: () => void }>()
  let nowMs = now()
  let lastId = 0

  global.setTimeout = ((callback: () => void, ms: number = 0) => {
    timers.set(++lastId, { callback, dueMs: nowMs + ms })
    return lastId
  }) as unknown as typeof setTimeout
  global.clearTimeout = ((id: number) => {
    timers.delete(id)
  }) as unknown as typeof clearTimeout
  Date.now = () => nowMs

  return {
    async passTime(ms) {
      const endMs = nowMs + ms
      await settle()
      while (true) {
        const [next] = [...timers]
          .filter(([, { dueMs }]) => dueMs <= endMs)
          .sort(([, a], [, b]) => a.dueMs - b.dueMs)
        if (next == null) break
        const [id, { callback, dueMs }] = next
        timers.delete(id)
        nowMs = Math.max(nowMs, dueMs)
        callback()
        await settle()
      }
      nowMs = endMs
    },
    restore() {
      Object.assign(global, { clearTimeout, setTimeout })
      Date.now = now
    }
  }
}

interface NativeCall {
  name: string
  args: string[]
}

interface FakeLibrary {
  /** Every call, in the order the library got them. */
  calls: NativeCall[]
  callsOf: (name: string) => string[][]
  countListeners: () => number
  /** Gives the error of a call that should fail. Tests can replace it. */
  getError: (call: NativeCall) => Error | undefined
  /** Stops answering, until the returned function is called. */
  hold: () => () => void
  io: object
  /** Asks for a request over Nym, as the library does for an open wallet. */
  requestOverNym: (requestId: string, url: string) => void
}

/** Runs its calls one at a time, in the order they are sent. */
function makeFakeLibrary(methodNames: string[]): FakeLibrary {
  const listeners = new Set<(event: WalletEventData) => void>()
  let queue: Promise<unknown> = Promise.resolve()

  const out: FakeLibrary = {
    calls: [],
    callsOf: name =>
      out.calls.filter(call => call.name === name).map(call => call.args),
    countListeners: () => listeners.size,
    getError: () => undefined,
    hold() {
      let release = (): void => {}
      const held = new Promise<void>(resolve => {
        release = resolve
      })
      queue = queue.then(async () => await held)
      return release
    },
    io: {
      async callMonero(name: string, args: string[]): Promise<string> {
        const call = { name, args }
        out.calls.push(call)
        const result = queue.then(() => {
          const error = out.getError(call)
          if (error != null) throw error
          return name === 'getWalletStatus'
            ? JSON.stringify({ networkHeight: 0, syncedHeight: 0 })
            : '{}'
        })
        queue = result.catch(() => {})
        return await result
      },
      documentDirectory: '/documents',
      methodNames,
      on(_name: string, listener: (event: WalletEventData) => void) {
        listeners.add(listener)
        return () => listeners.delete(listener)
      }
    },
    requestOverNym(requestId, url) {
      const event = {
        data: JSON.stringify({
          bodyBase64: '',
          headers: {},
          method: 'POST',
          url
        }),
        eventName: 'nymFetchRequest',
        walletId: requestId
      } as unknown as WalletEventData
      listeners.forEach(listener => listener(event))
    }
  }
  return out
}

interface WalletOptions {
  backend?: 'lws' | 'monerod'
  userSettings?: JsonObject
}

interface TestWallet {
  engine: EdgeCurrencyEngine
  stop: () => Promise<void>
}

interface Harness {
  library: FakeLibrary
  lines: string[]
  /** Each request that left over `io.fetch`. */
  requests: Array<{ url: string; useNym: boolean }>
  /** Starts another wallet and polls it like the core does. */
  startWallet: (opts?: WalletOptions) => Promise<TestWallet>
  tools: MoneroTools
}

/** Stops each wallet of a test, also when the test fails. */
const cleanups: Array<() => Promise<void>> = []

/** One `MoneroTools` for several wallets, over a fake native library. */
async function makeHarness(methodNames: string[] = []): Promise<Harness> {
  const { log, warnings: lines } = makeRecordingLog()
  const library = makeFakeLibrary(methodNames)
  const requests: Harness['requests'] = []
  const env = {
    builtinTokens: {},
    currencyInfo,
    initOptions: { edgeApiKey: EDGE_SETTING },
    io: {
      ...makeFakeIo(),
      async fetch(
        url: string,
        opts: EdgeFetchOptions = {}
      ): Promise<EdgeFetchResponse> {
        requests.push({ url, useNym: opts.privacy === 'nym' })
        return {
          arrayBuffer: async () => new ArrayBuffer(0),
          json: async () => ({
            new_address: false,
            start_height: BIRTHDAY_HEIGHT
          }),
          ok: true,
          status: 200
        } as unknown as EdgeFetchResponse
      }
    },
    log,
    nativeIo: { monero: library.io },
    networkInfo: {
      edgeLwsServer: EDGE_MONERO_LWS_SERVER,
      networkType: 'MAINNET'
    }
  } as unknown as PluginEnvironment<MoneroNetworkInfo>
  const tools = await makeCurrencyTools(env)
  let walletCount = 0

  return {
    library,
    lines,
    requests,
    async startWallet({ backend = 'lws', userSettings = {} } = {}) {
      const number = ++walletCount
      const { disklet } = makeFakeIo()
      const engine = await makeCurrencyEngine(
        env,
        tools,
        {
          id: base64.stringify(new Uint8Array(32).fill(number)),
          type: 'wallet:monero',
          keys: {
            moneroAddress: `address-${number}`,
            moneroSpendKeyPublic: `spend-public-${number}`,
            moneroViewKeyPrivate: `view-${number}`,
            moneroViewKeyPublic: `view-public-${number}`
          }
        },
        {
          callbacks: fakeEngineCallbacks,
          customTokens: {},
          enabledTokenIds: [],
          log,
          seenTxCheckpoint: undefined,
          userSettings,
          walletLocalDisklet: disklet,
          walletLocalEncryptedDisklet: disklet,
          walletSettings: { backend }
        }
      )
      const privateKeys = {
        dataKey: base64.stringify(new Uint8Array(32).fill(100 + number)),
        moneroBirthdayHeight: BIRTHDAY_HEIGHT,
        moneroKey: `seed-${number}`,
        moneroSpendKeyPrivate: `spend-${number}`,
        moneroSpendKeyPublic: `spend-public-${number}`
      }

      let running = true
      let timer: ReturnType<typeof setTimeout> | undefined
      const poll = async (): Promise<void> => {
        const delay = (await engine.syncNetwork?.({ privateKeys })) ?? 0
        if (running) timer = setTimeout(runPoll, delay)
      }
      const runPoll = (): void => {
        poll().catch(error => lines.push(`POLL FAILED ${String(error)}`))
      }
      const stop = async (): Promise<void> => {
        if (!running) return
        running = false
        if (timer != null) clearTimeout(timer)
        await engine.killEngine()
        await settle()
      }
      cleanups.push(stop)

      await engine.startEngine()
      runPoll()
      await settle()
      return { engine, stop }
    },
    tools
  }
}

const NYM = { networkPrivacy: 'nym' }

describe('Monero wallet servers', function () {
  let clock: FakeClock

  beforeEach(function () {
    clock = installFakeClock()
  })

  afterEach(async function () {
    try {
      for (const cleanup of cleanups.splice(0)) await cleanup()
    } finally {
      clock.restore()
    }
  })

  describe('shared Nym listener', function () {
    const ENABLE_LIGHT = ['true', EDGE_MONERO_LWS_SERVER]
    const ENABLE_FULL = ['true', EDGE_MONERO_SERVER]
    const DISABLE = ['false', '']

    // An open wallet has one listener for its own events. The Nym listener
    // comes on top of these:
    const NYM_LISTENER = 1

    /** Fails unless one request of the library gets exactly one answer. */
    async function assertAnswered({
      library,
      requests
    }: Harness): Promise<void> {
      const url = `${EDGE_MONERO_SERVER}/get_info`
      requests.length = 0
      library.requestOverNym('request-1', url)
      await settle()
      assert.deepEqual(requests, [{ url, useNym: true }])
      assert.deepEqual(library.callsOf('resolveFetch'), [
        ['request-1', '200', '']
      ])
      assert.deepEqual(library.callsOf('rejectFetch'), [])
    }

    it('goes when the last wallet stops', async function () {
      const { library, startWallet } = await makeHarness()
      const wallet = await startWallet({ userSettings: NYM })
      assert.equal(library.countListeners(), 1 + NYM_LISTENER)

      await wallet.stop()
      assert.equal(library.countListeners(), 0)
      assert.deepEqual(library.callsOf('setNymEnabled'), [
        ENABLE_LIGHT,
        DISABLE
      ])
    })

    it('stays while another wallet uses it', async function () {
      const harness = await makeHarness()
      const { library, startWallet } = harness
      const first = await startWallet({ userSettings: NYM })
      await startWallet({ backend: 'monerod', userSettings: NYM })

      await first.stop()
      assert.equal(library.countListeners(), 1 + NYM_LISTENER)
      assert.deepEqual(library.callsOf('setNymEnabled'), [
        ENABLE_LIGHT,
        ENABLE_FULL
      ])
      await assertAnswered(harness)
    })

    const stops = [
      { title: 'the stop of the last one', error: undefined },
      { title: 'a failing stop of the last one', error: new Error('No stop') }
    ]
    for (const { title, error } of stops) {
      it(`stays for a wallet that starts during ${title}`, async function () {
        const harness = await makeHarness()
        const { library, startWallet } = harness
        const first = await startWallet({ userSettings: NYM })
        library.getError = ({ name, args }) =>
          name === 'setNymEnabled' && args[0] === 'false' ? error : undefined

        const release = library.hold()
        await first.stop()
        await startWallet({ backend: 'monerod', userSettings: NYM })
        // Both calls are on their way, and neither is done:
        assert.deepEqual(library.callsOf('setNymEnabled'), [
          ENABLE_LIGHT,
          DISABLE,
          ENABLE_FULL
        ])
        assert.equal(library.callsOf('openWallet').length, 1)

        release()
        await settle()
        assert.equal(library.callsOf('openWallet').length, 2)
        assert.equal(library.callsOf('setNymEnabled').length, 3)
        assert.equal(library.countListeners(), 1 + NYM_LISTENER)
        await assertAnswered(harness)
      })
    }

    it('goes when a start during the stop fails', async function () {
      const harness = await makeHarness()
      const { library, startWallet } = harness
      const first = await startWallet({ userSettings: NYM })
      library.getError = ({ name, args }) =>
        name === 'setNymEnabled' && args[0] === 'true'
          ? new Error('No start')
          : undefined

      const release = library.hold()
      await first.stop()
      await startWallet({ backend: 'monerod', userSettings: NYM })
      release()
      await settle()
      assert.deepEqual(library.callsOf('setNymEnabled'), [
        ENABLE_LIGHT,
        DISABLE,
        ENABLE_FULL
      ])
      assert.equal(library.callsOf('openWallet').length, 1)
      assert.equal(library.countListeners(), 0)

      // The wallet opens at a later poll, and the listener is back:
      library.getError = () => undefined
      await clock.passTime(RETRY_MS)
      assert.equal(library.callsOf('openWallet').length, 2)
      assert.equal(library.countListeners(), 1 + NYM_LISTENER)
      await assertAnswered(harness)
    })
  })
})
