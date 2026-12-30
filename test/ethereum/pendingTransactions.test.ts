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
})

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
