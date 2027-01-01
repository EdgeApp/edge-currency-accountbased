import { expect } from 'chai'
import { describe, it } from 'mocha'

import type plugins from '../../src/index'
import { makeRecordingLog } from '../fake/fakeLog'
import { makeFakePluginEngine } from '../fake/fakePluginEngine'
import { Deferred, makeDeferred } from '../fake/makeDeferred'
import { db, makeStoreFixture, makeTx, TestEngine } from './txStoreFixture'

const tick = async (): Promise<void> => {
  await new Promise(resolve => setTimeout(resolve, 5))
}

/** A running engine whose cache clear waits, with its events in order. */
async function makeSlowClear(): Promise<{
  engine: TestEngine
  events: string[]
  clearing: Deferred<undefined>
}> {
  const { engine } = await makeStoreFixture()
  await engine.startEngine()
  const events: string[] = []
  const clearing = makeDeferred<undefined>()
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
    clearing.resolve(undefined)
    await resync
    expect(events).deep.equals(['clear', 'cleared'])
    expect(engine.engineOn).equals(false)
  })

  it('clears an engine that is off without starting it', async function () {
    const { engine, events, clearing } = await makeSlowClear()
    await engine.killEngine()
    clearing.resolve(undefined)
    await engine.resyncBlockchain()
    expect(events).deep.equals(['clear', 'cleared'])
    expect(engine.engineOn).equals(false)
  })

  it('runs a second resync in full after the first', async function () {
    const { engine, events, clearing } = await makeSlowClear()
    const both = [engine.resyncBlockchain(), engine.resyncBlockchain()]
    await tick()
    expect(events).deep.equals(['clear'])
    clearing.resolve(undefined)
    await Promise.all(both)
    const once = ['clear', 'cleared', 'start']
    expect(events).deep.equals([...once, ...once])
    expect(engine.engineOn).equals(true)
    await engine.killEngine()
  })

  it('forgets what a pass still running at the resync finds', async function () {
    const { engine } = await makeStoreFixture()
    const answer = makeDeferred<undefined>()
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
    answer.resolve(undefined)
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
    let passes = 0
    raw.syncLoop = async () => {
      ++passes
      await new Promise(() => {})
    }
    raw.addToLoop('syncLoop', 60000)
    await engine.startEngine()
    engine.addTransaction(null, makeTx({ tokenId: null }))
    engine.walletLocalData.lastAddressQueryHeight = 19000000
    await engine.save()
    expect(passes).equals(1)

    await engine.resyncBlockchain()
    expect(warnings.join()).includes('still running')
    expect(passes, 'the history is read again').equals(2)
    expect(await db(fixture).getTxs()).deep.equals([])
    expect(engine.transactionList).deep.equals({})
    expect(engine.walletLocalData.lastAddressQueryHeight).equals(0)
    expect(engine.engineOn).equals(true)
    await engine.killEngine()
  })

  it('goes on past a balance request that never ends, and asks again', async function () {
    const { log, warnings } = makeRecordingLog()
    const fixture = await makeStoreFixture({ log })
    const { engine } = fixture
    const raw = engine as any
    const answers: Array<Deferred<string>> = []
    raw.queryBalance = async () => {
      const answer = makeDeferred<string>()
      answers.push(answer)
      engine.updateBalance(null, await answer.promise)
    }
    raw.statusSettleTimeout = 5
    raw.queryHeight = async () => {}
    raw.addStatusToLoop('queryHeight', 60000)
    raw.addStatusToLoop('queryBalance', 1)
    await engine.startEngine()
    engine.addTransaction(null, makeTx({ tokenId: null }))
    engine.updateBalance(null, '100')

    await engine.resyncBlockchain()
    // The log names the request that hangs, and no other:
    expect(warnings.filter(text => text.includes('still running'))).deep.equals(
      [
        'Status requests are still running, so the status tasks start over: queryBalance'
      ]
    )
    expect(engine.transactionList).deep.equals({})
    expect(engine.getBalance({ tokenId: null })).equals('0')
    expect(engine.engineOn).equals(true)

    // The cleared balance comes back, though the first request still hangs:
    expect(answers.length).equals(2)
    answers[1].resolve('200')
    await tick()
    expect(engine.getBalance({ tokenId: null })).equals('200')
    expect(answers.length).equals(3)

    // The old request can still answer, and its loop does not go on:
    answers[0].resolve('200')
    await tick()
    expect(answers.length).equals(3)
    await engine.killEngine()
  })

  it('forgets the answer of a balance request that was running', async function () {
    const { engine } = await makeStoreFixture()
    const raw = engine as any
    const answer = makeDeferred<string>()
    let passes = 0
    raw.queryBalance = async () => {
      if (++passes > 1) return
      engine.updateBalance(null, await answer.promise)
    }
    raw.addStatusToLoop('queryBalance', 60000)
    await engine.startEngine()

    const resync = engine.resyncBlockchain()
    await tick()
    answer.resolve('100')
    await resync
    expect(engine.getBalance({ tokenId: null })).equals('0')
    // The task goes on, and asks again at once:
    expect(passes).equals(2)
    await engine.killEngine()
  })

  it('waits for the history beside a balance request that never ends', async function () {
    const { engine } = await makeStoreFixture()
    const raw = engine as any
    raw.settleTimeout = 5
    raw.statusSettleTimeout = 5
    raw.queryBalance = async () => await new Promise(() => {})
    raw.syncLoop = async () => await new Promise(() => {})
    raw.addStatusToLoop('queryBalance', 60000)
    raw.addToLoop('syncLoop', 60000)
    await engine.startEngine()
    let error: unknown
    await engine.resyncBlockchain().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('still running')
    await engine.killEngine()
  })

  it('does not bring back a balance task that was removed', async function () {
    const { engine } = await makeStoreFixture()
    const raw = engine as any
    let passes = 0
    raw.queryBalance = async () => {
      ++passes
    }
    raw.addStatusToLoop('queryBalance', 60000)
    await engine.startEngine()
    raw.removeFromLoop('queryBalance')
    await engine.resyncBlockchain()
    expect(passes).equals(1)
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
      const engine = await makeFakePluginEngine(pluginId, keys)
      expect((engine as any).dropsStalePasses).equals(true)
    })
  }

  it('do not include an engine that says nothing', async function () {
    const { engine } = await makeStoreFixture()
    expect((engine as any).dropsStalePasses).equals(false)
  })
})

describe('the tasks a resync waits for', function () {
  // Each writes transactions, or how far the history has been read:
  const cases: Array<
    [keyof typeof plugins, object, string[], ((raw: any) => void)?]
  > = [
    ['algorand', {}, ['queryTransactions']],
    ['axelar', { bech32Address: 'address' }, ['queryTransactions']],
    ['cardano', { bech32Address: 'address' }, ['queryTransactions']],
    ['eos', {}, ['checkTransactionsInnerLoop']],
    // Its history comes from `syncNetwork`, whose passes drop stale results:
    ['ethereum', {}, []],
    [
      'filecoin',
      { address: 'f1l5o3gou4vzh2v6wagaan7mvomwa7tlwrpndxhya' },
      ['checkTransactions']
    ],
    [
      'fio',
      { publicKey: 'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z' },
      ['checkTransactionsInnerLoop']
    ],
    // This one has no account yet, and the next one has:
    ['hedera', {}, []],
    [
      'hedera',
      {},
      ['getNewTransactions'],
      raw => (raw.otherData.hederaAccount = '0.0.1')
    ],
    ['liberland', {}, ['queryLiberlandTransactions']],
    ['mayachain', { bech32Address: 'address' }, ['queryTransactions']],
    [
      'polkadot',
      {},
      ['queryTransactions'],
      raw => (raw.initOptions = { subscanApiKey: 'key' })
    ],
    ['ripple', {}, ['checkTransactionsInnerLoop']],
    ['solana', {}, ['queryTransactions']],
    ['stellar', {}, ['checkTransactionsInnerLoop']],
    [
      'sui',
      { publicKey: Buffer.alloc(32).toString('base64') },
      ['queryTransactions']
    ],
    ['tezos', { publicKeyEd: 'edpk' }, ['checkTransactionsInnerLoop']],
    ['thorchainrune', { bech32Address: 'address' }, ['queryTransactions']],
    ['ton', { publicKey: '00'.repeat(32) }, ['queryTransactions']],
    ['tron', {}, ['queryTransactions']]
  ]
  for (const [pluginId, keys, expected, prepare] of cases) {
    const names = expected.join() === '' ? 'none' : expected.join()
    it(`are the history ones, for ${pluginId}: ${names}`, async function () {
      this.timeout(30000)
      const engine = await makeFakePluginEngine(pluginId, {
        publicKey: '0xabc',
        ...keys
      })
      const raw = engine as any
      raw.tools.connectClient = async () => {}
      raw.tools.disconnectClient = async () => {}
      raw.tools.connectApi = async () => {}
      raw.tools.polkadotApi = {
        consts: { balances: { existentialDeposit: 1 } }
      }
      raw.tools.disconnectApi = async () => {}
      if (raw.ethNetwork != null) raw.ethNetwork.start = () => {}
      prepare?.(raw)
      // Only names, so that nothing here asks a network:
      const waited: string[] = []
      const status: string[] = []
      raw.addToLoop = (name: string) => waited.push(name)
      raw.addStatusToLoop = (name: string) => status.push(name)
      await engine.startEngine()
      // Ethereum adds a task once a request has failed:
      await tick()
      await engine.killEngine()
      expect(waited).deep.equals([...expected, 'saveWalletLoop'])
      expect(status).not.deep.equals([])
    })
  }
})
