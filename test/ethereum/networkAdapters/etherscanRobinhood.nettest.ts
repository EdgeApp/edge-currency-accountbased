// Loaded first: EvmScanAdapter and EthereumNetwork import each other, and
// the adapter cannot load before the network module does.
import '../../../src/ethereum/EthereumNetwork'

import { assert } from 'chai'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { networkInfo } from '../../../src/ethereum/info/robinhoodInfo'
import {
  EvmScanAdapter,
  EvmScanAdapterConfig
} from '../../../src/ethereum/networkAdapters/EvmScanAdapter'
import { allTokensMapFixture } from '../network/allTokensMapFixture'
import { currencyInfoFixture } from '../network/currencyInfoFixture'

// A fresh random address, so it has no history on chain 4663:
const EMPTY_ADDRESS = `0x${[...Array(40)]
  .map(() => Math.floor(Math.random() * 16).toString(16))
  .join('')}`

// The burn address collects internal transfers on chain 4663 (280 rows on
// 2026-12-07). Its regular history is past Etherscan's 10000-row result
// window, so only its internal list is read here:
const BURN_ADDRESS = '0x000000000000000000000000000000000000dEaD'

const evmscanConfig = networkInfo.networkAdapterConfigs.find(
  (config): config is EvmScanAdapterConfig => config.type === 'evmscan'
)

function makeAdapter(
  etherscanApiKey: string,
  publicKey: string = EMPTY_ADDRESS
): EvmScanAdapter {
  if (evmscanConfig == null) throw new Error('No evmscan config')
  const engine = {
    allTokensMap: allTokensMapFixture,
    currencyInfo: currencyInfoFixture,
    engineFetch: fetch,
    error: () => undefined,
    initOptions: { etherscanApiKey },
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo,
    walletId: 'walletId',
    walletLocalData: { publicKey },
    warn: () => undefined
  } as unknown as EthereumEngine
  return new EvmScanAdapter(engine, evmscanConfig)
}

const txsParams = { startBlock: 0, startDate: 0, tokenId: null }

describe('Etherscan V2 on Robinhood Chain', function () {
  this.timeout(30000)

  it('refuses a request without a paid key, with its reason', async function () {
    const adapter = makeAdapter('')
    try {
      await adapter.fetchNonce()
    } catch (error: unknown) {
      assert.include(String(error), 'Free API access is not supported')
      return
    }
    assert.fail('Expected Etherscan to refuse chain 4663 without a paid key')
  })

  describe('with a paid key', function () {
    const apiKey = process.env.ETHERSCAN_API_KEY ?? ''

    before(function () {
      if (apiKey === '') this.skip()
    })

    it('reads the block height', async function () {
      const update = await makeAdapter(apiKey).fetchBlockheight?.()
      assert.isAbove(update?.blockHeight ?? 0, 0)
    })

    it('serves an empty internal-transaction list', async function () {
      const update = await makeAdapter(apiKey).fetchInternalTxs?.(txsParams)
      const tuple = update?.tokenTxs?.get(null)
      assert.equal(tuple?.includesInternal, true)
      assert.lengthOf(tuple?.edgeTransactions ?? [], 0)
    })

    it('serves internal transactions for a busy address', async function () {
      const adapter = makeAdapter(apiKey, BURN_ADDRESS)
      const update = await adapter.fetchInternalTxs?.(txsParams)
      const tuple = update?.tokenTxs?.get(null)
      assert.equal(tuple?.includesInternal, true)
      assert.isAbove(tuple?.edgeTransactions.length ?? 0, 0)
      assert.equal(update?.server, 'https://api.etherscan.io')
    })

    it('serves an empty history', async function () {
      const update = await makeAdapter(apiKey).fetchTxs?.(txsParams)
      assert.lengthOf(update?.tokenTxs?.get(null)?.edgeTransactions ?? [], 0)
    })
  })
})
