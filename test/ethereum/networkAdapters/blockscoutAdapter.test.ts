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

describe('BlockscoutAdapter transaction history', function () {
  const address = '0x3e339531147f9bbf5438a0357e59da4caaead2ef'
  const internalRow = {
    blockNumber: '35308086',
    contractAddress: '',
    from: '0x1111111111111111111111111111111111111111',
    gas: '0',
    gasUsed: '0',
    isError: '0',
    timeStamp: '1765000000',
    to: address,
    transactionHash:
      '0x70e4950b5991c9419eff70ea2478c7ae55c5c58adcc3da237d5889394f8fdf62',
    value: '1000000000000000'
  }

  function makeFetchingAdapter(
    reply: (url: string) => unknown,
    options: {
      initOptions?: object
      chainId?: number
      servers?: string[]
      urls?: string[]
    } = {}
  ): BlockscoutAdapter {
    const {
      chainId = 4663,
      initOptions = {},
      servers = [INSTANCE],
      urls = []
    } = options
    const engine = {
      allTokensMap: {},
      currencyInfo: {
        currencyCode: 'ETH',
        denominations: [{ multiplier: '1000000000000000000', name: 'ETH' }]
      },
      async engineFetch(url: string) {
        urls.push(url)
        return { json: async () => reply(url), ok: true }
      },
      error: () => undefined,
      initOptions,
      log: Object.assign(() => undefined, { warn: () => undefined }),
      networkInfo: { chainParams: { chainId } },
      walletId: 'wallet-id',
      walletLocalData: { publicKey: address },
      warn: () => undefined
    }
    return new BlockscoutAdapter(engine as unknown as EthereumEngine, {
      type: 'blockscout',
      servers
    })
  }

  const keys = {
    blockscoutApiKey: 'blockscout-key',
    etherscanApiKey: 'etherscan-key'
  }
  const blockHeightReply = { message: 'OK', result: '0x10', status: '1' }

  it('sends an instance no key, even with etherscanApiKey set', async function () {
    const urls: string[] = []
    const adapter = makeFetchingAdapter(
      url =>
        url.includes('eth_block_number')
          ? blockHeightReply
          : {
              message: 'No internal transactions found',
              result: [],
              status: '0'
            },
      { initOptions: keys, urls }
    )
    if (adapter.fetchBlockheight == null || adapter.fetchInternalTxs == null) {
      throw new Error('Expected a method')
    }

    await adapter.fetchBlockheight()
    await adapter.fetchInternalTxs({
      startBlock: 0,
      startDate: 0,
      tokenId: null
    })

    assert.isAbove(urls.length, 1)
    for (const url of urls) {
      assert.isTrue(url.startsWith(INSTANCE))
      assert.notInclude(url, 'apikey=')
    }
  })

  it('sends the hosted API only blockscoutApiKey', async function () {
    const urls: string[] = []
    const adapter = makeFetchingAdapter(() => blockHeightReply, {
      initOptions: keys,
      servers: [HOSTED],
      urls
    })
    if (adapter.fetchBlockheight == null) throw new Error('Expected a method')

    await adapter.fetchBlockheight()

    assert.lengthOf(urls, 1)
    assert.include(urls[0], 'apikey=blockscout-key')
    assert.notInclude(urls[0], 'etherscan-key')
  })

  it('pauses both servers after a throttle, though their keys differ', async function () {
    // Its own chain, so the module-wide cooldown starts clear
    const chainId = 4663001
    const servers = [HOSTED, INSTANCE]
    const throttled = makeFetchingAdapter(
      () => ({ message: 'Too many requests', result: null, status: '0' }),
      { chainId, initOptions: keys, servers }
    )
    // eslint-disable-next-line @typescript-eslint/dot-notation
    throttled['rateLimitRetries'] = 0
    if (throttled.fetchInternalTxs == null) throw new Error('Expected a method')
    const firstError = await throttled
      .fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
      .then(
        () => undefined,
        (error: unknown) => error
      )
    assert.instanceOf(firstError, RateLimitError)

    const urls: string[] = []
    const next = makeFetchingAdapter(
      () => ({
        message: 'No internal transactions found',
        result: [],
        status: '0'
      }),
      { chainId, initOptions: keys, servers, urls }
    )
    if (next.fetchInternalTxs == null) throw new Error('Expected a method')
    const error = await next
      .fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
      .then(
        () => undefined,
        (error: unknown) => error
      )

    assert.instanceOf(error, Error)
    assert.match(error.message, /paused \d+s after a rate limit/)
    assert.lengthOf(urls, 0)
  })

  it('drops only the hosted API after it rejects blockscoutApiKey', async function () {
    // Its own chain, so the module-wide cooldown starts clear
    const chainId = 4663002
    const servers = [HOSTED, INSTANCE]
    const noInternal = {
      message: 'No internal transactions found',
      result: [],
      status: '0'
    }
    const invalidKey = {
      message: 'NOTOK',
      result: 'Invalid API Key (#err2)|1',
      status: '0'
    }
    // The instance fails too, so this call asks both servers in either order
    const firstUrls: string[] = []
    const rejected = makeFetchingAdapter(
      url =>
        url.startsWith(HOSTED)
          ? invalidKey
          : { message: 'NOTOK', result: 'Internal error', status: '0' },
      { chainId, initOptions: keys, servers, urls: firstUrls }
    )
    if (rejected.fetchInternalTxs == null) throw new Error('Expected a method')
    await rejected
      .fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
      .then(
        () => assert.fail('Expected the request to reject'),
        () => undefined
      )
    assert.isTrue(firstUrls.some(url => url.startsWith(HOSTED)))

    // Every later sync on the chain asks the instance alone, and succeeds
    const urls: string[] = []
    const next = makeFetchingAdapter(
      url => (url.startsWith(HOSTED) ? invalidKey : noInternal),
      { chainId, initOptions: keys, servers, urls }
    )
    if (next.fetchInternalTxs == null) throw new Error('Expected a method')
    for (let i = 0; i < 8; i++) {
      const update = await next.fetchInternalTxs({
        startBlock: 0,
        startDate: 0,
        tokenId: null
      })
      assert.equal(update.server, INSTANCE)
    }

    assert.lengthOf(urls, 8)
    for (const url of urls) assert.isTrue(url.startsWith(INSTANCE))
  })

  it('serves internal transactions marked as internal', async function () {
    const adapter = makeFetchingAdapter(url =>
      url.includes('page=1&')
        ? { message: 'OK', result: [internalRow], status: '1' }
        : { message: 'No internal transactions found', result: [], status: '0' }
    )
    if (adapter.fetchInternalTxs == null) throw new Error('Expected a method')

    const update = await adapter.fetchInternalTxs({
      startBlock: 0,
      startDate: 0,
      tokenId: null
    })

    const tuple = update.tokenTxs?.get(null)
    assert.isTrue(tuple?.includesInternal)
    assert.deepEqual(
      tuple?.edgeTransactions.map(tx => tx.txid),
      [internalRow.transactionHash]
    )
    assert.equal(update.blockHeight, 35308086)
    assert.equal(update.server, INSTANCE)
  })

  it('leaves internal transactions out of the native history', async function () {
    const adapter = makeFetchingAdapter(() => ({
      message: 'No transactions found',
      result: [],
      status: '0'
    }))
    if (adapter.fetchTxs == null) throw new Error('Expected a method')

    const update = await adapter.fetchTxs({
      startBlock: 0,
      startDate: 0,
      tokenId: null
    })

    assert.isFalse(update.tokenTxs?.get(null)?.includesInternal)
  })
})
