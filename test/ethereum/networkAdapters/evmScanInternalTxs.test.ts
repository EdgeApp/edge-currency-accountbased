import { assert } from 'chai'
import { describe, it } from 'mocha'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { asEthereumInfoPayload } from '../../../src/ethereum/ethereumTypes'
import {
  EvmScanAdapter,
  EvmScanAdapterConfig
} from '../../../src/ethereum/networkAdapters/EvmScanAdapter'

type EngineFetch = EthereumEngine['engineFetch']

const ETHERSCAN = 'https://api.etherscan.io'
const ADDRESS = '0x3e339531147F9bBf5438a0357E59Da4CaaEaD2Ef'

/** One `txlistinternal` row in Etherscan's shape */
const INTERNAL_ROW = {
  blockNumber: '1200',
  contractAddress: '',
  errCode: '',
  from: '0x0bd7d308f8e1639fab988df18a8011f41eacad73',
  gas: '2300',
  gasUsed: '0',
  hash: '0x8c2c7e4e3d2b6c5f71a0d1b35f7f4e0c2b66f1d0cbb7a7f1e9fbc1d5e26a3c11',
  input: '',
  isError: '0',
  timeStamp: '1765180800',
  to: ADDRESS.toLowerCase(),
  traceId: '0_1',
  type: 'call',
  value: '1000000000000000'
}

const THROTTLE_REPLY = {
  message: 'NOTOK',
  result: 'Max calls per sec rate limit reached (5/sec)',
  status: '0'
}

describe('EvmScanAdapter internalTxsSource', function () {
  it('leaves internal transactions to other adapters by default', function () {
    const adapter = makeAdapter({ type: 'evmscan', servers: [ETHERSCAN] })
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('answers internal transactions when the config asks', function () {
    const adapter = makeAdapter({
      type: 'evmscan',
      internalTxsSource: true,
      servers: [ETHERSCAN]
    })
    assert.isFunction(adapter.fetchInternalTxs)
  })

  it('stays out on a chain that disables Etherscan internal lists', function () {
    const adapter = makeAdapter(
      { type: 'evmscan', internalTxsSource: true, servers: [ETHERSCAN] },
      { disableEvmScanInternal: true }
    )
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('stays out with no server to ask', function () {
    const adapter = makeAdapter({
      type: 'evmscan',
      internalTxsSource: true,
      servers: []
    })
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('returns the internal list as a complete native-asset update', async function () {
    const urls: string[] = []
    const adapter = makeAdapter(
      { type: 'evmscan', internalTxsSource: true, servers: [ETHERSCAN] },
      {},
      async url => {
        urls.push(url)
        return fakeResponse(
          url.includes('page=1&')
            ? { message: 'OK', result: [INTERNAL_ROW], status: '1' }
            : { message: 'No transactions found', result: [], status: '0' }
        )
      }
    )
    if (adapter.fetchInternalTxs == null) throw new Error('No method')

    const update = await adapter.fetchInternalTxs({
      startBlock: 1000,
      startDate: 0,
      tokenId: null
    })

    assert.isTrue(urls.every(url => url.includes('action=txlistinternal')))
    assert.equal(update.server, ETHERSCAN)
    assert.equal(update.blockHeight, 1200)
    const tuple = update.tokenTxs?.get(null)
    assert.equal(tuple?.blockHeight, 1000)
    assert.isTrue(tuple?.includesInternal)
    assert.deepEqual(
      tuple?.edgeTransactions.map(tx => tx.txid),
      [INTERNAL_ROW.hash]
    )
  })

  it('merges rows of one transaction that land on different pages', async function () {
    const adapter = makeAdapter(
      { type: 'evmscan', internalTxsSource: true, servers: [ETHERSCAN] },
      {},
      async url =>
        fakeResponse(
          url.includes('page=1&')
            ? { message: 'OK', result: [INTERNAL_ROW], status: '1' }
            : url.includes('page=2&')
            ? {
                message: 'OK',
                result: [
                  { ...INTERNAL_ROW, traceId: '0_2', value: '2000000000000000' }
                ],
                status: '1'
              }
            : { message: 'No transactions found', result: [], status: '0' }
        )
    )
    if (adapter.fetchInternalTxs == null) throw new Error('No method')

    const update = await adapter.fetchInternalTxs({
      startBlock: 0,
      startDate: 0,
      tokenId: null
    })
    const txs = update.tokenTxs?.get(null)?.edgeTransactions ?? []
    assert.lengthOf(txs, 1)
    assert.equal(txs[0].nativeAmount, '3000000000000000')
  })

  it('pauses after a throttle reply without asking again', async function () {
    this.timeout(20000)

    let calls = 0
    const adapter = makeAdapter(
      {
        type: 'evmscan',
        internalTxsSource: true,
        servers: ['https://throttled.etherscan.example']
      },
      {},
      async () => {
        ++calls
        return fakeResponse(THROTTLE_REPLY)
      }
    )
    if (adapter.fetchInternalTxs == null) throw new Error('No method')

    await rejectionOf(
      adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
    )
    const callsAfterThrottle = calls

    const second = await rejectionOf(
      adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
    )
    assert.match(second.message, /paused \d+s after a rate limit/)
    assert.include(
      second.message,
      'for chain 4663 from https://throttled.etherscan.example'
    )
    assert.equal(calls, callsAfterThrottle)
  })

  it('asks again a minute after a throttle reply', async function () {
    this.timeout(20000)

    let throttled = true
    let calls = 0
    const adapter = makeAdapter(
      {
        type: 'evmscan',
        internalTxsSource: true,
        servers: ['https://lapse.etherscan.example']
      },
      {},
      async url => {
        ++calls
        return fakeResponse(
          throttled
            ? THROTTLE_REPLY
            : url.includes('page=1&')
            ? { message: 'OK', result: [INTERNAL_ROW], status: '1' }
            : { message: 'No transactions found', result: [], status: '0' }
        )
      }
    )
    if (adapter.fetchInternalTxs == null) throw new Error('No method')

    const realNow = Date.now
    let now = realNow()
    Date.now = () => now
    try {
      await rejectionOf(
        adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
      )
      throttled = false
      now += 59 * 1000
      await rejectionOf(
        adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
      )
      const callsWhilePaused = calls

      now += 2 * 1000
      const update = await adapter.fetchInternalTxs({
        startBlock: 0,
        startDate: 0,
        tokenId: null
      })
      assert.isAbove(calls, callsWhilePaused)
      assert.lengthOf(update.tokenTxs?.get(null)?.edgeTransactions ?? [], 1)
    } finally {
      Date.now = realNow
    }
  })

  it('does not pause after a failure that is not a throttle', async function () {
    let calls = 0
    const adapter = makeAdapter(
      {
        type: 'evmscan',
        internalTxsSource: true,
        servers: ['https://broken.etherscan.example']
      },
      {},
      async () => {
        ++calls
        return fakeResponse({
          message: 'NOTOK',
          result: 'Invalid API Key',
          status: '0'
        })
      }
    )
    if (adapter.fetchInternalTxs == null) throw new Error('No method')

    await rejectionOf(
      adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
    )
    const callsAfterFirst = calls
    const second = await rejectionOf(
      adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
    )
    assert.include(second.message, 'Invalid API Key')
    assert.isAbove(calls, callsAfterFirst)
  })

  it('keeps the pause to one chain and one server list', async function () {
    this.timeout(20000)

    const server = 'https://scoped.etherscan.example'
    const throttledAdapter = makeAdapter(
      { type: 'evmscan', internalTxsSource: true, servers: [server] },
      {},
      async () => fakeResponse(THROTTLE_REPLY)
    )
    if (throttledAdapter.fetchInternalTxs == null) {
      throw new Error('No method')
    }
    await rejectionOf(
      throttledAdapter.fetchInternalTxs({
        startBlock: 0,
        startDate: 0,
        tokenId: null
      })
    )

    const emptyHistory = async (): ReturnType<EngineFetch> =>
      fakeResponse({
        message: 'No transactions found',
        result: [],
        status: '0'
      })
    const otherChain = makeAdapter(
      { type: 'evmscan', internalTxsSource: true, servers: [server] },
      { chainParams: { chainId: 1 } },
      emptyHistory
    )
    const otherServers = makeAdapter(
      {
        type: 'evmscan',
        internalTxsSource: true,
        servers: [server, 'https://other.etherscan.example']
      },
      {},
      emptyHistory
    )
    for (const adapter of [otherChain, otherServers]) {
      if (adapter.fetchInternalTxs == null) throw new Error('No method')
      const update = await adapter.fetchInternalTxs({
        startBlock: 0,
        startDate: 0,
        tokenId: null
      })
      assert.lengthOf(update.tokenTxs?.get(null)?.edgeTransactions ?? [''], 0)
    }
  })

  it('accepts the option from the info server', function () {
    const payload = asEthereumInfoPayload({
      networkAdapterConfigs: [
        { type: 'evmscan', internalTxsSource: true, servers: [ETHERSCAN] }
      ]
    })
    assert.isTrue(payload.networkAdapterConfigs?.[0].internalTxsSource)
  })
})

function makeAdapter(
  config: EvmScanAdapterConfig,
  networkInfo: {
    chainParams?: { chainId: number }
    disableEvmScanInternal?: boolean
  } = {},
  engineFetch: (url: string) => ReturnType<EngineFetch> = async () => {
    throw new Error('Unexpected request')
  }
): EvmScanAdapter {
  const engine = {
    allTokensMap: {},
    currencyInfo: {
      currencyCode: 'ETH',
      denominations: [{ multiplier: '1000000000000000000', name: 'ETH' }]
    },
    engineFetch,
    error: () => undefined,
    initOptions: { etherscanApiKey: 'test-api-key' },
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { chainParams: { chainId: 4663 }, ...networkInfo },
    walletLocalData: { publicKey: ADDRESS },
    warn: () => undefined
  } as unknown as EthereumEngine
  return new EvmScanAdapter(engine, config)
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
  throw new Error('Expected the request to reject')
}
