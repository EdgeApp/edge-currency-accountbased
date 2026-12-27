import { assert } from 'chai'
import { EdgeTransaction } from 'edge-core-js'
import { describe, it } from 'mocha'

import { EthereumEngine } from '../../src/ethereum/EthereumEngine'

const TOKEN_ID = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'

describe('EthereumEngine accelerate', function () {
  /** Accelerates a saved send of 1000 units that paid 100 wei per gas. */
  const accelerate = async (
    tokenId: string | null
  ): Promise<EdgeTransaction | null> => {
    const oldFee = '2100000'
    const tx: EdgeTransaction = {
      blockHeight: 0,
      currencyCode: 'ETH',
      date: 0,
      isSend: true,
      memos: [],
      nativeAmount: '-1000',
      networkFee: tokenId == null ? oldFee : '0',
      networkFees: [{ tokenId: null, nativeAmount: oldFee }],
      otherParams: {
        from: ['0x1'],
        to: ['0x2'],
        gas: '21000',
        gasPrice: '100',
        gasUsed: '0',
        nonceUsed: '1',
        isFromMakeSpend: true
      },
      ourReceiveAddresses: [],
      signedTx: '',
      spendTargets: [
        {
          currencyCode: 'ETH',
          memo: undefined,
          nativeAmount: '1000',
          publicAddress: '0x2',
          uniqueIdentifier: undefined
        }
      ],
      tokenId,
      txid: '0xabc',
      walletId: 'wallet'
    }
    const engine: any = Object.assign(Object.create(EthereumEngine.prototype), {
      findTransaction: async () => 0,
      getBalance: () => '1000000000000000000',
      networkInfo: { networkFees: { default: { baseFee: '1' } } },
      transactionList: { [tokenId ?? '']: [tx] }
    })
    const out: EdgeTransaction | null = await engine.accelerate(tx)
    return out
  }

  it('reports the new fee for the main currency', async function () {
    const tx = await accelerate(null)
    assert.equal(tx?.networkFee, '4200000')
    assert.deepEqual(tx?.networkFees, [
      { tokenId: null, nativeAmount: '4200000' }
    ])
  })

  it('reports the new fee for a token', async function () {
    const tx = await accelerate(TOKEN_ID)
    assert.equal(tx?.networkFee, '0')
    assert.equal(tx?.parentNetworkFee, '4200000')
    assert.deepEqual(tx?.networkFees, [
      { tokenId: null, nativeAmount: '4200000' }
    ])
  })
})
