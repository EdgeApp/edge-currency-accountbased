import { assert } from 'chai'
import { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { getFeeRateUsed } from '../../src/ethereum/EthereumNetwork'
import {
  findPendingSends,
  findReplacedTxids,
  makeDroppedSend,
  makeMinedSend,
  makePendingBatches,
  makeRevertedSend,
  PendingSend,
  readPendingReply,
  SendOutcome,
  SendReceipt
} from '../../src/ethereum/pendingTxs'

const ADDRESS = '0xAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaaAAaa'
const OTHER_ADDRESS = `0x${'b'.repeat(40)}`
const TOKEN_ID = 'c'.repeat(40)
const SEND: PendingSend = { txid: '1'.repeat(64), nonceUsed: '5' }

const BASE_PARAMS = {
  from: [ADDRESS],
  to: [OTHER_ADDRESS],
  gas: '21000',
  gasPrice: '1000',
  gasUsed: '0',
  isFromMakeSpend: true,
  nonceUsed: '5'
}

/** A native send of 5000000 at a quoted fee of 21000000. */
const NATIVE_ROW: EdgeTransaction = {
  blockHeight: 0,
  confirmations: 'unconfirmed',
  currencyCode: 'ETH',
  date: 1700000000,
  isSend: true,
  memos: [],
  nativeAmount: '-26000000',
  networkFee: '21000000',
  networkFees: [],
  otherParams: BASE_PARAMS,
  ourReceiveAddresses: [],
  signedTx: '0xaa',
  tokenId: null,
  txid: `0x${SEND.txid}`,
  walletId: 'wallet'
}

/** A token send of 5000000 at the same fee. */
const TOKEN_ROW: EdgeTransaction = {
  ...NATIVE_ROW,
  currencyCode: 'USDC',
  nativeAmount: '-5000000',
  networkFee: '0',
  parentNetworkFee: '21000000',
  tokenId: TOKEN_ID
}

describe('pending EVM sends', function () {
  describe('findPendingSends', function () {
    function find(...txs: EdgeTransaction[]): PendingSend[] {
      return findPendingSends({ '': txs }, ADDRESS.toLowerCase())
    }

    it('finds a pending send', function () {
      assert.deepEqual(find(NATIVE_ROW), [SEND])
    })

    const excluded: { [name: string]: Partial<EdgeTransaction> } = {
      dropped: { confirmations: 'dropped' },
      failed: { confirmations: 'failed' },
      confirmed: { blockHeight: 100, confirmations: 'confirmed' },
      received: {
        isSend: false,
        otherParams: { ...BASE_PARAMS, from: [OTHER_ADDRESS] }
      },
      'nonce-less': { otherParams: { ...BASE_PARAMS, nonceUsed: undefined } },
      'empty-nonce': { otherParams: { ...BASE_PARAMS, nonceUsed: '' } }
    }
    for (const [name, overrides] of Object.entries(excluded)) {
      it(`leaves out a ${name} row`, function () {
        assert.deepEqual(find({ ...NATIVE_ROW, ...overrides }), [])
      })
    }

    it('merges a transaction found in two token lists', function () {
      const sends = findPendingSends(
        {
          '': [NATIVE_ROW],
          [TOKEN_ID]: [{ ...TOKEN_ROW, txid: SEND.txid.toUpperCase() }]
        },
        ADDRESS
      )
      assert.deepEqual(sends, [SEND])
    })

    it('puts the lowest nonce first', function () {
      const sends = ['10', '9', '11'].map((nonceUsed, i) => ({
        ...NATIVE_ROW,
        otherParams: { ...BASE_PARAMS, nonceUsed },
        txid: `0x${i}`
      }))
      assert.deepEqual(
        find(...sends).map(send => send.nonceUsed),
        ['9', '10', '11']
      )
    })
  })

  describe('findReplacedTxids', function () {
    const replacement: EdgeTransaction = {
      ...NATIVE_ROW,
      otherParams: { ...BASE_PARAMS, replacedTxid: NATIVE_ROW.txid },
      txid: `0x${'2'.repeat(64)}`
    }

    it('finds the send that a pending one replaces', function () {
      const replaced = findReplacedTxids(
        { '': [NATIVE_ROW, replacement] },
        ADDRESS
      )
      assert.deepEqual([...replaced], [SEND.txid])
    })

    it('ignores a replacement that was dropped', function () {
      const replaced = findReplacedTxids(
        { '': [NATIVE_ROW, { ...replacement, confirmations: 'dropped' }] },
        ADDRESS
      )
      assert.deepEqual([...replaced], [])
    })
  })

  describe('makePendingBatches', function () {
    it('asks for the nonce first', function () {
      const params = [`0x${SEND.txid}`]
      assert.deepEqual(makePendingBatches([SEND], ADDRESS), [
        {
          sends: [SEND],
          requests: [
            { method: 'eth_getTransactionCount', params: [ADDRESS, 'latest'] },
            { method: 'eth_getTransactionReceipt', params },
            { method: 'eth_getTransactionByHash', params }
          ]
        }
      ])
    })

    it('splits 101 transactions into two batches', function () {
      const sends = Array.from({ length: 101 }, (_, i) => ({
        txid: String(i),
        nonceUsed: String(i)
      }))
      const batches = makePendingBatches(sends, ADDRESS)
      assert.deepEqual(
        batches.map(batch => batch.requests.length),
        [201, 3]
      )
      assert.deepEqual(
        batches.flatMap(batch => batch.sends),
        sends
      )
      assert.equal(batches[1].requests[0].method, 'eth_getTransactionCount')
    })

    it('makes no batch without a send', function () {
      assert.deepEqual(makePendingBatches([], ADDRESS), [])
    })
  })

  describe('readPendingReply', function () {
    const MINED = {
      blockNumber: '0x64',
      effectiveGasPrice: '0x1f4',
      gasUsed: '0x5208',
      status: '0x1'
    }
    const REVERTED = { ...MINED, status: '0x0' }
    const QUEUED_TX = { blockNumber: null, gasPrice: '0x3e8' }
    const BLOCK_TX = { ...QUEUED_TX, blockNumber: '0x64' }

    function read(nonce: string, receipt: unknown, tx: unknown): SendOutcome {
      const { accountNonce, outcomes } = readPendingReply(
        [SEND],
        [nonce, receipt, tx].map((result, i) => ({ id: i + 1, result }))
      )
      assert.equal(accountNonce, String(parseInt(nonce, 16)))
      assert.lengthOf(outcomes, 1)
      return outcomes[0]
    }

    // The send used nonce 5, so 0x6 is above it:
    const rows: Array<[string, unknown, string, unknown, SendOutcome['type']]> =
      [
        ['a receipt', MINED, '0x6', BLOCK_TX, 'mined'],
        ['a receipt, old nonce', MINED, '0x5', null, 'mined'],
        [
          'a receipt without a status',
          { ...MINED, status: undefined },
          '0x6',
          BLOCK_TX,
          'mined'
        ],
        ['a reverted receipt', REVERTED, '0x6', BLOCK_TX, 'failed'],
        ['a reverted receipt, old nonce', REVERTED, '0x5', null, 'failed'],
        ['a used nonce, in a block', null, '0x6', BLOCK_TX, 'waiting'],
        ['a used nonce, still queued', null, '0x6', QUEUED_TX, 'replaced'],
        ['a used nonce, unknown', null, '0x6', null, 'replaced'],
        ['a free nonce, queued', null, '0x5', QUEUED_TX, 'waiting'],
        ['a free nonce, unknown', null, '0x5', null, 'lost'],
        ['a lower nonce, unknown', null, '0x4', null, 'lost']
      ]
    for (const [name, receipt, nonce, tx, type] of rows) {
      it(`reads ${name} as ${type}`, function () {
        assert.equal(read(nonce, receipt, tx).type, type)
      })
    }

    it('reads the block and the fee of a receipt', function () {
      assert.deepEqual(read('0x6', { ...MINED, l1Fee: '0x7' }, BLOCK_TX), {
        type: 'mined',
        receipt: {
          blockHeight: 100,
          gasPrice: '500',
          gasUsed: '21000',
          l1Fee: '7'
        }
      })
    })

    it("falls back to the transaction's gas price", function () {
      const receipt = { ...MINED, effectiveGasPrice: undefined }
      const outcome = read('0x6', receipt, BLOCK_TX)
      assert.nestedPropertyVal(outcome, 'receipt.gasPrice', '1000')
      const unpriced = read('0x6', receipt, null)
      assert.nestedPropertyVal(unpriced, 'receipt.gasPrice', undefined)
    })

    it('refuses a reply it cannot trust', function () {
      const nonce = { id: 1, result: '0x6' }
      const nothing = { id: 2, result: null }
      const replies = [
        [nonce, nothing],
        [nonce, nothing, { id: 3 }],
        [nonce, { id: 2, result: {} }, nothing],
        [nothing, nothing, nothing]
      ]
      for (const reply of replies) {
        assert.throws(() => readPendingReply([SEND], reply))
      }
    })
  })

  describe('settled rows', function () {
    const RECEIPT: SendReceipt = {
      blockHeight: 100,
      gasPrice: '500',
      gasUsed: '21000'
    }

    interface Amounts {
      nativeAmount: string
      networkFee: string
      parentNetworkFee: string | undefined
    }
    const rows: Array<{
      name: string
      row: EdgeTransaction
      receipt: SendReceipt
      mined: Amounts
      failed: Amounts
    }> = [
      {
        name: 'a native send',
        row: NATIVE_ROW,
        receipt: RECEIPT,
        mined: {
          nativeAmount: '-15500000',
          networkFee: '10500000',
          parentNetworkFee: undefined
        },
        failed: {
          nativeAmount: '-10500000',
          networkFee: '10500000',
          parentNetworkFee: undefined
        }
      },
      {
        name: 'a native send with an L1 fee',
        row: NATIVE_ROW,
        receipt: { ...RECEIPT, l1Fee: '7' },
        mined: {
          nativeAmount: '-15500007',
          networkFee: '10500007',
          parentNetworkFee: undefined
        },
        failed: {
          nativeAmount: '-10500007',
          networkFee: '10500007',
          parentNetworkFee: undefined
        }
      },
      {
        name: 'a native send without a price',
        row: NATIVE_ROW,
        receipt: { ...RECEIPT, gasPrice: undefined },
        mined: {
          nativeAmount: '-26000000',
          networkFee: '21000000',
          parentNetworkFee: undefined
        },
        failed: {
          nativeAmount: '-21000000',
          networkFee: '21000000',
          parentNetworkFee: undefined
        }
      },
      {
        name: 'a token send',
        row: TOKEN_ROW,
        receipt: RECEIPT,
        mined: {
          nativeAmount: '-5000000',
          networkFee: '0',
          parentNetworkFee: '10500000'
        },
        failed: {
          nativeAmount: '0',
          networkFee: '0',
          parentNetworkFee: '10500000'
        }
      },
      {
        name: 'a token send with an L1 fee',
        row: TOKEN_ROW,
        receipt: { ...RECEIPT, l1Fee: '7' },
        mined: {
          nativeAmount: '-5000000',
          networkFee: '0',
          parentNetworkFee: '10500007'
        },
        failed: {
          nativeAmount: '0',
          networkFee: '0',
          parentNetworkFee: '10500007'
        }
      },
      {
        name: 'a token send without a price',
        row: TOKEN_ROW,
        receipt: { ...RECEIPT, gasPrice: undefined },
        mined: {
          nativeAmount: '-5000000',
          networkFee: '0',
          parentNetworkFee: '21000000'
        },
        failed: {
          nativeAmount: '0',
          networkFee: '0',
          parentNetworkFee: '21000000'
        }
      }
    ]

    for (const { name, row, receipt, mined, failed } of rows) {
      it(`prices ${name}`, function () {
        const original = JSON.stringify(row)
        const minedRow = makeMinedSend(row, receipt)
        const failedRow = makeRevertedSend(row, receipt)
        for (const [settled, amounts] of [
          [minedRow, mined],
          [failedRow, failed]
        ] as const) {
          const { nativeAmount, networkFee, parentNetworkFee } = settled
          assert.deepEqual(
            { nativeAmount, networkFee, parentNetworkFee },
            amounts
          )
          assert.equal(settled.blockHeight, 100)
          assert.equal(settled.otherParams?.gasUsed, '21000')
          assert.equal(settled.otherParams?.nonceUsed, '5')
        }
        assert.equal(failedRow.confirmations, 'failed')
        // Without a price the row keeps its quoted one:
        const { gasPrice = BASE_PARAMS.gasPrice } = receipt
        assert.equal(minedRow.otherParams?.gasPrice, gasPrice)
        assert.deepEqual(
          minedRow.feeRateUsed,
          receipt.gasPrice == null
            ? undefined
            : getFeeRateUsed(receipt.gasPrice, BASE_PARAMS.gas, receipt.gasUsed)
        )
        assert.equal(JSON.stringify(row), original)
      })
    }

    it('drops a row without sharing its otherParams', function () {
      const dropped = makeDroppedSend(NATIVE_ROW)
      assert.equal(dropped.confirmations, 'dropped')
      assert.equal(dropped.nativeAmount, '0')
      assert.equal(dropped.blockHeight, 0)
      assert.notStrictEqual(dropped.otherParams, NATIVE_ROW.otherParams)
    })
  })
})
