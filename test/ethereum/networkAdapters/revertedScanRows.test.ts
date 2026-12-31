import { Address, NetworkPrefix } from '@zondax/izari-filecoin'
import { assert } from 'chai'
import type { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { FilfoxAdapter } from '../../../src/ethereum/networkAdapters/FilfoxAdapter'
import { PulsechainScanAdapter } from '../../../src/ethereum/networkAdapters/PulsechainScanAdapter'
import {
  makeOfflineEvmEngine,
  OTHER_ADDRESS,
  OUR_ADDRESS
} from '../../fake/makeOfflineEvmEngine'

const PARAMS = { startBlock: 0, startDate: 0, tokenId: null }
const TXID = `0x${'11'.repeat(32)}`

describe('PulsechainScanAdapter reverted transactions', function () {
  // The fields the live service returns for a transaction:
  const scanTx = {
    block: 28442388,
    from: { hash: OUR_ADDRESS },
    gas_limit: '21000',
    gas_price: '10',
    gas_used: '21000',
    hash: TXID,
    nonce: 3,
    status: 'error',
    timestamp: '2026-12-30T00:00:00.000000Z',
    to: { hash: OTHER_ADDRESS },
    value: '5000000'
  }

  async function scan(changes: {
    [key in keyof typeof scanTx]?: unknown
  }): Promise<EdgeTransaction> {
    const { engine } = await makeOfflineEvmEngine()
    engine.engineFetch = async () =>
      new Response(JSON.stringify({ items: [{ ...scanTx, ...changes }] }))
    const adapter = new PulsechainScanAdapter(engine, {
      type: 'pulsechain-scan',
      servers: ['https://scan.example']
    })
    const update = await adapter.fetchTxs(PARAMS)
    const [tx] = update.tokenTxs?.get(null)?.edgeTransactions ?? []
    return tx
  }

  it('charges the sender only the fee', async function () {
    const tx = await scan({})
    assert.equal(tx.confirmations, 'failed')
    assert.equal(tx.nativeAmount, '-210000')
    assert.equal(tx.networkFee, '210000')
  })

  it('credits the recipient nothing', async function () {
    const tx = await scan({
      from: { hash: OTHER_ADDRESS },
      to: { hash: OUR_ADDRESS }
    })
    assert.equal(tx.confirmations, 'failed')
    assert.equal(tx.nativeAmount, '0')
  })

  it('counts the value of any other status', async function () {
    for (const status of ['ok', null, undefined]) {
      const tx = await scan({ status })
      assert.isUndefined(tx.confirmations)
      assert.equal(tx.nativeAmount, '-5210000')
    }
  })
})

describe('FilfoxAdapter reverted messages', function () {
  const [from, to] = [OUR_ADDRESS, OTHER_ADDRESS].map(address =>
    Address.fromEthAddress(NetworkPrefix.Mainnet, address).toString()
  )
  const MINER_FEE = '500000002000'

  async function scan(exitCode: number): Promise<EdgeTransaction> {
    const { engine } = await makeOfflineEvmEngine({ enabledTokenIds: [] })
    engine.engineOn = true
    const transfer = { from, height: 100, message: 'cid', timestamp: 1, to }
    engine.engineFetch = async uri => {
      const reply = String(uri).includes('/transfers')
        ? {
            totalCount: 1,
            transfers: [{ ...transfer, type: 'miner-fee', value: MINER_FEE }]
          }
        : {
            baseFee: '1',
            cid: 'cid',
            ethTransactionHash: TXID,
            fee: {
              baseFeeBurn: '1',
              minerPenalty: '0',
              minerTip: '1',
              overEstimationBurn: '0',
              refund: '0'
            },
            from,
            gasFeeCap: '1',
            gasLimit: 21000,
            gasPremium: '1',
            height: 100,
            receipt: { exitCode, gasUsed: 21000, return: '0x' },
            timestamp: 1,
            to,
            transfers: [
              {
                from,
                fromId: 'f01',
                to: 'f02',
                toId: 'f02',
                type: 'miner-fee',
                value: MINER_FEE
              }
            ],
            value: '5000000'
          }
      return new Response(JSON.stringify(reply))
    }
    const adapter = new FilfoxAdapter(engine, {
      type: 'filfox',
      servers: ['https://filfox.example']
    })
    await adapter.fetchTxs(PARAMS)
    const [tx] = engine.transactionList['']
    return tx
  }

  it('charges the sender only the fee', async function () {
    const tx = await scan(33)
    assert.equal(tx.confirmations, 'failed')
    assert.equal(tx.nativeAmount, `-${MINER_FEE}`)
  })

  it('counts the value of a message that succeeded', async function () {
    const tx = await scan(0)
    assert.notEqual(tx.confirmations, 'failed')
    assert.equal(tx.nativeAmount, '-500005002000')
  })
})
