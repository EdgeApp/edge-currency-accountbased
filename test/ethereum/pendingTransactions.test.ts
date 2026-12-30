import { assert } from 'chai'
import { asMaybePendingFundsError, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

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
})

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
