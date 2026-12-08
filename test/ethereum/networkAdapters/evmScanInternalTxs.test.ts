// `EvmScanAdapter` and `BlockscoutAdapter` import each other through
// `EthereumNetwork`; entering that cycle at `EvmScanAdapter` leaves the base
// class undefined, so load it from the network side when this file runs first.
import '../../../src/ethereum/EthereumNetwork'

import { assert } from 'chai'
import { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { asEthereumInfoPayload } from '../../../src/ethereum/ethereumTypes'
import {
  EvmScanAdapter,
  EvmScanAdapterConfig
} from '../../../src/ethereum/networkAdapters/EvmScanAdapter'
import {
  EvmScanAccessError,
  RateLimitError
} from '../../../src/ethereum/networkAdapters/networkAdapterTypes'

type EngineFetch = EthereumEngine['engineFetch']

const ETHERSCAN = 'https://api.etherscan.io'
const ADDRESS = '0x3e339531147f9bbf5438a0357e59da4caaead2ef'
const CONTRACT = '0x1111111111111111111111111111111111111111'
const INTERNAL_TXID =
  '0x70e4950b5991c9419eff70ea2478c7ae55c5c58adcc3da237d5889394f8fdf62'
const REGULAR_TXID =
  '0x2222222222222222222222222222222222222222222222222222222222222222'

const internalRow = {
  blockNumber: '35308086',
  contractAddress: '',
  from: CONTRACT,
  gas: '0',
  gasUsed: '0',
  hash: INTERNAL_TXID,
  isError: '0',
  timeStamp: '1765000000',
  to: ADDRESS,
  value: '1000000000000000'
}

const regularRow = {
  blockNumber: '35300000',
  from: CONTRACT,
  gas: '21000',
  gasPrice: '1000000000',
  gasUsed: '21000',
  hash: REGULAR_TXID,
  isError: '0',
  nonce: '3',
  timeStamp: '1764990000',
  to: ADDRESS,
  value: '2000000000000000'
}

const noInternal = {
  message: 'No internal transactions found',
  result: [],
  status: '0'
}
const noTxs = { message: 'No transactions found', result: [], status: '0' }
const freePlan = {
  message: 'NOTOK',
  result:
    'Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage. https://etherscan.io/apis',
  status: '0'
}

const invalidKey = {
  message: 'NOTOK',
  result: 'Invalid API Key (#err2)|1',
  status: '0'
}

interface Harness {
  adapter: EvmScanAdapter
  chainId: number
  errors: string[]
  urls: string[]
  warnings: string[]
}

// The internal-transaction cooldown is shared by every adapter on the same
// chain and servers, so each harness gets its own chain to start clear.
let nextChainId = 4663

function makeAdapter(
  config: Partial<EvmScanAdapterConfig>,
  reply: (url: string) => unknown,
  initOptions: object = { etherscanApiKey: 'test-api-key' },
  networkInfo: object = {}
): Harness {
  const chainId = nextChainId++
  const errors: string[] = []
  const urls: string[] = []
  const warnings: string[] = []
  const engineFetch: EngineFetch = async (url: string) => {
    urls.push(url)
    return fakeResponse(reply(url))
  }
  const engine = {
    allTokensMap: {},
    currencyInfo: {
      currencyCode: 'ETH',
      denominations: [{ multiplier: '1000000000000000000', name: 'ETH' }]
    },
    engineFetch,
    error(message: string) {
      errors.push(message)
    },
    initOptions,
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { chainParams: { chainId }, ...networkInfo },
    walletId: 'wallet-id',
    walletLocalData: { publicKey: ADDRESS },
    warn(message: string) {
      warnings.push(message)
    }
  } as unknown as EthereumEngine
  const adapter = new EvmScanAdapter(engine, {
    type: 'evmscan',
    servers: [ETHERSCAN],
    ...config
  })
  return { adapter, chainId, errors, urls, warnings }
}

describe('EvmScanAdapter internal transactions', function () {
  it('does not serve them without servesInternalTxs', function () {
    const { adapter } = makeAdapter({}, () => noTxs)
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('does not serve them from an empty server list', function () {
    const { adapter } = makeAdapter(
      { servers: [], servesInternalTxs: true },
      () => noTxs
    )
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('does not serve them on a chain that sets disableEvmScanInternal', function () {
    const { adapter } = makeAdapter(
      { servesInternalTxs: true },
      () => noTxs,
      {
        etherscanApiKey: 'test-api-key'
      },
      { disableEvmScanInternal: true }
    )
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('pages txlistinternal and marks the rows as internal', async function () {
    const { adapter, chainId, urls } = makeAdapter(
      { servesInternalTxs: true },
      url =>
        url.includes('page=1&')
          ? { message: 'OK', result: [internalRow], status: '1' }
          : noInternal
    )
    if (adapter.fetchInternalTxs == null) throw new Error('Expected a method')

    const update = await adapter.fetchInternalTxs({
      startBlock: 100,
      startDate: 0,
      tokenId: null
    })

    assert.lengthOf(urls, 2)
    assert.isTrue(
      urls[0].startsWith(
        `${ETHERSCAN}/v2/api?chainid=${chainId}&action=txlistinternal&module=account&address=${ADDRESS}&startblock=100&`
      ),
      urls[0]
    )
    assert.include(urls[0], 'page=1&')
    assert.include(urls[1], 'action=txlistinternal')
    assert.include(urls[1], 'page=2&')

    const tuple = update.tokenTxs?.get(null)
    if (tuple == null) throw new Error('Expected a native tuple')
    assert.lengthOf(tuple.edgeTransactions, 1)
    assert.equal(tuple.edgeTransactions[0].txid, INTERNAL_TXID)
    assert.equal(tuple.edgeTransactions[0].nativeAmount, internalRow.value)
    assert.isTrue(tuple.includesInternal)
    assert.equal(tuple.blockHeight, 100)
    assert.equal(update.blockHeight, 35308086)
    assert.equal(update.server, ETHERSCAN)
  })

  it('fails once, without a retry or an error log, on the free-plan reply', async function () {
    const { adapter, errors, urls, warnings } = makeAdapter(
      { servesInternalTxs: true },
      () => freePlan
    )
    if (adapter.fetchInternalTxs == null) throw new Error('Expected a method')

    const error = await rejectionOf(
      adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
    )

    const { message } = error
    assert.isFalse(error instanceof RateLimitError)
    assert.isTrue(error instanceof EvmScanAccessError)
    assert.equal(
      message,
      `Unexpected response from ${ETHERSCAN} for action 'txlistinternal': 0 NOTOK: ${freePlan.result}`
    )
    assert.lengthOf(urls, 1)
    assert.deepEqual(errors, [])
    assert.deepEqual(warnings, [message])
  })

  it('pauses every wallet on the chain after a key rejection', async function () {
    const first = makeAdapter({ servesInternalTxs: true }, () => freePlan)
    if (first.adapter.fetchInternalTxs == null) {
      throw new Error('Expected a method')
    }
    await rejectionOf(
      first.adapter.fetchInternalTxs({
        startBlock: 0,
        startDate: 0,
        tokenId: null
      })
    )

    // A second wallet on the same chain and servers
    nextChainId = first.chainId
    const second = makeAdapter({ servesInternalTxs: true }, () => noInternal)
    if (second.adapter.fetchInternalTxs == null) {
      throw new Error('Expected a method')
    }
    const error = await rejectionOf(
      second.adapter.fetchInternalTxs({
        startBlock: 0,
        startDate: 0,
        tokenId: null
      })
    )

    assert.match(error.message, /paused \d+s after a rate limit/)
    assert.lengthOf(second.urls, 0)

    // Another chain on the same servers is not paused
    const other = makeAdapter({ servesInternalTxs: true }, () => noInternal)
    if (other.adapter.fetchInternalTxs == null) {
      throw new Error('Expected a method')
    }
    await other.adapter.fetchInternalTxs({
      startBlock: 0,
      startDate: 0,
      tokenId: null
    })
    assert.lengthOf(other.urls, 1)
  })

  it('pauses every wallet on the chain after a rate limit', async function () {
    const first = makeAdapter({ servesInternalTxs: true }, () => ({
      message: 'NOTOK',
      result: 'Max calls per sec rate limit reached (3/sec)',
      status: '0'
    }))
    // eslint-disable-next-line @typescript-eslint/dot-notation
    first.adapter['rateLimitRetries'] = 0
    if (first.adapter.fetchInternalTxs == null) {
      throw new Error('Expected a method')
    }
    const firstError = await rejectionOf(
      first.adapter.fetchInternalTxs({
        startBlock: 0,
        startDate: 0,
        tokenId: null
      })
    )
    assert.isTrue(firstError instanceof RateLimitError)

    nextChainId = first.chainId
    const second = makeAdapter({ servesInternalTxs: true }, () => noInternal)
    if (second.adapter.fetchInternalTxs == null) {
      throw new Error('Expected a method')
    }
    const error = await rejectionOf(
      second.adapter.fetchInternalTxs({
        startBlock: 0,
        startDate: 0,
        tokenId: null
      })
    )

    assert.match(error.message, /paused \d+s after a rate limit/)
    assert.lengthOf(second.urls, 0)
  })

  it('fails without a fetch, then pauses, when etherscanApiKey is missing', async function () {
    const { adapter, urls } = makeAdapter(
      { servesInternalTxs: true },
      () => noInternal,
      {}
    )
    if (adapter.fetchInternalTxs == null) throw new Error('Expected a method')

    const error = await rejectionOf(
      adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
    )

    assert.isTrue(error instanceof EvmScanAccessError)
    assert.equal(error.message, 'Missing etherscanApiKey for etherscan.io')
    assert.lengthOf(urls, 0)

    const again = await rejectionOf(
      adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
    )
    assert.match(again.message, /paused \d+s after a rate limit/)
  })

  it('pauses a rejected key without pausing the other keys', async function () {
    const reply = (url: string): unknown =>
      url.includes('apikey=bad-key') ? invalidKey : noInternal
    const first = makeAdapter({ servesInternalTxs: true }, reply, {
      etherscanApiKey: ['bad-key']
    })
    if (first.adapter.fetchInternalTxs == null) {
      throw new Error('Expected a method')
    }
    const firstError = await rejectionOf(
      first.adapter.fetchInternalTxs({
        startBlock: 0,
        startDate: 0,
        tokenId: null
      })
    )
    assert.isTrue(firstError instanceof EvmScanAccessError)

    // The same chain with a second, working key still asks
    nextChainId = first.chainId
    const second = makeAdapter({ servesInternalTxs: true }, () => noInternal, {
      etherscanApiKey: ['bad-key', 'good-key']
    })
    if (second.adapter.fetchInternalTxs == null) {
      throw new Error('Expected a method')
    }
    await second.adapter.fetchInternalTxs({
      startBlock: 0,
      startDate: 0,
      tokenId: null
    })
    assert.lengthOf(second.urls, 1)

    // The same chain with only the rejected key is paused
    nextChainId = first.chainId
    const third = makeAdapter({ servesInternalTxs: true }, reply, {
      etherscanApiKey: ['bad-key']
    })
    if (third.adapter.fetchInternalTxs == null) {
      throw new Error('Expected a method')
    }
    const error = await rejectionOf(
      third.adapter.fetchInternalTxs({
        startBlock: 0,
        startDate: 0,
        tokenId: null
      })
    )
    assert.match(error.message, /paused \d+s after a rate limit/)
    assert.lengthOf(third.urls, 0)
  })

  it('still merges txlist and txlistinternal in fetchTxs', async function () {
    const { adapter, urls } = makeAdapter({ servesInternalTxs: true }, url => {
      if (!url.includes('page=1&')) {
        return url.includes('txlistinternal') ? noInternal : noTxs
      }
      return url.includes('txlistinternal')
        ? { message: 'OK', result: [internalRow], status: '1' }
        : { message: 'OK', result: [regularRow], status: '1' }
    })
    if (adapter.fetchTxs == null) throw new Error('Expected a method')

    const update = await adapter.fetchTxs({
      startBlock: 0,
      startDate: 0,
      tokenId: null
    })

    assert.isTrue(urls.some(url => url.includes('action=txlist&')))
    assert.isTrue(urls.some(url => url.includes('action=txlistinternal&')))
    const tuple = update.tokenTxs?.get(null)
    if (tuple == null) throw new Error('Expected a native tuple')
    assert.isTrue(tuple.includesInternal)
    assert.sameMembers(
      tuple.edgeTransactions.map(tx => tx.txid),
      [REGULAR_TXID, INTERNAL_TXID]
    )
    assert.equal(update.server, ETHERSCAN)
  })
})

describe('EvmScanAdapter key rejections', function () {
  it('logs a rejected key as an error on any request', async function () {
    const { adapter, errors, warnings } = makeAdapter({}, () => invalidKey)

    const error = await rejectionOf(adapter.fetchNonce())

    assert.isTrue(error instanceof EvmScanAccessError)
    assert.deepEqual(errors, [
      `Unexpected response from ${ETHERSCAN} for action 'eth_getTransactionCount': 0 NOTOK: ${invalidKey.result}`
    ])
    assert.deepEqual(warnings, [])
  })

  it('keeps the type of a rejection from fetchTokenBalance and logs it once', async function () {
    const { adapter, errors, warnings } = makeAdapter({}, () => freePlan)

    const error = await rejectionOf(adapter.fetchTokenBalance(null))

    assert.isTrue(error instanceof EvmScanAccessError)
    assert.deepEqual(errors, [])
    assert.deepEqual(warnings, [error.message])
  })
})

describe('EvmScanAdapter broadcast', function () {
  const signedTx = '0xf86c'
  const edgeTransaction = {
    currencyCode: 'ETH',
    signedTx,
    tokenId: null,
    txid: REGULAR_TXID
  } as unknown as EdgeTransaction

  it('rejects the free-plan reply instead of reporting a send', async function () {
    const { adapter, urls } = makeAdapter({}, () => freePlan)
    if (adapter.broadcast == null) throw new Error('Expected a method')

    const error = await rejectionOf(adapter.broadcast(edgeTransaction))

    assert.include(error.message, 'Free API access is not supported')
    assert.lengthOf(urls, 1)
    assert.include(urls[0], `action=eth_sendRawTransaction&hex=${signedTx}`)
  })

  it('rejects any other NOTOK reply instead of reporting a send', async function () {
    const { adapter, errors } = makeAdapter({}, () => ({
      message: 'NOTOK',
      result: 'Error! Missing Or invalid Module name',
      status: '0'
    }))
    if (adapter.broadcast == null) throw new Error('Expected a method')

    const error = await rejectionOf(adapter.broadcast(edgeTransaction))

    assert.include(error.message, "for action 'eth_sendRawTransaction'")
    assert.include(error.message, 'Error! Missing Or invalid Module name')
    assert.isTrue(
      errors.some(message =>
        message.includes('NOTOK: Error! Missing Or invalid Module name')
      )
    )
  })

  it('reports the txid of an accepted send', async function () {
    const { adapter } = makeAdapter({}, () => ({
      id: 1,
      jsonrpc: '2.0',
      result: REGULAR_TXID
    }))
    if (adapter.broadcast == null) throw new Error('Expected a method')

    const { result } = await adapter.broadcast(edgeTransaction)

    assert.equal((result as unknown as { result: string }).result, REGULAR_TXID)
  })
})

describe('EvmScanAdapter makeTxsUpdate', function () {
  it('reports no server and the start block when nothing was fetched', function () {
    const { adapter } = makeAdapter({}, () => noTxs)

    // eslint-disable-next-line @typescript-eslint/dot-notation
    const update = adapter['makeTxsUpdate'](null, 100, [], undefined, {
      includesInternal: false
    })

    assert.equal(update.server, '')
    assert.equal(update.blockHeight, 0)
    const tuple = update.tokenTxs?.get(null)
    assert.equal(tuple?.blockHeight, 100)
    assert.isFalse(tuple?.includesInternal)
  })
})

describe('asEthereumInfoPayload', function () {
  it('keeps servesInternalTxs on a network adapter config', function () {
    const payload = asEthereumInfoPayload({
      networkAdapterConfigs: [
        { type: 'evmscan', servers: [ETHERSCAN], servesInternalTxs: true }
      ]
    })
    assert.deepEqual(payload.networkAdapterConfigs, [
      {
        ethBalCheckerContract: undefined,
        servers: [ETHERSCAN],
        servesInternalTxs: true,
        type: 'evmscan'
      }
    ])
  })
})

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
