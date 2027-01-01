import { assert } from 'chai'
import { EdgeTokenId, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeMutex, normalizeAddress } from '../../../src/common/utils'
import { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import {
  EdgeTransactionsBlockHeightTuple,
  EthereumNetwork
} from '../../../src/ethereum/EthereumNetwork'
import { RateLimitError } from '../../../src/ethereum/networkAdapters/networkAdapterTypes'
import {
  db,
  Fixture,
  makeStoreFixture,
  TestEngine,
  TOKEN_ID
} from '../../common/txStoreFixture'
import { makeRecordingLog } from '../../fake/fakeLog'
import { Deferred, makeDeferred } from '../../fake/makeDeferred'

const txid =
  '0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789'
const otherTxid =
  '0x1111111111111111111111111111111111111111111111111111111111111111'

const makeTx = (overrides: Partial<EdgeTransaction> = {}): EdgeTransaction => ({
  blockHeight: 500,
  currencyCode: 'ETH',
  date: 1,
  isSend: false,
  memos: [],
  nativeAmount: '1000',
  networkFee: '0',
  networkFees: [],
  ourReceiveAddresses: [],
  signedTx: '',
  tokenId: null,
  txid,
  walletId: 'w',
  ...overrides
})

interface FakeEngineState {
  syncComplete: boolean
  transactionList: { [tokenId: string]: EdgeTransaction[] }
  txIdMap: { [tokenId: string]: { [txid: string]: number } }
  walletLocalData: {
    blockHeight: number
    highestTxBlockHeight: number
    lastTransactionDate: { [tokenId: string]: number }
    lastTransactionQueryHeight: { [tokenId: string]: number }
  }
}

/**
 * The parts of the engine `processEthereumNetworkUpdate` reaches for, with the
 * calls it makes recorded so a test can assert on them.
 */
function makeFakeEngine(): {
  network: EthereumNetwork
  added: EdgeTransaction[]
  syncedTokenIds: EdgeTokenId[][]
  state: FakeEngineState
  /** The engine itself, for a test that replaces one of its members. */
  engine: any // A partial fake, so it has no engine type
} {
  const added: EdgeTransaction[] = []
  const syncedTokenIds: EdgeTokenId[][] = []

  const state: FakeEngineState = {
    syncComplete: false,
    transactionList: {},
    txIdMap: {},
    walletLocalData: {
      blockHeight: 400,
      highestTxBlockHeight: 0,
      lastTransactionDate: {},
      lastTransactionQueryHeight: {}
    }
  }

  // Every field reads through to `state`, so a test that sets one before the
  // call is seeing what the engine sees; a spread would copy `syncComplete`.
  const engine = {
    get syncComplete() {
      return state.syncComplete
    },
    get transactionList() {
      return state.transactionList
    },
    get txIdMap() {
      return state.txIdMap
    },
    get walletLocalData() {
      return state.walletLocalData
    },
    enabledTokenIds: [] as string[],
    engineOn: true,
    killCount: 0,
    walletLocalDataDirty: false,
    addTransaction(tokenId: EdgeTokenId, tx: EdgeTransaction) {
      added.push(tx)
    },
    hasSettledCopy(tokenId: EdgeTokenId, txid: string) {
      const index = state.txIdMap[tokenId ?? '']?.[normalizeAddress(txid)]
      const known = state.transactionList[tokenId ?? '']?.[index]
      return known != null && known.blockHeight !== 0
    },
    currencyEngineCallbacks: { onNewTokens() {} },
    currencyInfo: { pluginId: 'test' },
    log: Object.assign(() => {}, { warn: () => {} }),
    networkInfo: { networkAdapterConfigs: [] },
    sendTransactionEvents() {},
    transactionsLoaded: true,
    syncTracker: {
      setHistoryRatios(tokenIds: EdgeTokenId[]) {
        syncedTokenIds.push(tokenIds)
      }
    },
    updateBlockHeight(height: number) {
      state.walletLocalData.blockHeight = height
    },
    walletInfo: { id: 'w' }
  }

  const network = new EthereumNetwork(engine as unknown as EthereumEngine)
  return { network, added, syncedTokenIds, state, engine }
}

const makeUpdate = (
  tuple: EdgeTransactionsBlockHeightTuple
): Parameters<EthereumNetwork['processEthereumNetworkUpdate']>[0] => ({
  tokenTxs: new Map([[null, tuple]]),
  server: 'test'
})

/**
 * A `partial` tuple is a history pass whose internal-transaction source
 * failed, so its rows carry the external half of every transaction and none
 * of the internal half. Those rows are still worth applying, but the pass is
 * not a complete view of the range it covered, so it must neither report the
 * asset synced nor close the window it queried. A chain whose only
 * internal-transaction source is down therefore holds its wallets at the
 * ratio they reached, which is the honest reading: the history really is
 * incomplete, and the missing rows merge in once the source answers.
 */
describe('processEthereumNetworkUpdate with a failed internal-tx source', function () {
  it('withholds the synced flag, so the ratio stays honest', function () {
    const { network, syncedTokenIds } = makeFakeEngine()

    network.processEthereumNetworkUpdate(
      makeUpdate({
        blockHeight: 400,
        edgeTransactions: [makeTx()],
        partial: true
      })
    )

    assert.deepEqual(syncedTokenIds, [[]])
  })

  it('keeps the query window open for the missing internal rows', function () {
    const { network, state } = makeFakeEngine()

    network.processEthereumNetworkUpdate(
      makeUpdate({
        blockHeight: 400,
        edgeTransactions: [makeTx()],
        partial: true
      })
    )

    assert.isUndefined(state.walletLocalData.lastTransactionQueryHeight[''])
    assert.isUndefined(state.walletLocalData.lastTransactionDate[''])
  })

  it('leaves a known confirmed transaction alone', function () {
    const { network, added, state } = makeFakeEngine()
    state.transactionList[''] = [makeTx({ nativeAmount: '900' })]
    state.txIdMap[''] = { [txid.toLowerCase().replace('0x', '')]: 0 }

    network.processEthereumNetworkUpdate(
      makeUpdate({
        blockHeight: 400,
        edgeTransactions: [makeTx()],
        partial: true
      })
    )

    assert.lengthOf(added, 0)
  })

  it('still applies a transaction it has never seen', function () {
    const { network, added, state } = makeFakeEngine()
    state.transactionList[''] = [makeTx({ nativeAmount: '900' })]
    state.txIdMap[''] = { [txid.toLowerCase().replace('0x', '')]: 0 }

    network.processEthereumNetworkUpdate(
      makeUpdate({
        blockHeight: 400,
        edgeTransactions: [makeTx(), makeTx({ txid: otherTxid })],
        partial: true
      })
    )

    assert.lengthOf(added, 1)
    assert.equal(added[0].txid, otherTxid)
  })

  it('still advances the query window on a complete pass', function () {
    const { network, added, syncedTokenIds, state } = makeFakeEngine()

    network.processEthereumNetworkUpdate(
      makeUpdate({ blockHeight: 400, edgeTransactions: [makeTx()] })
    )

    assert.deepEqual(syncedTokenIds, [[null]])
    assert.lengthOf(added, 1)
    assert.equal(state.walletLocalData.lastTransactionQueryHeight[''], 400)
  })
})

describe('a partial pass on a wallet that has not read its history', function () {
  it('leaves a stored confirmed transaction alone', async function () {
    const { network, added, state, engine } = makeFakeEngine()
    engine.transactionsLoaded = false
    let sends = 0
    engine.sendTransactionEvents = () => ++sends
    engine.loadTransactions = async () => {
      await Promise.resolve()
      state.transactionList[''] = [makeTx({ nativeAmount: '5000' })]
      state.txIdMap[''] = { [normalizeAddress(txid)]: 0 }
      engine.transactionsLoaded = true
    }

    network.processEthereumNetworkUpdate(
      makeUpdate({
        blockHeight: 400,
        edgeTransactions: [makeTx(), makeTx({ txid: otherTxid })],
        partial: true
      })
    )
    assert.deepEqual(added, [])
    sends = 0
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(
      added.map(tx => tx.txid),
      [otherTxid]
    )
    assert.equal(sends, 1)
  })

  const partialUpdate = makeUpdate({
    blockHeight: 400,
    edgeTransactions: [makeTx()],
    partial: true
  })

  it('logs each cause of a failing load once, and adds nothing', async function () {
    const { network, added, engine } = makeFakeEngine()
    const { log, errors } = makeRecordingLog()
    engine.log = log
    /** Polls with a load that fails for this cause, or works without one. */
    const poll = async (cause?: string): Promise<void> => {
      engine.transactionsLoaded = false
      engine.loadTransactions = async () => {
        if (cause != null) throw new Error(cause)
        engine.transactionsLoaded = true
      }
      network.processEthereumNetworkUpdate(partialUpdate)
      await new Promise(resolve => setTimeout(resolve, 0))
    }

    await poll('disk full')
    await poll('disk full')
    assert.lengthOf(errors, 1)
    assert.include(errors[0], 'disk full')
    await poll('locked')
    assert.lengthOf(errors, 2)
    assert.include(errors[1], 'locked')
    assert.deepEqual(added, [])

    // A load that works makes the same cause news again:
    await poll()
    assert.lengthOf(added, 1)
    await poll('locked')
    assert.lengthOf(errors, 3)
  })

  it('adds nothing when a resync lands during the load', async function () {
    const { network, added, engine } = makeFakeEngine()
    engine.transactionsLoaded = false
    engine.loadTransactions = async () => {
      ++engine.killCount
      engine.transactionsLoaded = true
    }
    network.processEthereumNetworkUpdate(partialUpdate)
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.deepEqual(added, [])
  })
})

describe('a partial pass on a wallet with more history than memory holds', function () {
  const COUNT = 2600
  const PARTIAL = '1000'
  const WHOLE = '5000'
  // The oldest transactions are the ones that only the database holds:
  const oldTxid = '0x1'

  const makeRows = (nativeAmount: string): EdgeTransaction[] =>
    Array.from({ length: COUNT }, (_, i) =>
      makeTx({
        txid: `0x${i.toString(16)}`,
        date: 1717000000 + i,
        nativeAmount
      })
    )

  /** Reports the whole history to an engine, and saves what it takes. */
  async function sync(
    engine: TestEngine,
    nativeAmount: string,
    partial: boolean
  ): Promise<void> {
    // The network reads only this much of a chain's own engine:
    Object.assign(engine, { networkInfo: { networkAdapterConfigs: [] } })
    const network = new EthereumNetwork(engine as unknown as EthereumEngine)
    network.processEthereumNetworkUpdate(
      makeUpdate({
        blockHeight: 500,
        edgeTransactions: makeRows(nativeAmount),
        includesInternal: !partial,
        partial
      })
    )
    // A partial pass can wait for the history first:
    if (partial) await engine.load()
    await new Promise(resolve => setTimeout(resolve, 0))
    await engine.save()
    assert.lengthOf(engine.transactionList[''], 2500)
    assert.notProperty(engine.txIdMap[''], '1')
  }

  async function countAmounts(
    fixture: Fixture
  ): Promise<{ [nativeAmount: string]: number }> {
    const out: { [nativeAmount: string]: number } = {}
    for (const tx of await db(fixture).getTxs()) {
      const amount = tx.nativeAmounts.get(null) ?? 'none'
      out[amount] = (out[amount] ?? 0) + 1
    }
    return out
  }

  /** The engine again, or a new one over the same storage. */
  const cases: Array<
    [string, (fixture: Fixture, engine: TestEngine) => Promise<TestEngine>]
  > = [
    ['in one session', async (_fixture, engine) => engine],
    ['across a restart', async fixture => await fixture.restart()],
    [
      'across a restart with a checkpoint',
      async fixture => await fixture.restart({ seenTxCheckpoint: '500' })
    ]
  ]

  for (const [when, next] of cases) {
    it(`takes the whole amounts after the partial ones, ${when}`, async function () {
      this.timeout(120000)
      const fixture = await makeStoreFixture()
      await sync(fixture.engine, PARTIAL, true)
      assert.deepEqual(await countAmounts(fixture), { [PARTIAL]: COUNT })

      const engine = await next(fixture, fixture.engine)
      await sync(engine, WHOLE, false)
      assert.deepEqual(await countAmounts(fixture), { [WHOLE]: COUNT })

      // The correction is what counts as stored now:
      engine.addTransaction(null, makeRows(WHOLE)[1], undefined, true)
      assert.equal(engine.dirtyTxids.size, 0)
    })

    it(`keeps the whole amounts from a later partial pass, ${when}`, async function () {
      this.timeout(120000)
      const fixture = await makeStoreFixture()
      await sync(fixture.engine, WHOLE, false)

      const engine = await next(fixture, fixture.engine)
      await sync(engine, PARTIAL, true)
      assert.deepEqual(await countAmounts(fixture), { [WHOLE]: COUNT })
    })
  }

  it('keeps the whole amounts of transactions that also moved a token', async function () {
    this.timeout(120000)
    const fixture = await makeStoreFixture()
    // The token has room in memory, so these are read whole at a load:
    for (const tx of makeRows('7').slice(0, 50)) {
      fixture.engine.addTransaction(TOKEN_ID, {
        ...tx,
        currencyCode: 'USDC',
        tokenId: TOKEN_ID
      })
    }
    await sync(fixture.engine, WHOLE, false)

    const engine = await fixture.restart()
    assert.lengthOf(engine.transactionList[TOKEN_ID], 50)
    await sync(engine, PARTIAL, true)
    assert.deepEqual(await countAmounts(fixture), { [WHOLE]: COUNT })
  })

  it('does not show a corrected transaction as a new one', async function () {
    this.timeout(120000)
    const fixture = await makeStoreFixture()
    await sync(fixture.engine, PARTIAL, true)
    const engine = await fixture.restart()
    engine.seenTxCheckpoint = '400'
    engine.addTransaction(null, makeRows(WHOLE)[1], undefined, true)
    assert.deepEqual(
      engine.transactionEvents.map(event => [
        event.transaction.txid,
        event.isNew
      ]),
      [[oldTxid, false]]
    )
  })

  it('leaves alone one that a report not known to be whole changes', async function () {
    this.timeout(120000)
    const fixture = await makeStoreFixture()
    await sync(fixture.engine, WHOLE, false)
    const engine = await fixture.restart()

    // A chain can have a source that leaves out internal transactions:
    const network = new EthereumNetwork(
      Object.assign(engine, {
        networkInfo: { networkAdapterConfigs: [] }
      }) as unknown as EthereumEngine
    )
    const [, old] = makeRows(PARTIAL)
    network.processEthereumNetworkUpdate(
      makeUpdate({ blockHeight: 500, edgeTransactions: [old] })
    )
    // Other chains report one transfer, a rounded date, or only the fee:
    const [, whole] = makeRows(WHOLE)
    engine.addTransaction(null, { ...whole, nativeAmount: '-7' })
    engine.addTransaction(null, { ...whole, date: whole.date + 0.5 })
    engine.addTransaction(null, { ...whole, networkFee: '9' })
    assert.equal(engine.dirtyTxids.size, 0)
    assert.deepEqual(engine.transactionEvents, [])
  })

  it('leaves alone one whose report lacks its gas details', async function () {
    this.timeout(120000)
    const fixture = await makeStoreFixture()
    await sync(fixture.engine, WHOLE, false)
    const engine = await fixture.restart()
    const network = new EthereumNetwork(
      Object.assign(engine, {
        networkInfo: { networkAdapterConfigs: [] }
      }) as unknown as EthereumEngine
    )
    const [, first, second] = makeRows(PARTIAL)
    network.processEthereumNetworkUpdate(
      makeUpdate({
        blockHeight: 500,
        edgeTransactions: [first, second],
        includesInternal: true,
        incompleteTxids: new Set([normalizeAddress(first.txid)])
      })
    )
    assert.deepEqual([...engine.dirtyTxids], [normalizeAddress(second.txid)])
  })

  it('leaves alone one the core stored without its detail', async function () {
    this.timeout(120000)
    const fixture = await makeStoreFixture()
    await sync(fixture.engine, WHOLE, false)
    await db(fixture).runSql`DELETE FROM ${db(fixture).txDetail}`
    await sync(await fixture.restart(), PARTIAL, true)
    assert.deepEqual(await countAmounts(fixture), { [WHOLE]: COUNT })
  })
})

describe('a partial pass on a wallet with a dropped transaction', function () {
  it('leaves it alone', async function () {
    const fixture = await makeStoreFixture()
    const dropped = makeTx({
      blockHeight: -1,
      confirmations: 'dropped',
      nativeAmount: '5000'
    })
    fixture.engine.addTransaction(null, dropped)
    await fixture.engine.save()

    const engine = await fixture.restart()
    const network = new EthereumNetwork(
      Object.assign(engine, {
        networkInfo: { networkAdapterConfigs: [] }
      }) as unknown as EthereumEngine
    )
    network.processEthereumNetworkUpdate(
      makeUpdate({
        blockHeight: 400,
        edgeTransactions: [makeTx()],
        partial: true
      })
    )
    assert.equal(engine.transactionList[''][0].nativeAmount, '5000')
    assert.equal(engine.transactionList[''][0].blockHeight, -1)
    assert.equal(engine.dirtyTxids.size, 0)
  })
})

describe('a history pass that a resync overtakes', function () {
  it('writes neither its rows nor its query height', async function () {
    const { network, added, state, engine } = makeFakeEngine()
    engine.networkInfo.addressQueryLookbackBlocks = 0
    const raw = network as any
    raw.qualifyNetworkAdapters = () => [{}]
    raw.mergeInternalTxs = async () => {}
    raw.check = async () => {
      ++engine.killCount
      return makeUpdate({ blockHeight: 400, edgeTransactions: [makeTx()] })
    }
    await network.acquireTxs(null, engine.killCount)
    assert.deepEqual(added, [])
    assert.deepEqual(state.walletLocalData.lastTransactionQueryHeight, {})
  })

  /** A network with one token, which records the assets it asks about. */
  function makeTokenNetwork(onQuery: (engine: any) => void): {
    network: EthereumNetwork
    engine: any // A partial fake, so it has no engine type
    queried: EdgeTokenId[]
    state: FakeEngineState
  } {
    const { network, state, engine } = makeFakeEngine()
    engine.enabledTokenIds = ['token1']
    engine.networkInfo.addressQueryLookbackBlocks = 0
    const queried: EdgeTokenId[] = []
    const raw = network as any
    raw.acquireTokenBalance = async () => {}
    raw.qualifyNetworkAdapters = () => [{}]
    raw.mergeInternalTxs = async () => {}
    raw.check = async (_method: string, params: { tokenId: EdgeTokenId }) => {
      queried.push(params.tokenId)
      onQuery(engine)
      const tuple = { blockHeight: 400, edgeTransactions: [] }
      return { tokenTxs: new Map([[params.tokenId, tuple]]), server: 'test' }
    }
    return { network, engine, queried, state }
  }

  it('does not go on to the next asset', async function () {
    const { network, queried, state } = makeTokenNetwork(engine => {
      ++engine.killCount
    })
    await network.acquireUpdates()
    assert.deepEqual(queried, [null])
    assert.deepEqual(state.walletLocalData.lastTransactionQueryHeight, {})
  })

  it('does not begin until the engine is on again', async function () {
    const { network, engine, queried } = makeTokenNetwork(() => {})
    engine.engineOn = false
    engine.killCount = 1
    await network.acquireUpdates()
    assert.deepEqual(queried, [])

    engine.engineOn = true
    await network.acquireUpdates()
    assert.deepEqual(queried, [null, 'token1'])
  })

  it('can begin before the first start', async function () {
    const { network, engine, queried } = makeTokenNetwork(() => {})
    engine.engineOn = false
    await network.acquireUpdates()
    assert.deepEqual(queried, [null, 'token1'])
  })
})

describe('syncNetwork across a kill', function () {
  const tick = async (): Promise<void> => {
    await new Promise(resolve => setTimeout(resolve, 5))
  }

  // The checkpoint a wallet's first start sends, which any height satisfies:
  const optionsAt = (checkpoint?: string, needsSync?: boolean): object => ({
    subscribeParam: { address: 'address', checkpoint, needsSync }
  })
  const options = optionsAt('0')

  /** Runs a test whose retries do not wait. */
  async function withoutDelays(task: () => Promise<void>): Promise<void> {
    const { setTimeout: realSetTimeout } = global
    global.setTimeout = ((callback: () => void) =>
      realSetTimeout(callback, 0)) as typeof global.setTimeout
    try {
      await task()
    } finally {
      global.setTimeout = realSetTimeout
    }
  }

  /** The engine's own kill, restart and sync, over a network that is fake. */
  function makeSyncEngine(acquireUpdates: () => Promise<void>): {
    engine: any // A partial fake, so it has no engine type
    errors: string[]
  } {
    const { log, errors } = makeRecordingLog()
    const engine = Object.assign(Object.create(EthereumEngine.prototype), {
      engineOn: true,
      error: log.error,
      ethNetwork: { acquireUpdates, stop() {} },
      killCount: 0,
      log,
      runRestartQueued: makeMutex(),
      async startEngine() {
        engine.startRequested = true
        engine.engineOn = true
      },
      startRequested: true,
      owedBlockHeight: 0,
      subscribedSyncCount: 0,
      syncComplete: true,
      tasks: new Map(),
      walletLocalData: { highestTxBlockHeight: 0, publicKey: 'address' }
    })
    return { engine, errors }
  }

  /** What a resync does around its clear, which waits for the task. */
  const restart = async (
    engine: any,
    task: () => Promise<void> = async () => {}
  ): Promise<void> => {
    await engine.runRestartQueued(async () => {
      await engine.restartAround(task)
    })
  }

  it('makes a new pass when a resync cuts one short', async function () {
    let passes = 0
    const { engine, errors } = makeSyncEngine(async () => {
      if (++passes === 1) await restart(engine)
    })
    await engine.syncNetwork(options)
    assert.equal(passes, 2)
    assert.deepEqual(errors, [])
  })

  it('makes a new pass when a request fails in one a resync cut short', async function () {
    let passes = 0
    const { engine, errors } = makeSyncEngine(async () => {
      if (++passes > 1) return
      await restart(engine)
      throw new Error('no answer')
    })
    await engine.syncNetwork(options)
    assert.equal(passes, 2)
    assert.deepEqual(errors, [])
  })

  it('waits for a resync to end before a new pass', async function () {
    let passes = 0
    const cleared = makeDeferred<undefined>()
    let resync: Promise<void> | undefined
    const { engine, errors } = makeSyncEngine(async () => {
      if (++passes > 1) assert.isTrue(engine.engineOn)
      else resync = restart(engine, async () => await cleared.promise)
    })
    const sync = engine.syncNetwork(options)
    await tick()
    assert.equal(passes, 1)

    // A second resync that is waiting is no reason to give up either:
    const second = restart(engine, tick)
    cleared.resolve(undefined)
    await Promise.all([resync, second, sync])
    assert.isAtLeast(passes, 2)
    assert.isTrue(engine.engineOn)
    assert.deepEqual(errors, [])
  })

  it('gives the pass after a resync retries of its own', async function () {
    // A server that is behind uses up the retries, except for the last one:
    await withoutDelays(async () => {
      let passes = 0
      const { engine, errors } = makeSyncEngine(async () => {
        ++passes
        if (passes === 11) await restart(engine)
        if (passes === 13) engine.walletLocalData.highestTxBlockHeight = 9
      })
      await engine.syncNetwork(optionsAt('9'))
      assert.equal(passes, 13)
      assert.deepEqual(errors, [])
    })
  })

  it('ends at once when the core stops the engine during a pass', async function () {
    const answer = makeDeferred<undefined>()
    let passes = 0
    const { engine, errors } = makeSyncEngine(async () => {
      ++passes
      await answer.promise
      throw new Error('no answer')
    })
    const sync = engine.syncNetwork(options)
    await engine.killEngine()
    answer.resolve(undefined)
    await sync
    assert.equal(passes, 1)
    assert.deepEqual(errors, [])
  })

  it('ends at once when the core stops the engine between two passes', async function () {
    let passes = 0
    const { engine, errors } = makeSyncEngine(async () => {
      ++passes
    })
    // The server is behind, so the sync waits a second for the next pass:
    const sync = engine.syncNetwork(optionsAt('9'))
    await tick()
    const start = Date.now()
    await engine.killEngine()
    await sync
    assert.isBelow(Date.now() - start, 500)
    assert.equal(passes, 1)
    assert.deepEqual(errors, [])
  })

  it('gives way to the sync that follows a pause', async function () {
    const answers: Array<Deferred<undefined>> = []
    const { engine, errors } = makeSyncEngine(async () => {
      const answer = makeDeferred<undefined>()
      answers.push(answer)
      await answer.promise
    })
    const first = engine.syncNetwork(options)
    await engine.killEngine()
    await engine.startEngine()
    const second = engine.syncNetwork(options)
    for (const answer of answers) answer.resolve(undefined)
    await Promise.all([first, second])
    assert.equal(answers.length, 2)
    assert.deepEqual(errors, [])
  })

  it('makes one pass before the first start', async function () {
    let passes = 0
    const { engine, errors } = makeSyncEngine(async () => {
      ++passes
    })
    engine.engineOn = false
    await engine.syncNetwork(options)
    assert.equal(passes, 1)
    assert.deepEqual(errors, [])
  })

  it('gives way to a sync for a newer block', async function () {
    const { engine, errors } = makeSyncEngine(async () => {})
    // The server is behind, so each sync waits a second for its next pass:
    const first = engine.syncNetwork(optionsAt('9'))
    await tick()
    const start = Date.now()
    const second = engine.syncNetwork(optionsAt('10'))
    await first
    assert.isBelow(Date.now() - start, 500)
    await engine.killEngine()
    await second
    assert.deepEqual(errors, [])
  })

  /**
   * An engine at block 99 that was asked for 100 and did not get there, over
   * a server that has the block from the third pass after `catchUp`.
   */
  function makeLaggingEngine(): {
    engine: any // A partial fake, so it has no engine type
    errors: string[]
    /** Runs the next sync, and says how high it got. */
    catchUp: (options: object) => Promise<number>
    duringPass: (task: () => Promise<void>) => void
  } {
    let task: (() => Promise<void>) | undefined
    let passesLeft = Infinity
    const { engine, errors } = makeSyncEngine(async () => {
      const engineOn: boolean = engine.engineOn
      await task?.()
      if (!engineOn) return
      const { walletLocalData } = engine
      walletLocalData.highestTxBlockHeight = --passesLeft > 0 ? 99 : 100
    })
    return {
      engine,
      errors,
      async catchUp(options) {
        task = undefined
        passesLeft = 3
        await withoutDelays(async () => {
          await engine.syncNetwork(options)
        })
        return engine.walletLocalData.highestTxBlockHeight
      },
      duringPass(next) {
        task = async () => {
          task = undefined
          await next()
        }
      }
    }
  }

  // What ends the first sync, each at every moment of it:
  const resync = async (engine: any): Promise<void> => {
    await restart(engine, async () => {
      engine.walletLocalData.highestTxBlockHeight = 0
    })
  }
  const stops: Array<[string, (engine: any) => Promise<void>]> = [
    [
      'a pause',
      async engine => {
        await engine.killEngine()
      }
    ],
    ['a resync', resync],
    [
      'a resync during a pause',
      async engine => {
        await engine.killEngine()
        await resync(engine)
      }
    ]
  ]
  // The first start's old checkpoint, or a change server with nothing new:
  const restarts: Array<[string, object]> = [
    ['an older block', optionsAt('90')],
    ['no sync', optionsAt('90', false)],
    ['the mempool', optionsAt()]
  ]
  for (const [stopName, stop] of stops) {
    for (const [restartName, restartOptions] of restarts) {
      const name = `after ${stopName}, when the restart asks for ${restartName}`

      it(`still reaches its block ${name}`, async function () {
        // During a pass:
        const first = makeLaggingEngine()
        first.duringPass(async () => await stop(first.engine))
        const firstSync = first.engine.syncNetwork(optionsAt('100'))
        await tick()
        await first.engine.startEngine()
        assert.equal(await first.catchUp(restartOptions), 100)
        await firstSync

        // Between two passes:
        const second = makeLaggingEngine()
        const secondSync = second.engine.syncNetwork(optionsAt('100'))
        await tick()
        await stop(second.engine)
        await second.engine.startEngine()
        assert.equal(await second.catchUp(restartOptions), 100)
        await secondSync

        // Before the first pass:
        const third = makeLaggingEngine()
        await third.engine.killEngine()
        const thirdSync = third.engine.syncNetwork(optionsAt('100'))
        await stop(third.engine)
        await third.engine.startEngine()
        assert.equal(await third.catchUp(restartOptions), 100)
        await thirdSync
        assert.deepEqual(
          [...first.errors, ...second.errors, ...third.errors],
          []
        )
      })
    }
  }

  it('still reaches its block when a newer sync asks for an older one', async function () {
    const { engine, errors, catchUp } = makeLaggingEngine()
    const first = engine.syncNetwork(optionsAt('100'))
    await tick()
    assert.equal(await catchUp(optionsAt('90')), 100)
    await first
    assert.deepEqual(errors, [])
  })

  const failures: Array<[string, () => Error, number]> = [
    ['a request fails', () => new Error('no answer'), 1],
    // These have retries of their own, which can run out:
    ['the rate limit lasts', () => new RateLimitError('slow down'), 11]
  ]
  for (const [failureName, makeError, failedPasses] of failures) {
    for (const [restartName, restartOptions] of restarts) {
      it(`still reaches its block after ${failureName}, when the next sync asks for ${restartName}`, async function () {
        let passes = 0
        let isFailing = true
        const { engine, errors } = makeSyncEngine(async () => {
          ++passes
          if (isFailing) throw makeError()
          // The server is behind at first:
          ++engine.walletLocalData.highestTxBlockHeight
        })
        engine.walletLocalData.highestTxBlockHeight = 98
        await withoutDelays(async () => {
          await engine.syncNetwork(optionsAt('100'))
          assert.equal(passes, failedPasses)
          assert.lengthOf(errors, 1)

          isFailing = false
          await engine.syncNetwork(restartOptions)
        })
        assert.equal(passes, failedPasses + 2)
        assert.equal(engine.walletLocalData.highestTxBlockHeight, 100)
      })
    }
  }

  it('makes one pass a sync while every request fails', async function () {
    let passes = 0
    let fullRatios = 0
    const { engine, errors } = makeSyncEngine(async () => {
      ++passes
      throw new Error('no answer')
    })
    engine.syncComplete = false
    engine.setOneHundoSyncRatio = () => ++fullRatios
    await engine.syncNetwork(optionsAt('100'))
    assert.equal(passes, 1)

    // The owed block does not hold back the sync ratio:
    await engine.syncNetwork(optionsAt('90', false))
    assert.equal(passes, 2)
    assert.equal(fullRatios, 1)
    await engine.syncNetwork(optionsAt())
    assert.equal(passes, 3)
    assert.lengthOf(errors, 3)
  })

  it('gives up a block that a server which answers never reaches', async function () {
    await withoutDelays(async () => {
      let passes = 0
      const { engine, errors } = makeSyncEngine(async () => {
        ++passes
      })
      await engine.syncNetwork(optionsAt('100'))
      assert.equal(passes, 11)
      assert.lengthOf(errors, 1)

      // Later syncs are as quick as if it had never been asked for:
      await engine.syncNetwork(options)
      assert.equal(passes, 12)
      await engine.syncNetwork(optionsAt('90', false))
      await engine.syncNetwork(optionsAt())
      assert.equal(passes, 12)
      assert.lengthOf(errors, 1)
    })
  })

  it('owes nothing once it has reached its block', async function () {
    let passes = 0
    const { engine, errors } = makeSyncEngine(async () => {
      if (++passes === 1) engine.walletLocalData.highestTxBlockHeight = 100
    })
    await engine.syncNetwork(optionsAt('100'))
    assert.equal(passes, 1)

    // A resync reads the chain again, and waits for no block it once had:
    await resync(engine)
    await engine.syncNetwork(options)
    assert.equal(passes, 2)
    // Nothing is asked of a server that has nothing new:
    await engine.syncNetwork(optionsAt('90', false))
    assert.equal(passes, 2)
    assert.deepEqual(errors, [])
  })
})
