import { assert } from 'chai'
import { asArray, asNumber, asObject, asString } from 'cleaners'
import { EdgeTransaction } from 'edge-core-js'
import { describe, it } from 'mocha'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import {
  builtinTokens,
  currencyInfo
} from '../../../src/ethereum/info/robinhoodInfo'
import {
  AlchemyAdapter,
  AlchemyAssetTransfer,
  AlchemyTxDetails,
  makeFailedSend,
  processAlchemyTransfers,
  scaleInterfaceTransfers
} from '../../../src/ethereum/networkAdapters/AlchemyAdapter'
import { TransactionProcessingContext } from '../../../src/ethereum/networkAdapters/EvmScanAdapter'

const ourAddress = '0x9488eed0543De2A64Dd73d0E8e3bBd87915516B7'
const otherAddress = '0x4ef026964fdec686efb7594835cb681faf44bc25'
const usdcAddress = '0x80e0e24718dbFcad49ECAA6F1e6C89A190586cA8'
const usdcTokenId = '80e0e24718dbfcad49ecaa6f1e6c89a190586ca8'
const walletId = 'VWJmHu/i8kqi6Ru6/B0UQlTEy38jZJsgIp670NkeoxI='

const nativeContext: TransactionProcessingContext = {
  allTokensMap: builtinTokens,
  currencyInfo,
  forWhichAddress: ourAddress,
  forWhichTokenId: null,
  forWhichWalletId: walletId
}
const usdcContext: TransactionProcessingContext = {
  ...nativeContext,
  forWhichTokenId: usdcTokenId
}

// 21000 gas at 0.01 gwei:
const spendDetails: AlchemyTxDetails = {
  from: ourAddress.toLowerCase(),
  to: otherAddress,
  nonce: '2',
  gas: '21000',
  gasPrice: '10000000',
  gasUsed: '21000',
  blockHeight: 35308086,
  succeeded: true
}
const spendFee = '210000000000'

const makeTransfer = (
  overrides: Partial<AlchemyAssetTransfer> & { hash: string }
): AlchemyAssetTransfer => ({
  blockNum: '0x21ac236',
  uniqueId: `${overrides.hash}:external`,
  category: 'external',
  from: otherAddress,
  to: ourAddress.toLowerCase(),
  rawContract: { value: '0x38d7ea4c68000', address: null },
  metadata: { blockTimestamp: '2026-08-13T10:10:41.000Z' },
  ...overrides
})

const asRpcRequests = asArray(asObject({ id: asNumber, method: asString }))

/** An adapter whose one server answers each method with a fixed result. */
const makeAdapter = (results: {
  [method: string]: unknown
}): AlchemyAdapter => {
  const engine = {
    allTokensMap: builtinTokens,
    currencyInfo,
    error: () => undefined,
    initOptions: {},
    networkInfo: {},
    transactionList: {},
    walletId,
    walletLocalData: { publicKey: ourAddress },
    warn: () => undefined,
    async engineFetch(_uri: string, opts: { body: string }) {
      const replies = asRpcRequests(JSON.parse(opts.body)).map(
        ({ id, method }) => ({ id, jsonrpc: '2.0', result: results[method] })
      )
      return { ok: true, json: async () => replies }
    }
  } as unknown as EthereumEngine
  return new AlchemyAdapter(engine, {
    type: 'alchemy',
    servers: ['https://alchemy.example.com']
  })
}

describe('AlchemyAdapter fetchTxs', function () {
  it("reads an OP-stack chain's L1 fee from the receipt", async function () {
    const hash =
      '0x6666666666666666666666666666666666666666666666666666666666666666'
    const transfer = makeTransfer({
      hash,
      from: ourAddress.toLowerCase(),
      to: otherAddress,
      rawContract: { value: '0x64', address: null }
    })
    const adapter = makeAdapter({
      alchemy_getAssetTransfers: { transfers: [transfer] },
      eth_getTransactionByHash: {
        from: ourAddress.toLowerCase(),
        to: otherAddress,
        nonce: '0x2',
        gas: '0x5208',
        gasPrice: '0x989680'
      },
      eth_getTransactionReceipt: {
        blockNumber: '0x21ac236',
        effectiveGasPrice: '0x989680',
        gasUsed: '0x5208',
        l1Fee: '0x7',
        status: '0x1'
      }
    })

    const update = await adapter.fetchTxs?.({
      startBlock: 0,
      startDate: 0,
      tokenId: null
    })

    const { edgeTransactions = [] } = update?.tokenTxs?.get(null) ?? {}
    assert.deepEqual(
      edgeTransactions.map(({ networkFee, txid }) => ({ networkFee, txid })),
      [{ networkFee: '210000000007', txid: hash }]
    )
  })
})

describe('AlchemyAdapter transfer processing', function () {
  it('reports an external receive without a fee', function () {
    const hash =
      '0x70e4950b5991c9419eff70ea2478c7ae55c5c58adcc3da237d5889394f8fdf62'
    const [tx] = processAlchemyTransfers(
      nativeContext,
      [makeTransfer({ hash })],
      new Map()
    )
    assert.equal(tx.txid, hash)
    assert.equal(tx.nativeAmount, '1000000000000000')
    assert.equal(tx.networkFee, '0')
    assert.equal(tx.isSend, false)
    assert.equal(tx.blockHeight, 35308086)
    assert.equal(tx.date, Date.parse('2026-08-13T10:10:41.000Z') / 1000)
    assert.equal(tx.currencyCode, 'ETH')
    assert.deepEqual(tx.ourReceiveAddresses, [ourAddress])
    assert.equal(tx.tokenId, null)
    assert.equal(tx.walletId, walletId)
    assert.isUndefined(tx.parentNetworkFee)
    assert.isUndefined(tx.otherParams?.nonceUsed)
  })

  it('folds the fee into an external spend', function () {
    const hash =
      '0xd5fe57cead105a391eaba43e299d414945d04ab3be7f3d216c0e6c9fea899242'
    const [tx] = processAlchemyTransfers(
      nativeContext,
      [
        makeTransfer({
          hash,
          from: ourAddress.toLowerCase(),
          to: otherAddress,
          rawContract: { value: '0x2386f26fc10000', address: null }
        })
      ],
      new Map([[hash, spendDetails]])
    )
    assert.equal(tx.nativeAmount, '-10000210000000000')
    assert.equal(tx.networkFee, spendFee)
    assert.equal(tx.isSend, true)
    assert.deepEqual(tx.ourReceiveAddresses, [])
    assert.equal(tx.otherParams?.nonceUsed, '2')
    assert.equal(tx.otherParams?.gasUsed, '21000')
    assert.deepEqual(tx.feeRateUsed, {
      gasPrice: '0.01',
      gasUsed: '21000',
      gasLimit: '21000'
    })
  })

  it('nets a self-send to the fee alone, seen from both directions', function () {
    const hash =
      '0x5a329ee023cb675d057ac3a0cf8404a40c6e3267287391ad04d6bdf2f3bc78ae'
    const selfTransfer = makeTransfer({
      hash,
      from: ourAddress.toLowerCase(),
      to: ourAddress.toLowerCase(),
      rawContract: { value: '0x2386f26fc10000', address: null }
    })
    // The fromAddress and toAddress queries both return this transfer:
    const txs = processAlchemyTransfers(
      nativeContext,
      [selfTransfer, { ...selfTransfer }],
      new Map([[hash, { ...spendDetails, to: ourAddress.toLowerCase() }]])
    )
    assert.lengthOf(txs, 1)
    assert.equal(txs[0].nativeAmount, `-${spendFee}`)
    assert.equal(txs[0].networkFee, spendFee)
    assert.equal(txs[0].isSend, true)
    assert.deepEqual(txs[0].ourReceiveAddresses, [])
  })

  it('sums native ERC-20 interface transfers with internal ones', function () {
    // From Arc tx 0xc5925f9d: an internal transfer of 2 USDC and an
    // ERC-20 interface transfer of 24.75, the interface at 6 decimals.
    const hash =
      '0xc5925f9d7f7b05d8fc1ee3a74976e3ca73e2b6a68d4c54dda708a4192fb1601a'
    const interfaceAddress = '0x3600000000000000000000000000000000000000'
    const [scaled] = scaleInterfaceTransfers(
      [
        makeTransfer({
          hash,
          uniqueId: `${hash}:log:7`,
          category: 'erc20',
          rawContract: { value: '0x179a7b0', address: interfaceAddress }
        })
      ],
      '1000000000000000000',
      '1000000'
    )
    assert.equal(scaled.rawContract.value, '0x15779a9de6eeb0000')
    const [tx] = processAlchemyTransfers(
      nativeContext,
      [
        makeTransfer({
          hash,
          uniqueId: `${hash}:internal:0_0`,
          category: 'internal',
          rawContract: { value: '0x1bc16d674ec80000', address: null }
        }),
        scaled
      ],
      new Map()
    )
    assert.equal(tx.nativeAmount, '26750000000000000000')
    assert.equal(tx.isSend, false)
  })

  it('keeps a zero-value contract call as a fee-only spend', function () {
    const hash =
      '0x63395211dc9af5a8e0711d6e03f21c5f5733f39c8be7a72b6ece5339a925bf4a'
    const [tx] = processAlchemyTransfers(
      nativeContext,
      [
        makeTransfer({
          hash,
          from: ourAddress.toLowerCase(),
          to: usdcAddress.toLowerCase(),
          rawContract: { value: '0x0', address: null }
        })
      ],
      new Map([[hash, { ...spendDetails, to: usdcAddress.toLowerCase() }]])
    )
    assert.equal(tx.nativeAmount, `-${spendFee}`)
    assert.equal(tx.networkFee, spendFee)
    assert.equal(tx.isSend, true)
  })

  it('reports a token receive under the token', function () {
    const hash =
      '0x69ac9c55f7af454eb6ab54991b29a0ed8f1349279ba00acea5d649cf3ed6df5e'
    const [tx] = processAlchemyTransfers(
      usdcContext,
      [
        makeTransfer({
          hash,
          uniqueId: `${hash}:log:40`,
          rawContract: {
            value: '0x5f5e100',
            address: usdcAddress.toLowerCase()
          }
        })
      ],
      new Map()
    )
    assert.equal(tx.currencyCode, 'USDC')
    assert.equal(tx.tokenId, usdcTokenId)
    assert.equal(tx.nativeAmount, '100000000')
    assert.equal(tx.networkFee, '0')
    assert.isUndefined(tx.parentNetworkFee)
    assert.equal(tx.isSend, false)
    assert.deepEqual(tx.ourReceiveAddresses, [ourAddress])
  })

  it('carries the fee of a token spend as parentNetworkFee', function () {
    const hash =
      '0x4dbc35a0faf5bcac05aab891fbd0021867835c228321a4a9e25df000a6f16764'
    const [tx] = processAlchemyTransfers(
      usdcContext,
      [
        makeTransfer({
          hash,
          uniqueId: `${hash}:log:7`,
          from: ourAddress.toLowerCase(),
          to: otherAddress,
          rawContract: {
            value: '0x2faf080',
            address: usdcAddress.toLowerCase()
          }
        })
      ],
      new Map([[hash, { ...spendDetails, to: usdcAddress.toLowerCase() }]])
    )
    assert.equal(tx.nativeAmount, '-50000000')
    assert.equal(tx.networkFee, '0')
    assert.equal(tx.parentNetworkFee, spendFee)
    assert.equal(tx.isSend, true)
  })

  it("adds an OP-stack chain's L1 fee to the fee of a spend", function () {
    const hash =
      '0x5555555555555555555555555555555555555555555555555555555555555555'
    const transfer = makeTransfer({
      hash,
      from: ourAddress.toLowerCase(),
      to: otherAddress,
      rawContract: { value: '0x64', address: null }
    })
    const txDetails = new Map([[hash, { ...spendDetails, l1Fee: '7' }]])

    const [native] = processAlchemyTransfers(
      nativeContext,
      [transfer],
      txDetails
    )
    assert.equal(native.networkFee, '210000000007')
    assert.equal(native.nativeAmount, '-210000000107')

    const [token] = processAlchemyTransfers(usdcContext, [transfer], txDetails)
    assert.equal(token.parentNetworkFee, '210000000007')
    assert.equal(token.nativeAmount, '-100')
  })

  it('leaves the fee off a token pull the wallet did not sign', function () {
    const hash =
      '0x1111111111111111111111111111111111111111111111111111111111111111'
    const [tx] = processAlchemyTransfers(
      usdcContext,
      [
        makeTransfer({
          hash,
          uniqueId: `${hash}:log:3`,
          from: ourAddress.toLowerCase(),
          to: otherAddress,
          rawContract: {
            value: '0x2faf080',
            address: usdcAddress.toLowerCase()
          }
        })
      ],
      new Map([[hash, { ...spendDetails, from: otherAddress }]])
    )
    assert.equal(tx.nativeAmount, '-50000000')
    assert.isUndefined(tx.parentNetworkFee)
    assert.equal(tx.isSend, true)
  })

  it('answers empty for a token the engine does not know', function () {
    const hash =
      '0x3333333333333333333333333333333333333333333333333333333333333333'
    const txs = processAlchemyTransfers(
      { ...nativeContext, forWhichTokenId: 'deadbeef' },
      [makeTransfer({ hash, uniqueId: `${hash}:log:1` })],
      new Map()
    )
    assert.deepEqual(txs, [])
  })

  it('reports a reverted pending send as failed with its fee', function () {
    const hash =
      '0x4444444444444444444444444444444444444444444444444444444444444444'
    const pending: EdgeTransaction = {
      blockHeight: 0,
      currencyCode: 'ETH',
      date: 1788472800,
      isSend: true,
      memos: [],
      nativeAmount: '-10000210000000000',
      networkFee: '210000000000',
      networkFees: [],
      otherParams: { nonceUsed: '3', isFromMakeSpend: true },
      ourReceiveAddresses: [],
      signedTx: '0xdead',
      tokenId: null,
      txid: hash,
      walletId
    }
    const failed = makeFailedSend(pending, {
      ...spendDetails,
      blockHeight: 53700000,
      gasUsed: '23000'
    })
    assert.equal(failed.confirmations, 'failed')
    assert.equal(failed.blockHeight, 53700000)
    assert.equal(failed.nativeAmount, '-230000000000')
    assert.equal(failed.networkFee, '230000000000')
    assert.equal(failed.date, pending.date)
    assert.equal(failed.otherParams?.nonceUsed, '3')
    const failedToken = makeFailedSend(
      { ...pending, tokenId: usdcTokenId, currencyCode: 'USDC' },
      { ...spendDetails, blockHeight: 53700001 }
    )
    assert.equal(failedToken.nativeAmount, '0')
    assert.equal(failedToken.parentNetworkFee, spendFee)
  })

  it('sums several transfers of one transaction', function () {
    const hash =
      '0x2222222222222222222222222222222222222222222222222222222222222222'
    const [tx] = processAlchemyTransfers(
      usdcContext,
      [
        makeTransfer({
          hash,
          uniqueId: `${hash}:log:1`,
          rawContract: {
            value: '0x5f5e100',
            address: usdcAddress.toLowerCase()
          }
        }),
        makeTransfer({
          hash,
          uniqueId: `${hash}:log:2`,
          rawContract: {
            value: '0x5f5e100',
            address: usdcAddress.toLowerCase()
          }
        })
      ],
      new Map()
    )
    assert.equal(tx.nativeAmount, '200000000')
  })
})
