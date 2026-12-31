import { expect } from 'chai'
import { makeFakeIo, makeMemoryTxDatabase } from 'edge-core-js'
import { describe, it } from 'mocha'

import plugins from '../../src/index'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { fakeLog, makeRecordingLog } from '../fake/fakeLog'
import { makeMemoryPluginStore, makeReadOnlyDisklet } from '../fake/fakeStorage'
import {
  db,
  makeStoreFixture,
  makeTx,
  TestEngine,
  WALLET_ID
} from './txStoreFixture'

interface Deferred {
  promise: Promise<void>
  resolve: () => void
}

function makeDeferred(): Deferred {
  let finish = (): void => {}
  const promise = new Promise<void>(resolve => {
    finish = resolve
  })
  return { promise, resolve: finish }
}

const tick = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 5))
}

/** A running engine whose cache clear waits, with its events in order. */
async function makeSlowClear(): Promise<{
  engine: TestEngine
  events: string[]
  clearing: Deferred
}> {
  const { engine } = await makeStoreFixture()
  await engine.startEngine()
  const events: string[] = []
  const clearing = makeDeferred()
  // The clear is protected:
  const raw = engine as any
  raw.clearBlockchainCache = async () => {
    events.push('clear')
    await clearing.promise
    events.push('cleared')
  }
  const startEngine = engine.startEngine.bind(engine)
  engine.startEngine = async () => {
    events.push('start')
    await startEngine()
  }
  return { engine, events, clearing }
}

describe('resyncBlockchain', function () {
  it('starts the engine again when the clear fails', async function () {
    const { engine } = await makeStoreFixture()
    const raw = engine as any
    raw.clearBlockchainCache = async () => {
      throw new Error('disk full')
    }
    await engine.startEngine()
    let error: unknown
    await engine.resyncBlockchain().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('disk full')
    expect(engine.engineOn).equals(true)
    await engine.killEngine()
  })

  it('reports what failed first when the start fails too', async function () {
    const { log, errors } = makeRecordingLog()
    const { engine } = await makeStoreFixture({ log })
    const raw = engine as any
    await engine.startEngine()
    raw.clearBlockchainCache = async () => {
      throw new Error('disk full')
    }
    engine.startEngine = async () => {
      throw new Error('no node')
    }
    let error: unknown
    await engine.resyncBlockchain().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('disk full')
    expect(errors.join()).includes('no node')

    // With nothing before it, the start is what failed:
    raw.clearBlockchainCache = async () => {}
    raw.startRequested = true
    await engine.resyncBlockchain().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('no node')
  })

  it('keeps the details and reads the history again after a failed clear', async function () {
    const fixture = await makeStoreFixture()
    const { engine } = fixture
    const { runSql } = db(fixture)
    engine.addTransaction(
      null,
      makeTx({ tokenId: null, otherParams: { memo: 'kept' } })
    )
    await engine.save()

    // The first delete is the one that fails:
    Object.assign(db(fixture), {
      runSql: async () => {
        throw new Error('disk full')
      }
    })
    let error: unknown
    await engine.resync().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('disk full')
    Object.assign(db(fixture), { runSql })

    await engine.load()
    expect(engine.transactionList[''][0].otherParams).deep.equals({
      memo: 'kept'
    })
  })

  it('keeps the details when the transactions cannot be deleted', async function () {
    const fixture = await makeStoreFixture()
    const { engine } = fixture
    const { runSql } = db(fixture)
    engine.addTransaction(null, makeTx({ tokenId: null }))
    await engine.save()

    const statements: string[] = []
    Object.assign(db(fixture), {
      runSql: async (...args: Parameters<typeof runSql>) => {
        statements.push(String(args[0][0]))
        if (statements.length === 2) throw new Error('disk full')
        return await runSql(...args)
      }
    })
    let error: unknown
    await engine.resync().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('disk full')
    // The core restores its own rows, so only the details have to be there:
    const [details] = await db(fixture).getRows([
      { table: 'txDetail', keys: ['0xdeadbeef'] }
    ])
    expect(details.rows[0]).not.equals(undefined)
  })

  it('stays off when the core stops the engine during the clear', async function () {
    const { engine, events, clearing } = await makeSlowClear()
    const resync = engine.resyncBlockchain()
    await tick()
    await engine.killEngine()
    clearing.resolve()
    await resync
    expect(events).deep.equals(['clear', 'cleared'])
    expect(engine.engineOn).equals(false)
  })

  it('clears an engine that is off without starting it', async function () {
    const { engine, events, clearing } = await makeSlowClear()
    await engine.killEngine()
    clearing.resolve()
    await engine.resyncBlockchain()
    expect(events).deep.equals(['clear', 'cleared'])
    expect(engine.engineOn).equals(false)
  })

  it('runs a second resync in full after the first', async function () {
    const { engine, events, clearing } = await makeSlowClear()
    const both = [engine.resyncBlockchain(), engine.resyncBlockchain()]
    await tick()
    expect(events).deep.equals(['clear'])
    clearing.resolve()
    await Promise.all(both)
    const once = ['clear', 'cleared', 'start']
    expect(events).deep.equals([...once, ...once])
    expect(engine.engineOn).equals(true)
    await engine.killEngine()
  })

  it('forgets what a pass still running at the resync finds', async function () {
    const { engine } = await makeStoreFixture()
    const answer = makeDeferred()
    let passes = 0
    // A sync loop, as a chain engine adds one:
    const raw = engine as any
    raw.syncLoop = async () => {
      if (++passes > 1) return
      await answer.promise
      engine.addTransaction(null, makeTx({ tokenId: null }))
      engine.walletLocalData.lastAddressQueryHeight = 19000000
    }
    raw.addToLoop('syncLoop', 60000)
    await engine.startEngine()
    await tick()
    expect(passes).equals(1)

    const resync = engine.resyncBlockchain()
    await tick()
    answer.resolve()
    await resync
    expect(engine.transactionList['']?.length ?? 0).equals(0)
    expect(engine.walletLocalData.lastAddressQueryHeight).equals(0)
    expect(raw.transactionEvents).deep.equals([])
    await engine.killEngine()
  })

  it('goes on past a pass that never ends, for an engine that drops its result', async function () {
    const { log, warnings } = makeRecordingLog()
    const fixture = await makeStoreFixture({ log })
    const { engine } = fixture
    const raw = engine as any
    raw.dropsStalePasses = true
    raw.settleTimeout = 5
    raw.syncLoop = async () => await new Promise(() => {})
    raw.addToLoop('syncLoop', 60000)
    await engine.startEngine()
    engine.addTransaction(null, makeTx({ tokenId: null }))
    engine.walletLocalData.lastAddressQueryHeight = 19000000
    await engine.save()

    await engine.resyncBlockchain()
    expect(warnings.join()).includes('still running')
    expect(await db(fixture).getTxs()).deep.equals([])
    expect(engine.transactionList).deep.equals({})
    expect(engine.walletLocalData.lastAddressQueryHeight).equals(0)
    expect(engine.engineOn).equals(true)
    await engine.killEngine()
  })

  it('fails and keeps everything when a pass never ends', async function () {
    const { engine } = await makeStoreFixture()
    const raw = engine as any
    raw.settleTimeout = 5
    raw.syncLoop = async () => await new Promise(() => {})
    raw.addToLoop('syncLoop', 60000)
    await engine.startEngine()
    engine.addTransaction(null, makeTx({ tokenId: null }))
    engine.walletLocalData.lastAddressQueryHeight = 19000000

    let error: unknown
    await engine.resyncBlockchain().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('still running')
    expect(engine.transactionList[''].length).equals(1)
    expect(engine.walletLocalData.lastAddressQueryHeight).equals(19000000)
    expect(engine.engineOn).equals(true)
    await engine.killEngine()
  })
})

describe('the engines that drop a stale pass', function () {
  const keys = { bech32Address: 'address', publicKey: '0xabc' }
  for (const [name, pluginId] of [
    ['EthereumEngine', 'ethereum'],
    ['CosmosEngine', 'axelar'],
    ['MidgardEngine', 'thorchainrune'],
    ['MidgardEngine', 'mayachain']
  ] as Array<[string, keyof typeof plugins]>) {
    it(`include ${name}, for ${pluginId}`, async function () {
      this.timeout(30000)
      const fakeIo = makeFakeIo()
      const plugin = plugins[pluginId]({
        infoPayload: {},
        initOptions: {},
        io: fakeIo,
        log: fakeLog,
        nativeIo: {},
        pluginDatabase: makeMemoryPluginStore(),
        pluginDisklet: fakeIo.disklet
      })
      const engine = await plugin.makeCurrencyEngine(
        { id: WALLET_ID, type: plugin.currencyInfo.walletType, keys },
        {
          callbacks: fakeEngineCallbacks,
          customTokens: {},
          enabledTokenIds: [],
          legacyDisklet: makeReadOnlyDisklet(fakeIo.disklet),
          log: fakeLog,
          txDatabase: await makeMemoryTxDatabase({
            walletId: WALLET_ID,
            pluginId
          }),
          userSettings: {},
          walletLocalEncryptedDisklet: fakeIo.disklet,
          walletSettings: {}
        }
      )
      expect((engine as any).dropsStalePasses).equals(true)
    })
  }

  it('do not include an engine that says nothing', async function () {
    const { engine } = await makeStoreFixture()
    expect((engine as any).dropsStalePasses).equals(false)
  })
})
