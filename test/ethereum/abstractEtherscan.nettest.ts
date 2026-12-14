/**
 * Live contract test: Etherscan V2 serves Abstract (chain id 2741), the only
 * history and scan balance source in abstractInfo.ts.
 *
 * Service: api.etherscan.io V2, chainid=2741.
 * Env vars: ETHERSCAN_API_KEY (an Etherscan key; the case skips without it).
 * Catalog: none. A failing case here means Etherscan dropped the chain and
 * Abstract needs another history source.
 */
// EvmScanAdapter and BlockscoutAdapter import each other through
// EthereumNetwork, so load the network module first:
import '../../src/ethereum/EthereumNetwork'

import { assert } from 'chai'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import type { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import { EvmScanAdapter } from '../../src/ethereum/networkAdapters/EvmScanAdapter'
import { fakeLog } from '../fake/fakeLog'

type EngineFetch = EthereumEngine['engineFetch']

const CHAIN_ID = 2741
const SERVER = 'https://api.etherscan.io'
// Abstract's system context contract, which has history from genesis:
const ADDRESS = '0x0000000000000000000000000000000000008001'

class AbstractScanProbe extends EvmScanAdapter {
  async fetchFirstTx(): Promise<unknown> {
    return await this.fetchGetEtherscan(
      SERVER,
      `?module=account&action=txlist&address=${ADDRESS}&page=1&offset=1&sort=asc`
    )
  }
}

describe('Abstract history on Etherscan V2', function () {
  this.timeout(30000)
  const apiKey = process.env.ETHERSCAN_API_KEY ?? ''

  it('answers a balance and a transaction list for chain 2741', async function () {
    if (apiKey === '') {
      console.log('    skipped: ETHERSCAN_API_KEY is not set')
      this.skip()
    }
    const urls: string[] = []
    const probe = new AbstractScanProbe(makeEngine(apiKey, urls), {
      type: 'evmscan',
      servers: [SERVER]
    })

    const update = await probe.fetchTokenBalance(null)
    assert.match(String(update.tokenBal?.get(null)), /^\d+$/)

    const txlist = (await probe.fetchFirstTx()) as {
      status?: string
      result?: unknown
    }
    assert.strictEqual(txlist.status, '1', JSON.stringify(txlist))
    assert.isArray(txlist.result)
    assert.isNotEmpty(txlist.result)

    for (const url of urls) assert.include(url, `chainid=${CHAIN_ID}`)
  })
})

function makeEngine(apiKey: string, urls: string[]): EthereumEngine {
  const engineFetch: EngineFetch = async (url, opts) => {
    urls.push(url)
    return (await fetch(url, opts as any)) as unknown as Awaited<
      ReturnType<EngineFetch>
    >
  }
  return {
    currencyInfo: { currencyCode: 'ETH', pluginId: 'abstract' },
    engineFetch,
    error: () => undefined,
    getTokenInfo: () => undefined,
    initOptions: { etherscanApiKey: apiKey },
    log: fakeLog,
    networkInfo: { chainParams: { chainId: CHAIN_ID } },
    walletLocalData: { publicKey: ADDRESS },
    warn: () => undefined
  } as unknown as EthereumEngine
}
