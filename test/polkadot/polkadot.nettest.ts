/**
 * Live contract tests for the services the Polkadot plugin reads:
 * Subscan's transfers endpoint, and the RPC nodes in `polkadotInfo.ts`.
 *
 * Env vars:
 * - SUBSCAN_API_KEY: runs the Subscan cases, which are skipped without it.
 *
 * Catalog entries pinned: "Subscan transfers: pages over 25 rows".
 */
import { ApiPromise, WsProvider } from '@polkadot/api'
import { assert } from 'chai'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { snooze } from '../../src/common/utils'
import { polkadotNetworkInfo } from '../../src/polkadot/info/polkadotInfo'
import {
  asSubscanResponse,
  asTransactions
} from '../../src/polkadot/polkadotTypes'

const { rpcNodes, subscanBaseUrls, subscanQueryLimit } = polkadotNetworkInfo

// The last one is the current chain:
const TRANSFERS_URL = `${
  subscanBaseUrls[subscanBaseUrls.length - 1]
}/v2/scan/transfers`

/** Has far more than one page of transfers on Asset Hub. */
const BUSY_ADDRESS = '15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5'

const apiKey = process.env.SUBSCAN_API_KEY ?? ''

interface SubscanReply {
  status: number
  body: unknown
}

/** Asks for a page, waiting out the shared key's rate limit. */
async function fetchTransfers(params: {
  row: number
  page: number
}): Promise<SubscanReply> {
  for (let i = 0; i < 10; ++i) {
    const response = await fetch(TRANSFERS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
      body: JSON.stringify({ ...params, address: BUSY_ADDRESS, order: 'asc' })
    })
    if (response.status === 429) {
      await snooze(2000)
      continue
    }
    // An error page may not be JSON, so keep it as text:
    const text = await response.text()
    return {
      status: response.status,
      body: response.ok ? JSON.parse(text) : text
    }
  }
  throw new Error('Subscan kept throttling the key, so nothing was checked')
}

describe('Subscan transfers', function () {
  this.timeout(120000)

  before(function () {
    if (apiKey === '') {
      console.log('Skipping Subscan cases: SUBSCAN_API_KEY is not set')
      this.skip()
    }
  })

  it('returns full pages oldest first', async function () {
    const blocks: number[] = []
    for (const page of [0, 1]) {
      const { status, body } = await fetchTransfers({
        row: subscanQueryLimit,
        page
      })
      assert.equal(status, 200)
      const { count, transfers } = asTransactions(asSubscanResponse(body).data)
      assert.isAbove(count, 2 * subscanQueryLimit)
      assert.equal(transfers.length, subscanQueryLimit)
      for (const tx of transfers) {
        if (tx != null) blocks.push(tx.block_num)
      }
    }
    assert.deepEqual(
      blocks,
      [...blocks].sort((a, b) => a - b)
    )
  })

  it('answers a 100-row page as the plan allows', async function () {
    const { status, body } = await fetchTransfers({ row: 100, page: 0 })
    console.log(`A 100-row page returned HTTP ${status}`)
    if (status === 200) {
      const { transfers } = asTransactions(asSubscanResponse(body).data)
      assert.equal(transfers.length, 100)
    } else {
      assert.equal(status, 403)
      assert.include(JSON.stringify(body), 'row_limit_exceeded')
    }
  })
})

describe('Polkadot RPC nodes', function () {
  this.timeout(120000)

  for (const node of rpcNodes) {
    it(`loads Asset Hub from ${node}`, async function () {
      const api = new ApiPromise({
        initWasm: false,
        provider: new WsProvider(node)
      })
      try {
        // Keeps trying after a failed connection, as the plugin does:
        await api.isReady
        const chain = await api.rpc.system.chain()
        assert.equal(chain.toString(), 'Polkadot Asset Hub')
        assert.match(
          api.consts.balances.existentialDeposit.toString(),
          /^[1-9]\d*$/
        )
      } finally {
        await api.disconnect()
      }
    })
  }
})
