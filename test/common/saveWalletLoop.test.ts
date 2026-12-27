import { assert } from 'chai'
import { describe, it } from 'mocha'

import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { DATA_STORE_FILE, TRANSACTION_STORE_FILE } from '../../src/common/types'
import { makeMutex } from '../../src/common/utils'
import { fakeLog } from '../fake/fakeLog'

/** Only the members `saveWalletLoop` reaches through `this`. */
const makeEngine = (failing: Set<string>, saved: Map<string, string>): any =>
  Object.assign(Object.create(CurrencyEngine.prototype), {
    error: () => {},
    problems: new Map(),
    saveMutex: makeMutex(),
    loadTransactions: async () => {},
    log: fakeLog,
    otherData: { cursor: 5 },
    transactionList: { '': [{ txid: 'a' }] },
    transactionListDirty: true,
    txIdList: {},
    txIdMap: {},
    walletLocalData: {},
    walletLocalDataDirty: true,
    walletLocalDisklet: {
      setText: async (path: string, text: string) => {
        if (failing.has(path)) throw new Error('storage is full')
        saved.set(path, text)
      }
    }
  })

describe('saveWalletLoop', function () {
  it('never saves the wallet data ahead of its transactions', async function () {
    const failing = new Set([TRANSACTION_STORE_FILE])
    const saved = new Map<string, string>()
    const engine = makeEngine(failing, saved)

    await engine.saveWalletLoop()
    assert.isFalse(saved.has(DATA_STORE_FILE))
    assert.isTrue(engine.transactionListDirty)
    assert.isTrue(engine.walletLocalDataDirty)

    failing.clear()
    await engine.saveWalletLoop()
    assert.deepEqual(JSON.parse(saved.get(DATA_STORE_FILE) ?? ''), {
      otherData: { cursor: 5 }
    })
    assert.isFalse(engine.transactionListDirty)
    assert.isFalse(engine.walletLocalDataDirty)
  })

  it('logs each cause of a repeated failure once', async function () {
    const engine = makeEngine(new Set(), new Map())
    engine.transactionListDirty = false
    const lines: string[] = []
    const write = (...args: unknown[]): void => {
      lines.push(args.map(String).join(' '))
    }
    engine.log = Object.assign(write, { warn: write, error: write })
    let cause: string | undefined
    engine.walletLocalDisklet.setText = async () => {
      if (cause != null) throw new Error(cause)
    }

    for (cause of ['busy', 'full', 'busy', 'full', undefined, 'busy']) {
      engine.walletLocalDataDirty = true
      await engine.saveWalletLoop()
      assert.equal(engine.walletLocalDataDirty, cause != null)
    }
    assert.deepEqual(lines, [
      'walletLocalDataDirty. Saving...',
      'Error saving walletLocalData Error: busy',
      'Error saving walletLocalData (failure 2) Error: full',
      'Recovered: saving walletLocalData, after 4 failures',
      'walletLocalDataDirty. Saving...',
      'Error saving walletLocalData Error: busy'
    ])
  })

  it('stops logging a failure whose text always changes', async function () {
    const engine = makeEngine(new Set(), new Map())
    let errors = 0
    engine.log = Object.assign(() => {}, {
      error: () => {
        ++errors
      }
    })
    for (let i = 0; i < 50; ++i) {
      engine.logProblem('error', 'topic', 'It failed:', `request ${i}`)
    }
    assert.equal(errors, 10)
  })

  it('never lets an older save finish after a newer one', async function () {
    const saved = new Map<string, string>()
    const engine = makeEngine(new Set(), saved)
    const { setText } = engine.walletLocalDisklet
    let delay = 20
    engine.walletLocalDisklet.setText = async (path: string, text: string) => {
      await new Promise(resolve => setTimeout(resolve, delay))
      await setText(path, text)
    }

    const older = engine.saveWalletLoop()
    await new Promise(resolve => setTimeout(resolve, 1))
    delay = 0
    engine.otherData = { cursor: 0 }
    engine.walletLocalDataDirty = true
    await Promise.all([older, engine.saveWalletLoop()])
    assert.deepEqual(JSON.parse(saved.get(DATA_STORE_FILE) ?? ''), {
      otherData: { cursor: 0 }
    })
  })

  it('saves changes made during a save on the next pass', async function () {
    const saved = new Map<string, string>()
    const engine = makeEngine(new Set(), saved)
    const { setText } = engine.walletLocalDisklet
    engine.walletLocalDisklet.setText = async (path: string, text: string) => {
      if (path === TRANSACTION_STORE_FILE) {
        engine.otherData = { cursor: 9 }
        engine.transactionListDirty = true
        engine.walletLocalDataDirty = true
      }
      await setText(path, text)
    }

    await engine.saveWalletLoop()
    assert.deepEqual(JSON.parse(saved.get(DATA_STORE_FILE) ?? ''), {
      otherData: { cursor: 5 }
    })
    assert.isTrue(engine.transactionListDirty)
    assert.isTrue(engine.walletLocalDataDirty)
  })
})
