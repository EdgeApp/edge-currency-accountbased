/**
 * Live contract test: Etherscan V2 for Robinhood Chain (chain 4663).
 *
 * Service: https://api.etherscan.io/v2/api?chainid=4663, through the
 * production `EvmScanAdapter` built from `robinhoodInfo`'s `evmscan` entry,
 * compared against Blockscout's keyless instance for the same chain.
 *
 * Env:
 * - ETHERSCAN_API_KEY: an Etherscan key on a plan that covers chain 4663
 *   (Etherscan's chain list marks it "Paid Plan required"). Without one, or
 *   with a free-tier key, the keyed cases skip with a printed reason.
 *
 * Catalog entries pinned: "Etherscan V2: chain outside the free plan".
 * Generic categories: a missing or unpaid key answered with HTTP 200 and an
 * error body; an empty account; a value-less internal call.
 *
 * Run: npm run nettest -- --grep 'Etherscan Robinhood'
 */
import { assert } from 'chai'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import type {
  EdgeTransactionsBlockHeightTuple,
  EthereumNetworkUpdate
} from '../../../src/ethereum/EthereumNetwork'
import { networkInfo } from '../../../src/ethereum/info/robinhoodInfo'
import { BlockscoutAdapter } from '../../../src/ethereum/networkAdapters/BlockscoutAdapter'
import {
  EvmScanAdapter,
  EvmScanAdapterConfig,
  isEvmScanRateLimitResponse
} from '../../../src/ethereum/networkAdapters/EvmScanAdapter'
import { RateLimitError } from '../../../src/ethereum/networkAdapters/networkAdapterTypes'

const PLAN_REFUSAL = /Free API access is not supported for this chain/

// An address with internal-transaction history on chain 4663:
const ACTIVE_ADDRESS = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
// Never used on any chain:
const EMPTY_ADDRESS = '0x00000000000000000000000000000000DeaDBeef'

const BLOCKSCOUT_INSTANCE = 'https://robinhoodchain.blockscout.com'

const etherscanConfig = networkInfo.networkAdapterConfigs.find(
  (config): config is EvmScanAdapterConfig => config.type === 'evmscan'
)

/** Exposes the raw reply, so the refusal case asserts the body itself */
class RawEvmScanAdapter extends EvmScanAdapter {
  async rawGet(cmd: string): Promise<unknown> {
    return await this.fetchGetEtherscan(this.config.servers[0], cmd)
  }
}

describe('Etherscan Robinhood', function () {
  this.timeout(60000)

  it('refuses a keyless request and hands the call on', async function () {
    if (etherscanConfig == null) throw new Error('No evmscan config')
    const engine = makeEngine(ACTIVE_ADDRESS, '')
    const raw = new RawEvmScanAdapter(engine, etherscanConfig)

    const reply = await raw.rawGet('?module=proxy&action=eth_blockNumber')
    assert.propertyVal(reply, 'status', '0')
    assert.match(String((reply as { result: unknown }).result), PLAN_REFUSAL)
    assert.isFalse(
      isEvmScanRateLimitResponse(
        reply as Parameters<typeof isEvmScanRateLimitResponse>[0]
      ),
      'a plan refusal must fail the call, not hold it for a retry'
    )

    // Without a key the adapter stays out of the internal-transaction
    // waterfall, and its history calls fail so the next adapter answers:
    const adapter = new EvmScanAdapter(engine, etherscanConfig)
    assert.isNull(adapter.fetchInternalTxs)
    const error = await rejectionOf(requireMethod(adapter.fetchBlockheight)())
    assert.notInstanceOf(error, RateLimitError)
  })

  describe('with a paid key', function () {
    let apiKey = ''

    before(async function () {
      apiKey = process.env.ETHERSCAN_API_KEY ?? ''
      if (apiKey === '') {
        console.log('    skipped: ETHERSCAN_API_KEY is not set')
        this.skip()
      }
      if (etherscanConfig == null) throw new Error('No evmscan config')
      const raw = new RawEvmScanAdapter(
        makeEngine(ACTIVE_ADDRESS, apiKey),
        etherscanConfig
      )
      const reply = await raw.rawGet('?module=proxy&action=eth_blockNumber')
      const result = String((reply as { result: unknown }).result)
      if (result.includes('Free API access is not supported for this chain')) {
        console.log('    skipped: ETHERSCAN_API_KEY is not on a paid plan')
        this.skip()
      }
    })

    it('reads the block height', async function () {
      const adapter = makeEtherscan(ACTIVE_ADDRESS, apiKey)
      const update = await requireMethod(adapter.fetchBlockheight)()
      assert.isAbove(update.blockHeight ?? 0, 0)
    })

    it('reads internal transactions marked complete', async function () {
      const adapter = makeEtherscan(ACTIVE_ADDRESS, apiKey)
      const tuple = nativeTuple(
        await requireMethod(adapter.fetchInternalTxs)({
          startBlock: 0,
          startDate: 0,
          tokenId: null
        })
      )
      assert.isTrue(tuple.includesInternal)
      assert.isAbove(tuple.edgeTransactions.length, 0)
      for (const tx of tuple.edgeTransactions) {
        assert.match(tx.txid, /^0x[0-9a-f]{64}$/i)
        assert.isAbove(tx.blockHeight, 0)
        // A value-less internal call is a real row (Blockscout lists it too):
        assert.match(tx.nativeAmount, /^-?\d+$/)
      }
    })

    it('answers an empty account with zero rows', async function () {
      const adapter = makeEtherscan(EMPTY_ADDRESS, apiKey)
      const tuple = nativeTuple(
        await requireMethod(adapter.fetchInternalTxs)({
          startBlock: 0,
          startDate: 0,
          tokenId: null
        })
      )
      assert.isTrue(tuple.includesInternal)
      assert.lengthOf(tuple.edgeTransactions, 0)
    })

    it('agrees with Blockscout on internal transactions', async function () {
      const etherscan = makeEtherscan(ACTIVE_ADDRESS, apiKey)
      const blockscout = new BlockscoutAdapter(
        // The Etherscan key stays with Etherscan:
        makeEngine(ACTIVE_ADDRESS, ''),
        { type: 'blockscout', servers: [BLOCKSCOUT_INSTANCE] }
      )

      let fromBlockscout: Map<string, number>
      try {
        fromBlockscout = rowsByTxid(
          nativeTuple(
            await requireMethod(blockscout.fetchInternalTxs)({
              startBlock: 0,
              startDate: 0,
              tokenId: null
            })
          )
        )
      } catch (error: unknown) {
        console.log(`    skipped: Blockscout did not answer: ${String(error)}`)
        this.skip()
      }
      const fromEtherscan = rowsByTxid(
        nativeTuple(
          await requireMethod(etherscan.fetchInternalTxs)({
            startBlock: 0,
            startDate: 0,
            tokenId: null
          })
        )
      )

      // Each indexer may trail the chain head by a few blocks:
      const cutoff = Math.min(
        Math.max(0, ...fromEtherscan.values()),
        Math.max(0, ...fromBlockscout.values())
      )
      const settled = (rows: Map<string, number>): string[] =>
        [...rows].filter(([, height]) => height <= cutoff).map(([id]) => id)
      assert.sameMembers(settled(fromEtherscan), settled(fromBlockscout))
    })
  })
})

function makeEtherscan(address: string, apiKey: string): EvmScanAdapter {
  if (etherscanConfig == null) throw new Error('No evmscan config')
  return new EvmScanAdapter(makeEngine(address, apiKey), etherscanConfig)
}

function makeEngine(address: string, etherscanApiKey: string): EthereumEngine {
  return {
    allTokensMap: {},
    currencyInfo: {
      currencyCode: 'ETH',
      denominations: [{ multiplier: '1000000000000000000', name: 'ETH' }],
      pluginId: 'robinhood'
    },
    engineFetch: fetch as unknown as EthereumEngine['engineFetch'],
    error: () => undefined,
    initOptions: { etherscanApiKey },
    log: Object.assign(() => undefined, {
      error: () => undefined,
      warn: () => undefined
    }),
    networkInfo,
    walletId: 'nettest',
    walletLocalData: { publicKey: address },
    warn: () => undefined
  } as unknown as EthereumEngine
}

function requireMethod<T>(method: T | null): T {
  if (method == null) throw new Error('The adapter does not serve this call')
  return method
}

function nativeTuple(
  update: EthereumNetworkUpdate
): EdgeTransactionsBlockHeightTuple {
  const tuple = update.tokenTxs?.get(null)
  if (tuple == null) throw new Error('No native-asset rows in the update')
  return tuple
}

function rowsByTxid(
  tuple: EdgeTransactionsBlockHeightTuple
): Map<string, number> {
  return new Map(
    tuple.edgeTransactions.map(tx => [tx.txid.toLowerCase(), tx.blockHeight])
  )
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
