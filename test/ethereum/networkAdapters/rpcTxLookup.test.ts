import { assert } from 'chai'
import { describe, it } from 'mocha'

import type { TxLookup } from '../../../src/ethereum/networkAdapters/networkAdapterTypes'
import {
  FakeRpc,
  makeOfflineEvmEngine,
  OTHER_ADDRESS,
  OUR_ADDRESS
} from '../../fake/makeOfflineEvmEngine'

const TXID = `0x${'11'.repeat(32)}`
const ONE = 'https://one.example'
const TWO = 'https://two.example'

const transaction = {
  from: OUR_ADDRESS.toLowerCase(),
  to: OTHER_ADDRESS,
  nonce: '0x3',
  gas: '0x5208',
  gasPrice: '0x989680'
}
/** What a node returns for a mined transaction, receipt or no receipt */
const minedTransaction = { ...transaction, blockNumber: '0x1312d00' }
const receipt = {
  blockNumber: '0x1312d00',
  effectiveGasPrice: '0x989680',
  gasUsed: '0x5208',
  status: '0x0'
}

describe('RpcAdapter fetchTxLookup', function () {
  it('reports a mined transaction with its details', async function () {
    const { lookup } = await runLookup(method => ({
      result: method === 'eth_getTransactionReceipt' ? receipt : transaction
    }))
    if (lookup.status !== 'mined') throw new Error(`Got ${lookup.status}`)
    assert.equal(lookup.blockHeight, 20000000)
    assert.equal(lookup.succeeded, false)
    assert.equal(lookup.details?.nonce, '3')
    assert.equal(lookup.details?.gasUsed, '21000')
  })

  it('reports a mined transaction whose body is missing', async function () {
    const { lookup } = await runLookup(method => ({
      result: method === 'eth_getTransactionReceipt' ? receipt : null
    }))
    assert.deepEqual(lookup, {
      status: 'mined',
      blockHeight: 20000000,
      details: undefined,
      succeeded: false
    })
  })

  it('believes the one server that holds the transaction', async function () {
    // The servers are asked in random order, so cover both:
    for (const holder of [ONE, TWO]) {
      const { lookup } = await runLookup((method, params, server) => ({
        result:
          server === holder && method === 'eth_getTransactionByHash'
            ? transaction
            : null
      }))
      assert.deepEqual(lookup, { status: 'pending' })
    }
  })

  it('asks on when a server has pruned the receipt', async function () {
    for (const pruned of [ONE, TWO]) {
      const { lookup } = await runLookup((method, params, server) => {
        if (method === 'eth_getTransactionByHash') {
          return { result: minedTransaction }
        }
        return { result: server === pruned ? null : receipt }
      })
      if (lookup.status !== 'mined') throw new Error(`Got ${lookup.status}`)
      assert.equal(lookup.succeeded, false)
    }
  })

  it('never calls a mined transaction pending or unknown', async function () {
    const THREE = 'https://three.example'
    const { lookup } = await runLookup(
      (method, params, server) => ({
        result:
          server === THREE && method === 'eth_getTransactionByHash'
            ? minedTransaction
            : null
      }),
      [ONE, TWO, THREE]
    )
    assert.deepEqual(lookup, { status: 'unavailable', isMissing: false })
  })

  it('is unknown when every server answers null', async function () {
    const { lookup, calls } = await runLookup(() => ({ result: null }))
    assert.deepEqual(lookup, { status: 'unknown' })
    assert.equal(calls.length, 4)
  })

  it('needs a second server to call it unknown', async function () {
    const { lookup } = await runLookup((method, params, server) =>
      server === ONE
        ? { result: null }
        : { error: { code: -32000, message: 'broken' } }
    )
    assert.deepEqual(lookup, { status: 'unavailable', isMissing: true })
  })

  it('does not count a duplicated server twice', async function () {
    const { lookup, calls } = await runLookup(
      (method, params, server) =>
        server === ONE
          ? { result: null }
          : { error: { code: -32000, message: 'broken' } },
      [ONE, ONE, TWO]
    )
    assert.deepEqual(lookup, { status: 'unavailable', isMissing: true })
    assert.equal(calls.filter(server => server === ONE).length, 2)
  })

  it('accepts the only server of a chain', async function () {
    const { lookup } = await runLookup(() => ({ result: null }), [ONE])
    assert.deepEqual(lookup, { status: 'unknown' })
  })

  it('does not take an unreadable reply for null', async function () {
    for (const result of [undefined, 'soon', { status: '0x1' }]) {
      const { lookup } = await runLookup(method => ({
        result: method === 'eth_getTransactionReceipt' ? result : null
      }))
      assert.deepEqual(lookup, { status: 'unavailable', isMissing: false })
    }
  })

  it('asks each rate-limited server once', async function () {
    const { engine } = await makeOfflineEvmEngine()
    let calls = 0
    engine.engineFetch = async () => {
      calls++
      return new Response('slow down', { status: 429 })
    }
    const [adapter] = engine.ethNetwork.qualifyNetworkAdapters('fetchTxLookup')
    assert.deepEqual(await adapter.fetchTxLookup(TXID), {
      status: 'unavailable',
      isMissing: false
    })
    assert.equal(calls, 2)
  })
})

async function runLookup(
  rpc: FakeRpc,
  servers: string[] = [ONE, TWO]
): Promise<{ calls: string[]; lookup: TxLookup }> {
  const calls: string[] = []
  const { engine } = await makeOfflineEvmEngine({
    rpc: (method, params, server) => {
      calls.push(server)
      return rpc(method, params, server)
    },
    servers
  })
  const [adapter] = engine.ethNetwork.qualifyNetworkAdapters('fetchTxLookup')
  return { calls, lookup: await adapter.fetchTxLookup(TXID) }
}
