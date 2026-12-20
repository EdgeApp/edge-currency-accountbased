/**
 * Live contract tests for how an Ethereum node answers eth_estimateGas for a
 * contract call that reverts, and for one that works. The servers are the
 * keyless ones from `ethereumInfo.ts`. Every call is a read: nothing is
 * signed or broadcast.
 *
 * Pins this odd-input catalog entry:
 * - EVM JSON-RPC eth_estimateGas: a swap route that reverts has no estimate
 */
import { assert } from 'chai'
import { EdgeSpendInfo } from 'edge-core-js'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { makeGasEstimateEngine, TEST_WALLET } from './gasEstimateEngine'

const SERVERS = [
  'https://ethereum-rpc.publicnode.com',
  'https://eth.api.pocket.network',
  'https://eth.blockrazor.xyz',
  'https://cloudflare-eth.com'
]

const WETH = '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2'

/** `deposit()` accepts ETH */
const DEPOSIT = '0xd0e30db0'

/** `withdraw(1)` reverts whenever ETH comes with it */
const WITHDRAW = `0x2e1a7d4d${'1'.padStart(64, '0')}`

function wethCall(data: string): EdgeSpendInfo {
  return {
    tokenId: null,
    memos: [{ type: 'hex', value: data.replace('0x', '') }],
    spendTargets: [{ nativeAmount: '1', publicAddress: WETH }]
  }
}

async function estimateGas(server: string, data: string): Promise<any> {
  const response = await fetch(server, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      id: 1,
      jsonrpc: '2.0',
      method: 'eth_estimateGas',
      params: [
        { data, from: TEST_WALLET, gas: '0xffffff', to: WETH, value: '0x1' },
        'latest'
      ]
    })
  })
  return await response.json()
}

describe('eth_estimateGas for a contract call', function () {
  this.timeout(60000)

  it('replies to a reverting call with an error', async function () {
    const replies = await Promise.all(
      SERVERS.map(
        async server =>
          await estimateGas(server, WITHDRAW).catch(() => undefined)
      )
    )
    const reverts = replies.filter(reply =>
      /revert/i.test(String(reply?.error?.message))
    )
    assert.isAbove(reverts.length, 0, JSON.stringify(replies))
    for (const reply of replies) assert.isUndefined(reply?.result)
  })

  it('refuses the reverting call', async function () {
    const engine = await makeGasEstimateEngine(SERVERS)
    const outcome = await engine.makeSpend(wethCall(WITHDRAW)).then(
      tx => `quoted with a gas limit of ${String(tx.otherParams?.gas)}`,
      (error: unknown) => (error instanceof Error ? error.message : 'unknown')
    )
    assert.strictEqual(
      outcome,
      'Unable to estimate gas limit. Please try again later'
    )
  })

  it('estimates the working call above a plain transfer', async function () {
    const engine = await makeGasEstimateEngine(SERVERS)
    const tx = await engine.makeSpend(wethCall(DEPOSIT))
    assert.isAbove(Number(tx.otherParams?.gas), 42000)
  })
})
