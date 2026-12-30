import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  EvmTxDetails,
  makeEvmTxDetails,
  makeFailedSend
} from '../../src/ethereum/evmTxDetails'
import {
  makePendingSend,
  OTHER_ADDRESS,
  OUR_ADDRESS,
  USDC_TOKEN_ID
} from '../fake/makeOfflineEvmEngine'

const reverted: EvmTxDetails = {
  from: OUR_ADDRESS.toLowerCase(),
  to: OTHER_ADDRESS,
  nonce: '3',
  gas: '21000',
  gasPrice: '10000000',
  gasUsed: '21000',
  l1Fee: '0',
  blockHeight: 20000000,
  succeeded: false
}

describe('makeFailedSend', function () {
  it('charges the wallet for its own native send', function () {
    const row = makeFailedSend(makePendingSend(), reverted, OUR_ADDRESS)
    assert.equal(row.confirmations, 'failed')
    assert.equal(row.blockHeight, 20000000)
    assert.equal(row.nativeAmount, '-210000000000')
    assert.equal(row.networkFee, '210000000000')
  })

  it('charges the wallet for its own token send', function () {
    const pending = makePendingSend({ tokenId: USDC_TOKEN_ID })
    const row = makeFailedSend(pending, reverted, OUR_ADDRESS)
    assert.equal(row.nativeAmount, '0')
    assert.equal(row.networkFee, '0')
    assert.equal(row.parentNetworkFee, '210000000000')
  })

  it('charges nothing when a relayer sent the transaction', function () {
    const relayed = { ...reverted, from: OTHER_ADDRESS }
    for (const tokenId of [null, USDC_TOKEN_ID]) {
      const row = makeFailedSend(
        makePendingSend({ tokenId }),
        relayed,
        OUR_ADDRESS
      )
      assert.equal(row.confirmations, 'failed')
      assert.equal(row.nativeAmount, '0')
      assert.equal(row.networkFee, '0')
      assert.isUndefined(row.parentNetworkFee)
      assert.isUndefined(row.feeRateUsed)
    }
  })

  it('includes the data fee of an OP Stack rollup', function () {
    const details = makeEvmTxDetails(
      {
        from: OUR_ADDRESS.toLowerCase(),
        to: OTHER_ADDRESS,
        nonce: '0x3',
        gas: '0x5208'
      },
      {
        blockNumber: '0x1312d00',
        effectiveGasPrice: '0x989680',
        gasUsed: '0x5208',
        l1Fee: '0x64',
        status: '0x0'
      }
    )
    if (details == null) throw new Error('Expected transaction details')
    assert.deepEqual(details, { ...reverted, l1Fee: '100' })
    const row = makeFailedSend(makePendingSend(), details, OUR_ADDRESS)
    assert.equal(row.networkFee, '210000000100')
    assert.equal(row.nativeAmount, '-210000000100')
  })
})
