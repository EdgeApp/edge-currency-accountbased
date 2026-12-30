import { assert } from 'chai'
import type { EdgeTokenId, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import type { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import {
  FakeRpc,
  makeOfflineEvmEngine,
  makePendingSend,
  OTHER_ADDRESS,
  OUR_ADDRESS,
  USDC_TOKEN_ID,
  USDT_TOKEN_ID
} from '../fake/makeOfflineEvmEngine'

const TXID = `0x${'11'.repeat(32)}`
const HOUR = 3600
const MINED_HEIGHT = 20000000

describe('checkPendingTxs', function () {
  it('makes no request without a pending row', async function () {
    const { engine, calls } = await makeChecker(() => ({ result: null }))
    engine.addTransaction(null, makePendingSend({ txid: 'not-a-hash' }))
    await engine.ethNetwork.checkPendingTxs()
    assert.equal(calls.length, 0)
  })

  it('makes no request after the engine stops', async function () {
    const { engine, calls } = await makeChecker(mined({ status: '0x0' }))
    engine.addTransaction(null, makePendingSend())
    engine.engineOn = false
    await engine.ethNetwork.checkPendingTxs()
    assert.equal(calls.length, 0)
  })

  it('changes nothing if the engine stops during the lookup', async function () {
    const checker = await makeChecker((method, params, server) => {
      checker.engine.engineOn = false
      return mined({ status: '0x0' })(method, params, server)
    })
    checker.engine.addTransaction(null, makePendingSend())
    const eventCount = checker.events.length
    await checker.engine.ethNetwork.checkPendingTxs()
    assert.equal(getRow(checker.engine, null).confirmations, 'unconfirmed')
    assert.equal(checker.events.length, eventCount)
  })

  describe('a reverted transaction', function () {
    it('fails a native send and frees the wallet', async function () {
      const { engine, events } = await makeChecker(mined({ status: '0x0' }))
      engine.addTransaction(null, makePendingSend())
      await engine.ethNetwork.checkPendingTxs()

      const row = getRow(engine, null)
      assert.equal(row.confirmations, 'failed')
      assert.equal(row.blockHeight, MINED_HEIGHT)
      assert.equal(row.nativeAmount, '-210000000000')
      assert.deepEqual(engine.getUnconfirmedTxs(), [])
      const last = events[events.length - 1]
      assert.equal(last.transaction.confirmations, 'failed')
    })

    it('fails a relayed swap that has no otherParams', async function () {
      const { engine } = await makeChecker(
        mined({ status: '0x0' }, { from: OTHER_ADDRESS, nonce: '0x64' })
      )
      engine.addTransaction(
        USDC_TOKEN_ID,
        makePendingSend({ otherParams: undefined, tokenId: USDC_TOKEN_ID })
      )
      await engine.ethNetwork.checkPendingTxs()

      const row = getRow(engine, USDC_TOKEN_ID)
      assert.equal(row.confirmations, 'failed')
      assert.equal(row.nativeAmount, '0')
      assert.isUndefined(row.parentNetworkFee)
      assert.equal(engine.otherData.nextNonce, '0')
    })

    it('fails a row on a disabled token', async function () {
      const { engine } = await makeChecker(mined({ status: '0x0' }))
      assert.notInclude(engine.enabledTokenIds, USDT_TOKEN_ID)
      engine.addTransaction(
        USDT_TOKEN_ID,
        makePendingSend({ tokenId: USDT_TOKEN_ID })
      )
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, USDT_TOKEN_ID).confirmations, 'failed')
    })

    it('zeroes a receive and leaves its fee alone', async function () {
      const { engine } = await makeChecker(
        mined({ status: '0x0' }, { from: OTHER_ADDRESS })
      )
      engine.addTransaction(
        null,
        makePendingSend({ isSend: false, nativeAmount: '5', networkFee: '0' })
      )
      await engine.ethNetwork.checkPendingTxs()

      const row = getRow(engine, null)
      assert.equal(row.confirmations, 'failed')
      assert.equal(row.nativeAmount, '0')
      assert.equal(row.networkFee, '0')
    })

    it('waits for the body of a send', async function () {
      let body: unknown = null
      const { engine } = await makeChecker(method => ({
        result:
          method === 'eth_getTransactionReceipt'
            ? { ...receipt, status: '0x0' }
            : body
      }))
      engine.addTransaction(null, makePendingSend())
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'unconfirmed')
      assert.equal(getRow(engine, null).blockHeight, 0)

      body = transaction
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'failed')
    })
  })

  describe('a successful transaction', function () {
    it('takes the block height and keeps the amount', async function () {
      const { engine } = await makeChecker(mined({}))
      engine.walletLocalData.blockHeight = MINED_HEIGHT
      const sent = makePendingSend()
      engine.addTransaction(null, sent)
      await engine.ethNetwork.checkPendingTxs()

      const row = getRow(engine, null)
      assert.equal(row.blockHeight, MINED_HEIGHT)
      assert.equal(row.confirmations, 'confirmed')
      assert.equal(row.nativeAmount, sent.nativeAmount)
      assert.deepEqual(engine.getUnconfirmedTxs(), [])
    })

    it('raises the nonce past its own, as a number', async function () {
      const { engine } = await makeChecker(mined({}, { nonce: '0x9' }))
      engine.otherData.nextNonce = '9'
      engine.addTransaction(null, makePendingSend())
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(engine.otherData.nextNonce, '10')
    })

    it('never lowers the nonce', async function () {
      const { engine } = await makeChecker(mined({}, { nonce: '0x8' }))
      engine.otherData.nextNonce = '10'
      engine.addTransaction(null, makePendingSend())
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(engine.otherData.nextNonce, '10')
    })
  })

  it('waits for the body of a successful send', async function () {
    let body: unknown = null
    const { engine } = await makeChecker(method => ({
      result: method === 'eth_getTransactionReceipt' ? receipt : body
    }))
    engine.walletLocalData.blockHeight = MINED_HEIGHT
    engine.addTransaction(null, makePendingSend())
    await engine.ethNetwork.checkPendingTxs()
    assert.equal(getRow(engine, null).confirmations, 'unconfirmed')
    assert.equal(engine.getUnconfirmedTxs().length, 1)

    body = transaction
    await engine.ethNetwork.checkPendingTxs()
    assert.equal(getRow(engine, null).confirmations, 'confirmed')
    assert.equal(engine.otherData.nextNonce, '4')
  })

  it('keeps the nonce when a lagging server reports a used one', async function () {
    const { engine } = await makeChecker(mined({}, { nonce: '0x9' }))
    engine.addTransaction(null, makePendingSend())
    await engine.ethNetwork.checkPendingTxs()

    engine.ethNetwork.processEthereumNetworkUpdate({ newNonce: '9' })
    assert.equal(engine.otherData.nextNonce, '10')
    engine.ethNetwork.processEthereumNetworkUpdate({ newNonce: '11' })
    assert.equal(engine.otherData.nextNonce, '11')
  })

  it('takes a lower nonce from the chain after a resync', async function () {
    const { engine } = await makeChecker(mined({}, { nonce: '0x9' }))
    engine.addTransaction(null, makePendingSend())
    await engine.ethNetwork.checkPendingTxs()
    assert.equal(engine.otherData.nextNonce, '10')

    await engine.resyncBlockchain()
    await engine.killEngine()
    engine.ethNetwork.processEthereumNetworkUpdate({ newNonce: '9' })
    assert.equal(engine.otherData.nextNonce, '9')
  })

  it('takes a lower nonce from the chain after a reorg', async function () {
    const { engine } = await makeChecker(mined({}, { nonce: '0x9' }))
    engine.addTransaction(null, makePendingSend())
    await engine.ethNetwork.checkPendingTxs()

    await withClockAhead(HOUR, async () => {
      engine.ethNetwork.processEthereumNetworkUpdate({ newNonce: '9' })
    })
    assert.equal(engine.otherData.nextNonce, '9')
  })

  describe('an original that was replaced', function () {
    const REPLACEMENT = `0x${'22'.repeat(32)}`
    const SECOND_REPLACEMENT = `0x${'33'.repeat(32)}`

    /** The original is mined with `status`, and the replacements are lost */
    async function makeReplaced(status: string): Promise<Checker> {
      const lookup = mined({ status })
      const checker = await makeChecker((method, params, server) =>
        params[0] === TXID ? lookup(method, params, server) : { result: null }
      )
      const replaced = [undefined, TXID, REPLACEMENT]
      const txids = [TXID, REPLACEMENT, SECOND_REPLACEMENT]
      for (const [i, txid] of txids.entries()) {
        const tx = makePendingSend({
          date: secondsAgo(HOUR),
          tokenId: USDC_TOKEN_ID,
          txid
        })
        await checker.engine.saveTx({
          ...tx,
          otherParams: { ...tx.otherParams, replacedTxid: replaced[i] }
        })
      }
      return checker
    }

    it('fails if it was the one mined, and reverted', async function () {
      const { engine } = await makeReplaced('0x0')
      assert.equal(getRow(engine, USDC_TOKEN_ID).confirmations, 'dropped')
      await engine.ethNetwork.checkPendingTxs()

      const row = getRow(engine, USDC_TOKEN_ID)
      assert.equal(row.confirmations, 'failed')
      assert.equal(row.parentNetworkFee, '210000000000')
      assert.equal(engine.otherData.nextNonce, '4')

      for (let i = 0; i < 2; ++i) await engine.ethNetwork.checkPendingTxs()
      assert.deepEqual(engine.getUnconfirmedTxs(), [])
      assert.equal(getRow(engine, USDC_TOKEN_ID).confirmations, 'failed')
    })

    it('is left to history sync if it succeeded', async function () {
      const { engine } = await makeReplaced('0x1')
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, USDC_TOKEN_ID).confirmations, 'dropped')
      assert.equal(engine.otherData.nextNonce, '4')
    })

    it('is not looked up once nothing is pending', async function () {
      const { calls, engine } = await makeReplaced('0x1')
      for (let i = 0; i < 3; ++i) await engine.ethNetwork.checkPendingTxs()
      assert.deepEqual(engine.getUnconfirmedTxs(), [])
      calls.length = 0
      await engine.ethNetwork.checkPendingTxs()
      assert.deepEqual(calls, [])
    })
  })

  describe('a transaction last seen over a day ago', function () {
    it('fails if it reverted while the wallet was closed', async function () {
      const { engine } = await makeChecker(mined({ status: '0x0' }))
      const seen = secondsAgo(30 * HOUR)
      engine.addTransaction(null, makePendingSend({ date: seen }), seen)
      engine.updateBlockHeight(MINED_HEIGHT)
      assert.equal(getRow(engine, null).confirmations, 'unconfirmed')

      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'failed')
    })

    it('times out by itself if the servers do not answer for an hour', async function () {
      const { engine } = await makeChecker(() => ({
        error: { code: -32000, message: 'broken' }
      }))
      assert.notInclude(engine.enabledTokenIds, USDT_TOKEN_ID)
      const seen = secondsAgo(30 * HOUR)
      for (const tokenId of [null, USDT_TOKEN_ID]) {
        engine.addTransaction(
          tokenId,
          makePendingSend({ date: seen, tokenId }),
          seen
        )
      }
      for (let i = 0; i < 179; ++i) await engine.ethNetwork.checkPendingTxs()
      engine.updateBlockHeight(MINED_HEIGHT)
      assert.equal(engine.getUnconfirmedTxs().length, 2)

      // No new block height arrives after this
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'dropped')
      assert.equal(getRow(engine, USDT_TOKEN_ID).confirmations, 'dropped')
      assert.deepEqual(engine.getUnconfirmedTxs(), [])
    })

    it('times out by itself if its body never arrives', async function () {
      const { engine } = await makeChecker(method => ({
        result: method === 'eth_getTransactionReceipt' ? receipt : null
      }))
      const seen = secondsAgo(30 * HOUR)
      engine.addTransaction(null, makePendingSend({ date: seen }), seen)
      for (let i = 0; i < 179; ++i) await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'unconfirmed')

      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'dropped')
    })

    it('waits for the receipt of a mined transaction', async function () {
      const lookup = mined({})
      const { engine } = await makeChecker((method, params, server) =>
        method === 'eth_getTransactionReceipt'
          ? { result: null }
          : lookup(method, params, server)
      )
      const seen = secondsAgo(30 * HOUR)
      engine.addTransaction(null, makePendingSend({ date: seen }), seen)
      for (let i = 0; i < 5; ++i) await engine.ethNetwork.checkPendingTxs()
      engine.updateBlockHeight(MINED_HEIGHT)
      assert.equal(getRow(engine, null).confirmations, 'unconfirmed')
    })

    it('times out if a server no longer has it', async function () {
      // One server has lost the transaction and the other is broken
      const { engine } = await makeChecker((method, params, server) =>
        server.includes('one')
          ? { result: null }
          : { error: { code: -32000, message: 'broken' } }
      )
      const seen = secondsAgo(30 * HOUR)
      engine.addTransaction(null, makePendingSend({ date: seen }), seen)
      for (let i = 0; i < 2; ++i) await engine.ethNetwork.checkPendingTxs()
      engine.updateBlockHeight(MINED_HEIGHT)
      assert.equal(getRow(engine, null).confirmations, 'unconfirmed')

      await engine.ethNetwork.checkPendingTxs()
      engine.updateBlockHeight(MINED_HEIGHT + 1)
      assert.equal(getRow(engine, null).confirmations, 'dropped')
    })

    it('times out unasked if its txid is not a hash', async function () {
      const { engine } = await makeChecker(() => ({ result: null }))
      const seen = secondsAgo(30 * HOUR)
      engine.addTransaction(
        null,
        makePendingSend({ date: seen, txid: 'not-a-hash' }),
        seen
      )
      engine.updateBlockHeight(MINED_HEIGHT)
      assert.deepEqual(engine.getUnconfirmedTxs(), [])
    })

    it('times out unasked on a disabled token', async function () {
      const { engine, calls } = await makeChecker(() => ({ result: null }))
      assert.notInclude(engine.enabledTokenIds, USDT_TOKEN_ID)
      engine.addTransaction(
        USDT_TOKEN_ID,
        makePendingSend({ tokenId: USDT_TOKEN_ID, txid: 'not-a-hash' })
      )
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(engine.getUnconfirmedTxs().length, 1)

      await withClockAhead(30 * HOUR, async () => {
        await engine.ethNetwork.checkPendingTxs()
      })
      assert.deepEqual(engine.getUnconfirmedTxs(), [])
      assert.equal(calls.length, 0)
    })
  })

  describe('a transaction no server knows', function () {
    it('drops it at the third poll', async function () {
      const { engine } = await makeChecker(() => ({ result: null }))
      engine.addTransaction(null, makePendingSend({ date: secondsAgo(HOUR) }))
      await engine.ethNetwork.checkPendingTxs()
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'unconfirmed')

      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'dropped')
      assert.equal(getRow(engine, null).nativeAmount, '0')
      assert.deepEqual(engine.getUnconfirmedTxs(), [])
    })

    it('keeps a row younger than ten minutes', async function () {
      const { engine } = await makeChecker(() => ({ result: null }))
      engine.addTransaction(null, makePendingSend({ date: secondsAgo(60) }))
      for (let i = 0; i < 5; ++i) await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'unconfirmed')
    })

    it('starts over when a server has it again', async function () {
      let known = false
      const { engine } = await makeChecker(method => ({
        result:
          known && method === 'eth_getTransactionByHash' ? transaction : null
      }))
      engine.addTransaction(null, makePendingSend({ date: secondsAgo(HOUR) }))
      for (const isKnown of [false, false, true, false, false]) {
        known = isKnown
        await engine.ethNetwork.checkPendingTxs()
      }
      assert.equal(getRow(engine, null).confirmations, 'unconfirmed')
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'dropped')
    })

    it('starts over when the servers stop answering', async function () {
      let broken = false
      const { engine } = await makeChecker(() =>
        broken
          ? { error: { code: -32000, message: 'broken' } }
          : { result: null }
      )
      engine.addTransaction(null, makePendingSend({ date: secondsAgo(HOUR) }))
      for (const isBroken of [false, false, true, false, false]) {
        broken = isBroken
        await engine.ethNetwork.checkPendingTxs()
      }
      assert.equal(getRow(engine, null).confirmations, 'unconfirmed')
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'dropped')
    })

    it('is not counted while the servers fail', async function () {
      let broken = true
      const { engine } = await makeChecker(() =>
        broken
          ? { error: { code: -32000, message: 'broken' } }
          : { result: null }
      )
      engine.addTransaction(null, makePendingSend({ date: secondsAgo(HOUR) }))
      for (let i = 0; i < 5; ++i) await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'unconfirmed')

      broken = false
      for (let i = 0; i < 3; ++i) await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'dropped')
    })

    it('counts a txid once when two assets share it', async function () {
      const { engine, calls } = await makeChecker(() => ({ result: null }))
      const date = secondsAgo(HOUR)
      engine.addTransaction(null, makePendingSend({ date }))
      engine.addTransaction(
        USDC_TOKEN_ID,
        makePendingSend({ date, tokenId: USDC_TOKEN_ID })
      )
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(calls.length, 4)
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(engine.getUnconfirmedTxs().length, 2)
      await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'dropped')
      assert.equal(getRow(engine, USDC_TOKEN_ID).confirmations, 'dropped')
    })

    it('comes back when history lists it after all', async function () {
      const { engine } = await makeChecker(() => ({ result: null }))
      engine.addTransaction(null, makePendingSend({ date: secondsAgo(HOUR) }))
      for (let i = 0; i < 3; ++i) await engine.ethNetwork.checkPendingTxs()
      assert.equal(getRow(engine, null).confirmations, 'dropped')

      engine.walletLocalData.blockHeight = MINED_HEIGHT + 100
      engine.addTransaction(
        null,
        makePendingSend({ blockHeight: MINED_HEIGHT })
      )
      assert.equal(getRow(engine, null).confirmations, 'confirmed')
      assert.equal(getRow(engine, null).nativeAmount, '-10000210000000000')
    })
  })

  it('keeps a row alive while a server holds it', async function () {
    const { engine } = await makeChecker(method => ({
      result: method === 'eth_getTransactionByHash' ? transaction : null
    }))
    const sent = makePendingSend({ date: secondsAgo(30 * HOUR) })
    const lastSeenTime = secondsAgo(23 * HOUR)
    engine.addTransaction(null, sent, lastSeenTime)
    await engine.ethNetwork.checkPendingTxs()

    const row = getRow(engine, null)
    assert.isAbove(row.otherParams?.lastSeenTime, secondsAgo(60))
    assert.equal(row.otherParams?.nonceUsed, '3')
    engine.updateBlockHeight(MINED_HEIGHT)
    assert.equal(getRow(engine, null).confirmations, 'unconfirmed')
    assert.equal(engine.getUnconfirmedTxs().length, 1)
  })

  it('leaves a row alone that settled during the lookup', async function () {
    const checker = await makeChecker((method, params, server) => {
      const { engine } = checker
      engine.replaceTransaction(null, {
        ...makePendingSend(),
        blockHeight: MINED_HEIGHT - 1,
        confirmations: 'confirmed'
      })
      return mined({ status: '0x0' })(method, params, server)
    })
    checker.engine.addTransaction(null, makePendingSend())
    await checker.engine.ethNetwork.checkPendingTxs()
    const row = getRow(checker.engine, null)
    assert.equal(row.confirmations, 'confirmed')
    assert.equal(row.blockHeight, MINED_HEIGHT - 1)
  })

  it('runs from the needs loop', async function () {
    const lookup = mined({ status: '0x0' })
    const { engine } = await makeChecker((method, params, server) =>
      method.startsWith('eth_getTransactionBy') ||
      method === 'eth_getTransactionReceipt'
        ? lookup(method, params, server)
        : { result: '0x10' }
    )
    engine.addTransaction(null, makePendingSend())
    await engine.ethNetwork.needsLoop()
    for (let i = 0; i < 100 && engine.getUnconfirmedTxs().length > 0; ++i) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    assert.equal(getRow(engine, null).confirmations, 'failed')
  })
})

const transaction = {
  from: OUR_ADDRESS.toLowerCase(),
  to: OTHER_ADDRESS,
  nonce: '0x3',
  gas: '0x5208',
  gasPrice: '0x989680'
}
const receipt = {
  blockNumber: '0x1312d00',
  effectiveGasPrice: '0x989680',
  gasUsed: '0x5208',
  status: '0x1'
}

function mined(
  receiptChanges: Partial<typeof receipt>,
  transactionChanges: Partial<typeof transaction> = {}
): FakeRpc {
  return method => ({
    result:
      method === 'eth_getTransactionReceipt'
        ? { ...receipt, ...receiptChanges }
        : { ...transaction, ...transactionChanges }
  })
}

type Checker = Awaited<ReturnType<typeof makeOfflineEvmEngine>> & {
  calls: string[]
}

async function makeChecker(rpc: FakeRpc): Promise<Checker> {
  const calls: string[] = []
  const offline = await makeOfflineEvmEngine({
    rpc: (method, params, server) => {
      calls.push(method)
      return rpc(method, params, server)
    }
  })
  offline.engine.engineOn = true
  return { ...offline, calls }
}

function getRow(engine: EthereumEngine, tokenId: EdgeTokenId): EdgeTransaction {
  const row = engine.transactionList[tokenId ?? '']?.find(
    tx => tx.txid === TXID
  )
  if (row == null) throw new Error('Missing row')
  return row
}

function secondsAgo(seconds: number): number {
  return Math.round(Date.now() / 1000) - seconds
}

async function withClockAhead(
  seconds: number,
  callback: () => Promise<void>
): Promise<void> {
  const realNow = Date.now
  Date.now = () => realNow() + seconds * 1000
  try {
    await callback()
  } finally {
    Date.now = realNow
  }
}
