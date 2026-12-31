import { assert } from 'chai'
import { EdgeTokenId, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { normalizeAddress } from '../../../src/common/utils'
import { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import {
  EdgeTransactionsBlockHeightTuple,
  EthereumNetwork
} from '../../../src/ethereum/EthereumNetwork'
import {
  db,
  Fixture,
  makeStoreFixture,
  TestEngine
} from '../../common/txStoreFixture'
import { makeRecordingLog } from '../../fake/fakeLog'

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
    hasConfirmedCopy(tokenId: EdgeTokenId, txid: string) {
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
      engine.addTransaction(null, makeRows(WHOLE)[1])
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

  it('does not show a corrected transaction as a new one', async function () {
    this.timeout(120000)
    const fixture = await makeStoreFixture()
    await sync(fixture.engine, PARTIAL, true)
    const engine = await fixture.restart()
    engine.seenTxCheckpoint = '400'
    engine.addTransaction(null, makeRows(WHOLE)[1])
    assert.deepEqual(
      engine.transactionEvents.map(event => [
        event.transaction.txid,
        event.isNew
      ]),
      [[oldTxid, false]]
    )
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

describe('syncNetwork across a resync', function () {
  // The checkpoint a wallet's first start sends, which any height satisfies:
  const options = {
    subscribeParam: { address: 'address', checkpoint: '0' }
  }

  function makeSyncEngine(acquireUpdates: () => Promise<void>): {
    engine: any // A partial fake, so it has no engine type
    errors: string[]
  } {
    const { log, errors } = makeRecordingLog()
    const engine = {
      engineOn: true,
      error: log.error,
      ethNetwork: { acquireUpdates },
      killCount: 0,
      log,
      walletLocalData: { highestTxBlockHeight: 0, publicKey: 'address' }
    }
    return { engine, errors }
  }

  it('makes a new pass when a kill cuts one short', async function () {
    this.timeout(15000)
    let passes = 0
    const { engine, errors } = makeSyncEngine(async () => {
      // A resync turns the engine off and on again during the first pass:
      if (++passes === 1) ++engine.killCount
    })
    await EthereumEngine.prototype.syncNetwork.call(engine, options)
    assert.equal(passes, 2)
    assert.deepEqual(errors, [])
  })

  it('makes a new pass when a request fails in one a kill cut short', async function () {
    this.timeout(15000)
    let passes = 0
    const { engine, errors } = makeSyncEngine(async () => {
      if (++passes > 1) return
      ++engine.killCount
      throw new Error('no answer')
    })
    await EthereumEngine.prototype.syncNetwork.call(engine, options)
    assert.equal(passes, 2)
    assert.deepEqual(errors, [])
  })

  it('makes a new pass when one finds the engine off', async function () {
    this.timeout(15000)
    let passes = 0
    const { engine, errors } = makeSyncEngine(async () => {
      if (++passes === 1) setTimeout(() => (engine.engineOn = true), 10)
    })
    engine.engineOn = false
    engine.killCount = 1
    await EthereumEngine.prototype.syncNetwork.call(engine, options)
    assert.equal(passes, 2)
    assert.deepEqual(errors, [])
  })

  it('makes one pass before the first start', async function () {
    let passes = 0
    const { engine, errors } = makeSyncEngine(async () => {
      ++passes
    })
    engine.engineOn = false
    await EthereumEngine.prototype.syncNetwork.call(engine, options)
    assert.equal(passes, 1)
    assert.deepEqual(errors, [])
  })
})
