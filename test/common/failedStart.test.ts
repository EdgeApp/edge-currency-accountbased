import { expect } from 'chai'
import { describe, it } from 'mocha'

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
function makeEngine(prototype: object, tools: FakeConnection): any {
  return Object.assign(Object.create(prototype), {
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
