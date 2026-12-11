/**
 * Live contract test: third-party block explorers receive no API key.
 *
 * Service: every evmscan-family host in the EVM info files that did not issue
 * one of the app's scan keys (Routescan, self-hosted Blockscout instances,
 * PulseChain scan, zkSync's explorer, FTMScout).
 * Env vars: none. The keys are fakes, so a leak would show in the request.
 * Catalog: "Missing, rate-limited or unpaid API keys", including an HTTP 200
 * reply that carries the error (429 JSON, 403 HTML, NOTOK).
 */
import { assert } from 'chai'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import type { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import { BlockscoutAdapter } from '../../src/ethereum/networkAdapters/BlockscoutAdapter'
import { EvmScanAdapter } from '../../src/ethereum/networkAdapters/EvmScanAdapter'
import { fakeLog } from '../fake/fakeLog'

type EngineFetch = EthereumEngine['engineFetch']

const FAKE_KEY = 'nettest-fake-scan-key'
const ADDRESS = '0x0000000000000000000000000000000000000001'

const HOSTS: Array<{
  chainId: number
  server: string
  type: 'blockscout' | 'evmscan'
}> = [
  {
    chainId: 3637,
    server: 'https://api.routescan.io/v2/network/mainnet/evm/3637/etherscan',
    type: 'evmscan'
  },
  {
    chainId: 999,
    server: 'https://api.routescan.io/v2/network/mainnet/evm/999/etherscan',
    type: 'evmscan'
  },
  { chainId: 250, server: 'https://ftmscout.com/', type: 'evmscan' },
  { chainId: 369, server: 'https://api.scan.pulsechain.com', type: 'evmscan' },
  {
    chainId: 324,
    server: 'https://block-explorer-api.mainnet.zksync.io',
    type: 'evmscan'
  },
  {
    chainId: 30,
    server: 'https://rootstock.blockscout.com',
    type: 'blockscout'
  },
  {
    chainId: 4663,
    server: 'https://robinhoodchain.blockscout.com',
    type: 'blockscout'
  }
]

describe('keyless third-party scan replies', function () {
  this.timeout(30000)

  for (const { chainId, server, type } of HOSTS) {
    it(`reads ${server} keyless as a balance or a failure`, async function () {
      const urls: string[] = []
      const errors: string[] = []
      const engine = makeEngine(chainId, urls, errors)
      const adapter =
        type === 'blockscout'
          ? new BlockscoutAdapter(engine, { type, servers: [server] })
          : new EvmScanAdapter(engine, { type, servers: [server] })

      const outcome = await adapter.fetchTokenBalance(null).then(
        update => ({ update }),
        (error: unknown) => ({ error })
      )

      assert.isAbove(urls.length, 0, 'made a request')
      for (const url of urls) {
        assert.notInclude(url, 'apikey', url)
        assert.notInclude(url, FAKE_KEY, url)
      }
      if ('update' in outcome) {
        const balance = outcome.update.tokenBal?.get(null)
        assert.match(String(balance), /^\d+$/, 'an integer balance')
      } else {
        assert.instanceOf(outcome.error, Error)
        assert.notInclude(String(outcome.error), FAKE_KEY)
      }
      for (const line of errors) assert.notInclude(line, FAKE_KEY)
    })
  }
})

function makeEngine(
  chainId: number,
  urls: string[],
  errors: string[]
): EthereumEngine {
  const engineFetch: EngineFetch = async (url, opts) => {
    urls.push(url)
    return (await fetch(url, opts as any)) as unknown as Awaited<
      ReturnType<EngineFetch>
    >
  }
  return {
    currencyInfo: { currencyCode: 'ETH', pluginId: 'ethereum' },
    engineFetch,
    error: (...args: unknown[]) => {
      errors.push(args.map(arg => String(arg)).join(' '))
    },
    getTokenInfo: () => undefined,
    initOptions: {
      blockscoutApiKey: FAKE_KEY,
      etherscanApiKey: FAKE_KEY,
      evmScanApiKey: [FAKE_KEY]
    },
    log: fakeLog,
    networkInfo: { chainParams: { chainId } },
    walletLocalData: { publicKey: ADDRESS },
    warn: () => undefined
  } as unknown as EthereumEngine
}
