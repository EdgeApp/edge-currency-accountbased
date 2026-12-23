import { assert } from 'chai'
import {
  EdgeFetchFunction,
  EdgeFetchResponse,
  EdgeSpendInfo,
  EdgeTokenId,
  EdgeTransaction,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import {
  EthereumNetworkInfo,
  EthereumTxOtherParams
} from '../../src/ethereum/ethereumTypes'
import {
  builtinTokens,
  currencyInfo,
  networkInfo
} from '../../src/ethereum/info/ethereumInfo'
import { expectRejection } from '../expectRejection'
import { makeFakeEthereumEngine } from '../fake/fakeEthereumEngine'

const WALLET = '0x1a642f0E3c3aF545E7AcBD38b07251B3990914F1'
const TO = '0x0000000000000000000000000000000000000002'
const USDC = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const OLD_TXID = `0x${'aa'.repeat(32)}`
const OTHER_TXID = `0x${'bb'.repeat(32)}`
const NEW_TXID = `0x${'cc'.repeat(32)}`
const BALANCE = '1000000000000000000'
const BLOCK_HEIGHT = 21000000
const NEXT_NONCE = '7'
const HOUR = 3600

// edge-react-gui matches this text:
const PENDING_ERROR = 'PendingFundsError: Unexpected pending transactions'

const nativeSpend: EdgeSpendInfo = {
  tokenId: null,
  spendTargets: [{ nativeAmount: '1000000', publicAddress: TO }]
}

const testNetworkInfo: EthereumNetworkInfo = {
  ...networkInfo,
  networkAdapterConfigs: [{ type: 'rpc', servers: ['https://rpc.test'] }]
}

const RPC_RESULTS: { [method: string]: unknown } = {
  eth_estimateGas: '0x5208',
  eth_getBlockByNumber: { baseFeePerGas: '0x3b9aca00' },
  eth_getCode: '0x'
}

interface RpcRequest {
  id: number
  method: string
}

/** Answers JSON-RPC from the table above, without opening a connection. */
const fakeFetch: EdgeFetchFunction = async (_uri, opts) => {
  const answer = ({ id, method }: RpcRequest): unknown => {
    const result = RPC_RESULTS[method]
    if (result == null) throw new Error(`Unexpected RPC method ${method}`)
    return { id, jsonrpc: '2.0', result }
  }
  const body: RpcRequest | RpcRequest[] = JSON.parse(String(opts?.body))
  const reply = Array.isArray(body) ? body.map(answer) : answer(body)
  const response: Partial<EdgeFetchResponse> = {
    ok: true,
    status: 200,
    json: async () => reply,
    text: async () => JSON.stringify(reply)
  }
  return response as EdgeFetchResponse
}

async function makeEngine(): Promise<EthereumEngine> {
  const engine = await makeFakeEthereumEngine({
    address: WALLET,
    balance: BALANCE,
    builtinTokens,
    currencyInfo,
    enabledTokenIds: [USDC],
    io: { ...makeFakeIo(), fetch: fakeFetch, fetchCors: fakeFetch },
    networkInfo: testNetworkInfo
  })
  engine.otherData.nextNonce = NEXT_NONCE
  return engine
}

/**
 * A send this wallet built, as `saveTx` stores it. The tests that need a
 * server's report reuse it, although a real server row has no spend targets
 * and is not marked as made here: only its height, its amount and its missing
 * `confirmations` matter to them.
 */
function makeSend(
  txid: string = OLD_TXID,
  tokenId: EdgeTokenId = null,
  nonceUsed: string = NEXT_NONCE
): EdgeTransaction {
  const otherParams: EthereumTxOtherParams = {
    from: [WALLET],
    to: [tokenId == null ? TO : `0x${tokenId}`],
    gas: '21000',
    gasPrice: '2000000000',
    gasUsed: '0',
    nonceUsed,
    isFromMakeSpend: true
  }
  return {
    blockHeight: 0,
    currencyCode: tokenId == null ? 'ETH' : 'USDC',
    date: Date.now() / 1000,
    isSend: true,
    memos: [],
    nativeAmount: '-1021000',
    networkFee: tokenId == null ? '21000' : '0',
    networkFees: [],
    otherParams,
    ourReceiveAddresses: [],
    signedTx: '',
    spendTargets: [
      {
        currencyCode: tokenId == null ? 'ETH' : 'USDC',
        memo: undefined,
        nativeAmount: '1000000',
        publicAddress: TO,
        uniqueIdentifier: undefined
      }
    ],
    tokenId,
    txid,
    walletId: 'ethereum-wallet'
  }
}

/** Stores a send that no server has reported for `hours` hours. */
function storeSend(
  engine: EthereumEngine,
  hours: number,
  tx: EdgeTransaction = makeSend()
): EdgeTransaction {
  engine.addTransaction(tx.tokenId, tx)
  tx.otherParams = {
    ...tx.otherParams,
    lastSeenTime: Date.now() / 1000 - hours * HOUR
  }
  return tx
}

describe('EthereumEngine with a dropped transaction', function () {
  it('allows a spend after a pending send is dropped', async function () {
    const engine = await makeEngine()
    const old = storeSend(engine, 25)
    engine.updateBlockHeight(BLOCK_HEIGHT)
    assert.strictEqual(old.confirmations, 'dropped')

    const tx = await engine.makeSpend(nativeSpend)
    assert.strictEqual(tx.otherParams?.nonceUsed, NEXT_NONCE)
  })

  it('allows a native spend after a token send is dropped', async function () {
    const engine = await makeEngine()
    const old = storeSend(engine, 25, makeSend(OLD_TXID, USDC))
    engine.updateBlockHeight(BLOCK_HEIGHT)
    assert.strictEqual(old.confirmations, 'dropped')

    const tx = await engine.makeSpend(nativeSpend)
    assert.strictEqual(tx.otherParams?.nonceUsed, NEXT_NONCE)
  })

  it('still blocks on a pending transaction', async function () {
    const engine = await makeEngine()
    const old = storeSend(engine, 1)
    engine.updateBlockHeight(BLOCK_HEIGHT)
    assert.strictEqual(old.confirmations, 'unconfirmed')

    await expectRejection(engine.makeSpend(nativeSpend), PENDING_ERROR)
  })

  it('spends at the first nonce of a dropped chain', async function () {
    const engine = await makeEngine()
    const approval = storeSend(engine, 25)
    const swap = storeSend(engine, 25, makeSend(OTHER_TXID, null, '8'))
    engine.updateBlockHeight(BLOCK_HEIGHT)
    assert.strictEqual(approval.confirmations, 'dropped')
    assert.strictEqual(swap.confirmations, 'dropped')

    // Accepted limit: once this is mined, a node that kept the old
    // transaction at the next nonce can still execute it.
    const tx = await engine.makeSpend(nativeSpend)
    assert.strictEqual(tx.otherParams?.nonceUsed, NEXT_NONCE)
  })

  it('blocks on the pending one when another is dropped', async function () {
    const engine = await makeEngine()
    storeSend(engine, 25)
    const pending = storeSend(engine, 1, makeSend(OTHER_TXID))
    engine.updateBlockHeight(BLOCK_HEIGHT)
    await expectRejection(engine.makeSpend(nativeSpend), PENDING_ERROR)

    const tx = await engine.makeSpend({ ...nativeSpend, pendingTxs: [pending] })
    assert.strictEqual(tx.otherParams?.nonceUsed, '8')
  })

  it('spends after a pending transaction that follows a dropped one', async function () {
    const engine = await makeEngine()
    storeSend(engine, 25)
    const pending = storeSend(engine, 1, makeSend(OTHER_TXID, null, '8'))
    engine.updateBlockHeight(BLOCK_HEIGHT)

    const spendInfo = { ...nativeSpend, pendingTxs: [pending] }
    const tx = await engine.makeSpend(spendInfo)
    assert.strictEqual(tx.otherParams?.nonceUsed, '9')

    // A nonce the caller names still wins:
    const [spendTarget] = nativeSpend.spendTargets
    const named = await engine.makeSpend({
      ...spendInfo,
      spendTargets: [{ ...spendTarget, otherParams: { nonce: '7' } }]
    })
    assert.strictEqual(named.otherParams?.nonceUsed, '7')
  })

  it('spends after all the pending transactions that follow a dropped one', async function () {
    const engine = await makeEngine()
    storeSend(engine, 25)
    const first = storeSend(engine, 1, makeSend(OTHER_TXID, null, '8'))
    const second = storeSend(engine, 1, makeSend(NEW_TXID, null, '9'))
    engine.updateBlockHeight(BLOCK_HEIGHT)

    for (const pendingTxs of [
      [first, second],
      [second, first]
    ]) {
      const tx = await engine.makeSpend({ ...nativeSpend, pendingTxs })
      assert.strictEqual(tx.otherParams?.nonceUsed, '10')
    }
  })

  it('numbers a chain of unsaved transactions in order', async function () {
    const engine = await makeEngine()
    const first = await engine.makeSpend(nativeSpend)
    const second = await engine.makeSpend({
      ...nativeSpend,
      pendingTxs: [first]
    })
    const third = await engine.makeSpend({
      ...nativeSpend,
      pendingTxs: [first, second]
    })
    assert.deepEqual(
      [first, second, third].map(tx => tx.otherParams?.nonceUsed),
      ['7', '8', '9']
    )

    // One without a nonce, or whose nonce is not a number, is only counted:
    for (const otherParams of [
      undefined,
      { ...first.otherParams, nonceUsed: 'latest' }
    ]) {
      const next = await engine.makeSpend({
        ...nativeSpend,
        pendingTxs: [{ ...first, otherParams }]
      })
      assert.strictEqual(next.otherParams?.nonceUsed, '8')
    }
  })

  it('blocks again when a dropped transaction is reported pending', async function () {
    const engine = await makeEngine()
    storeSend(engine, 25)
    engine.updateBlockHeight(BLOCK_HEIGHT)
    await engine.makeSpend(nativeSpend)

    engine.addTransaction(null, makeSend())
    const [revived] = engine.transactionList['']
    assert.strictEqual(revived.confirmations, 'unconfirmed')
    assert.strictEqual(revived.nativeAmount, '-1021000')
    await expectRejection(engine.makeSpend(nativeSpend), PENDING_ERROR)
  })

  it('refuses to accelerate a dropped transaction', async function () {
    const engine = await makeEngine()
    const dropped = storeSend(engine, 25)
    const pending = storeSend(engine, 1, makeSend(OTHER_TXID))
    engine.updateBlockHeight(BLOCK_HEIGHT)

    assert.isNull(await engine.accelerate(dropped))
    const faster = await engine.accelerate(pending)
    assert.strictEqual(faster?.otherParams?.replacedTxid, OTHER_TXID)
  })

  it('accelerates an unsaved offer until the original is dropped', async function () {
    const engine = await makeEngine()
    const old = storeSend(engine, 1)
    engine.updateBlockHeight(BLOCK_HEIGHT)

    // The app retries with the offer itself after "transaction underpriced":
    const offer = await engine.accelerate(old)
    if (offer == null) throw new Error('The send cannot be accelerated')
    assert.strictEqual(offer.txid, '')
    const retry = await engine.accelerate(offer)
    assert.strictEqual(retry?.otherParams?.replacedTxid, OLD_TXID)

    storeSend(engine, 25, old)
    engine.updateBlockHeight(BLOCK_HEIGHT + 1)
    assert.strictEqual(old.confirmations, 'dropped')
    assert.isNull(await engine.accelerate(offer))
  })
})
