/**
 * Live contract test: Etherscan V2 (`https://api.etherscan.io`) on Robinhood
 * Chain (4663), which its chain list marks "Paid Plan required".
 *
 * Env: `ETHERSCAN_API_KEY`, a key on a paid plan. Without it the paid-key
 * case skips with a printed reason.
 *
 * Pins the odd-input catalog entry "Etherscan-family explorer: unpaid key on
 * an unsupported chain": the HTTP 200 NOTOK reply must reach the caller as a
 * failure, never as an empty or successful answer.
 *
 * Run: npm run nettest -- --grep "Etherscan Robinhood"
 */
// Load the engine first: EvmScanAdapter's base class sits in an import cycle
// that resolves only when EthereumEngine is the entry point.
import '../../../src/ethereum/EthereumEngine'

import { assert } from 'chai'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { EvmScanAdapter } from '../../../src/ethereum/networkAdapters/EvmScanAdapter'

const ETHERSCAN = 'https://api.etherscan.io'

/** Robinhood Chain's WETH, which pays out native value on every withdrawal */
const WETH = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73'

/** An address with no history, for calls that only need a reply */
const EMPTY_ADDRESS = '0x3e339531147F9bBf5438a0357E59Da4CaaEaD2Ef'

describe('Etherscan Robinhood', function () {
  this.timeout(60000)

  it('refuses a keyless block height request as a failure', async function () {
    const adapter = makeAdapter('', EMPTY_ADDRESS)
    if (adapter.fetchBlockheight == null) throw new Error('No method')

    const error = await rejectionOf(adapter.fetchBlockheight())
    assert.include(error.message, 'Free API access is not supported')
  })

  it('refuses keyless internal transactions as a failure', async function () {
    const adapter = makeAdapter('', EMPTY_ADDRESS)
    if (adapter.fetchInternalTxs == null) throw new Error('No method')

    const error = await rejectionOf(
      adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
    )
    assert.include(error.message, 'Free API access is not supported')
  })

  it('reads block height and internal transactions with a paid key', async function () {
    const apiKey = process.env.ETHERSCAN_API_KEY
    if (apiKey == null || apiKey === '') {
      console.log('    Skipped: ETHERSCAN_API_KEY is not set')
      this.skip()
    }
    const adapter = makeAdapter(apiKey, WETH)
    if (adapter.fetchBlockheight == null) throw new Error('No method')
    if (adapter.fetchInternalTxs == null) throw new Error('No method')

    const { blockHeight } = await adapter.fetchBlockheight()
    assert.isAbove(blockHeight ?? 0, 0)

    // WETH sees hundreds of internal rows per 200 blocks; a short window keeps
    // the query to one page.
    const update = await adapter.fetchInternalTxs({
      startBlock: (blockHeight ?? 0) - 100,
      startDate: 0,
      tokenId: null
    })
    const tuple = update.tokenTxs?.get(null)
    assert.isTrue(tuple?.includesInternal)
    assert.isAtLeast(tuple?.edgeTransactions.length ?? 0, 1)
  })
})

/** A fresh adapter per case, so a remembered refusal cannot answer for it */
function makeAdapter(etherscanApiKey: string, address: string): EvmScanAdapter {
  const engine = {
    allTokensMap: {},
    currencyInfo: {
      currencyCode: 'ETH',
      denominations: [{ multiplier: '1000000000000000000', name: 'ETH' }]
    },
    engineFetch: fetch,
    error: () => undefined,
    initOptions: { etherscanApiKey },
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { chainParams: { chainId: 4663 } },
    walletLocalData: { publicKey: address },
    warn: () => undefined
  } as unknown as EthereumEngine
  return new EvmScanAdapter(engine, {
    type: 'evmscan',
    internalTxsSource: true,
    servers: [ETHERSCAN]
  })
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
