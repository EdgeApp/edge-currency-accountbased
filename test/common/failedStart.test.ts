import { expect } from 'chai'
import { describe, it } from 'mocha'

import { CosmosEngine } from '../../src/cosmos/engine/CosmosEngine'
import { PolkadotEngine } from '../../src/polkadot/PolkadotEngine'
import { PolkadotTools } from '../../src/polkadot/PolkadotTools'
import { XrpEngine } from '../../src/ripple/RippleEngine'
import { RippleTools } from '../../src/ripple/RippleTools'
import { SolanaEngine } from '../../src/solana/SolanaEngine'
import { makeRecordingLog } from '../fake/fakeLog'

/** A node connection that can fail, and counts the engines that hold it. */
class FakeConnection {
  users = 0
  broken = false
  polkadotApi = {
    consts: { balances: { existentialDeposit: 1 } }
  }

  async connectClient(): Promise<void> {
    if (this.broken) throw new Error('no node')
    ++this.users
  }

  async disconnectClient(): Promise<void> {
    --this.users
  }

  connectApi = this.connectClient
  disconnectApi = async (): Promise<void> => {}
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

  it('can be stopped when its tools have no connection', async function () {
    const polkadot = { polkadotApiSubscribers: new Set() }
    await PolkadotTools.prototype.disconnectApi.call(polkadot as any, 'a')

    const ripple = { rippleApiSubscribers: { a: true } }
    await RippleTools.prototype.disconnectApi.call(ripple as any, 'a')
    expect(ripple.rippleApiSubscribers).deep.equals({})
  })
})
