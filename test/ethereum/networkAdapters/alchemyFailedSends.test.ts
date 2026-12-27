import { assert } from 'chai'
import { EdgeTokenId, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { AlchemyAdapter } from '../../../src/ethereum/networkAdapters/AlchemyAdapter'

// Mixed case, since a server's rows and the wallet's key may differ in case:
const WALLET = '0xAbC0000000000000000000000000000000000001'
const OTHER = '0x0000000000000000000000000000000000000002'
const TOKEN_ID = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'

type TransactionList = EthereumEngine['transactionList']

interface RpcRequest {
  id: number
  method: string
  params: unknown[]
}

function makeRow(
  txid: string,
  confirmations: EdgeTransaction['confirmations'],
  nonceUsed: string | undefined,
  overrides: Partial<EdgeTransaction> = {}
): EdgeTransaction {
  return {
    blockHeight: 0,
    confirmations,
    currencyCode: 'ETH',
    date: 1,
    isSend: true,
    memos: [],
    nativeAmount: '0',
    networkFee: '0',
    networkFees: [],
    otherParams: { from: [WALLET], nonceUsed },
    ourReceiveAddresses: [],
    signedTx: '',
    tokenId: null,
    txid,
    walletId: 'w',
    ...overrides
  }
}

/**
 * Runs one asset's history pass over the stored rows, on a chain with no
 * transfers where only `revertedTxid` was mined.
 */
async function fetchHistory(
  transactionList: TransactionList,
  revertedTxid?: string,
  tokenId: EdgeTokenId = null
): Promise<{ lookups: string[]; rows: EdgeTransaction[] }> {
  const lookups: string[] = []

  const answer = ({ method, params }: RpcRequest): unknown => {
    if (method === 'alchemy_getAssetTransfers') return { transfers: [] }
    lookups.push(`${method} ${String(params[0])}`)
    if (params[0] !== revertedTxid) return null
    return method === 'eth_getTransactionReceipt'
      ? { blockNumber: '0x5', gasUsed: '0x5208', status: '0x0' }
      : {
          from: WALLET,
          to: OTHER,
          nonce: '0x7',
          gas: '0x5208',
          gasPrice: '0x2'
        }
  }
  const engine = {
    allTokensMap: {
      [TOKEN_ID]: {
        currencyCode: 'USDC',
        denominations: [{ name: 'USDC', multiplier: '1000000' }],
        displayName: 'USD Coin',
        networkLocation: { contractAddress: `0x${TOKEN_ID}` }
      }
    },
    currencyInfo: { currencyCode: 'ETH' },
    async engineFetch(_uri: string, opts: { body: string }) {
      const requests: RpcRequest[] = JSON.parse(opts.body)
      const reply = requests.map(request => ({
        id: request.id,
        result: answer(request)
      }))
      return { ok: true, status: 200, json: async () => reply }
    },
    error() {},
    initOptions: {},
    networkInfo: {},
    transactionList,
    walletId: 'w',
    walletLocalData: { publicKey: WALLET },
    warn() {}
  }
  const adapter = new AlchemyAdapter(engine as unknown as EthereumEngine, {
    type: 'alchemy',
    servers: ['https://alchemy.test']
  })

  const update = await adapter.fetchTxs?.({
    startBlock: 0,
    startDate: 0,
    tokenId
  })
  const rows = update?.tokenTxs?.get(tokenId)?.edgeTransactions
  if (rows == null) throw new Error('No history for the asset')
  return { lookups, rows }
}

const lookupsFor = (txid: string): string[] => [
  `eth_getTransactionByHash ${txid}`,
  `eth_getTransactionReceipt ${txid}`
]

describe('AlchemyAdapter failed sends', function () {
  it('stops looking up dropped sends whose nonce is settled', async function () {
    const { lookups, rows } = await fetchHistory({
      '': [
        makeRow('0xdropped1', 'dropped', '5'),
        makeRow('0xdropped2', 'dropped', '5'),
        makeRow('0xdropped3', 'dropped', '6'),
        makeRow('0xnoNonce', 'dropped', undefined),
        // Looked up although its nonce is settled, since it blocks sends:
        makeRow('0xpending', 'unconfirmed', '5'),
        makeRow('0xmined5', 'confirmed', '5', {
          blockHeight: 9,
          otherParams: { from: [WALLET.toLowerCase()], nonceUsed: '5' }
        })
      ],
      [TOKEN_ID]: [
        makeRow('0xmined6', 'confirmed', '6', {
          blockHeight: 10,
          tokenId: TOKEN_ID
        })
      ]
    })

    assert.deepEqual(lookups, lookupsFor('0xpending'))
    assert.deepEqual(rows, [])
  })

  it('still reports a dropped send that reverted', async function () {
    const { lookups, rows } = await fetchHistory(
      {
        '': [
          makeRow('0xdropped', 'dropped', '7'),
          makeRow('0xpending', 'unconfirmed', '7'),
          // Another account's transaction says nothing about our nonce:
          makeRow('0xreceived', 'confirmed', '7', {
            blockHeight: 4,
            isSend: false,
            otherParams: { from: [OTHER], nonceUsed: '7' }
          })
        ]
      },
      '0xdropped'
    )

    assert.deepEqual(lookups, [
      ...lookupsFor('0xdropped'),
      ...lookupsFor('0xpending')
    ])
    assert.lengthOf(rows, 1)
    assert.strictEqual(rows[0].txid, '0xdropped')
    assert.strictEqual(rows[0].confirmations, 'failed')
    assert.strictEqual(rows[0].blockHeight, 5)
    assert.strictEqual(rows[0].networkFee, '42000')
    assert.strictEqual(rows[0].nativeAmount, '-42000')
  })

  it('reports a dropped token send whose native row is already mined', async function () {
    const { lookups, rows } = await fetchHistory(
      {
        // A history fallback lists the reverted call under the native asset,
        // which must not settle the nonce of the same transaction's token row:
        '': [makeRow('0xDROPPED', 'failed', '7', { blockHeight: 5 })],
        [TOKEN_ID]: [
          makeRow('0xdropped', 'dropped', '7', { tokenId: TOKEN_ID })
        ]
      },
      '0xdropped',
      TOKEN_ID
    )

    assert.deepEqual(lookups, lookupsFor('0xdropped'))
    assert.lengthOf(rows, 1)
    assert.strictEqual(rows[0].txid, '0xdropped')
    assert.strictEqual(rows[0].confirmations, 'failed')
    assert.strictEqual(rows[0].parentNetworkFee, '42000')
  })
})
