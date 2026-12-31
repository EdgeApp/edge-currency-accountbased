import { ApiPromise, WsProvider } from '@polkadot/api'
import { expect } from 'chai'
import { afterEach, beforeEach, describe, it } from 'mocha'
import { Client } from 'xrpl'

import { CosmosEngine } from '../../src/cosmos/engine/CosmosEngine'
import { PolkadotEngine } from '../../src/polkadot/PolkadotEngine'
import { PolkadotTools } from '../../src/polkadot/PolkadotTools'
import { XrpEngine } from '../../src/ripple/RippleEngine'
import { RippleTools } from '../../src/ripple/RippleTools'
import { SolanaEngine } from '../../src/solana/SolanaEngine'
import { makeRecordingLog } from '../fake/fakeLog'
import { makeDeferred } from '../fake/makeDeferred'

/** A node connection that can fail, and counts the engines that hold it. */
class FakeConnection {
  users = 0
  subscribers = new Set<string>()
  broken = false
  /** What a connect waits for. */
  answer: Promise<unknown> = Promise.resolve()
  polkadotApi = {
    consts: { balances: { existentialDeposit: 1 } }
  }

  async connectClient(): Promise<void> {
    await this.answer
    if (this.broken) throw new Error('no node')
    ++this.users
  }

  async disconnectClient(): Promise<void> {
    --this.users
  }

  async connectApi(walletId: string): Promise<void> {
    await this.answer
    if (this.broken) throw new Error('no node')
    this.subscribers.add(walletId)
  }

  async disconnectApi(walletId: string): Promise<void> {
    this.subscribers.delete(walletId)
  }
}

/** An engine with only the members its start and kill reach. */
function makeEngine(
  prototype: object,
  tools: FakeConnection | PolkadotTools | RippleTools
): any {
  return Object.assign(Object.create(prototype), {
    addStatusToLoop: () => {},
    addToLoop: () => {},
    enabledTokenIds: [],
    engineOn: false,
    killCount: 0,
    lightMode: true,
    log: makeRecordingLog().log,
    networkInfo: { subscanBaseUrls: [] },
    startRequested: false,
    syncTracker: { setHistoryRatios: () => {} },
    tasks: new Map(),
    tools,
    walletId: 'wallet-1'
  })
}

const engines: Array<[string, object]> = [
  ['CosmosEngine', CosmosEngine.prototype],
  ['PolkadotEngine', PolkadotEngine.prototype],
  ['SolanaEngine', SolanaEngine.prototype],
  ['XrpEngine', XrpEngine.prototype]
]

describe('an engine whose start failed', function () {
  for (const [name, prototype] of engines) {
    it(`starts at the next resync: ${name}`, async function () {
      const tools = new FakeConnection()
      const engine = makeEngine(prototype, tools)
      tools.broken = true
      // Some engines throw here and some only log:
      await engine.startEngine().catch((error: unknown) => {
        expect(String(error)).includes('no node')
      })
      expect(engine.engineOn).equals(false)

      tools.broken = false
      await engine.restartAround(async () => {})
      expect(engine.engineOn).equals(true)
    })

    it(`stays off once the core stops it: ${name}`, async function () {
      const tools = new FakeConnection()
      const engine = makeEngine(prototype, tools)
      tools.broken = true
      await engine.startEngine().catch((error: unknown) => {
        expect(String(error)).includes('no node')
      })
      await engine.killEngine()

      tools.broken = false
      await engine.restartAround(async () => {})
      expect(engine.engineOn).equals(false)
    })
  }

  for (const [name, prototype] of [engines[0], engines[2]]) {
    it(`counts as one user of the connection: ${name}`, async function () {
      const tools = new FakeConnection()
      const other = makeEngine(prototype, tools)
      await other.startEngine()
      const engine = makeEngine(prototype, tools)

      // A failed start holds nothing, so the kill has nothing to release:
      tools.broken = true
      await engine.startEngine().catch((error: unknown) => {
        expect(String(error)).includes('no node')
      })
      await engine.killEngine()
      expect(tools.users).equals(1)

      tools.broken = false
      await engine.startEngine()
      await engine.startEngine()
      expect(tools.users).equals(2)
      await engine.killEngine()
      await engine.killEngine()
      expect(tools.users).equals(1)
    })
  }

  for (const [name, prototype] of engines) {
    it(`stays off when the core stops it during the connect: ${name}`, async function () {
      const tools = new FakeConnection()
      const engine = makeEngine(prototype, tools)
      const answer = makeDeferred<undefined>()
      tools.answer = answer.promise
      const start = engine.startEngine()
      await engine.killEngine()
      answer.resolve(undefined)
      await start
      expect(engine.engineOn).equals(false)
      expect(tools.users).equals(0)
      expect(tools.subscribers.size).equals(0)
    })

    it(`goes on with the second of two starts: ${name}`, async function () {
      const tools = new FakeConnection()
      const engine = makeEngine(prototype, tools)
      const answer = makeDeferred<undefined>()
      tools.answer = answer.promise
      const first = engine.startEngine()
      await engine.killEngine()
      const second = engine.startEngine()
      answer.resolve(undefined)
      await Promise.all([first, second])
      expect(engine.engineOn).equals(true)
      expect(tools.users + tools.subscribers.size).equals(1)
    })
  }

  it('can be stopped when its tools have no connection', async function () {
    const polkadot = { polkadotApiSubscribers: new Set() }
    await PolkadotTools.prototype.disconnectApi.call(polkadot as any, 'a')

    const ripple = { rippleApiSubscribers: { a: true } }
    await RippleTools.prototype.disconnectApi.call(ripple as any, 'a')
    expect(ripple.rippleApiSubscribers).deep.equals({})
  })
})

describe('an XRP connection', function () {
  const { connect, disconnect } = Client.prototype
  const realSetTimeout = global.setTimeout
  let broken: boolean
  /** What a connect waits for. */
  let answer: Promise<unknown>
  let opened: number
  let closed: number
  /** Retries the engine has scheduled. */
  let retries: Array<() => void>

  beforeEach(function () {
    broken = false
    answer = Promise.resolve()
    opened = 0
    closed = 0
    retries = []
    Client.prototype.connect = async () => {
      await answer
      if (broken) throw new Error('no node')
      ++opened
    }
    Client.prototype.disconnect = async () => {
      ++closed
    }
    global.setTimeout = ((callback: () => void, delay?: number) => {
      if (delay !== 10000) return realSetTimeout(callback, delay)
      retries.push(callback)
    }) as typeof global.setTimeout
  })

  afterEach(function () {
    Object.assign(Client.prototype, { connect, disconnect })
    global.setTimeout = realSetTimeout
  })

  const makeTools = (): RippleTools =>
    new RippleTools({
      networkInfo: { rippledServers: ['wss://ripple.test'] }
    } as any)
  const settle = async (): Promise<void> => {
    await new Promise(resolve => realSetTimeout(resolve, 5))
  }

  it('is tried again after a start that failed', async function () {
    const engine = makeEngine(XrpEngine.prototype, makeTools())
    broken = true
    await engine.startEngine()
    expect(engine.engineOn).equals(false)
    expect(retries.length).equals(1)

    broken = false
    retries[0]()
    await settle()
    expect(engine.engineOn).equals(true)
    expect(opened).equals(1)
  })

  it('is not tried again for an engine that was stopped', async function () {
    const engine = makeEngine(XrpEngine.prototype, makeTools())
    broken = true
    await engine.startEngine()
    await engine.killEngine()
    broken = false
    retries[0]()
    await settle()
    expect(engine.engineOn).equals(false)
    expect(opened).equals(0)
  })

  it('fails for every wallet that waits, and then for none', async function () {
    const tools = makeTools()
    broken = true
    const results = await Promise.allSettled([
      tools.connectApi('a'),
      tools.connectApi('b')
    ])
    expect(results.map(({ status }) => status)).deep.equals([
      'rejected',
      'rejected'
    ])
    broken = false
    await tools.connectApi('b')
    expect(opened).equals(1)
  })

  it('keeps its wallets through a reconnect that fails', async function () {
    const tools = makeTools()
    await Promise.all([tools.connectApi('a'), tools.connectApi('b')])
    broken = true
    let error: unknown
    await tools.reconnectApi().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('no node')

    broken = false
    await tools.reconnectApi()
    expect([opened, closed]).deep.equals([2, 1])
    await tools.disconnectApi('a')
    expect(closed).equals(1)
    await tools.disconnectApi('b')
    expect(closed).equals(2)
  })

  it('is shared by two starts, and closed when nobody waits', async function () {
    const engine = makeEngine(XrpEngine.prototype, makeTools())
    const first = makeDeferred<undefined>()
    answer = first.promise
    const starts = [engine.startEngine()]
    await engine.killEngine()
    starts.push(engine.startEngine())
    first.resolve(undefined)
    await Promise.all(starts)
    expect(engine.engineOn).equals(true)
    expect([opened, closed]).deep.equals([1, 0])
    await engine.killEngine()
    expect(closed).equals(1)

    const second = makeDeferred<undefined>()
    answer = second.promise
    const start = engine.startEngine()
    await engine.killEngine()
    second.resolve(undefined)
    await start
    expect([opened, closed]).deep.equals([2, 2])
  })
})

describe('a Polkadot connection', function () {
  const { create } = ApiPromise
  let broken: boolean
  /** What a connect waits for. */
  let answer: Promise<unknown>
  let opened: number
  let closed: number

  beforeEach(function () {
    broken = false
    answer = Promise.resolve()
    opened = 0
    closed = 0
    ApiPromise.create = async options => {
      await (options?.provider as WsProvider).disconnect()
      await answer
      if (broken) throw new Error('no node')
      ++opened
      const api = {
        consts: { balances: { existentialDeposit: 1 } },
        disconnect: async () => ++closed
      }
      return api as unknown as ApiPromise
    }
  })

  afterEach(function () {
    ApiPromise.create = create
  })

  const makeTools = (): PolkadotTools =>
    new PolkadotTools({
      // Nothing listens here, and the fake above never connects:
      networkInfo: { rpcNodes: ['ws://127.0.0.1:1'] }
    } as any)

  it('fails for every wallet that waits, and then for none', async function () {
    const tools = makeTools()
    broken = true
    const results = await Promise.allSettled([
      tools.connectApi('a'),
      tools.connectApi('b')
    ])
    expect(results.map(({ status }) => status)).deep.equals([
      'rejected',
      'rejected'
    ])
    broken = false
    await tools.connectApi('b')
    expect(opened).equals(1)
  })

  it('is opened anew by a start after the last stop', async function () {
    const tools = makeTools()
    const first = await tools.connectApi('a')
    await tools.disconnectApi('a')
    expect([opened, closed]).deep.equals([1, 1])
    const second = await tools.connectApi('a')
    expect(second).not.equals(first)
    expect([opened, closed]).deep.equals([2, 1])
  })

  it('is shared by two starts, and closed by the last stop', async function () {
    const first = makeDeferred<undefined>()
    answer = first.promise
    const engine = makeEngine(PolkadotEngine.prototype, makeTools())

    const starts = [engine.startEngine()]
    await engine.killEngine()
    starts.push(engine.startEngine())
    first.resolve(undefined)
    await Promise.all(starts)
    expect(engine.engineOn).equals(true)
    expect([opened, closed]).deep.equals([1, 0])
    await engine.killEngine()
    expect(closed).equals(1)
  })
})
