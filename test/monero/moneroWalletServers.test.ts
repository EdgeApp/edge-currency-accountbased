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
import { base64, base64url } from 'rfc4648'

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
  dataKey?: string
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

/**
 * One `MoneroTools` for several wallets, over a fake native library. By
 * default this library keeps a server for each wallet.
 */
async function makeHarness(
  methodNames: string[] = ['hasWalletServers']
): Promise<Harness> {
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
      dataKey,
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
        dataKey:
          dataKey ?? base64.stringify(new Uint8Array(32).fill(100 + number)),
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
const NODE_A = 'https://node-a.example.com'
const NODE_B = 'https://node-b.example.com'
const POLL_MS = 1000

const light = (server: string, networkPrivacy = 'nym'): WalletOptions => ({
  userSettings: {
    enableCustomServers: true,
    moneroLightwalletServer: server,
    networkPrivacy
  }
})
const full = (server: string, networkPrivacy = 'nym'): WalletOptions => ({
  backend: 'monerod',
  userSettings: {
    enableCustomMonerod: true,
    monerodServer: server,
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
        { library, tools }: Harness,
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
        tools.claimServer({
          backend: 'lws',
          daemonAddress: SERVER_B,
          useNym: true
        })()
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

  describe('one server at a time with Nym', function () {
    const WAITING =
      'Error: Waiting for another Monero wallet to close: this version of the Monero library uses one server at a time with Nym'

    /** Lists the log lines of a waiting wallet, without what precedes them. */
    const listWaits = ({ lines }: Harness): string[] =>
      lines
        .filter(line => line.includes(WAITING))
        .map(line => line.slice(line.indexOf('init: ')))

    it('waits before the first request of a wallet', async function () {
      const harness = await makeHarness([])
      const { library, requests, startWallet } = harness
      await startWallet(light(SERVER_A))
      const callCount = library.calls.length

      // With this server, a start begins with a login:
      await startWallet({ userSettings: NYM })
      assert.equal(library.calls.length, callCount)
      assert.deepEqual(requests, [])
      assert.deepEqual(listWaits(harness), [
        `init: FAILURE opening wallet (attempt 1): ${WAITING}`,
        `init: FAILURE lifecycle error: ${WAITING}`
      ])

      // The open wallet still gets its answers:
      const url = `${SERVER_A}/get_address_txs`
      library.requestOverNym('request-1', url)
      await settle()
      assert.deepEqual(requests, [{ url, useNym: true }])
      assert.deepEqual(library.callsOf('resolveFetch'), [
        ['request-1', '200', '']
      ])
    })

    it('limits the attempts and log lines of a waiting wallet', async function () {
      const harness = await makeHarness([])
      const { requests, startWallet } = harness
      await startWallet(light(SERVER_A))
      await startWallet({ userSettings: NYM })

      await clock.passTime(120 * 1000)
      const expected: string[] = []
      for (const attempt of [1, 13, 25]) {
        expected.push(
          `init: FAILURE opening wallet (attempt ${attempt}): ${WAITING}`,
          `init: FAILURE lifecycle error: ${WAITING}`
        )
      }
      assert.deepEqual(listWaits(harness), expected)
      assert.deepEqual(requests, [])
      assert.deepEqual(listOpened(harness), [SERVER_A])
    })

    it('opens the waiting wallet once the other one has closed', async function () {
      const harness = await makeHarness([])
      const { library, requests, startWallet } = harness
      const first = await startWallet(light(SERVER_A, 'none'))
      await startWallet({ userSettings: NYM })

      const release = library.hold()
      await first.stop()
      await clock.passTime(2 * RETRY_MS)
      assert.equal(library.callsOf('closeWallet').length, 1)
      assert.deepEqual(listOpened(harness), [SERVER_A])
      assert.deepEqual(requests, [])

      release()
      await clock.passTime(RETRY_MS)
      assert.deepEqual(listOpened(harness), [SERVER_A, EDGE_MONERO_LWS_SERVER])
      assert.deepEqual(requests, [
        { url: `${EDGE_MONERO_LWS_SERVER}/login`, useNym: true }
      ])
    })

    it('opens the waiting wallet after a failed close', async function () {
      const harness = await makeHarness([])
      const { library, startWallet } = harness
      const first = await startWallet(light(SERVER_A))
      await startWallet(light(SERVER_B))
      library.getError = ({ name }) =>
        name === 'closeWallet' ? new Error('No close') : undefined

      await first.stop()
      await clock.passTime(RETRY_MS)
      assert.deepEqual(listOpened(harness), [SERVER_A, SERVER_B])
    })

    const failures = [
      { title: 'setting', failing: 'setLwsApiKey' },
      { title: 'start of Nym', failing: 'setNymEnabled' },
      { title: 'open', failing: 'openWallet' }
    ]
    for (const { title, failing } of failures) {
      it(`accepts a different server after a failed ${title}`, async function () {
        const harness = await makeHarness([])
        const { library, lines, startWallet } = harness
        library.getError = ({ name }) =>
          name === failing ? new Error('No start') : undefined
        await startWallet(light(SERVER_A))

        // This failure has no limit, and its next attempt is a second later:
        await clock.passTime(3 * POLL_MS)
        assert.equal(library.callsOf(failing).length >= 4, true)
        assert.equal(
          lines.filter(line => line.includes('lifecycle error: ')).length,
          4
        )

        library.getError = () => undefined
        library.calls.length = 0
        await startWallet(light(SERVER_B))
        assert.deepEqual(listOpened(harness), [SERVER_B])
        assert.deepEqual(listWaits(harness), [])
      })
    }

    it('accepts a different server after a stop during the start', async function () {
      const harness = await makeHarness([])
      const { library, startWallet } = harness
      const release = library.hold()
      const first = await startWallet(light(SERVER_A))
      await first.stop()
      release()
      await settle()
      assert.deepEqual(listOpened(harness), [])

      await startWallet(light(SERVER_B))
      assert.deepEqual(listOpened(harness), [SERVER_B])
      assert.deepEqual(listWaits(harness), [])
    })

    it('restarts a wallet with a changed server', async function () {
      const harness = await makeHarness([])
      const { library, startWallet } = harness
      const { engine } = await startWallet(light(SERVER_A))

      // The next poll comes while the wallet still closes:
      const release = library.hold()
      await engine.changeUserSettings(light(SERVER_B).userSettings ?? {})
      await clock.passTime(POLL_MS)
      assert.deepEqual(listOpened(harness), [SERVER_A])

      release()
      await clock.passTime(POLL_MS)
      assert.deepEqual(listOpened(harness), [SERVER_A, SERVER_B])
      assert.deepEqual(listWaits(harness), [])
    })

    it('claims again when Nym is switched on during the start', async function () {
      const harness = await makeHarness([])
      const { library, startWallet } = harness
      await startWallet(full(NODE_A, 'none'))
      const release = library.hold()
      const { engine } = await startWallet(light(SERVER_A, 'none'))
      await engine.changeUserSettings(light(SERVER_A).userSettings ?? {})
      release()
      await clock.passTime(2 * POLL_MS)

      // The wallet opens once, with Nym:
      assert.deepEqual(listOpened(harness), [NODE_A, SERVER_A])
      assert.deepEqual(library.callsOf('setNymEnabled').pop(), [
        'true',
        SERVER_A
      ])
      await startWallet(light(SERVER_B, 'none'))
      assert.deepEqual(listOpened(harness), [NODE_A, SERVER_A])
      assert.equal(listWaits(harness).length, 2)
    })

    it('claims again when Nym is switched off during the start', async function () {
      const harness = await makeHarness([])
      const { library, startWallet } = harness
      const release = library.hold()
      const { engine } = await startWallet(light(SERVER_A))
      await engine.changeUserSettings(
        light(SERVER_A, 'none').userSettings ?? {}
      )
      release()
      await clock.passTime(2 * POLL_MS)

      // The wallet opens once, without Nym:
      assert.deepEqual(listOpened(harness), [SERVER_A])
      assert.deepEqual(library.callsOf('setNymEnabled').pop(), ['false', ''])
      await startWallet(light(SERVER_B, 'none'))
      assert.deepEqual(listOpened(harness), [SERVER_A, SERVER_B])
    })

    it('polls and logs as usual after a wait', async function () {
      const harness = await makeHarness([])
      const { library, lines, startWallet } = harness
      const first = await startWallet(light(SERVER_A))
      await startWallet(light(SERVER_B))
      await first.stop()
      library.getError = ({ name }) =>
        name === 'openWallet' ? new Error('No open') : undefined
      await clock.passTime(RETRY_MS)

      lines.length = 0
      await clock.passTime(3 * POLL_MS)
      assert.equal(
        lines.filter(line => line.includes('lifecycle error: Error: No open'))
          .length,
        3
      )
    })

    for (const loginMs of [2300, 10300, 30300, 60700]) {
      it(`goes before a wallet whose login fails after ${loginMs} ms`, async function () {
        const harness = await makeHarness([])
        const { startWallet } = harness
        harness.beforeAnswer = async () => {
          await new Promise(resolve => setTimeout(resolve, loginMs))
          throw new Error('No login')
        }
        await startWallet({ userSettings: NYM })
        await startWallet(full(NODE_A))

        await clock.passTime(loginMs)
        assert.deepEqual(listOpened(harness), [])
        await clock.passTime(RETRY_MS)
        assert.deepEqual(listOpened(harness), [NODE_A])
      })
    }

    it('goes before two wallets that start together and fail', async function () {
      const loginMs = 10300
      const harness = await makeHarness([])
      const { startWallet } = harness
      harness.beforeAnswer = async () => {
        await new Promise(resolve => setTimeout(resolve, loginMs))
        throw new Error('No login')
      }
      await startWallet({ userSettings: NYM })
      await startWallet({ userSettings: NYM })
      await startWallet(full(NODE_A))

      await clock.passTime(loginMs + RETRY_MS)
      assert.deepEqual(listOpened(harness), [NODE_A])
    })

    it('ends a claim only once', async function () {
      const { tools } = await makeHarness([])
      const claim = {
        backend: 'lws' as const,
        daemonAddress: SERVER_A,
        useNym: true
      }
      const other = { ...claim, daemonAddress: SERVER_B }

      const releaseFirst = tools.claimServer(claim)
      const releaseSecond = tools.claimServer(claim)
      assert.isFalse(releaseFirst())
      assert.isFalse(releaseFirst())
      assert.throws(
        () => tools.claimServer(other),
        WAITING.replace('Error: ', '')
      )
      assert.isTrue(releaseSecond())
      assert.isFalse(tools.claimServer(other)())
    })

    const pairs: Array<{
      title: string
      wallets: [WalletOptions, WalletOptions]
      fits: boolean
    }> = [
      {
        title: 'two light wallets with Nym and different servers',
        wallets: [light(SERVER_A), light(SERVER_B)],
        fits: false
      },
      {
        title: 'a light wallet without Nym after one with Nym',
        wallets: [light(SERVER_A), light(SERVER_B, 'none')],
        fits: false
      },
      {
        title: 'a light wallet with Nym after one without Nym',
        wallets: [light(SERVER_A, 'none'), light(SERVER_B)],
        fits: false
      },
      {
        title: 'a full node wallet with Nym after a light wallet',
        wallets: [light(SERVER_A), full(NODE_A)],
        fits: false
      },
      {
        title: 'a light wallet after a full node wallet with Nym',
        wallets: [full(NODE_A), light(SERVER_A, 'none')],
        fits: false
      },
      {
        title: 'the same server, then with a final slash',
        wallets: [light(SERVER_A), light(`${SERVER_A}/`)],
        fits: true
      },
      {
        title: 'the same server with a final slash, then without',
        wallets: [light(`${SERVER_A}/`), light(SERVER_A)],
        fits: true
      },
      {
        title: 'two full node wallets with Nym',
        wallets: [full(NODE_A), full(NODE_B)],
        fits: true
      },
      {
        title: 'a full node wallet without Nym after a wallet with Nym',
        wallets: [light(SERVER_A), full(NODE_A, 'none')],
        fits: true
      },
      {
        title: 'a wallet with Nym after a full node wallet without Nym',
        wallets: [full(NODE_A, 'none'), light(SERVER_A)],
        fits: true
      },
      {
        title: 'two light wallets without Nym',
        wallets: [light(SERVER_A, 'none'), light(SERVER_B, 'none')],
        fits: true
      }
    ]
    for (const { title, wallets, fits } of pairs) {
      const servers = wallets.map(({ backend, userSettings }) =>
        backend === 'monerod'
          ? userSettings?.monerodServer
          : userSettings?.moneroLightwalletServer
      )

      it(`${fits ? 'opens' : 'does not yet open'} ${title}`, async function () {
        const harness = await makeHarness([])
        for (const wallet of wallets) await harness.startWallet(wallet)
        assert.deepEqual(
          listOpened(harness),
          fits ? servers : servers.slice(0, 1)
        )
        assert.equal(listWaits(harness).length, fits ? 0 : 2)
      })

      it(`with hasWalletServers, opens ${title}`, async function () {
        const harness = await makeHarness()
        for (const wallet of wallets) await harness.startWallet(wallet)
        assert.deepEqual(listOpened(harness), servers)
        assert.deepEqual(listWaits(harness), [])
      })
    }
  })

  describe('light wallet settings', function () {
    /** Lists the settings, and the opened wallets by server, in call order. */
    const listOpening = ({ library }: Harness): string[][] =>
      library.calls
        .filter(({ name }) => name === 'setLwsApiKey' || name === 'openWallet')
        .map(({ name, args }) => [
          name === 'openWallet' ? 'open' : 'setting',
          args[args.length - 1]
        ])

    /** Makes only the setting fail. */
    const failSetting = (library: FakeLibrary): void => {
      library.getError = ({ name }) =>
        name === 'setLwsApiKey' ? new Error('No setting') : undefined
    }

    it('go with the wallet when several start together', async function () {
      const harness = await makeHarness()
      const release = harness.library.hold()
      await Promise.all([
        harness.startWallet(light(SERVER_A)),
        harness.startWallet(light(SERVER_B)),
        harness.startWallet({ userSettings: NYM })
      ])
      release()
      await settle()

      const calls = listOpening(harness)
      assert.equal(calls.length, 6)
      const pairs = [0, 2, 4].map(i => calls.slice(i, i + 2))
      assert.sameDeepMembers(pairs, [
        [
          ['setting', ''],
          ['open', SERVER_A]
        ],
        [
          ['setting', ''],
          ['open', SERVER_B]
        ],
        [
          ['setting', EDGE_SETTING],
          ['open', EDGE_MONERO_LWS_SERVER]
        ]
      ])
    })

    it('are not sent for a full node wallet', async function () {
      const harness = await makeHarness()
      await harness.startWallet({ backend: 'monerod' })
      assert.deepEqual(listOpening(harness), [['open', EDGE_MONERO_SERVER]])
    })

    it('are not sent when the wallet cannot open', async function () {
      const harness = await makeHarness()
      await harness.startWallet({ dataKey: 'not base64!' })
      assert.deepEqual(listOpening(harness), [])
      assert.equal(harness.library.countListeners(), 0)
    })

    it('open nothing when they fail', async function () {
      const { library, lines, startWallet } = await makeHarness()
      failSetting(library)
      await startWallet()
      assert.deepEqual(library.callsOf('openWallet'), [])
      assert.deepEqual(library.callsOf('closeWallet'), [])
      assert.deepEqual(
        lines
          .filter(line => line.includes('FAILURE'))
          .map(line => line.slice(line.indexOf('init: '))),
        [
          'init: FAILURE opening wallet (attempt 1): Error: No setting',
          'init: FAILURE lifecycle error: Error: No setting'
        ]
      )

      // The wallet opens at the next poll, and stays open:
      library.getError = () => undefined
      await clock.passTime(2 * POLL_MS)
      assert.equal(library.callsOf('openWallet').length, 1)
      assert.deepEqual(library.callsOf('closeWallet'), [])
    })

    for (const failing of ['setLwsApiKey', 'openWallet']) {
      it(`go with the next wallet after a failed ${failing}`, async function () {
        const harness = await makeHarness()
        const { library, startWallet } = harness
        let failures = 1
        library.getError = ({ name }) =>
          name === failing && failures-- > 0 ? new Error('No start') : undefined

        const release = library.hold()
        await startWallet(light(SERVER_A))
        await startWallet({ userSettings: NYM })
        release()
        await settle()

        // The second wallet does not wait for the next poll of the first one:
        assert.deepEqual(listOpening(harness).slice(-2), [
          ['setting', EDGE_SETTING],
          ['open', EDGE_MONERO_LWS_SERVER]
        ])
        await clock.passTime(POLL_MS)
        assert.deepEqual(listOpening(harness).slice(-2), [
          ['setting', ''],
          ['open', SERVER_A]
        ])
      })
    }

    it('go with the next wallet after a stop during the start', async function () {
      const harness = await makeHarness()
      const { library, startWallet } = harness
      await startWallet(full(NODE_A))
      const release = library.hold()
      const first = await startWallet(light(SERVER_A))
      await startWallet({ userSettings: NYM })
      await first.stop()
      release()
      await settle()

      assert.deepEqual(listOpening(harness), [
        ['open', NODE_A],
        ['setting', EDGE_SETTING],
        ['open', EDGE_MONERO_LWS_SERVER]
      ])
      assert.deepEqual(library.callsOf('closeWallet'), [])
    })

    /** Takes the turn of a light wallet, until the returned function runs. */
    const holdTurn = (tools: MoneroTools): (() => void) => {
      let finish = (): void => {}
      const held = new Promise<void>(resolve => {
        finish = resolve
      })
      tools.openLightWallet(async () => await held).catch(() => {})
      return finish
    }

    for (const [before, after] of [
      ['none', 'nym'],
      ['nym', 'none']
    ]) {
      const title = after === 'nym' ? 'on' : 'off'
      const lastCall = after === 'nym' ? ['true', SERVER_A] : ['false', '']

      it(`open once when Nym is switched ${title} before the turn`, async function () {
        const harness = await makeHarness()
        const { library, startWallet, tools } = harness
        const finish = holdTurn(tools)
        const { engine } = await startWallet(light(SERVER_A, before))
        await engine.changeUserSettings(
          light(SERVER_A, after).userSettings ?? {}
        )
        finish()
        await clock.passTime(2 * POLL_MS)

        assert.deepEqual(listOpening(harness), [
          ['setting', ''],
          ['open', SERVER_A]
        ])
        assert.deepEqual(library.callsOf('setNymEnabled').pop(), lastCall)
        assert.deepEqual(library.callsOf('closeWallet'), [])
      })

      it(`open once when Nym is switched ${title} during the turn`, async function () {
        const harness = await makeHarness()
        const { library, startWallet, tools } = harness
        const finish = holdTurn(tools)
        const { engine } = await startWallet(light(SERVER_A, before))
        const release = library.hold()
        finish()
        await settle()
        assert.deepEqual(listOpening(harness), [['setting', '']])
        await engine.changeUserSettings(
          light(SERVER_A, after).userSettings ?? {}
        )
        release()
        await clock.passTime(2 * POLL_MS)

        assert.deepEqual(listOpening(harness).slice(1), [
          ['setting', ''],
          ['open', SERVER_A]
        ])
        assert.deepEqual(library.callsOf('setNymEnabled').pop(), lastCall)
        assert.deepEqual(library.callsOf('closeWallet'), [])
      })
    }

    it('do not hold up a full node wallet', async function () {
      const harness = await makeHarness()
      const { startWallet, tools } = harness
      const finish = holdTurn(tools)
      await startWallet(light(SERVER_A))
      await startWallet(full(NODE_A))
      assert.deepEqual(listOpening(harness), [['open', NODE_A]])

      finish()
      await settle()
      assert.deepEqual(listOpening(harness), [
        ['open', NODE_A],
        ['setting', ''],
        ['open', SERVER_A]
      ])
    })

    it('leave the other arguments of each open as they are', async function () {
      const { library, startWallet } = await makeHarness()
      const end = `${'A'.repeat(39)}=`
      await startWallet({ dataKey: `+/+/${end}` })
      await startWallet({ backend: 'monerod', dataKey: `+/+/${end}` })
      const list = (
        number: number,
        backend: string,
        server: string
      ): string[] => [
        '/documents',
        base64url.stringify(new Uint8Array(32).fill(number), { pad: false }),
        backend,
        `seed-${number}`,
        `-_-_${end}`,
        '0',
        String(BIRTHDAY_HEIGHT),
        server
      ]
      assert.deepEqual(library.callsOf('openWallet'), [
        list(1, 'lws', EDGE_MONERO_LWS_SERVER),
        list(2, 'monerod', EDGE_MONERO_SERVER)
      ])
    })
  })

  describe('form of the server address', function () {
    const LINE = 'init: server address is not in an expected form for Nym'
    const countLines = ({ lines }: Harness): number =>
      lines.filter(line => line.endsWith(LINE)).length

    const cases: Array<[string, WalletOptions, number]> = [
      ['a light wallet server', light(SERVER_A), 0],
      ['a port and a path', light('http://light.example.com:8080/a@b'), 0],
      ['capital letters', light(' HTTPS://light.example.com'), 0],
      ['an IPv6 host', light('http://[2001:db8::1]:8080'), 0],
      ['no scheme', light('light.example.com:8080'), 1],
      ['an unknown scheme', light('ftp://light.example.com'), 1],
      ['a name', light('https://name@light.example.com'), 1],
      ['a name and a word', light('https://name:word@light.example.com'), 1],
      ['text after the port', light('https://light.example.com:8080?a'), 1],
      ['no host', light('https://'), 1],
      ['no scheme, without Nym', light('light.example.com:8080', 'none'), 0],
      ['a full node', full(NODE_A), 0],
      ['a full node without a scheme', full('node.example.com:18081'), 0],
      ['a full node with an IPv6 host', full('[2001:db8::1]:18081'), 0],
      ['a full node with an @ in its path', full('node.example.com/a@b'), 0],
      ['a full node with a name', full('name@node.example.com:18081'), 1],
      ['a full node with a word', full('http://a:b@node.example.com'), 1],
      ['the highest port', light('https://light.example.com:65535'), 0],
      ['a port too high', light('https://light.example.com:65536'), 1],
      ['a full node, highest port', full('http://node.example.com:65535'), 0],
      ['a full node, port too high', full('http://node.example.com:65536'), 1],
      ...['#', '?', '\\', ' ', '\t'].flatMap(
        (text): Array<[string, WalletOptions, number]> => {
          const name = JSON.stringify(text)
          return [
            [
              `${name} in the host`,
              light(`https://light.example.com${text}:8080`),
              1
            ],
            [
              `${name} in the host of a full node`,
              full(`http://node.example.com${text}:18081`),
              1
            ]
          ]
        }
      )
    ]
    for (const [title, wallet, count] of cases) {
      it(`${
        count === 0 ? 'is expected' : 'is logged'
      }: ${title}`, async function () {
        const harness = await makeHarness()
        await harness.startWallet(wallet)
        assert.equal(countLines(harness), count)
        // The wallet opens in each case:
        assert.equal(harness.library.callsOf('openWallet').length, 1)
      })
    }

    it('is logged once per start', async function () {
      const harness = await makeHarness()
      const { library } = harness
      await harness.startWallet(light('light.example.com'))
      library.requestOverNym('request-1', `${SERVER_A}/get_address_txs`)
      await clock.passTime(120 * 1000)
      assert.equal(countLines(harness), 1)
    })
  })

  describe('settings that change during the start', function () {
    const makeSettings = (
      light: string,
      node: string,
      networkPrivacy: string
    ): JsonObject => ({
      enableCustomMonerod: true,
      enableCustomServers: true,
      moneroLightwalletServer: light,
      monerodServer: node,
      networkPrivacy
    })

    /** Starts a wallet, and makes the change before the library answers. */
    async function changeDuringStart(
      harness: Harness,
      wallet: WalletOptions,
      change: (engine: EdgeCurrencyEngine) => Promise<unknown>
    ): Promise<void> {
      const release = harness.library.hold()
      const { engine } = await harness.startWallet(wallet)
      assert.deepEqual(listCalls(harness), [])
      await change(engine)
      release()
      await clock.passTime(2 * POLL_MS)
    }

    const listCalls = ({ library }: Harness): string[][] =>
      library.calls.flatMap(({ name, args }) => {
        if (name === 'setLwsApiKey') return [['setting', ...args]]
        if (name === 'closeWallet') return [['close']]
        if (name !== 'openWallet') return []
        return [['open', args[2], args[args.length - 1]]]
      })

    /** The calls that open a wallet of this kind. */
    const opening = (backend: 'lws' | 'monerod', server: string): string[][] =>
      backend === 'lws'
        ? [
            ['setting', ''],
            ['open', backend, server]
          ]
        : [['open', backend, server]]

    for (const networkPrivacy of ['none', 'nym']) {
      const title = networkPrivacy === 'nym' ? 'with Nym' : 'without Nym'
      const userSettings = makeSettings(SERVER_A, NODE_A, networkPrivacy)
      const lightCalls = opening('lws', SERVER_A)
      const fullCalls = opening('monerod', NODE_A)

      it(`open only the full node wallet that a light wallet became, ${title}`, async function () {
        const harness = await makeHarness()
        await changeDuringStart(
          harness,
          { backend: 'lws', userSettings },
          async engine =>
            await engine.changeWalletSettings?.({ backend: 'monerod' })
        )
        assert.deepEqual(listCalls(harness), fullCalls)
      })

      it(`open only the light wallet that a full node wallet became, ${title}`, async function () {
        const harness = await makeHarness()
        await changeDuringStart(
          harness,
          { backend: 'monerod', userSettings },
          async engine =>
            await engine.changeWalletSettings?.({ backend: 'lws' })
        )
        assert.deepEqual(listCalls(harness), lightCalls)
      })
    }

    for (const backend of ['lws', 'monerod'] as const) {
      const other = backend === 'lws' ? 'monerod' : 'lws'
      const title = backend === 'lws' ? 'light' : 'full node'
      const servers = {
        lws: [SERVER_A, SERVER_B],
        monerod: [NODE_A, NODE_B]
      }
      const userSettings = makeSettings(SERVER_A, NODE_A, 'nym')
      const newSettings = makeSettings(SERVER_B, NODE_B, 'nym')

      it(`open a ${title} wallet only with its new server`, async function () {
        const harness = await makeHarness()
        await changeDuringStart(
          harness,
          { backend, userSettings },
          async engine => await engine.changeUserSettings(newSettings)
        )
        assert.deepEqual(
          listCalls(harness),
          opening(backend, servers[backend][1])
        )
      })

      it(`open only the new kind of a ${title} wallet, with the new server`, async function () {
        const harness = await makeHarness()
        await changeDuringStart(
          harness,
          { backend, userSettings },
          async engine => {
            await engine.changeUserSettings(newSettings)
            await engine.changeWalletSettings?.({ backend: other })
          }
        )
        assert.deepEqual(listCalls(harness), opening(other, servers[other][1]))
      })
    }
  })
})
