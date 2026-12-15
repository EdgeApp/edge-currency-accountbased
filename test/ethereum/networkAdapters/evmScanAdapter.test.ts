import { assert } from 'chai'
import { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { asEthereumInfoPayload } from '../../../src/ethereum/ethereumTypes'
import { BlockscoutAdapter } from '../../../src/ethereum/networkAdapters/BlockscoutAdapter'
import {
  EvmScanAdapter,
  EvmScanAdapterConfig,
  isEvmScanKeyRefusalResponse,
  usableApiKeys
} from '../../../src/ethereum/networkAdapters/EvmScanAdapter'
import {
  EvmScanKeyRefusalError,
  RateLimitError
} from '../../../src/ethereum/networkAdapters/networkAdapterTypes'

type EngineFetch = EthereumEngine['engineFetch']

const ETHERSCAN = 'https://api.etherscan.io'
const INSTANCE = 'https://robinhoodchain.blockscout.com'
const ADDRESS = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'

// Captured 2026-12-15 from a keyless
// https://api.etherscan.io/v2/api?chainid=4663&module=proxy&action=eth_blockNumber
// (the same reply comes back for txlistinternal, balance and
// eth_sendRawTransaction on that chain):
const ETHERSCAN_PLAN_REFUSAL = {
  message: 'NOTOK',
  result:
    'Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage. https://etherscan.io/apis',
  status: '0'
} as const

// Captured 2026-12-15 from
// https://etc.blockscout.com/api?module=proxy&action=eth_sendRawTransaction:
const BLOCKSCOUT_UNKNOWN_MODULE = {
  message: 'Unknown module',
  result: null,
  status: '0'
} as const

const signedTx: EdgeTransaction = {
  signedTx: '0xf86b',
  tokenId: null,
  txid: '0xabc'
} as unknown as EdgeTransaction

describe('EvmScanAdapter broadcast', function () {
  it('fails on a plan refusal instead of reporting a send', async function () {
    const adapter = new EvmScanAdapter(
      makeEngine(async () => fakeResponse(ETHERSCAN_PLAN_REFUSAL)),
      { type: 'evmscan', servers: [ETHERSCAN] }
    )

    const error = await rejectionOf(adapter.broadcast(signedTx))
    assert.match(error.message, /refused the broadcast/)
    assert.match(error.message, /Free API access is not supported/)
  })

  it('fails on a Blockscout envelope, which it inherits', async function () {
    const adapter = new BlockscoutAdapter(
      makeEngine(async () => fakeResponse(BLOCKSCOUT_UNKNOWN_MODULE)),
      { type: 'blockscout', servers: [INSTANCE] }
    )

    const error = await rejectionOf(adapter.broadcast(signedTx))
    assert.match(error.message, /refused the broadcast: Unknown module/)
  })

  it('still accepts a JSON-RPC transaction id', async function () {
    const adapter = new EvmScanAdapter(
      makeEngine(async () =>
        fakeResponse({ id: 1, jsonrpc: '2.0', result: '0xabc' })
      ),
      { type: 'evmscan', servers: [ETHERSCAN] }
    )

    // `broadcastResponseHandler` passes the JSON-RPC body through as is:
    const { result } = await adapter.broadcast(signedTx)
    assert.propertyVal(result, 'result', '0xabc')
  })
})

describe('EvmScanAdapter internalTxsSupport', function () {
  const optedIn: EvmScanAdapterConfig = {
    type: 'evmscan',
    servers: [ETHERSCAN],
    internalTxsSupport: true
  }
  const noFetch: EngineFetch = async () => {
    throw new Error('no request expected')
  }

  it('leaves fetchInternalTxs out unless the config opts in', function () {
    const adapter = new EvmScanAdapter(makeEngine(noFetch), {
      type: 'evmscan',
      servers: [ETHERSCAN]
    })
    assert.isNull(adapter.fetchInternalTxs)

    const optedInAdapter = new EvmScanAdapter(makeEngine(noFetch), optedIn)
    assert.isNotNull(optedInAdapter.fetchInternalTxs)
  })

  it('leaves it out on etherscan.io without a usable key', function () {
    for (const etherscanApiKey of [undefined, '', ' ', [], ['', ' ']]) {
      const adapter = new EvmScanAdapter(
        makeEngine(noFetch, { etherscanApiKey }),
        optedIn
      )
      assert.isNull(adapter.fetchInternalTxs, JSON.stringify(etherscanApiKey))
    }
    const listed = new EvmScanAdapter(
      makeEngine(noFetch, { etherscanApiKey: ['', 'test-api-key'] }),
      optedIn
    )
    assert.isNotNull(listed.fetchInternalTxs)
  })

  it('keeps it for a keyless server other than etherscan.io', function () {
    const adapter = new EvmScanAdapter(makeEngine(noFetch, {}), {
      ...optedIn,
      servers: [INSTANCE]
    })
    assert.isNotNull(adapter.fetchInternalTxs)
  })

  it('leaves it out without a server or with internal txs disabled', function () {
    const serverless = new EvmScanAdapter(makeEngine(noFetch), {
      ...optedIn,
      servers: []
    })
    assert.isNull(serverless.fetchInternalTxs)

    const disabled = new EvmScanAdapter(
      makeEngine(noFetch, {
        etherscanApiKey: 'test-api-key',
        disableEvmScanInternal: true
      }),
      optedIn
    )
    assert.isNull(disabled.fetchInternalTxs)
  })

  it('returns txlistinternal rows marked as including internal', async function () {
    const urls: string[] = []
    // A row in Etherscan's txlistinternal shape, carrying the transaction
    // hash field and value of the 4663 row captured from Blockscout
    // (evmScanResponse.test.ts). No live Etherscan 4663 row exists without a
    // paid key; the nettest pins that shape once one is configured.
    const row = {
      blockNumber: '1201',
      contractAddress: '',
      errCode: '',
      from: '0x1111111111111111111111111111111111111111',
      gas: '0',
      gasUsed: '0',
      input: '',
      isError: '0',
      timeStamp: '1756857600',
      to: ADDRESS.toLowerCase(),
      transactionHash:
        '0x7db4000000000000000000000000000000000000000000000000000000000001',
      type: 'call',
      value: '11497349198206467'
    }
    const adapter = new EvmScanAdapter(
      makeEngine(async uri => {
        urls.push(String(uri))
        // `getAllTxsEthscan` pages until a page comes back empty:
        return fakeResponse(
          urls.length === 1
            ? { message: 'OK', result: [row], status: '1' }
            : {
                message: 'No internal transactions found',
                result: [],
                status: '0'
              }
        )
      }),
      optedIn
    )
    if (adapter.fetchInternalTxs == null) assert.fail('expected the opt-in')

    const update = await adapter.fetchInternalTxs({
      startBlock: 1000,
      startDate: 0,
      tokenId: null
    })

    assert.lengthOf(urls, 2)
    assert.include(urls[0], 'action=txlistinternal')
    assert.include(urls[0], 'startblock=1000')
    const tuple = update.tokenTxs?.get(null)
    if (tuple == null) return assert.fail('expected a native tuple')
    assert.isTrue(tuple.includesInternal)
    assert.equal(update.blockHeight, 1201)
    assert.lengthOf(tuple.edgeTransactions, 1)
    assert.equal(tuple.edgeTransactions[0].nativeAmount, row.value)
    assert.equal(tuple.edgeTransactions[0].txid, row.transactionHash)
  })

  it('rejects on a plan refusal without retrying it as a rate limit', async function () {
    let calls = 0
    // A chain of its own: the pause this sets is shared by every adapter on
    // the same chain and servers.
    const engine = makeEngine(
      async () => {
        ++calls
        return fakeResponse(ETHERSCAN_PLAN_REFUSAL)
      },
      { etherscanApiKey: 'test-api-key', chainId: 46631 }
    )
    const adapter = new EvmScanAdapter(engine, optedIn)
    if (adapter.fetchInternalTxs == null) assert.fail('expected the opt-in')

    const error = await rejectionOf(
      adapter.fetchInternalTxs({ startBlock: 0, startDate: 0, tokenId: null })
    )
    assert.instanceOf(error, EvmScanKeyRefusalError)
    assert.notInstanceOf(error, RateLimitError)
    assert.equal(calls, 1)
  })

  it('keeps the flag through the info-server payload cleaner', function () {
    const { networkAdapterConfigs } = asEthereumInfoPayload({
      networkAdapterConfigs: [optedIn]
    })
    assert.deepEqual(networkAdapterConfigs, [
      {
        type: 'evmscan',
        servers: [ETHERSCAN],
        ethBalCheckerContract: undefined,
        internalTxsSupport: true
      }
    ])
  })
})

describe('EvmScanAdapter API keys', function () {
  it('counts only non-blank strings, trimmed', function () {
    assert.deepEqual(usableApiKeys(undefined), [])
    assert.deepEqual(usableApiKeys(''), [])
    assert.deepEqual(usableApiKeys('  '), [])
    assert.deepEqual(usableApiKeys([]), [])
    assert.deepEqual(usableApiKeys(['', ' ', 7]), [])
    assert.deepEqual(usableApiKeys(' a '), ['a'])
    assert.deepEqual(usableApiKeys(['a', '', 'b ']), ['a', 'b'])
  })

  it('classifies key and plan refusals, not throttles', function () {
    assert.isTrue(isEvmScanKeyRefusalResponse(ETHERSCAN_PLAN_REFUSAL))
    // Captured 2026-12-15 from a keyless
    // https://api.etherscan.io/v2/api?chainid=1 call:
    assert.isTrue(
      isEvmScanKeyRefusalResponse({
        message: 'NOTOK',
        result: 'Missing/Invalid API Key',
        status: '0'
      })
    )
    assert.isFalse(
      isEvmScanKeyRefusalResponse({
        message: 'NOTOK',
        result: 'Max calls per sec rate limit reached (5/sec)',
        status: '0'
      })
    )
    assert.isFalse(isEvmScanKeyRefusalResponse(BLOCKSCOUT_UNKNOWN_MODULE))
  })
})

function makeEngine(
  engineFetch: EngineFetch,
  opts: {
    chainId?: number
    etherscanApiKey?: string | string[]
    disableEvmScanInternal?: boolean
  } = { etherscanApiKey: 'test-api-key' }
): EthereumEngine {
  const { chainId = 4663, etherscanApiKey, disableEvmScanInternal } = opts
  return {
    allTokensMap: {},
    currencyInfo: {
      currencyCode: 'ETH',
      denominations: [{ multiplier: '1000000000000000000', name: 'ETH' }],
      pluginId: 'robinhood'
    },
    engineFetch,
    error: () => undefined,
    initOptions: { etherscanApiKey },
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { chainParams: { chainId }, disableEvmScanInternal },
    walletId: 'wallet',
    walletLocalData: { publicKey: ADDRESS },
    warn: () => undefined
  } as unknown as EthereumEngine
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
