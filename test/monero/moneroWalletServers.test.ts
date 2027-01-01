import { assert } from 'chai'
import {
  EdgeCurrencyEngine,
  EdgeFetchOptions,
  EdgeFetchResponse,
  EdgeSpendInfo,
  EdgeTransaction,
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

/** What the library answers, where the engine reads it. */
const ANSWERS: { [name: string]: object } = {
  broadcastTransaction: { txKey: 'tx-key-1' },
  createTransaction: { fee: '10', signedTxHex: 'signed-1', txid: 'txid-1' },
  getWalletStatus: {
    balance: '1000',
    networkHeight: 0,
    syncedHeight: 0,
    unlockedBalance: '1000'
  }
}

/** Runs its calls one at a time, in the order they are sent. */
function makeFakeLibrary(methodNames: string[]): FakeLibrary {
  const listeners = new Set<(event: WalletEventData) => void>()
  // The open wallets that have a signed transaction. A close forgets it:
  const signedWallets = new Set<string>()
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
          const [walletId] = args
          if (name === 'createTransaction') signedWallets.add(walletId)
          if (name === 'closeWallet') signedWallets.delete(walletId)
          if (name === 'broadcastTransaction' && !signedWallets.has(walletId)) {
            throw new Error('No pending transaction to broadcast')
          }
          return JSON.stringify(ANSWERS[name] ?? {})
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
  birthdayHeight?: number
  userSettings?: JsonObject
}

interface TestWallet {
  engine: EdgeCurrencyEngine
  stop: () => Promise<void>
}

interface Harness {
  /** Runs before each answer of `io.fetch`. Tests can replace it. */
  beforeAnswer: () => Promise<void>
  library: FakeLibrary
  lines: string[]
  /** Each request that left over `io.fetch`. */
  requests: Array<{ url: string; useNym: boolean }>
  /** The height in each answer of `io.fetch`. Tests can replace it. */
  startHeight: number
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
        await out.beforeAnswer()
        return {
          arrayBuffer: async () => new ArrayBuffer(0),
          json: async () => ({
            new_address: false,
            start_height: out.startHeight,
            blockchain_height: 0,
            locked_funds: '0',
            scanned_block_height: 0,
            scanned_height: 0,
            total_received: '0',
            total_sent: '0',
            transaction_height: 0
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

  const out: Harness = {
    beforeAnswer: async () => {},
    library,
    lines,
    requests,
    startHeight: BIRTHDAY_HEIGHT,
    async startWallet({
      backend = 'lws',
      birthdayHeight = BIRTHDAY_HEIGHT,
      userSettings = {}
    } = {}) {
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
        moneroBirthdayHeight: birthdayHeight,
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
  return out
}

const NYM = { networkPrivacy: 'nym' }
const SERVER_A = 'https://light-a.example.com'
const SERVER_B = 'https://light-b.example.com'
const POLL_MS = 1000

const light = (server: string, networkPrivacy = 'nym'): WalletOptions => ({
  userSettings: {
    enableCustomServers: true,
    moneroLightwalletServer: server,
    networkPrivacy
  }
})

/** Lists the server of each `openWallet` call. */
const listOpened = ({ library }: Harness): string[] =>
  library.callsOf('openWallet').map(args => args[args.length - 1])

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

  describe('engine that stops during a start', function () {
    const OFF = { networkPrivacy: 'none' }

    /** Makes each answer of `io.fetch` wait, until the returned function runs. */
    const holdAnswers = (harness: Harness): (() => void) => {
      let release = (): void => {}
      const held = new Promise<void>(resolve => {
        release = resolve
      })
      harness.beforeAnswer = async () => await held
      return release
    }

    it('ends it after the login', async function () {
      const harness = await makeHarness()
      const { library, requests, startWallet } = harness
      const release = holdAnswers(harness)
      harness.startHeight = 0
      const { engine } = await startWallet({
        birthdayHeight: 0,
        userSettings: NYM
      })
      await engine.changeUserSettings(OFF)
      release()
      await settle()
      harness.startHeight = BIRTHDAY_HEIGHT
      await clock.passTime(2 * POLL_MS)

      // The first start asks for no height, and does not switch Nym on:
      const url = `${EDGE_MONERO_LWS_SERVER}/login`
      assert.deepEqual(requests, [
        { url, useNym: true },
        { url, useNym: false }
      ])
      assert.deepEqual(library.callsOf('setNymEnabled'), [['false', '']])
      assert.deepEqual(listOpened(harness), [EDGE_MONERO_LWS_SERVER])
    })

    it('ends it after the request for the height', async function () {
      const harness = await makeHarness()
      const { library, startWallet } = harness
      const release = holdAnswers(harness)
      const { engine } = await startWallet({
        backend: 'monerod',
        birthdayHeight: 0,
        userSettings: NYM
      })
      await engine.changeUserSettings(OFF)
      release()
      await clock.passTime(2 * POLL_MS)
      assert.deepEqual(library.callsOf('setNymEnabled'), [['false', '']])
      assert.deepEqual(listOpened(harness), [EDGE_MONERO_SERVER])
    })

    it('ends a start that waits for a close', async function () {
      const harness = await makeHarness()
      const { library, startWallet } = harness
      const { engine, stop } = await startWallet(light(SERVER_A))
      const release = library.hold()
      await engine.changeUserSettings(light(SERVER_B).userSettings ?? {})
      await clock.passTime(POLL_MS)
      await stop()
      release()
      await clock.passTime(2 * POLL_MS)
      assert.deepEqual(listOpened(harness), [SERVER_A])
      assert.equal(library.callsOf('closeWallet').length, 1)
    })

    it('sends no login for a start that waits for a close', async function () {
      const { library, requests, startWallet } = await makeHarness()
      const { engine, stop } = await startWallet({ userSettings: NYM })
      const release = library.hold()
      await engine.changeUserSettings(OFF)
      await clock.passTime(POLL_MS)
      await stop()
      requests.length = 0
      release()
      await clock.passTime(2 * POLL_MS)
      assert.deepEqual(requests, [])
    })

    it('leaves the last settings after two changes during a close', async function () {
      const harness = await makeHarness()
      const { library, startWallet } = harness
      const { engine } = await startWallet(light(SERVER_A))
      const release = library.hold()
      await engine.changeUserSettings(light(SERVER_B).userSettings ?? {})
      await clock.passTime(POLL_MS)
      await engine.changeUserSettings(
        light(SERVER_B, 'none').userSettings ?? {}
      )
      await clock.passTime(POLL_MS)
      release()
      await clock.passTime(3 * POLL_MS)

      const opened = listOpened(harness)
      assert.deepEqual([...new Set(opened)], [SERVER_A, SERVER_B])
      // The last one stays open:
      assert.equal(library.callsOf('closeWallet').length, opened.length - 1)
      assert.equal(
        library.calls[library.calls.length - 1].name,
        'getWalletStatus'
      )
      assert.deepEqual(library.callsOf('setNymEnabled').pop(), ['false', ''])
    })

    it('logs one line and no failure', async function () {
      const { library, lines, startWallet } = await makeHarness()
      const release = library.hold()
      const wallet = await startWallet()
      await wallet.stop()
      release()
      await settle()
      assert.deepEqual(
        lines.filter(line => line.includes('FAILURE')),
        []
      )
      assert.equal(
        lines.filter(line =>
          line.endsWith('init: start ended, the engine stopped')
        ).length,
        1
      )
    })
  })

  describe('call on a stopped engine', function () {
    const spendInfo: EdgeSpendInfo = {
      spendTargets: [{ nativeAmount: '100', publicAddress: 'address-9' }],
      tokenId: null
    }

    for (const methodNames of [['hasWalletServers'], []]) {
      const title = `${
        methodNames.length > 0 ? 'with' : 'without'
      } hasWalletServers`

      /** Starts a wallet with Nym, signs a transaction and stops it again. */
      const makeStopped = async (): Promise<
        Harness & { engine: EdgeCurrencyEngine; transaction: EdgeTransaction }
      > => {
        const harness = await makeHarness(methodNames)
        const { engine, stop } = await harness.startWallet(light(SERVER_A))
        // This loads the balance, which makeSpend needs:
        await engine.getMaxSpendable?.(spendInfo)
        const transaction = await engine.makeSpend(spendInfo)
        await stop()
        assert.equal(harness.library.countListeners(), 0)
        harness.library.calls.length = 0
        return { ...harness, engine, transaction }
      }

      /** Stops the engine again, which frees all that the call took. */
      const assertFreed = async (
        { library }: Harness,
        engine: EdgeCurrencyEngine
      ): Promise<void> => {
        assert.equal(library.callsOf('openWallet').length, 1)
        assert.deepEqual(library.callsOf('closeWallet'), [])
        assert.equal(library.countListeners(), 2)

        await engine.killEngine()
        await settle()
        assert.equal(library.callsOf('closeWallet').length, 1)
        assert.equal(library.countListeners(), 0)
        assert.deepEqual(library.callsOf('setNymEnabled').pop(), ['false', ''])
      }

      it(`opens the wallet for a whole send, ${title}`, async function () {
        const { engine, ...harness } = await makeStopped()
        assert.equal(await engine.getMaxSpendable?.(spendInfo), '990')
        const tx = await engine.makeSpend(spendInfo)
        assert.equal(tx.signedTx, 'signed-1')
        const sent = await engine.broadcastTx(tx)
        assert.equal(sent.txSecret, 'tx-key-1')
        await assertFreed(harness, engine)
      })

      it(`opens the wallet for makeSpend, ${title}`, async function () {
        const { engine, ...harness } = await makeStopped()
        // A stop clears the unlocked balance, and only a status brings it back:
        const error = await engine.makeSpend(spendInfo).catch(error => error)
        assert.equal(error.name, 'PendingFundsError')
        await assertFreed(harness, engine)
      })

      it(`opens the wallet for broadcastTx, ${title}`, async function () {
        const { engine, transaction, ...harness } = await makeStopped()
        // The wallet opens, but the stop has closed it in between, so the
        // library no longer has the transaction:
        const error = await engine
          .broadcastTx(transaction)
          .catch(error => error)
        assert.include(error.message, 'No pending transaction to broadcast')
        await assertFreed(harness, engine)
      })

      it(`opens the wallet while it still closes, ${title}`, async function () {
        const harness = await makeHarness(methodNames)
        const { library, startWallet } = harness
        const { engine, stop } = await startWallet(light(SERVER_A))
        const release = library.hold()
        await stop()
        const max = engine.getMaxSpendable?.(spendInfo)
        release()
        assert.equal(await max, '990')
        assert.equal(library.callsOf('openWallet').length, 2)
        assert.equal(library.callsOf('closeWallet').length, 1)
      })
    }
  })
})
