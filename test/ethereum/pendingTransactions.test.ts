import { assert } from 'chai'
import { asMaybePendingFundsError, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  TRANSACTION_STORE_FILE,
  TXID_LIST_FILE,
  TXID_MAP_FILE
} from '../../src/common/types'
import { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import {
  makeOfflineEvmEngine,
  makePendingSend,
  OTHER_ADDRESS,
  USDC_TOKEN_ID
} from '../fake/makeOfflineEvmEngine'

describe('EVM pending transactions', function () {
  describe('makeSpend', function () {
    it('refuses while a transaction is unconfirmed', async function () {
      const { engine } = await makeOfflineEvmEngine()
      engine.addTransaction(null, makePendingSend())
      assert.isTrue(await isBlocked(engine))
    })

    for (const confirmations of ['dropped', 'failed'] as const) {
      it(`allows a spend past a ${confirmations} transaction`, async function () {
        const { engine } = await makeOfflineEvmEngine()
        engine.addTransaction(null, makePendingSend({ confirmations }))
        engine.addTransaction(
          USDC_TOKEN_ID,
          makePendingSend({ confirmations, tokenId: USDC_TOKEN_ID })
        )
        assert.isFalse(await isBlocked(engine))
      })
    }
  })

  describe('accelerate', function () {
    it('replaces an unconfirmed transaction', async function () {
      const { engine } = await makeOfflineEvmEngine()
      const tx = makePendingSend()
      engine.addTransaction(null, tx)
      const replacement = await engine.accelerate(tx)
      assert.equal(replacement?.otherParams?.replacedTxid, tx.txid)
    })

    for (const confirmations of ['dropped', 'failed'] as const) {
      it(`declines a ${confirmations} transaction`, async function () {
        const { engine } = await makeOfflineEvmEngine()
        const tx = makePendingSend({ confirmations })
        engine.addTransaction(null, tx)
        assert.isNull(await engine.accelerate(tx))
      })
    }
  })

  describe('saveTx with a replacement', function () {
    it('drops the original so only the replacement blocks', async function () {
      const { engine, events } = await makeOfflineEvmEngine()
      const original = makePendingSend()
      engine.addTransaction(null, original)
      const replacement = makeReplacement(original)
      events.length = 0
      await engine.saveTx(replacement)

      const [row] = rowsOf(engine, original.txid)
      assert.equal(row.confirmations, 'dropped')
      assert.equal(row.nativeAmount, '0')
      assert.deepEqual(
        engine.getUnconfirmedTxs().map(tx => tx.txid),
        [replacement.txid]
      )
      assert.include(
        events.map(event => event.transaction.txid),
        original.txid
      )
    })

    it('leaves an original that was mined first alone', async function () {
      const { engine } = await makeOfflineEvmEngine()
      const original = makePendingSend({ blockHeight: 20000000 })
      engine.addTransaction(null, original)
      await engine.saveTx(makeReplacement(original))

      const [row] = rowsOf(engine, original.txid)
      assert.equal(row.confirmations, 'confirmed')
      assert.equal(row.blockHeight, 20000000)
      assert.equal(row.nativeAmount, original.nativeAmount)
    })
  })

  describe('loading stored history', function () {
    it('keeps the age of a stored pending transaction', async function () {
      const { engine } = await makeOfflineEvmEngine({
        // One null is not enough to call a transaction lost
        rpc: (method, params, server) =>
          server.includes('one')
            ? { result: null }
            : { error: { code: -32000, message: 'broken' } }
      })
      engine.engineOn = true
      const old = makeAgedSend(25 * 3600)
      await storeTransactions(engine, [old])
      // A row that is already in memory takes the merging path:
      const fresh = makePendingSend({ txid: `0x${'33'.repeat(32)}` })
      engine.addTransaction(null, fresh)

      await engine.getTransactions({ tokenId: null })
      const [row] = rowsOf(engine, old.txid)
      assert.equal(row.confirmations, 'unconfirmed')
      assert.equal(row.otherParams?.lastSeenTime, old.otherParams?.lastSeenTime)

      for (let i = 0; i < 3; ++i) await engine.ethNetwork.checkPendingTxs()
      engine.updateBlockHeight(20000000)
      assert.equal(rowsOf(engine, old.txid)[0].confirmations, 'dropped')
      assert.deepEqual(
        engine.getUnconfirmedTxs().map(tx => tx.txid),
        [fresh.txid]
      )
    })

    it('makes a second caller wait for the first load', async function () {
      const { engine } = await makeOfflineEvmEngine()
      const stored = makeAgedSend(3600)
      await storeTransactions(engine, [stored])

      const lists = await Promise.all([
        engine.getTransactions({ tokenId: null }),
        engine.getTransactions({ tokenId: null })
      ])
      for (const list of lists) {
        assert.deepEqual(
          list.map(tx => tx.txid),
          [stored.txid]
        )
      }
    })

    it('reads the files again after a load that failed', async function () {
      const { engine } = await makeOfflineEvmEngine()
      const stored = makeAgedSend(3600)
      await storeTransactions(engine, [stored])
      const disklet = engine.walletLocalDisklet
      const fail = async (): Promise<never> => {
        throw new Error('Disk is busy')
      }
      engine.walletLocalDisklet = { ...disklet, getText: fail, setText: fail }
      const error = await engine.getTransactions({ tokenId: null }).then(
        () => undefined,
        (error: unknown) => error
      )
      assert.instanceOf(error, Error)

      engine.walletLocalDisklet = disklet
      const list = await engine.getTransactions({ tokenId: null })
      assert.deepEqual(
        list.map(tx => tx.txid),
        [stored.txid]
      )
    })

    it('does not expire a row the engine just saw', async function () {
      const { engine } = await makeOfflineEvmEngine()
      const old = makeAgedSend(25 * 3600)
      await storeTransactions(engine, [old])
      engine.addTransaction(null, makePendingSend({ txid: old.txid }))

      await engine.getTransactions({ tokenId: null })
      assert.equal(rowsOf(engine, old.txid)[0].confirmations, 'unconfirmed')
    })

    it('does not revive a row that settled before the load', async function () {
      const { engine } = await makeOfflineEvmEngine()
      const stored = makeAgedSend(60)
      await storeTransactions(engine, [stored])
      engine.addTransaction(
        null,
        makePendingSend({
          confirmations: 'dropped',
          nativeAmount: '0',
          txid: stored.txid
        })
      )

      await engine.getTransactions({ tokenId: null })
      const [row] = rowsOf(engine, stored.txid)
      assert.equal(row.confirmations, 'dropped')
      assert.equal(row.nativeAmount, '0')
    })
  })

  describe('saving history', function () {
    it('saves again after a change made during the writes', async function () {
      const { engine } = await makeOfflineEvmEngine()
      const tx = makePendingSend()
      engine.addTransaction(null, tx)
      await engine.getTransactions({ tokenId: null })
      const disklet = engine.walletLocalDisklet
      engine.walletLocalDisklet = {
        ...disklet,
        setText: async (path, text) => {
          await disklet.setText(path, text)
          if (path !== TRANSACTION_STORE_FILE) return
          engine.walletLocalDisklet = disklet
          engine.replaceTransaction(null, { ...tx, confirmations: 'dropped' })
        }
      }

      for (let i = 0; i < 2; ++i) await saveWallet(engine)
      const saved = await disklet.getText(TRANSACTION_STORE_FILE)
      assert.equal(JSON.parse(saved)[''][0].confirmations, 'dropped')
    })
  })

  it('saves history again after a write that failed', async function () {
    const { engine } = await makeOfflineEvmEngine()
    engine.addTransaction(null, makePendingSend())
    await engine.getTransactions({ tokenId: null })
    const disklet = engine.walletLocalDisklet
    engine.walletLocalDisklet = {
      ...disklet,
      setText: async () => {
        throw new Error('Disk is full')
      }
    }
    await saveWallet(engine)

    engine.walletLocalDisklet = disklet
    await saveWallet(engine)
    const saved = await disklet.getText(TRANSACTION_STORE_FILE)
    assert.equal(JSON.parse(saved)[''].length, 1)
  })

  describe('resyncBlockchain', function () {
    it('clears history that was never loaded', async function () {
      const { engine } = await makeOfflineEvmEngine()
      await storeTransactions(engine, [makeAgedSend(3600)])

      await engine.resyncBlockchain()
      await engine.killEngine()
      assert.deepEqual(engine.getUnconfirmedTxs(), [])
      assert.deepEqual(await engine.getTransactions({ tokenId: null }), [])
      const saved = await engine.walletLocalDisklet.getText(
        TRANSACTION_STORE_FILE
      )
      assert.deepEqual(JSON.parse(saved), { '': [] })
    })

    it('discards a load that was still reading', async function () {
      const { engine } = await makeOfflineEvmEngine()
      await storeTransactions(engine, [makeAgedSend(3600)])
      const disklet = engine.walletLocalDisklet
      let finishRead = (): void => {}
      const gate = new Promise<void>(resolve => {
        finishRead = resolve
      })
      let startRead = (): void => {}
      const reading = new Promise<void>(resolve => {
        startRead = resolve
      })
      engine.walletLocalDisklet = {
        ...disklet,
        getText: async path => {
          const text = await disklet.getText(path)
          if (path === TRANSACTION_STORE_FILE) {
            startRead()
            await gate
          }
          return text
        }
      }

      const load = engine.getTransactions({ tokenId: null })
      await reading
      await engine.resyncBlockchain()
      await engine.killEngine()
      finishRead()
      assert.deepEqual(await load, [])
      assert.deepEqual(engine.getUnconfirmedTxs(), [])
    })
  })
})

/** Runs one pass of the engine's save loop, which is protected */
async function saveWallet(engine: EthereumEngine): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/dot-notation
  await engine['saveWalletLoop']()
}

function makeAgedSend(secondsAgo: number): EdgeTransaction {
  const seen = Math.round(Date.now() / 1000) - secondsAgo
  const tx = makePendingSend({ date: seen })
  return { ...tx, otherParams: { ...tx.otherParams, lastSeenTime: seen } }
}

/** Writes native-asset history to disk, as an earlier session left it */
async function storeTransactions(
  engine: EthereumEngine,
  transactions: EdgeTransaction[]
): Promise<void> {
  const txids = transactions.map(tx => tx.txid)
  const files: Array<[string, unknown]> = [
    [TRANSACTION_STORE_FILE, { '': transactions }],
    [TXID_LIST_FILE, { '': txids }],
    [
      TXID_MAP_FILE,
      { '': Object.fromEntries(txids.map((txid, index) => [txid, index])) }
    ]
  ]
  for (const [path, contents] of files) {
    await engine.walletLocalDisklet.setText(path, JSON.stringify(contents))
  }
}

function makeReplacement(original: EdgeTransaction): EdgeTransaction {
  return makePendingSend({
    otherParams: { ...original.otherParams, replacedTxid: original.txid },
    txid: `0x${'22'.repeat(32)}`
  })
}

/** Every stored row with this txid, on any asset */
function rowsOf(engine: EthereumEngine, txid: string): EdgeTransaction[] {
  return Object.values(engine.transactionList)
    .flat()
    .filter(tx => tx.txid === txid)
}

/** Whether the engine refuses to build a send because of a pending one */
async function isBlocked(engine: EthereumEngine): Promise<boolean> {
  try {
    const tx: EdgeTransaction = await engine.makeSpend({
      customNetworkFee: { gasLimit: '21000', gasPrice: '1' },
      networkFeeOption: 'custom',
      spendTargets: [{ nativeAmount: '1000', publicAddress: OTHER_ADDRESS }],
      tokenId: null
    })
    assert.equal(tx.otherParams?.nonceUsed, engine.otherData.nextNonce)
    return false
  } catch (error: unknown) {
    if (asMaybePendingFundsError(error) != null) return true
    throw error
  }
}
