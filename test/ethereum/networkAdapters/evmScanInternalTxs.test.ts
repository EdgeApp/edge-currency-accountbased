import { assert } from 'chai'
import { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import {
  EthereumNetwork,
  EthereumNetworkUpdate
} from '../../../src/ethereum/EthereumNetwork'
import { asEthereumInfoPayload } from '../../../src/ethereum/ethereumTypes'
import {
  currencyInfo as robinhoodCurrencyInfo,
  networkInfo as robinhoodNetworkInfo
} from '../../../src/ethereum/info/robinhoodInfo'
import { BlockscoutAdapter } from '../../../src/ethereum/networkAdapters/BlockscoutAdapter'
import {
  EvmScanAdapter,
  EvmScanAdapterConfig
} from '../../../src/ethereum/networkAdapters/EvmScanAdapter'
import type { NetworkAdapter } from '../../../src/ethereum/networkAdapters/networkAdapterTypes'
import { allTokensMapFixture } from '../network/allTokensMapFixture'
import { currencyInfoFixture } from '../network/currencyInfoFixture'

type EngineFetch = EthereumEngine['engineFetch']

const OUR_ADDRESS = '0x3e339531147f9bbf5438a0357e59da4caaead2ef'
const ETHERSCAN = 'https://api.etherscan.io'
const BLOCKSCOUT = 'https://robinhoodchain.blockscout.com'

// Captured 2026-12-07 from Etherscan V2 with a free key, chainid 4663:
const PAID_PLAN_REFUSAL = {
  status: '0',
  message: 'NOTOK',
  result:
    'Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage. https://etherscan.io/apis'
}

const internalRow = {
  blockNumber: '1200',
  timeStamp: '1796000000',
  hash: '0x1111111111111111111111111111111111111111111111111111111111111111',
  from: '0xa4072583658fae592a3506a42431cb6316a8d40b',
  to: OUR_ADDRESS,
  value: '5000000000000000',
  contractAddress: '',
  type: 'call',
  gas: '0',
  gasUsed: '0',
  isError: '0'
}

const evmscanConfig = (internalTxsSource?: boolean): EvmScanAdapterConfig => ({
  type: 'evmscan',
  servers: [ETHERSCAN],
  internalTxsSource
})

interface FakeEngineOptions {
  disableEvmScanInternal?: boolean
  engineFetch: EngineFetch
}

function makeEngine(options: FakeEngineOptions): EthereumEngine {
  const { disableEvmScanInternal, engineFetch } = options
  return {
    allTokensMap: allTokensMapFixture,
    currencyInfo: currencyInfoFixture,
    engineFetch,
    error: () => undefined,
    initOptions: { etherscanApiKey: 'test-api-key' },
    lightMode: false,
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: {
      addressQueryLookbackBlocks: 0,
      chainParams: { chainId: 4663 },
      disableEvmScanInternal,
      networkAdapterConfigs: []
    },
    walletId: 'walletId',
    walletInfo: { id: 'walletId' },
    walletLocalData: {
      lastTransactionDate: {},
      lastTransactionQueryHeight: {},
      publicKey: OUR_ADDRESS
    },
    warn: () => undefined
  } as unknown as EthereumEngine
}

/** Answers every call with `json` and records the requested URLs */
function fetchReplying(json: unknown): {
  engineFetch: EngineFetch
  urls: string[]
} {
  const urls: string[] = []
  const engineFetch: EngineFetch = async (url: string) => {
    urls.push(url)
    return fakeResponse(json)
  }
  return { engineFetch, urls }
}

/** Serves `rows` for `txlistinternal` page 1 and an empty page after it */
function fetchInternalPages(rows: unknown[]): {
  engineFetch: EngineFetch
  urls: string[]
} {
  const urls: string[] = []
  const engineFetch: EngineFetch = async (url: string) => {
    urls.push(url)
    if (!url.includes('action=txlistinternal'))
      throw new Error(`Unexpected ${url}`)
    return url.includes('page=1&')
      ? fakeResponse({ status: '1', message: 'OK', result: rows })
      : fakeResponse({
          status: '0',
          message: 'No internal transactions found',
          result: []
        })
  }
  return { engineFetch, urls }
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

const signedTx: EdgeTransaction = {
  blockHeight: 0,
  currencyCode: 'ETH',
  date: 0,
  isSend: true,
  memos: [],
  nativeAmount: '-1000',
  networkFee: '21000',
  networkFees: [],
  ourReceiveAddresses: [],
  signedTx: '0xf86b',
  tokenId: null,
  txid: '',
  walletId: 'walletId'
}
const txsParams = { startBlock: 1000, startDate: 0, tokenId: null }

describe('EvmScanAdapter on a refused explorer request', function () {
  const cases: Array<
    [string, (adapter: EvmScanAdapter) => Promise<unknown> | undefined]
  > = [
    ['fetchBlockheight', async adapter => await adapter.fetchBlockheight?.()],
    ['fetchNonce', async adapter => await adapter.fetchNonce()],
    ['fetchTxs', async adapter => await adapter.fetchTxs?.(txsParams)],
    [
      'fetchInternalTxs',
      async adapter => await adapter.fetchInternalTxs?.(txsParams)
    ],
    ['broadcast', async adapter => await adapter.broadcast(signedTx)]
  ]

  for (const [name, call] of cases) {
    it(`${name} rejects with the explorer's reason`, async function () {
      const { engineFetch, urls } = fetchReplying(PAID_PLAN_REFUSAL)
      const adapter = new EvmScanAdapter(
        makeEngine({ engineFetch }),
        evmscanConfig(true)
      )

      const error = await rejectionOf(Promise.resolve(call(adapter)))
      assert.include(error.message, 'Free API access is not supported')
      assert.isAbove(urls.length, 0)
    })
  }

  it('fetchTokenBalance rejects', async function () {
    const { engineFetch, urls } = fetchReplying(PAID_PLAN_REFUSAL)
    const adapter = new EvmScanAdapter(
      makeEngine({ engineFetch }),
      evmscanConfig(true)
    )

    await rejectionOf(adapter.fetchTokenBalance(null))
    assert.isAbove(urls.length, 0)
  })

  it('trims a long refusal in the error message', async function () {
    const { engineFetch } = fetchReplying({
      ...PAID_PLAN_REFUSAL,
      result: 'x'.repeat(5000)
    })
    const adapter = new EvmScanAdapter(
      makeEngine({ engineFetch }),
      evmscanConfig()
    )

    const error = await rejectionOf(adapter.fetchNonce())
    assert.isBelow(error.message.length, 500)
  })
})

describe('EvmScanAdapter broadcast', function () {
  it('resolves on a status 1 reply', async function () {
    const txid =
      '0x2222222222222222222222222222222222222222222222222222222222222222'
    const { engineFetch, urls } = fetchReplying({
      status: '1',
      message: 'OK',
      result: txid
    })
    const adapter = new EvmScanAdapter(
      makeEngine({ engineFetch }),
      evmscanConfig()
    )

    const { server } = await adapter.broadcast(signedTx)
    assert.equal(server, 'etherscan')
    assert.include(urls[0], `hex=${signedTx.signedTx}`)
  })

  it('resolves on a JSON-RPC proxy reply', async function () {
    const txid =
      '0x3333333333333333333333333333333333333333333333333333333333333333'
    const { engineFetch, urls } = fetchReplying({
      id: 1,
      jsonrpc: '2.0',
      result: txid
    })
    const adapter = new EvmScanAdapter(
      makeEngine({ engineFetch }),
      evmscanConfig()
    )

    const { server } = await adapter.broadcast(signedTx)
    assert.equal(server, 'etherscan')
    assert.include(urls[0], `hex=${signedTx.signedTx}`)
  })
})

describe('EvmScanAdapter internalTxsSource', function () {
  it('leaves fetchInternalTxs out by default', function () {
    const { engineFetch } = fetchReplying({})
    for (const config of [evmscanConfig(), evmscanConfig(false)]) {
      const adapter = new EvmScanAdapter(makeEngine({ engineFetch }), config)
      assert.isNull(adapter.fetchInternalTxs)
    }
  })

  it('serves txlistinternal as a native tuple with includesInternal', async function () {
    const { engineFetch, urls } = fetchInternalPages([internalRow])
    const adapter = new EvmScanAdapter(
      makeEngine({ engineFetch }),
      evmscanConfig(true)
    )

    const update = await adapter.fetchInternalTxs?.(txsParams)
    const tuple = update?.tokenTxs?.get(null)
    assert.equal(tuple?.includesInternal, true)
    assert.equal(tuple?.blockHeight, 1000)
    assert.deepEqual(
      tuple?.edgeTransactions.map(tx => [tx.txid, tx.nativeAmount]),
      [[internalRow.hash, internalRow.value]]
    )
    assert.equal(update?.blockHeight, 1200)
    assert.equal(update?.server, ETHERSCAN)
    assert.include(urls[0], 'startblock=1000')
  })

  it('stays out when the network disables internal transactions', function () {
    const { engineFetch } = fetchInternalPages([internalRow])
    const adapter = new EvmScanAdapter(
      makeEngine({ disableEvmScanInternal: true, engineFetch }),
      evmscanConfig(true)
    )
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('stays out with no servers', function () {
    const { engineFetch } = fetchInternalPages([internalRow])
    const adapter = new EvmScanAdapter(makeEngine({ engineFetch }), {
      ...evmscanConfig(true),
      servers: []
    })
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('pauses after a rate limit without another request', async function () {
    // Its own server list, so the shared cooldown touches no other test:
    const server = 'https://cooldown-test.etherscan.io'
    const { engineFetch, urls } = fetchReplying({
      status: '0',
      message: 'NOTOK',
      result: 'Max calls per sec rate limit reached (5/sec)'
    })
    class NoRetryAdapter extends EvmScanAdapter {
      protected rateLimitRetries = 0
    }
    const adapter = new NoRetryAdapter(makeEngine({ engineFetch }), {
      ...evmscanConfig(true),
      servers: [server]
    })

    await rejectionOf(Promise.resolve(adapter.fetchInternalTxs?.(txsParams)))
    const requests = urls.length
    assert.isAbove(requests, 0)
    const paused = await rejectionOf(
      Promise.resolve(adapter.fetchInternalTxs?.(txsParams))
    )
    assert.include(paused.message, 'paused')
    assert.lengthOf(urls, requests)
  })

  it('survives an info-server override of the adapter list', function () {
    const payload = asEthereumInfoPayload({
      networkAdapterConfigs: [evmscanConfig(true)]
    })
    const [config] = payload.networkAdapterConfigs ?? []
    assert.equal(config?.type, 'evmscan')
    assert.equal(
      config?.type === 'evmscan' ? config.internalTxsSource : undefined,
      true
    )
  })
})

describe('Robinhood Chain network info', function () {
  it('asks Etherscan before Blockscout', function () {
    const types = robinhoodNetworkInfo.networkAdapterConfigs.map(
      config => config.type
    )
    assert.deepEqual(types, ['alchemy', 'rpc', 'evmscan', 'blockscout'])

    const evmscan = robinhoodNetworkInfo.networkAdapterConfigs[2]
    assert.deepEqual(evmscan, evmscanConfig(true))
  })

  it('links to the Etherscan explorer', function () {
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

describe('EthereumNetwork internal transactions from Etherscan, then Blockscout', function () {
  /**
   * The Robinhood shape: a history source without internal transactions,
   * then the Etherscan adapter, then a Blockscout instance. `etherscanReply`
   * is what api.etherscan.io answers; Blockscout always serves `internalRow`.
   */
  async function syncNative(
    etherscanReply: 'refuse' | 'serve' | 'down'
  ): Promise<{
    update: EthereumNetworkUpdate | undefined
    urls: string[]
  }> {
    const urls: string[] = []
    const engineFetch: EngineFetch = async (url: string) => {
      urls.push(url)
      const fromEtherscan = url.startsWith(ETHERSCAN)
      if (fromEtherscan && etherscanReply === 'refuse') {
        return fakeResponse(PAID_PLAN_REFUSAL)
      }
      if (!fromEtherscan && etherscanReply === 'down') {
        return fakeResponse({ status: '0', message: 'NOTOK', result: 'down' })
      }
      if (fromEtherscan && etherscanReply === 'down') {
        return fakeResponse(PAID_PLAN_REFUSAL)
      }
      return url.includes('page=1&')
        ? fakeResponse({ status: '1', message: 'OK', result: [internalRow] })
        : fakeResponse({
            status: '0',
            message: 'No internal transactions found',
            result: []
          })
    }
    const engine = makeEngine({ engineFetch })
    const network = new EthereumNetwork(engine)

    const historySource = {
      fetchTxs: async (): Promise<EthereumNetworkUpdate> => ({
        tokenTxs: new Map([
          [null, { blockHeight: 1000, edgeTransactions: [] }]
        ]),
        server: 'history'
      })
    } as unknown as NetworkAdapter
    network.networkAdapters = [
      historySource,
      new EvmScanAdapter(engine, evmscanConfig(true)),
      new BlockscoutAdapter(engine, {
        type: 'blockscout',
        servers: [BLOCKSCOUT]
      })
    ]

    let update: EthereumNetworkUpdate | undefined
    network.processEthereumNetworkUpdate = (next: EthereumNetworkUpdate) => {
      update = next
    }
    await network.acquireTxs(null)
    return { update, urls }
  }

  it('merges Etherscan rows without asking Blockscout', async function () {
    const { update, urls } = await syncNative('serve')
    const tuple = update?.tokenTxs?.get(null)

    assert.equal(tuple?.includesInternal, true)
    assert.notEqual(tuple?.partial, true)
    assert.lengthOf(tuple?.edgeTransactions ?? [], 1)
    assert.isTrue(urls.every(url => url.startsWith(ETHERSCAN)))
  })

  it('falls back to Blockscout when Etherscan refuses', async function () {
    const { update, urls } = await syncNative('refuse')
    const tuple = update?.tokenTxs?.get(null)

    assert.equal(tuple?.includesInternal, true)
    assert.notEqual(tuple?.partial, true)
    assert.lengthOf(tuple?.edgeTransactions ?? [], 1)
    assert.isTrue(urls.some(url => url.startsWith(BLOCKSCOUT)))
  })

  it('marks the pass partial when both refuse', async function () {
    const { update } = await syncNative('down')
    const tuple = update?.tokenTxs?.get(null)

    assert.equal(tuple?.partial, true)
    assert.notEqual(tuple?.includesInternal, true)
  })
})
