// Loaded first: EvmScanAdapter reaches EthereumNetwork, which loads
// BlockscoutAdapter, a subclass of EvmScanAdapter, so entering the cycle at
// the adapter leaves the base class undefined when this file runs alone.
import '../../../src/ethereum/EthereumNetwork'

import { assert } from 'chai'
import type { EdgeLog, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { asEthereumInfoPayload } from '../../../src/ethereum/ethereumTypes'
import { getEvmScanApiKey } from '../../../src/ethereum/fees/feeProviders'
import { currencyInfo as robinhoodCurrencyInfo } from '../../../src/ethereum/info/robinhoodInfo'
import {
  EvmScanAdapter,
  EvmScanAdapterConfig
} from '../../../src/ethereum/networkAdapters/EvmScanAdapter'
import {
  NetworkAdapterConfig,
  RateLimitError
} from '../../../src/ethereum/networkAdapters/networkAdapterTypes'
import { useFakeTimers } from '../../fakeTimers'
import { allTokensMapFixture } from '../network/allTokensMapFixture'
import { currencyInfoFixture } from '../network/currencyInfoFixture'

type EngineFetch = EthereumEngine['engineFetch']

const OUR_ADDRESS = '0x8feec0972935bb18402d0031d448135f7e0a2813'
const CONTRACT = '0x0bd7d308f8e1639fab988df18a8011f41eacad73'

// The shape of an Etherscan V2 `txlistinternal` row: a contract paying out
// native value to the wallet.
const internalRow = {
  blockNumber: '1200',
  timeStamp: '1797000000',
  hash: '0x6b3b5ba49b9f42eb4bd3d7f2a3ac7c0fd8a3c6f9c1d1cf6f52cbbd5c5f7d2a11',
  from: CONTRACT,
  to: OUR_ADDRESS,
  value: '250000000000000000',
  contractAddress: '',
  input: '',
  type: 'call',
  gas: '2300',
  gasUsed: '0',
  traceId: '0_1',
  isError: '0',
  errCode: ''
}

interface Harness {
  adapter: EvmScanAdapter
  urls: string[]
  warnings: string[]
}

interface HarnessOptions {
  config?: Partial<EvmScanAdapterConfig>
  disableEvmScanInternal?: boolean
  engineFetch?: (url: string) => unknown
  etherscanApiKey?: string | string[]
}

function makeAdapter(server: string, options: HarnessOptions = {}): Harness {
  const urls: string[] = []
  const warnings: string[] = []
  const { config, disableEvmScanInternal, engineFetch = () => noRows } = options
  // A key passed as `undefined` stands for an unset init option:
  const etherscanApiKey =
    'etherscanApiKey' in options ? options.etherscanApiKey : 'test-api-key'
  const fetch: EngineFetch = async (url: string) => {
    urls.push(url)
    return fakeResponse(engineFetch(url))
  }
  const engine = {
    allTokensMap: allTokensMapFixture,
    currencyInfo: currencyInfoFixture,
    engineFetch: fetch,
    error: () => undefined,
    initOptions: { etherscanApiKey },
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { chainParams: { chainId: 4663 }, disableEvmScanInternal },
    walletId: 'walletId',
    walletLocalData: { publicKey: OUR_ADDRESS },
    warn(message: string) {
      warnings.push(message)
    }
  } as unknown as EthereumEngine
  const adapter = new EvmScanAdapter(engine, {
    type: 'evmscan',
    servers: [server],
    ...config
  })
  return { adapter, urls, warnings }
}

const noRows = {
  message: 'No transactions found',
  result: [],
  status: '0'
}

describe('EvmScanAdapter internalTxsSource', function () {
  it('serves no internal transactions by default', function () {
    const { adapter } = makeAdapter('https://default.etherscan.io')
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('serves internal transactions when the config opts in', function () {
    const { adapter } = makeAdapter('https://opt-in.etherscan.io', {
      config: { internalTxsSource: true }
    })
    assert.isNotNull(adapter.fetchInternalTxs)
  })

  it('respects a network that disables Etherscan internal transactions', function () {
    const { adapter } = makeAdapter('https://disabled.etherscan.io', {
      config: { internalTxsSource: true },
      disableEvmScanInternal: true
    })
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('returns txlistinternal rows flagged as including internals', async function () {
    let page = 0
    const { adapter, urls } = makeAdapter('https://rows.etherscan.io', {
      config: { internalTxsSource: true },
      engineFetch: () =>
        ++page === 1
          ? { message: 'OK', result: [internalRow], status: '1' }
          : noRows
    })

    const update = await fetchInternalTxs(adapter)
    const tuple = update.tokenTxs?.get(null)
    assert.isTrue(tuple?.includesInternal)
    assert.equal(tuple?.blockHeight, 1000)
    assert.lengthOf(tuple?.edgeTransactions ?? [], 1)
    assert.equal(tuple?.edgeTransactions[0].nativeAmount, internalRow.value)
    assert.equal(update.blockHeight, 1200)
    assert.equal(update.server, 'https://rows.etherscan.io')
    assert.include(urls[0], 'action=txlistinternal')
    assert.include(urls[0], 'chainid=4663')
    assert.include(urls[0], 'apikey=test-api-key')
  })

  it('fails once, without backoff, on a free-tier key', async function () {
    const { adapter, urls } = makeAdapter('https://free-tier.etherscan.io', {
      config: { internalTxsSource: true },
      engineFetch: () => ({
        message: 'NOTOK',
        result:
          'Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage. https://etherscan.io/apis',
        status: '0'
      })
    })

    const error = await rejectionOf(fetchInternalTxs(adapter))
    assert.isFalse(error instanceof RateLimitError)
    assert.include(error.message, 'NOTOK')
    assert.lengthOf(urls, 1)
  })

  it('pauses after a rate limit instead of asking again', async function () {
    const { adapter, urls } = makeAdapter('https://throttled.etherscan.io', {
      config: { internalTxsSource: true },
      engineFetch: () => ({
        message: 'NOTOK',
        result: 'Max calls per sec rate limit reached (5/sec)',
        status: '0'
      })
    })

    // The retries back off 1 s, 2 s and 4 s, on a clock the test moves:
    const clock = useFakeTimers()
    let first: Error
    try {
      const pending = rejectionOf(fetchInternalTxs(adapter))
      await clock.advance(7100)
      first = await pending
    } finally {
      clock.restore()
    }
    assert.instanceOf(first, RateLimitError)
    const requests = urls.length

    const second = await rejectionOf(fetchInternalTxs(adapter))
    assert.include(second.message, 'paused')
    assert.lengthOf(urls, requests)
  })
})

describe('EvmScanAdapter internalTxsSource without an etherscanApiKey', function () {
  const keylessShapes = [undefined, '', '  ', [], [''], ['', ' ']]

  it('drops etherscan.io and leaves every method for each keyless shape', function () {
    for (const etherscanApiKey of keylessShapes) {
      const { adapter, warnings } = makeAdapter('https://api.etherscan.io', {
        config: { internalTxsSource: true },
        etherscanApiKey
      })
      assert.deepEqual(adapter.config.servers, [])
      assert.isNull(adapter.broadcast)
      assert.isNull(adapter.fetchBlockheight)
      assert.isNull(adapter.fetchInternalTxs)
      assert.isNull(adapter.fetchNonce)
      assert.isNull(adapter.fetchTokenBalance)
      assert.isNull(adapter.fetchTxs)
      assert.lengthOf(warnings, 1)
    }
  })

  it('keeps servers that do not take the Etherscan key', async function () {
    const { adapter, urls, warnings } = makeAdapter(
      'https://api.etherscan.io',
      {
        config: {
          internalTxsSource: true,
          servers: ['https://api.etherscan.io', 'https://eth.blockscout.com']
        },
        etherscanApiKey: ''
      }
    )
    assert.deepEqual(adapter.config.servers, ['https://eth.blockscout.com'])
    assert.lengthOf(warnings, 1)
    assert.isNotNull(adapter.fetchInternalTxs)
    assert.isNotNull(adapter.fetchTxs)

    if (adapter.fetchBlockheight == null) throw new Error('no fetchBlockheight')
    await adapter.fetchBlockheight().catch(() => undefined)
    assert.isNotEmpty(urls)
    for (const url of urls) assert.include(url, 'eth.blockscout.com')
  })

  it('keeps everything with a key', function () {
    const { adapter, warnings } = makeAdapter('https://api.etherscan.io', {
      config: { internalTxsSource: true }
    })
    assert.deepEqual(adapter.config.servers, ['https://api.etherscan.io'])
    assert.isNotNull(adapter.broadcast)
    assert.isNotNull(adapter.fetchBlockheight)
    assert.isNotNull(adapter.fetchInternalTxs)
    assert.isNotNull(adapter.fetchNonce)
    assert.isNotNull(adapter.fetchTokenBalance)
    assert.isNotNull(adapter.fetchTxs)
    assert.lengthOf(warnings, 0)
  })

  it('leaves a config that did not opt in unchanged', function () {
    const { adapter, warnings } = makeAdapter('https://api.etherscan.io', {
      etherscanApiKey: ''
    })
    assert.deepEqual(adapter.config.servers, ['https://api.etherscan.io'])
    assert.isNotNull(adapter.fetchBlockheight)
    assert.isNotNull(adapter.fetchTxs)
    assert.lengthOf(warnings, 0)
  })
})

describe('internalTxsSource in an info-server payload', function () {
  it('survives the cleaner', function () {
    const payload = asEthereumInfoPayload({
      networkAdapterConfigs: [
        {
          type: 'evmscan',
          servers: ['https://api.etherscan.io'],
          internalTxsSource: true
        }
      ]
    })
    const [config] = payload.networkAdapterConfigs ?? []
    assert.isTrue(config.internalTxsSource)
  })
})

describe('Robinhood Chain network adapters', function () {
  const { otherSettings } = robinhoodCurrencyInfo.defaultSettings ?? {}
  const { networkAdapterConfigs: configs } = otherSettings as {
    networkAdapterConfigs: NetworkAdapterConfig[]
  }

  it('falls back to Etherscan after Blockscout', function () {
    assert.deepEqual(
      configs.map(config => config.type),
      ['alchemy', 'rpc', 'blockscout', 'evmscan']
    )
    const evmscan = configs[3] as EvmScanAdapterConfig
    assert.deepEqual(evmscan.servers, ['https://api.etherscan.io'])
    assert.isTrue(evmscan.internalTxsSource)
  })

  it('opens Etherscan for explorer links', function () {
    assert.equal(
      robinhoodCurrencyInfo.addressExplorer,
      'https://robin.etherscan.io/address/%s'
    )
    assert.equal(
      robinhoodCurrencyInfo.transactionExplorer,
      'https://robin.etherscan.io/tx/%s'
    )
  })
})

describe('EvmScanAdapter broadcast', function () {
  const txid = '0x' + 'ab'.repeat(32)
  const tx = {
    signedTx: '0xsigned',
    tokenId: null,
    txid
  } as unknown as EdgeTransaction

  it('rejects an Etherscan error reply', async function () {
    const { adapter } = makeAdapter('https://api.etherscan.io', {
      engineFetch: () => ({
        message: 'NOTOK',
        result: 'Free API access is not supported for this chain.',
        status: '0'
      })
    })
    if (adapter.broadcast == null) throw new Error('no broadcast')
    const error = await rejectionOf(adapter.broadcast(tx))
    assert.include(error.message, 'NOTOK')
    assert.include(error.message, 'Free API access is not supported')
  })

  it('sends a real key from a list with blank entries', async function () {
    for (let i = 0; i < 20; ++i) {
      const { adapter, urls } = makeAdapter('https://api.etherscan.io', {
        engineFetch: () => ({ id: 1, jsonrpc: '2.0', result: txid }),
        etherscanApiKey: ['', ' ', 'real-key']
      })
      if (adapter.broadcast == null) throw new Error('no broadcast')
      await adapter.broadcast(tx)
      assert.include(urls[0], 'apikey=real-key')
    }
  })

  it('accepts a txid', async function () {
    const { adapter } = makeAdapter('https://api.etherscan.io', {
      engineFetch: () => ({ id: 1, jsonrpc: '2.0', result: txid })
    })
    if (adapter.broadcast == null) throw new Error('no broadcast')
    const { server } = await adapter.broadcast(tx)
    assert.equal(server, 'etherscan')
  })
})

describe('getEvmScanApiKey on an ETH chain', function () {
  const log = Object.assign(() => undefined, {
    warn: () => undefined
  }) as unknown as EdgeLog
  const initOptions = { etherscanApiKey: 'etherscan-key' }

  it('sends etherscanApiKey to Etherscan', function () {
    assert.equal(
      getEvmScanApiKey(
        initOptions,
        robinhoodCurrencyInfo,
        log,
        'https://api.etherscan.io'
      ),
      'etherscan-key'
    )
  })

  it('keeps etherscanApiKey from the chain Blockscout', function () {
    assert.isUndefined(
      getEvmScanApiKey(
        initOptions,
        robinhoodCurrencyInfo,
        log,
        'https://robinhoodchain.blockscout.com'
      )
    )
  })
})

async function fetchInternalTxs(
  adapter: EvmScanAdapter
): Promise<
  Awaited<ReturnType<NonNullable<EvmScanAdapter['fetchInternalTxs']>>>
> {
  if (adapter.fetchInternalTxs == null) throw new Error('No fetchInternalTxs')
  return await adapter.fetchInternalTxs({
    startBlock: 1000,
    startDate: 0,
    tokenId: null
  })
}

function fakeResponse(json: unknown): Awaited<ReturnType<EngineFetch>> {
  return { json: async () => json, ok: true } as unknown as Awaited<
    ReturnType<EngineFetch>
  >
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error: unknown) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected a rejection')
}
