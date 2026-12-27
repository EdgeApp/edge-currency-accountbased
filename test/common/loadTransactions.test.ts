import { assert } from 'chai'
import { describe, it } from 'mocha'

import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { TRANSACTION_STORE_FILE } from '../../src/common/types'
import { makeMutex } from '../../src/common/utils'
import { fakeLog } from '../fake/fakeLog'

/** Only the members the load and save reach through `this`. */
const makeEngine = (files: Map<string, string>): any =>
  Object.assign(Object.create(CurrencyEngine.prototype), {
    currencyInfo: { currencyCode: 'TEST', pluginId: 'test' },
    error: () => {},
    problems: new Map(),
    saveMutex: makeMutex(),
    getTxCheckpoint: () => '0',
    log: fakeLog,
    selectSeenTxCheckpoint: () => '0',
    transactionList: { '': [] },
    transactionListDirty: true,
    transactionsLoaded: false,
    txIdList: { '': [] },
    txIdMap: { '': {} },
    walletLocalData: { numTransactions: {} },
    walletLocalDataDirty: false,
    walletLocalDisklet: {
      getText: async (path: string) => {
        await new Promise(resolve => setTimeout(resolve, 1))
        const text = files.get(path)
        if (text == null) throw new Error('No such file')
        return text
      },
      setText: async (path: string, text: string) => {
        files.set(path, text)
      }
    }
  })

describe('loadTransactions', function () {
  it('makes a save wait for a load that is under way', async function () {
    const stored = JSON.stringify({ '': [{ txid: 'old' }] })
    const files = new Map([[TRANSACTION_STORE_FILE, stored]])
    const engine = makeEngine(files)

    const loading = engine.loadTransactions()
    await engine.saveWalletLoop()
    await loading
    assert.equal(files.get(TRANSACTION_STORE_FILE), stored)
  })

  it('tries again after a failed load', async function () {
    const engine = makeEngine(new Map())
    const { setText } = engine.walletLocalDisklet
    engine.walletLocalDisklet.setText = async () => {
      throw new Error('storage is full')
    }
    await engine.loadTransactions().then(
      () => assert.fail('expected a rejection'),
      (error: unknown) => assert.equal(String(error), 'Error: storage is full')
    )
    assert.isFalse(engine.transactionsLoaded)

    engine.walletLocalDisklet.setText = setText
    await engine.loadTransactions()
    assert.isTrue(engine.transactionsLoaded)
  })
})
