/**
 * Etherscan V2 (`api.etherscan.io`, chainid 4663) as Robinhood Chain's
 * `evmscan` adapter.
 *
 * Env: `ETHERSCAN_API_KEY`, a key on a plan that covers chain 4663. Without
 * it the keyed case skips; the keyless case always runs.
 *
 * Pins the odd-input catalog entry "Etherscan-family explorer: unpaid key on
 * an unsupported chain": the reply is HTTP 200 with `status: "0"`, so the
 * adapter has to report it as a failure the engine can move past, and not as
 * a rate limit it retries.
 */
// Loaded first: `EvmScanAdapter` and `EthereumNetwork` import each other, and
// the cycle only resolves when `EthereumNetwork` starts it.
import '../../../src/ethereum/EthereumNetwork'

import { assert } from 'chai'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { currencyInfo } from '../../../src/ethereum/info/robinhoodInfo'
import { EvmScanAdapter } from '../../../src/ethereum/networkAdapters/EvmScanAdapter'
import { RateLimitError } from '../../../src/ethereum/networkAdapters/networkAdapterTypes'

// Wrapped Ether on Robinhood Chain: every unwrap sends ETH out of the
// contract as an internal transaction.
const WETH = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73'

// About 20 seconds of blocks at Robinhood Chain's ~96ms block time. WETH sees
// close to one internal transaction per block (1722 in 2000 blocks, measured
// 2026-12-04), and the adapter pages 50 rows at a time, so a wider window
// spends the test timeout paging:
const WINDOW_BLOCKS = 200

function makeAdapter(etherscanApiKey: string): {
  adapter: EvmScanAdapter
  errors: string[]
} {
  const errors: string[] = []
  const engine = {
    allTokensMap: {},
    currencyInfo,
    engineFetch: fetch,
    error(message: string) {
      errors.push(message)
    },
    initOptions: { etherscanApiKey },
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { chainParams: { chainId: 4663 } },
    walletId: 'nettest',
    walletLocalData: { publicKey: WETH },
    warn: () => undefined
  } as unknown as EthereumEngine
  const adapter = new EvmScanAdapter(engine, {
    type: 'evmscan',
    internalTxsSource: true,
    servers: ['https://api.etherscan.io']
  })
  return { adapter, errors }
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error: unknown) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected the request to reject')
}

describe('Etherscan on Robinhood Chain', function () {
  this.timeout(60000)

  it('reports a keyless NOTOK reply as a plain failure', async function () {
    const { adapter, errors } = makeAdapter('')

    const blockError = await rejectionOf(
      adapter.fetchBlockheight?.() ?? Promise.resolve()
    )
    assert.match(blockError.message, /NOTOK/)
    assert.notInstanceOf(blockError, RateLimitError)

    const internalError = await rejectionOf(
      adapter.fetchInternalTxs?.({
        startBlock: 0,
        startDate: 0,
        tokenId: null
      }) ?? Promise.resolve()
    )
    assert.match(internalError.message, /NOTOK/)
    assert.notInstanceOf(internalError, RateLimitError)
    assert.lengthOf(errors, 2)
  })

  it('serves internal transactions with a paid key', async function () {
    const key = process.env.ETHERSCAN_API_KEY
    if (key == null || key === '') {
      console.log('    skipped: ETHERSCAN_API_KEY is not set')
      this.skip()
    }
    const { adapter } = makeAdapter(key)

    const head = await adapter.fetchBlockheight?.()
    const headHeight = head?.blockHeight ?? 0
    assert.isAbove(headHeight, 0)

    const startBlock = headHeight - WINDOW_BLOCKS
    const update = await adapter.fetchInternalTxs?.({
      startBlock,
      startDate: 0,
      tokenId: null
    })
    const tuple = update?.tokenTxs?.get(null)
    if (tuple == null) throw new Error('No native tuple')
    assert.isTrue(tuple.includesInternal)
    assert.isAbove(tuple.edgeTransactions.length, 0)
    for (const tx of tuple.edgeTransactions) {
      assert.isAtLeast(tx.blockHeight, startBlock)
      assert.match(tx.txid, /^0x[0-9a-f]{64}$/i)
    }
  })
})
