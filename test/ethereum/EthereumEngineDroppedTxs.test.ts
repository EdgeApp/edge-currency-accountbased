import { assert } from 'chai'
import {
  EdgeFetchFunction,
  EdgeFetchResponse,
  EdgeIo,
  EdgeSpendInfo,
  EdgeTokenId,
  EdgeTransaction,
  EdgeTransactionEvent,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import { MAX_TRANSACTIONS } from '../../src/common/CurrencyEngine'
import { TRANSACTION_STORE_FILE } from '../../src/common/types'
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
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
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

interface EngineOpts {
  /** Collects each `onTransactions` call. */
  calls?: EdgeTransactionEvent[][]
  /** Defaults to an empty one. */
  disklet?: EdgeIo['disklet']
  /** Set once a wallet has synced; the stored history then loads on demand. */
  seenTxCheckpoint?: string
}

async function makeEngine(opts: EngineOpts = {}): Promise<EthereumEngine> {
  const { calls = [], disklet = makeFakeIo().disklet, seenTxCheckpoint } = opts
  const engine = await makeFakeEthereumEngine({
    address: WALLET,
    balance: BALANCE,
    builtinTokens,
    callbacks: {
      ...fakeEngineCallbacks,
      onTransactions: events => calls.push(events)
    },
    currencyInfo,
    enabledTokenIds: [USDC],
    io: { ...makeFakeIo(), disklet, fetch: fakeFetch, fetchCors: fakeFetch },
    networkInfo: testNetworkInfo,
    seenTxCheckpoint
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

/** The same send once a server reports it in a block */
function makeMinedSend(txid?: string): EdgeTransaction {
  return { ...makeSend(txid), blockHeight: BLOCK_HEIGHT - 10 }
}

/** Fills the native list with mined rows until only `room` more fit. */
function fillList(engine: EthereumEngine, room: number): void {
  engine.transactionList[''] = Array.from(
    { length: MAX_TRANSACTIONS - room },
    (_, i) => makeMinedSend(`0x${i.toString(16).padStart(64, '0')}`)
  )
}

/** Accelerates a stored send, up to the point where the app saves the result. */
async function replaceSend(
  engine: EthereumEngine,
  old: EdgeTransaction,
  txid: string = NEW_TXID
): Promise<EdgeTransaction> {
  const faster = await engine.accelerate(old)
  if (faster == null) throw new Error('The send cannot be accelerated')
  return { ...faster, txid }
}

/** What the user sees of each transaction, by txid */
function summarize(txs: EdgeTransaction[]): { [txid: string]: string } {
  const out: { [txid: string]: string } = {}
  for (const tx of txs) {
    out[tx.txid] = `${String(tx.confirmations)} ${tx.nativeAmount}`
  }
  return out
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

describe('EthereumEngine with a replaced transaction', function () {
  it('marks the replaced transaction dropped and sends it to the core', async function () {
    const calls: EdgeTransactionEvent[][] = []
    const engine = await makeEngine({ calls })
    const old = storeSend(engine, 1)
    const lastSeenTime: number = old.otherParams?.lastSeenTime
    const metadata = { name: 'Alice' }
    const replacement = { ...(await replaceSend(engine, old)), metadata }
    engine.sendTransactionEvents()
    calls.length = 0

    await engine.saveTx(replacement)
    const expected = {
      [OLD_TXID]: 'dropped 0',
      [NEW_TXID]: `unconfirmed ${replacement.nativeAmount}`
    }
    assert.notStrictEqual(replacement.nativeAmount, '0')
    assert.deepEqual(summarize(engine.transactionList['']), expected)
    assert.lengthOf(calls, 1)
    assert.lengthOf(calls[0], 2)
    assert.deepEqual(
      summarize(calls[0].map(event => event.transaction)),
      expected
    )

    // The old row takes the new metadata, but was not just seen:
    const dropped = engine.transactionList[''].find(tx => tx.txid === OLD_TXID)
    assert.deepEqual(dropped?.metadata, metadata)
    assert.strictEqual(dropped?.otherParams?.lastSeenTime, lastSeenTime)
  })

  it('writes the mark to disk', async function () {
    const { disklet } = makeFakeIo()
    const engine = await makeEngine({ disklet })
    const old = storeSend(engine, 1)
    // The pending row is already on disk when the replacement is saved:
    // eslint-disable-next-line @typescript-eslint/dot-notation
    await engine['saveWalletLoop']()
    await engine.saveTx(await replaceSend(engine, old))
    // eslint-disable-next-line @typescript-eslint/dot-notation
    await engine['saveWalletLoop']()

    const saved = JSON.parse(await disklet.getText(TRANSACTION_STORE_FILE))
    assert.strictEqual(summarize(saved[''])[OLD_TXID], 'dropped 0')

    const reloaded = await makeEngine({ disklet })
    assert.strictEqual(
      summarize(reloaded.transactionList[''])[OLD_TXID],
      'dropped 0'
    )
  })

  it('marks a replaced token transaction', async function () {
    const engine = await makeEngine()
    const old = storeSend(engine, 1, makeSend(OLD_TXID, USDC))

    await engine.saveTx(await replaceSend(engine, old))
    assert.deepEqual(summarize(engine.transactionList[USDC]), {
      [OLD_TXID]: 'dropped 0',
      [NEW_TXID]: 'unconfirmed -1000000'
    })
  })

  for (const tokenId of [null, USDC]) {
    const asset = tokenId == null ? 'native' : 'token'
    it(`saves a ${asset} replacement whose original is gone`, async function () {
      const engine = await makeEngine()
      const old = storeSend(engine, 1, makeSend(OLD_TXID, tokenId))
      const replacement = await replaceSend(engine, old)

      // A resync between accelerating and saving empties the stored rows:
      await engine.clearBlockchainCache()
      await engine.saveTx(replacement)
      assert.deepEqual(summarize(engine.transactionList[tokenId ?? '']), {
        [NEW_TXID]: `unconfirmed ${replacement.nativeAmount}`
      })
    })
  }

  it('keeps the original pending when the list has no room for the replacement', async function () {
    const engine = await makeEngine()
    fillList(engine, 1)
    const old = storeSend(engine, 1)
    await engine.saveTx(await replaceSend(engine, old))

    const rows = summarize(engine.transactionList[''])
    assert.strictEqual(rows[OLD_TXID], 'unconfirmed -1021000')
    assert.notProperty(rows, NEW_TXID)
    await expectRejection(engine.makeSpend(nativeSpend), PENDING_ERROR)
  })

  it('marks the original in a full list that already holds the replacement', async function () {
    const engine = await makeEngine()
    fillList(engine, 2)
    const replacement = await replaceSend(engine, storeSend(engine, 1))
    // A server reports the replacement before the app saves it:
    engine.addTransaction(null, { ...replacement })
    await engine.saveTx(replacement)

    const rows = summarize(engine.transactionList[''])
    assert.strictEqual(rows[OLD_TXID], 'dropped 0')
    assert.strictEqual(
      rows[NEW_TXID],
      `unconfirmed ${replacement.nativeAmount}`
    )
  })

  it('spends on top of the replacement', async function () {
    const engine = await makeEngine()
    const replacement = await replaceSend(engine, storeSend(engine, 1))
    await engine.saveTx(replacement)

    const tx = await engine.makeSpend({
      ...nativeSpend,
      pendingTxs: [replacement]
    })
    assert.strictEqual(tx.otherParams?.nonceUsed, '8')
  })

  it('replaces a replacement', async function () {
    const engine = await makeEngine()
    const first = await replaceSend(engine, storeSend(engine, 1))
    await engine.saveTx(first)
    const second = await replaceSend(engine, first, OTHER_TXID)
    await engine.saveTx(second)

    assert.strictEqual(second.otherParams?.nonceUsed, NEXT_NONCE)
    assert.deepEqual(summarize(engine.transactionList['']), {
      [OLD_TXID]: 'dropped 0',
      [NEW_TXID]: 'dropped 0',
      [OTHER_TXID]: `unconfirmed ${second.nativeAmount}`
    })
    const tx = await engine.makeSpend({ ...nativeSpend, pendingTxs: [second] })
    assert.strictEqual(tx.otherParams?.nonceUsed, '8')
  })

  it('keeps the mark when the history loads after a sync', async function () {
    const { disklet } = makeFakeIo()
    const engine = await makeEngine({ disklet })
    const replacement = await replaceSend(engine, storeSend(engine, 1))
    await engine.saveTx(replacement)
    // eslint-disable-next-line @typescript-eslint/dot-notation
    await engine['saveWalletLoop']()

    // A server reports the mined replacement before the stored rows load:
    const reloaded = await makeEngine({ disklet, seenTxCheckpoint: '1' })
    reloaded.updateBlockHeight(BLOCK_HEIGHT)
    assert.isEmpty(reloaded.transactionList[''])
    reloaded.addTransaction(null, {
      ...replacement,
      blockHeight: BLOCK_HEIGHT - 10,
      confirmations: undefined
    })
    await reloaded.getTransactions({ tokenId: null })

    assert.deepEqual(summarize(reloaded.transactionList['']), {
      [OLD_TXID]: 'dropped 0',
      [NEW_TXID]: `confirmed ${replacement.nativeAmount}`
    })
    await reloaded.makeSpend(nativeSpend)
  })

  it('keeps a mined transaction confirmed', async function () {
    const calls: EdgeTransactionEvent[][] = []
    const engine = await makeEngine({ calls })
    engine.updateBlockHeight(BLOCK_HEIGHT)
    const replacement = await replaceSend(engine, storeSend(engine, 1))
    engine.addTransaction(null, makeMinedSend())
    engine.sendTransactionEvents()
    calls.length = 0

    await engine.saveTx(replacement)
    assert.strictEqual(
      summarize(engine.transactionList[''])[OLD_TXID],
      'confirmed -1021000'
    )
    assert.deepEqual(
      calls.flat().map(event => event.transaction.txid),
      [NEW_TXID]
    )
  })

  it('confirms a replaced transaction that is mined after all', async function () {
    const calls: EdgeTransactionEvent[][] = []
    const engine = await makeEngine({ calls })
    engine.updateBlockHeight(BLOCK_HEIGHT)
    await engine.saveTx(await replaceSend(engine, storeSend(engine, 1)))
    calls.length = 0

    engine.addTransaction(null, makeMinedSend())
    engine.sendTransactionEvents()
    const expected = 'confirmed -1021000'
    assert.strictEqual(
      summarize(engine.transactionList[''])[OLD_TXID],
      expected
    )
    assert.deepEqual(summarize(calls.flat().map(event => event.transaction)), {
      [OLD_TXID]: expected
    })
  })
})
