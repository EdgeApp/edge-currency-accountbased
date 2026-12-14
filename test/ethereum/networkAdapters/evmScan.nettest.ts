/**
 * Live contract tests for Etherscan V2 on Robinhood Chain (chain id 4663).
 *
 * Service: https://api.etherscan.io/v2/api?chainid=4663
 * Env: ETHERSCAN_API_KEY, a key on a paid Etherscan plan. Without it the
 * paid-key cases skip with a printed reason.
 * Catalog: no Etherscan entry; pins the generic categories "unpaid API keys,
 * including HTTP 200 with an error body" (with a keyless request, which this
 * chain answers the same way as a free-tier key) and "empty accounts".
 */
// Loaded first: EvmScanAdapter reaches EthereumNetwork, which loads
// BlockscoutAdapter, a subclass of EvmScanAdapter, so entering the cycle at
// the adapter leaves the base class undefined. The unit suite avoids this only
// because an earlier file loads EthereumNetwork.
import '../../../src/ethereum/EthereumNetwork'

import { assert } from 'chai'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { currencyInfo } from '../../../src/ethereum/info/robinhoodInfo'
import {
  EvmScanAdapter,
  EvmScanAdapterConfig
} from '../../../src/ethereum/networkAdapters/EvmScanAdapter'
import { RateLimitError } from '../../../src/ethereum/networkAdapters/networkAdapterTypes'

type EngineFetch = EthereumEngine['engineFetch']

const WETH = '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73'
const EMPTY_ACCOUNT = '0x8b3f4e5a0c2d1e9f7a6b5c4d3e2f1a0b9c8d7e6f'

interface Harness {
  adapter: EvmScanAdapter
  urls: string[]
}

function makeAdapter(
  publicKey: string,
  etherscanApiKey: string,
  config: Partial<EvmScanAdapterConfig> = {}
): Harness {
  const urls: string[] = []
  const engineFetch: EngineFetch = async (url, opts) => {
    urls.push(url)
    return (await fetch(url, opts as any)) as unknown as Awaited<
      ReturnType<EngineFetch>
    >
  }
  const engine = {
    allTokensMap: {},
    currencyInfo,
    engineFetch,
    error: () => undefined,
    initOptions: { etherscanApiKey },
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { chainParams: { chainId: 4663 } },
    walletId: 'nettest',
    walletLocalData: { publicKey: publicKey.toLowerCase() },
    warn: () => undefined
  } as unknown as EthereumEngine
  const adapter = new EvmScanAdapter(engine, {
    type: 'evmscan',
    servers: ['https://api.etherscan.io'],
    ...config
  })
  return { adapter, urls }
}

const paidKey = process.env.ETHERSCAN_API_KEY ?? ''

function requirePaidKey(context: Mocha.Context): void {
  if (paidKey !== '') return
  console.log('    skipped: ETHERSCAN_API_KEY is not set')
  context.skip()
}

async function liveHeight(): Promise<number> {
  const { adapter } = makeAdapter(EMPTY_ACCOUNT, paidKey)
  if (adapter.fetchBlockheight == null) throw new Error('No fetchBlockheight')
  const update = await adapter.fetchBlockheight()
  if (update.blockHeight == null) throw new Error('No block height')
  return update.blockHeight
}

describe('Etherscan V2 on Robinhood Chain (4663)', function () {
  this.timeout(60000)

  it('keyless: fetchBlockheight rejects without retrying', async function () {
    const { adapter, urls } = makeAdapter(EMPTY_ACCOUNT, '')
    if (adapter.fetchBlockheight == null) throw new Error('No fetchBlockheight')

    const error = await rejectionOf(adapter.fetchBlockheight())
    console.log(`    live reply: ${error.message}`)
    assert.include(error.message, '0 NOTOK')
    assert.notInclude(error.message, 'Missing etherscanApiKey')
    assert.isFalse(error instanceof RateLimitError)
    assert.lengthOf(urls, 1)
    assert.include(urls[0], 'chainid=4663')
  })

  it('paid key: block height', async function () {
    requirePaidKey(this)
    const height = await liveHeight()
    assert.isAbove(height, 0)
  })

  it('paid key: internal transactions of the WETH contract', async function () {
    requirePaidKey(this)
    const height = await liveHeight()
    const { adapter } = makeAdapter(WETH, paidKey, { internalTxsSource: true })
    if (adapter.fetchInternalTxs == null) throw new Error('No fetchInternalTxs')

    const update = await adapter.fetchInternalTxs({
      startBlock: Math.max(0, height - 20000),
      startDate: 0,
      tokenId: null
    })
    const tuple = update.tokenTxs?.get(null)
    assert.isTrue(tuple?.includesInternal)
    for (const tx of tuple?.edgeTransactions ?? []) {
      assert.match(tx.txid, /^0x[0-9a-f]{64}$/i)
    }
    console.log(
      `    rows in the last 20000 blocks: ${
        tuple?.edgeTransactions.length ?? 0
      }`
    )
  })

  it('paid key: empty account', async function () {
    requirePaidKey(this)
    const { adapter } = makeAdapter(EMPTY_ACCOUNT, paidKey, {
      internalTxsSource: true
    })
    if (adapter.fetchInternalTxs == null) throw new Error('No fetchInternalTxs')

    const update = await adapter.fetchInternalTxs({
      startBlock: 0,
      startDate: 0,
      tokenId: null
    })
    const tuple = update.tokenTxs?.get(null)
    assert.isTrue(tuple?.includesInternal)
    assert.lengthOf(tuple?.edgeTransactions ?? [], 0)
  })
})

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error: unknown) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected a rejection')
}
