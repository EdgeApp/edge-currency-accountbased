import { assert } from 'chai'
import { Disklet } from 'disklet'
import { EdgeTokenId, EdgeTransaction, makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { PluginEnvironment } from '../../src/common/innerPlugin'
import { makeTokenSyncTracker } from '../../src/common/SyncTracker'
import {
  DATA_STORE_FILE,
  TRANSACTION_STORE_FILE,
  TXID_LIST_FILE,
  TXID_MAP_FILE
} from '../../src/common/types'
import { snooze } from '../../src/common/utils'
import { fakeLog } from '../fake/fakeLog'

/**
 * Exposes the save loop, and keeps a count next to its transactions.
 * The types are `any` because the save loop never looks inside them.
 */
class SaveEngine extends CurrencyEngine<any, any, any> {
  async save(): Promise<void> {
    await this.saveWalletLoop()
  }

  async clear(): Promise<void> {
    await this.clearBlockchainCache()
  }

  receive(n: number, tokenId: EdgeTokenId = null): void {
    const transaction: EdgeTransaction = {
      blockHeight: n,
      currencyCode: 'FAKE',
      date: n,
      isSend: false,
      memos: [],
      nativeAmount: '1',
      networkFee: '0',
      networkFees: [],
      ourReceiveAddresses: [],
      signedTx: '',
      tokenId,
      txid: `tx${n}`,
      walletId: 'wallet-1'
    }
    this.addTransaction(tokenId, transaction)
    this.otherData = { count: n }
    this.walletLocalDataDirty = true
  }

  protected setOtherData(raw: unknown): void {
    this.otherData = raw
  }
}

/**
 * Builds an engine that calls `onWrite` before each write to its disklet.
 * Pass an earlier engine's disklet to launch the same wallet again.
 */
async function makeSaveEngine(
  onWrite: (path: string) => void | Promise<void>,
  opts: {
    disklet?: Disklet
    onRead?: (path: string) => Promise<void>
    isFirstSync?: boolean
  } = {}
): Promise<{
  disklet: Disklet
  engine: SaveEngine
  errors: string[]
  stored: () => Promise<{ count?: number; txids: string[] }>
}> {
  const {
    disklet = makeFakeIo().disklet,
    onRead = async () => {},
    isFirstSync = opts.disklet == null
  } = opts
  const errors: string[] = []
  const log = Object.assign(() => undefined, {
    ...fakeLog,
    warn: (message: string) => {
      if (message.includes(' failed: ')) errors.push(message)
    }
  })
  const watched: Disklet = {
    ...disklet,
    async getText(path) {
      await onRead(path)
      return await disklet.getText(path)
    },
    async setText(path, text) {
      await onWrite(path)
      await disklet.setText(path, text)
    }
  }
  const env = {
    currencyInfo: { currencyCode: 'FAKE', pluginId: 'fake' },
    log
  } as unknown as PluginEnvironment<any>
  const callbacks = new Proxy({}, { get: () => () => {} })
  const engine = new SaveEngine(
    env,
    { currencyInfo: env.currencyInfo, builtinTokens: {}, io: {} },
    { id: 'wallet-1', type: 'wallet:fake', keys: { publicKey: 'x' } },
    {
      callbacks: callbacks as any,
      customTokens: {},
      enabledTokenIds: [],
      log,
      // An established wallet leaves its transactions on disk until asked:
      seenTxCheckpoint: isFirstSync ? undefined : '0',
      userSettings: {},
      walletLocalDisklet: watched,
      walletLocalEncryptedDisklet: watched,
      walletSettings: {}
    },
    makeTokenSyncTracker
  )
  await engine.loadEngine()

  return {
    disklet,
    engine,
    errors,
    async stored() {
      const data = JSON.parse(await disklet.getText(DATA_STORE_FILE))
      const list = JSON.parse(await disklet.getText(TRANSACTION_STORE_FILE))
      return {
        count: data.otherData?.count,
        txids: (list[''] ?? []).map((tx: EdgeTransaction) => tx.txid)
      }
    }
  }
}

describe('CurrencyEngine save loop', function () {
  it('keeps the old wallet data if the transactions fail to save', async function () {
    let isFull = false
    const { engine, stored } = await makeSaveEngine(path => {
      if (isFull && path === TRANSACTION_STORE_FILE)
        throw new Error('Disk full')
    })
    engine.receive(1)
    await engine.save()

    isFull = true
    engine.receive(2)
    await engine.save()
    assert.deepEqual(await stored(), { count: 1, txids: ['tx1'] })

    // The next save tries again:
    isFull = false
    await engine.save()
    assert.deepEqual(await stored(), { count: 2, txids: ['tx2', 'tx1'] })
  })

  it('saves a transaction that arrives during a save the next time', async function () {
    let onSave = (): void => {}
    const { engine, stored } = await makeSaveEngine(path => {
      if (path === TRANSACTION_STORE_FILE) onSave()
    })
    engine.receive(1)
    onSave = () => {
      onSave = () => {}
      engine.receive(2)
    }
    await engine.save()
    assert.deepEqual(await stored(), { count: 1, txids: ['tx1'] })

    await engine.save()
    assert.deepEqual(await stored(), { count: 2, txids: ['tx2', 'tx1'] })
  })

  it('never lets a slow save overwrite a newer one', async function () {
    let release = (): void => {}
    let held: Promise<void> | undefined
    const { engine, stored } = await makeSaveEngine(async path => {
      if (path === DATA_STORE_FILE) await held
    })
    held = new Promise(resolve => {
      release = resolve
    })
    engine.receive(1)
    const slow = engine.save()
    engine.receive(2)
    const next = engine.save()
    held = undefined
    release()
    await Promise.all([slow, next])
    assert.deepEqual(await stored(), { count: 2, txids: ['tx2', 'tx1'] })
  })

  it('waits for a pending load before saving', async function () {
    const old = await makeSaveEngine(() => {})
    old.engine.receive(1)
    await old.engine.save()

    let release = (): void => {}
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    const { engine, stored } = await makeSaveEngine(() => {}, {
      disklet: old.disklet,
      async onRead(path) {
        if (path === TRANSACTION_STORE_FILE) await held
      }
    })
    const loading = engine.getTransactions({ tokenId: null })
    engine.receive(2)
    const saving = engine.save()
    // Long enough for a save that does not wait to finish:
    await snooze(20)
    release()
    await Promise.all([loading, saving])
    assert.deepEqual(await stored(), { count: 2, txids: ['tx2', 'tx1'] })
  })

  it('forgets its progress before its transactions', async function () {
    let isKilled = false
    const { engine, stored } = await makeSaveEngine(async path => {
      if (isKilled && path === TRANSACTION_STORE_FILE) {
        throw new Error('The app stopped')
      }
    })
    engine.receive(1)
    await engine.save()

    isKilled = true
    await engine.clear()
    assert.deepEqual(await stored(), { count: undefined, txids: ['tx1'] })

    isKilled = false
    await engine.save()
    assert.deepEqual(await stored(), { count: undefined, txids: [] })
  })

  it('keeps the old transactions until its progress is cleared', async function () {
    let isFull = false
    const { engine, stored } = await makeSaveEngine(path => {
      if (isFull && path === DATA_STORE_FILE) throw new Error('Disk full')
    })
    engine.receive(1)
    await engine.save()

    isFull = true
    await engine.clear()
    engine.receive(2)
    await engine.save()
    assert.deepEqual(await stored(), { count: 1, txids: ['tx1'] })

    isFull = false
    await engine.save()
    assert.deepEqual(await stored(), { count: 2, txids: ['tx2'] })
  })

  it('keeps what a running query finds during a clear', async function () {
    let onSave = (): void => {}
    const { engine, stored } = await makeSaveEngine(path => {
      if (path === DATA_STORE_FILE) onSave()
    })
    engine.receive(1)
    await engine.save()

    // The query finds the same transaction again:
    onSave = () => {
      onSave = () => {}
      engine.receive(1)
    }
    await engine.clear()
    await engine.save()
    assert.deepEqual(await stored(), { count: 1, txids: ['tx1'] })
  })

  it('keeps a history with only tokens after a clear', async function () {
    const old = await makeSaveEngine(() => {})
    await old.engine.clear()
    old.engine.receive(1, 'token')
    await old.engine.save()

    const { engine } = await makeSaveEngine(() => {}, { disklet: old.disklet })
    const loaded = await engine.getTransactions({ tokenId: 'token' })
    assert.deepEqual(
      loaded.map(tx => tx.txid),
      ['tx1']
    )
  })

  it('never saves over transactions it could not read', async function () {
    const old = await makeSaveEngine(() => {})
    old.engine.receive(1)
    await old.engine.save()

    // A missing list makes the load write a new one, which fails here:
    await old.disklet.delete(TXID_LIST_FILE)
    let isFull = true
    const { engine, errors, stored } = await makeSaveEngine(
      path => {
        if (isFull && path === TXID_LIST_FILE) throw new Error('Disk full')
      },
      { disklet: old.disklet }
    )
    engine.receive(2)
    await engine.save()
    await engine.save()
    assert.deepEqual(await stored(), { count: 1, txids: ['tx1'] })
    assert.deepEqual(errors, ['Loading transactions failed: Error: Disk full'])

    isFull = false
    await engine.save()
    assert.deepEqual(await stored(), { count: 2, txids: ['tx2', 'tx1'] })
  })

  for (const file of [TRANSACTION_STORE_FILE, TXID_LIST_FILE, TXID_MAP_FILE]) {
    it(`never saves over history when ${file} fails to read`, async function () {
      const old = await makeSaveEngine(() => {})
      old.engine.receive(1)
      await old.engine.save()
      const oldText = await old.disklet.getText(file)

      let isLocked = true
      const { engine, errors, stored } = await makeSaveEngine(() => {}, {
        disklet: old.disklet,
        async onRead(path) {
          if (isLocked && path === file) throw new Error('Locked')
        }
      })
      engine.receive(2)
      await engine.save()
      assert.deepEqual(await stored(), { count: 1, txids: ['tx1'] })
      assert.equal(await old.disklet.getText(file), oldText)
      assert.deepEqual(errors, ['Loading transactions failed: Error: Locked'])

      isLocked = false
      await engine.save()
      assert.deepEqual(await stored(), { count: 2, txids: ['tx2', 'tx1'] })
    })
  }

  it('starts a wallet whose first load fails', async function () {
    const old = await makeSaveEngine(() => {})
    old.engine.receive(1)
    await old.engine.save()

    let isLocked = true
    const { engine, errors } = await makeSaveEngine(() => {}, {
      disklet: old.disklet,
      async onRead(path) {
        if (isLocked && path === TRANSACTION_STORE_FILE) {
          throw new Error('Locked')
        }
      },
      isFirstSync: true
    })
    assert.deepEqual(errors, ['Loading transactions failed: Error: Locked'])

    isLocked = false
    const loaded = await engine.getTransactions({ tokenId: null })
    assert.deepEqual(
      loaded.map(tx => tx.txid),
      ['tx1']
    )
  })

  it('replaces a damaged transaction file', async function () {
    const old = await makeSaveEngine(() => {})
    await old.disklet.setText(TRANSACTION_STORE_FILE, '{"":[')

    const { engine, stored } = await makeSaveEngine(() => {}, {
      disklet: old.disklet
    })
    engine.receive(1)
    await engine.save()
    assert.deepEqual(await stored(), { count: 1, txids: ['tx1'] })
  })

  it('clears transactions it has not loaded yet', async function () {
    const old = await makeSaveEngine(() => {})
    old.engine.receive(1)
    await old.engine.save()

    const { engine, stored } = await makeSaveEngine(() => {}, {
      disklet: old.disklet
    })
    await engine.clear()
    assert.deepEqual(await stored(), { count: undefined, txids: [] })
  })

  it('logs a file that keeps failing once', async function () {
    let isFull = false
    const { engine, errors } = await makeSaveEngine(path => {
      if (isFull && path === DATA_STORE_FILE) throw new Error('Disk full')
    })
    isFull = true
    engine.receive(1)
    await engine.save()
    await engine.save()
    assert.equal(errors.length, 1)

    isFull = false
    await engine.save()
    isFull = true
    engine.receive(2)
    await engine.save()
    assert.equal(errors.length, 2)
  })
})
