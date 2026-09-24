import { expect } from 'chai'
import { describe, it } from 'mocha'

import { CosmosEngine } from '../../src/cosmos/engine/CosmosEngine'
import { PolkadotEngine } from '../../src/polkadot/PolkadotEngine'
import { XrpEngine } from '../../src/ripple/RippleEngine'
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
})
