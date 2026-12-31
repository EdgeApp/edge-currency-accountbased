/**
 * Live contract test: how a transaction ended, asked by hash.
 *
 * Service: the Ethereum JSON-RPC servers in ethereumInfo.ts
 * (`eth_getTransactionReceipt`, `eth_getTransactionByHash`), and
 * api.etherscan.io V2 for the history that leaves reverted transfers out.
 * Env vars: ETHERSCAN_API_KEY (an Etherscan key; only the Etherscan case
 * needs it, and skips without it). The RPC cases use the keyless servers.
 * Catalog: "Etherscan tokentx: a reverted token transaction is never listed".
 */
// EvmScanAdapter and BlockscoutAdapter import each other through
// EthereumNetwork, so load the network module first:
import '../../src/ethereum/EthereumNetwork'

import { assert } from 'chai'
import { asArray, asObject, asString } from 'cleaners'
import type { EdgeIo } from 'edge-core-js/types'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { makeEngineFetch } from '../../src/common/utils'
import type { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import { EvmScanAdapter } from '../../src/ethereum/networkAdapters/EvmScanAdapter'
import type { TxLookup } from '../../src/ethereum/networkAdapters/networkAdapterTypes'
import {
  RpcAdapter,
  RpcAdapterConfig
} from '../../src/ethereum/networkAdapters/RpcAdapter'
import { fakeLog } from '../fake/fakeLog'
import { makeOfflineEvmEngine } from '../fake/makeOfflineEvmEngine'

type EngineFetch = EthereumEngine['engineFetch']

// Public mainnet transactions: a token swap that reverted, and a success
const REVERTED_BLOCK = 23000120
const REVERTED_TXID =
  '0xa289df70a4ad1e88b25cb18da54d0d665b12d6622d481327cbca976e692c9c88'
const REVERTED_SENDER = '0x4e38a3a8bfa9c37ce4e3081e4ddff44170886289'
const SUCCESSFUL_BLOCK = 23000248
const SUCCESSFUL_TXID =
  '0x7c8f9bd078fb3dce4d1471ff3826261904304f270af644845f94db5181c6aad3'
const UNKNOWN_TXID = `0x${'11'.repeat(32)}`

// publicnode prunes old transactions and answers null for them, so the search
// has to go on to the next server
const SERVERS = [
  'https://eth.drpc.org',
  'https://eth.api.pocket.network',
  'https://ethereum-mainnet.gateway.tatum.io',
  'https://ethereum-rpc.publicnode.com'
]

describe('transaction fate on Ethereum', function () {
  this.timeout(60000)

  it('reports a reverted token swap as mined and failed', async function () {
    const lookup = await lookUp(REVERTED_TXID)
    if (lookup.status !== 'mined') throw new Error(`Got ${lookup.status}`)
    assert.equal(lookup.succeeded, false)
    assert.equal(lookup.blockHeight, REVERTED_BLOCK)
    assert.equal(lookup.details?.from.toLowerCase(), REVERTED_SENDER)
    assert.match(String(lookup.details?.gasUsed), /^[1-9]\d*$/)
  })

  it('reports a successful transaction as mined', async function () {
    const lookup = await lookUp(SUCCESSFUL_TXID)
    if (lookup.status !== 'mined') throw new Error(`Got ${lookup.status}`)
    assert.equal(lookup.succeeded, true)
    assert.equal(lookup.blockHeight, SUCCESSFUL_BLOCK)
  })

  it('reports a made-up hash as unknown', async function () {
    assert.deepEqual(await lookUp(UNKNOWN_TXID), { status: 'unknown' })
  })

  it('finds no trace of the reverted swap in tokentx', async function () {
    // Etherscan's free tier allows only a few calls a second:
    this.retries(2)
    const apiKey = process.env.ETHERSCAN_API_KEY ?? ''
    if (apiKey === '') {
      console.log('    skipped: ETHERSCAN_API_KEY is not set')
      this.skip()
    }
    const probe = new HistoryProbe(makeScanEngine(apiKey), {
      type: 'evmscan',
      servers: ['https://api.etherscan.io']
    })
    assert.include(await probe.fetchTxids('txlist'), REVERTED_TXID)
    assert.notInclude(await probe.fetchTxids('tokentx'), REVERTED_TXID)
  })
})

class HistoryProbe extends EvmScanAdapter {
  async fetchTxids(action: 'tokentx' | 'txlist'): Promise<string[]> {
    const reply = await this.fetchGetEtherscan(
      'https://api.etherscan.io',
      `?module=account&action=${action}&address=${REVERTED_SENDER}&startblock=${REVERTED_BLOCK}&endblock=${REVERTED_BLOCK}`
    )
    return asHistoryReply(reply).result.map(row => row.hash)
  }
}

const asHistoryReply = asObject({
  result: asArray(asObject({ hash: asString }))
})

// The engine's own wrapper keeps the API key out of error messages:
const liveFetch: EngineFetch = makeEngineFetch({ fetch } as unknown as EdgeIo)

async function lookUp(txid: string): Promise<TxLookup> {
  const { engine } = await makeOfflineEvmEngine()
  engine.engineFetch = liveFetch
  const config: RpcAdapterConfig = { type: 'rpc', servers: [...SERVERS] }
  return await new RpcAdapter(engine, config).fetchTxLookup(txid)
}

function makeScanEngine(apiKey: string): EthereumEngine {
  // The adapter reads only these parts of the engine:
  return {
    currencyInfo: { pluginId: 'ethereum' },
    engineFetch: liveFetch,
    error: () => {},
    initOptions: { etherscanApiKey: apiKey },
    log: fakeLog,
    networkInfo: { chainParams: { chainId: 1 } },
    warn: () => {}
  } as unknown as EthereumEngine
}
