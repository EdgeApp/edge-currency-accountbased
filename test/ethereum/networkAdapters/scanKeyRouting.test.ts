import { assert } from 'chai'
import { EdgeCurrencyInfo, EdgeFetchFunction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { EthereumNetworkInfo } from '../../../src/ethereum/ethereumTypes'
import {
  fetchFeesFromEvmScan,
  getEvmScanApiKey
} from '../../../src/ethereum/fees/feeProviders'
import { BlockscoutAdapter } from '../../../src/ethereum/networkAdapters/BlockscoutAdapter'
import {
  EvmScanAdapter,
  EvmScanResponse
} from '../../../src/ethereum/networkAdapters/EvmScanAdapter'
import { fakeLog } from '../../fake/fakeLog'

type EngineFetch = EthereumEngine['engineFetch']

const ETHERSCAN_KEY = 'fake-etherscan-key'
const BLOCKSCOUT_KEY = 'fake-blockscout-key'
const EVMSCAN_KEY = 'fake-evmscan-key'
const ALL_KEYS = {
  blockscoutApiKey: BLOCKSCOUT_KEY,
  etherscanApiKey: ETHERSCAN_KEY,
  evmScanApiKey: [EVMSCAN_KEY]
}

const ETHERSCAN = 'https://api.etherscan.io'
const BLOCKSCOUT_PRO = 'https://api.blockscout.com'
const THIRD_PARTY =
  'https://api.routescan.io/v2/network/mainnet/evm/80094/etherscan'

/** Hosts that issued none of the app's scan keys, lookalikes included. */
const NON_ISSUING_SERVERS = [
  THIRD_PARTY,
  'https://robinhoodchain.blockscout.com',
  'https://rootstock.blockscout.com',
  'https://api.scan.pulsechain.com',
  'https://block-explorer-api.mainnet.zksync.io',
  'https://api.ftmscout.com',
  'https://etherscan.io.example.com',
  'https://notetherscan.io',
  'https://api.blockscout.com.example.com',
  'cors-https://api.routescan.io'
]

describe('getEvmScanApiKey', function () {
  it('gives Etherscan its own key', function () {
    assert.equal(getEvmScanApiKey(ALL_KEYS, ETHERSCAN), ETHERSCAN_KEY)
    assert.equal(
      getEvmScanApiKey(ALL_KEYS, 'cors-https://api.etherscan.io'),
      ETHERSCAN_KEY
    )
  })

  it('gives hosted Blockscout its own key', function () {
    assert.equal(getEvmScanApiKey(ALL_KEYS, BLOCKSCOUT_PRO), BLOCKSCOUT_KEY)
  })

  it('gives every other host no key', function () {
    for (const server of NON_ISSUING_SERVERS) {
      assert.isUndefined(getEvmScanApiKey(ALL_KEYS, server), server)
    }
  })

  it('treats an empty string and an empty list as no key', function () {
    for (const blockscoutApiKey of ['', [], ['']]) {
      assert.isUndefined(
        getEvmScanApiKey({ blockscoutApiKey }, BLOCKSCOUT_PRO),
        JSON.stringify(blockscoutApiKey)
      )
    }
    for (const etherscanApiKey of ['', []]) {
      assert.throws(
        () => getEvmScanApiKey({ etherscanApiKey }, ETHERSCAN),
        'Missing etherscanApiKey'
      )
    }
  })
})

describe('scan adapters send each key only to its issuer', function () {
  it('EvmScanAdapter', async function () {
    const urls: string[] = []
    const adapter = new EvmScanAdapter(makeEngine(urls), {
      type: 'evmscan',
      servers: [ETHERSCAN, ...NON_ISSUING_SERVERS]
    })
    for (const server of adapter.config.servers) {
      await fetchGetEtherscan(adapter, server)
    }

    assertKeysOnlyToIssuers(urls, NON_ISSUING_SERVERS.length + 1)
  })

  it('BlockscoutAdapter', async function () {
    const urls: string[] = []
    const adapter = new BlockscoutAdapter(makeEngine(urls), {
      type: 'blockscout',
      servers: [BLOCKSCOUT_PRO, ...NON_ISSUING_SERVERS]
    })
    for (const server of adapter.config.servers) {
      await fetchGetEtherscan(adapter, server)
    }

    assertKeysOnlyToIssuers(urls, NON_ISSUING_SERVERS.length + 1)
  })
})

describe('fetchFeesFromEvmScan', function () {
  it('asks no third-party gastracker, even with every key set', async function () {
    const urls: string[] = []
    const fees = await fetchFeesFromEvmScan(
      makeFetch(urls, gasOracleReply),
      currencyInfo,
      ALL_KEYS,
      fakeLog,
      makeNetworkInfo([THIRD_PARTY])
    )

    assert.isUndefined(fees)
    assert.deepEqual(urls, [])
  })

  it('always asks Etherscan when it is listed', async function () {
    const urls: string[] = []
    for (let i = 0; i < 20; ++i) {
      const fees = await fetchFeesFromEvmScan(
        makeFetch(urls, gasOracleReply),
        currencyInfo,
        ALL_KEYS,
        fakeLog,
        makeNetworkInfo([THIRD_PARTY, ETHERSCAN])
      )
      assert.isDefined(fees)
    }

    assert.lengthOf(urls, 20)
    for (const url of urls) {
      assert.isTrue(url.startsWith(`${ETHERSCAN}/v2/api?chainid=1&`), url)
      assert.include(url, `apikey=${ETHERSCAN_KEY}`)
    }
  })

  it('names the host, not the keyed URL, when the reply fails', async function () {
    const urls: string[] = []
    const fetch = makeFetch(urls, () => ({ ok: false, status: 500 }))

    let message = ''
    await fetchFeesFromEvmScan(
      fetch,
      currencyInfo,
      ALL_KEYS,
      fakeLog,
      makeNetworkInfo([ETHERSCAN])
    ).catch((error: unknown) => {
      message = String(error)
    })

    assert.include(message, '500 from api.etherscan.io')
    assert.notInclude(message, ETHERSCAN_KEY)
  })
})

/**
 * Every recorded URL to a non-issuing host carries no key, and each issuing
 * host's URL carries its own key and not the other one.
 */
function assertKeysOnlyToIssuers(urls: string[], count: number): void {
  assert.lengthOf(urls, count)
  for (const url of urls) {
    if (url.startsWith(`${ETHERSCAN}/`)) {
      assert.include(url, `apikey=${ETHERSCAN_KEY}`)
      assert.notInclude(url, BLOCKSCOUT_KEY)
    } else if (url.startsWith(`${BLOCKSCOUT_PRO}/`)) {
      assert.include(url, `apikey=${BLOCKSCOUT_KEY}`)
      assert.notInclude(url, ETHERSCAN_KEY)
    } else {
      assert.notInclude(url, 'apikey', url)
    }
    assert.notInclude(url, EVMSCAN_KEY)
  }
}

async function fetchGetEtherscan(
  adapter: EvmScanAdapter | BlockscoutAdapter,
  server: string
): Promise<EvmScanResponse<unknown>> {
  // The method is protected; the routing under test lives inside it.
  const open = adapter as unknown as {
    fetchGetEtherscan: (
      server: string,
      cmd: string
    ) => Promise<EvmScanResponse<unknown>>
  }
  return await open.fetchGetEtherscan(server, '?module=proxy&action=x')
}

const currencyInfo = { pluginId: 'ethereum' } as unknown as EdgeCurrencyInfo

function makeNetworkInfo(servers: string[]): EthereumNetworkInfo {
  return {
    chainParams: { chainId: 1 },
    networkAdapterConfigs: [
      { type: 'evmscan', gastrackerSupport: true, servers }
    ]
  } as unknown as EthereumNetworkInfo
}

function gasOracleReply(): unknown {
  return {
    ok: true,
    json: async () => ({
      message: 'OK',
      result: {
        FastGasPrice: '3',
        LastBlock: '1',
        ProposeGasPrice: '2',
        SafeGasPrice: '1'
      },
      status: '1'
    })
  }
}

function makeFetch(urls: string[], reply: () => unknown): EdgeFetchFunction {
  return (async (url: string) => {
    urls.push(url)
    return reply()
  }) as unknown as EdgeFetchFunction
}

function makeEngine(urls: string[]): EthereumEngine {
  const engineFetch: EngineFetch = async url => {
    urls.push(url)
    return {
      json: async () => ({ message: 'OK', result: '0x1', status: '1' }),
      ok: true
    } as unknown as Awaited<ReturnType<EngineFetch>>
  }
  return {
    currencyInfo: { currencyCode: 'ETH', pluginId: 'ethereum' },
    engineFetch,
    initOptions: ALL_KEYS,
    log: fakeLog,
    networkInfo: { chainParams: { chainId: 1 } },
    warn: () => undefined
  } as unknown as EthereumEngine
}
