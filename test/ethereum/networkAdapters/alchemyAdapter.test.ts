import { assert } from 'chai'
import { describe, it } from 'mocha'

import { normalizeAddress } from '../../../src/common/utils'
import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { AlchemyAdapter } from '../../../src/ethereum/networkAdapters/AlchemyAdapter'

const ADDRESS = '0x3e339531147f9bbf5438a0357e59da4caaead2ef'
const OTHER = '0x1111111111111111111111111111111111111111'

interface RpcRequest {
  id: number
  method: string
  params: any[]
}

const makeTransfer = (hash: string, from: string, to: string): object => ({
  blockNum: '0x64',
  category: 'external',
  from,
  hash,
  metadata: { blockTimestamp: '2026-08-13T10:10:41.000Z' },
  rawContract: { address: null, value: '0x3e8' },
  to,
  uniqueId: `${hash}:external`
})

const transfers = [
  makeTransfer('0xAA', ADDRESS, OTHER),
  makeTransfer('0xBB', ADDRESS, OTHER),
  makeTransfer('0xCC', ADDRESS, OTHER),
  makeTransfer('0xDD', OTHER, ADDRESS)
]

/** Answers like Alchemy, which has lost a part of two of the spends. */
function answer({ method, params }: RpcRequest): unknown {
  const [param] = params
  switch (method) {
    case 'alchemy_getAssetTransfers':
      return {
        transfers: transfers.filter(
          (transfer: any) =>
            transfer.from === param.fromAddress ||
            transfer.to === param.toAddress
        )
      }
    case 'eth_getTransactionByHash':
      if (param === '0xbb') return null
      return { from: ADDRESS, gas: '0x5208', nonce: '0x1', to: OTHER }
    case 'eth_getTransactionReceipt':
      if (param === '0xcc') return null
      return {
        blockNumber: '0x64',
        effectiveGasPrice: '0x2',
        gasUsed: '0x5208',
        status: '0x1'
      }
  }
  throw new Error(`Unexpected ${method}`)
}

describe('AlchemyAdapter fetchTxs', function () {
  it('names the spends whose gas details are missing', async function () {
    const engine = {
      allTokensMap: {},
      currencyInfo: { currencyCode: 'ETH' },
      engineFetch: async (_url: string, opts: { body: string }) => ({
        json: async () =>
          JSON.parse(opts.body).map((request: RpcRequest) => ({
            id: request.id,
            result: answer(request)
          })),
        ok: true
      }),
      error() {},
      initOptions: {},
      networkInfo: {},
      transactionList: {},
      walletId: 'test-wallet',
      walletLocalData: { publicKey: ADDRESS },
      warn() {}
    } as unknown as EthereumEngine
    const adapter = new AlchemyAdapter(engine, {
      type: 'alchemy',
      servers: ['https://alchemy.example.com']
    })

    const update = await adapter.fetchTxs?.({
      startBlock: 0,
      startDate: 0,
      tokenId: null
    })
    const tuple = update?.tokenTxs?.get(null)
    assert.equal(tuple?.includesInternal, true)
    // The receive has no details either, and needs none:
    assert.deepEqual(
      tuple?.edgeTransactions.map(tx => [tx.txid, tx.networkFee]),
      [
        ['0xAA', '42000'],
        ['0xBB', '0'],
        ['0xCC', '0'],
        ['0xDD', '0']
      ]
    )
    assert.deepEqual(
      tuple?.incompleteTxids,
      new Set(['0xBB', '0xCC'].map(normalizeAddress))
    )
  })
})
