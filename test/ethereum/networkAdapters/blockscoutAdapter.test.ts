import { assert } from 'chai'
import { describe, it } from 'mocha'

import { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import {
  BlockscoutAdapter,
  BlockscoutAdapterConfig
} from '../../../src/ethereum/networkAdapters/BlockscoutAdapter'
import { RateLimitError } from '../../../src/ethereum/networkAdapters/networkAdapterTypes'

const HOSTED = 'https://api.blockscout.com'
const INSTANCE = 'https://robinhoodchain.blockscout.com'

function makeAdapter(
  servers: string[],
  blockscoutApiKey?: string | string[]
): {
  adapter: BlockscoutAdapter
  config: BlockscoutAdapterConfig
  warnings: string[]
} {
  const warnings: string[] = []
  const engine = {
    initOptions: { blockscoutApiKey },
    warn(message: string) {
      warnings.push(message)
    }
  }
  const config: BlockscoutAdapterConfig = { type: 'blockscout', servers }
  const adapter = new BlockscoutAdapter(
    engine as unknown as EthereumEngine,
    config
  )
  return { adapter, config, warnings }
}

describe('BlockscoutAdapter without a blockscoutApiKey', function () {
  it('drops the hosted API and keeps an instance', function () {
    const { adapter, warnings } = makeAdapter([HOSTED, INSTANCE])

    assert.deepEqual(adapter.config.servers, [INSTANCE])
    assert.lengthOf(warnings, 1)
    assert.isNotNull(adapter.fetchInternalTxs)
  })

  it('treats an empty string and an empty list as no key', function () {
    for (const key of ['', []]) {
      const { adapter } = makeAdapter([HOSTED, INSTANCE], key)
      assert.deepEqual(adapter.config.servers, [INSTANCE])
    }
  })

  it('leaves the waterfall when no server is left', function () {
    const { adapter } = makeAdapter([HOSTED])

    assert.deepEqual(adapter.config.servers, [])
    assert.isNull(adapter.fetchBlockheight)
    assert.isNull(adapter.fetchInternalTxs)
    assert.isNull(adapter.fetchTxs)
  })

  it('does not write through to the shared config', function () {
    const { config } = makeAdapter([HOSTED, INSTANCE])

    assert.deepEqual(config.servers, [HOSTED, INSTANCE])
  })
})

describe('BlockscoutAdapter with a blockscoutApiKey', function () {
  it('keeps the hosted API', function () {
    const { adapter, warnings } = makeAdapter([HOSTED, INSTANCE], 'key')

    assert.deepEqual(adapter.config.servers, [HOSTED, INSTANCE])
    assert.lengthOf(warnings, 0)
    assert.isNotNull(adapter.fetchInternalTxs)
  })
})

type EngineFetch = EthereumEngine['engineFetch']

/**
 * An adapter whose engine can serve a real `fetchInternalTxs` call. Each test
 * passes its own server, because the throttle cooldown is shared by every
 * adapter on the same server list for the life of the process.
 */
function makeFetchingAdapter(
  server: string,
  engineFetch: EngineFetch
): BlockscoutAdapter {
  const engine = {
    currencyInfo: { currencyCode: 'ETH' },
    engineFetch,
    error: () => undefined,
    initOptions: {},
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { chainParams: { chainId: 4663 } },
    walletLocalData: {
      publicKey: '0x3e339531147F9bBf5438a0357E59Da4CaaEaD2Ef'
    },
    warn: () => undefined
  } as unknown as EthereumEngine
  return new BlockscoutAdapter(engine, {
    type: 'blockscout',
    servers: [server]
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
  throw new Error('Expected the request to reject')
}

describe('BlockscoutAdapter fetchInternalTxs', function () {
  it('answers an empty history as a complete internal list', async function () {
    const server = 'https://empty.blockscout.example'
    const adapter = makeFetchingAdapter(server, async () =>
      fakeResponse({
        message: 'No internal transactions found',
        result: [],
        status: '0'
      })
    )
    if (adapter.fetchInternalTxs == null) throw new Error('No method')

    const update = await adapter.fetchInternalTxs({
      startBlock: 100,
      startDate: 0,
      tokenId: null
    })
    const tuple = update.tokenTxs?.get(null)
    assert.equal(update.server, server)
    assert.deepEqual(tuple, {
      blockHeight: 100,
      edgeTransactions: [],
      includesInternal: true
    })
  })

  it('pauses after a throttle reply without asking again', async function () {
    this.timeout(20000)

    let calls = 0
    const adapter = makeFetchingAdapter(
      'https://throttled.blockscout.example',
      async () => {
        ++calls
        return fakeResponse({
          message: 'Too many requests. Increase limits now',
          result: null,
          status: '0'
        })
      }
    )
    if (adapter.fetchInternalTxs == null) throw new Error('No method')

    const first = await rejectionOf(
      adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
    )
    assert.instanceOf(first, RateLimitError)
    const callsAfterThrottle = calls

    const second = await rejectionOf(
      adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
    )
    assert.match(second.message, /paused \d+s after a rate limit/)
    assert.equal(calls, callsAfterThrottle)
  })
})
