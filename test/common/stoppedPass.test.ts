import { expect } from 'chai'
import { describe, it } from 'mocha'

import { MidgardEngine } from '../../src/cosmos/engine/MidgardEngine'
import { HederaEngine } from '../../src/hedera/HederaEngine'
import { TonEngine } from '../../src/ton/TonEngine'
import { fakeLog } from '../fake/fakeLog'

type Request = () => Promise<unknown>

/** An engine with only the members its transaction pass reaches. */
function makeEngine(prototype: object, members: object): any {
  return Object.assign(Object.create(prototype), {
    enabledTokenIds: [],
    killCount: 0,
    log: fakeLog,
    sendTransactionEvents: () => {},
    syncTracker: { setHistoryRatios: () => {}, updateHistoryRatio: () => {} },
    walletLocalDataDirty: false,
    warn: () => {},
    ...members
  })
}

/** Each engine whose pass goes on after a request that fails. */
const engines: Array<{
  name: string
  make: (request: Request) => any
  run: (engine: any) => Promise<void>
}> = [
  {
    name: 'MidgardEngine',
    make: request =>
      makeEngine(MidgardEngine.prototype, {
        engineFetch: request,
        networkInfo: { midgardConnectionInfo: { url: '', headers: {} } },
        otherData: {
          midgardTxQueryParams: { mostRecentHeight: '5', mostRecentTxId: 'A' }
        },
        tools: { initOptions: {} },
        walletInfo: { keys: { bech32Address: 'thor1' } }
      }),
    run: engine => engine.queryTransactions()
  },
  {
    name: 'TonEngine',
    make: request =>
      makeEngine(TonEngine.prototype, {
        otherData: { mostRecentLogicalTime: '5', mostRecentHash: 'A' },
        tools: { getTonCenterClients: () => [{ getTransactions: request }] },
        wallet: {}
      }),
    run: engine => engine.queryTransactions()
  },
  {
    name: 'HederaEngine',
    make: request =>
      makeEngine(HederaEngine.prototype, {
        // This one repeats a page the server refuses:
        engineFetch: async () => {
          await request().catch(() => {})
          return { ok: false, text: async () => 'down' }
        },
        mirrorNodes: [''],
        otherData: { hederaAccount: '0.0.1', latestTimestamp: '5' }
      }),
    run: engine => engine.getNewTransactions()
  }
]

describe('a transaction pass over a failing server', function () {
  for (const { name, make, run } of engines) {
    it(`goes on until the engine stops, then ends: ${name}`, async function () {
      let requests = 0
      const engine = make(async () => {
        ++requests
        if (requests === 3) ++engine.killCount
        // A pass that never ends hangs here, rather than spinning:
        if (requests > 5) await new Promise(() => {})
        throw new Error('down')
      })
      const before = JSON.stringify(engine.otherData)
      await run(engine)
      expect(requests).equals(3)
      expect(JSON.stringify(engine.otherData)).equals(before)
    })
  }

  it('records nothing from a Midgard page that arrives after a stop', async function () {
    const engine = engines[0].make(async () => {
      ++engine.killCount
      return {
        ok: true,
        json: async () => ({ actions: [], meta: { nextPageToken: '' } })
      }
    })
    engine.syncTracker.setHistoryRatios = () => {
      throw new Error('The pass went on')
    }
    await engines[0].run(engine)
    expect(engine.walletLocalDataDirty).equals(false)
  })
})
