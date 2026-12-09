import { assert } from 'chai'
import { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { EvmScanAdapter } from '../../../src/ethereum/networkAdapters/EvmScanAdapter'

type EngineFetch = EthereumEngine['engineFetch']

const ETHERSCAN = 'https://api.etherscan.io'
const BASESCAN = 'https://api.basescan.org'

/** Etherscan's answer to a bad key, on any chain (captured 2026-12-08) */
const INVALID_KEY = {
  message: 'NOTOK',
  result: 'Invalid API Key (#err2)',
  status: '0'
}

/** Etherscan's answer to a free key on chain 4663 (captured 2026-12-08) */
const PAID_PLAN_REQUIRED = {
  message: 'NOTOK',
  result:
    'Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage. https://etherscan.io/apis',
  status: '0'
}

const BALANCE = { message: 'OK', result: '123', status: '1' }

const SIGNED_TX = {
  signedTx: '0x01',
  tokenId: null,
  txid: '0x02'
} as unknown as EdgeTransaction

describe('EvmScanAdapter error replies', function () {
  it('still returns the txid of a broadcast Etherscan accepts', async function () {
    const adapter = makeAdapter(async () =>
      fakeResponse({ id: 1, jsonrpc: '2.0', result: '0x02' })
    )
    if (adapter.broadcast == null) throw new Error('No method')

    const results = await adapter.broadcast(SIGNED_TX)
    assert.deepNestedInclude(results, { 'result.result': '0x02' })
  })

  it('cuts a long explanation to 200 characters', async function () {
    const adapter = makeAdapter(async () =>
      fakeResponse({ ...INVALID_KEY, result: 'x'.repeat(300) })
    )

    const error = await rejectionOf(adapter.fetchNonce())
    assert.include(error.message, `: ${'x'.repeat(200)}`)
    assert.notInclude(error.message, 'x'.repeat(201))
  })

  it('masks a key the provider echoes back', async function () {
    const adapter = makeAdapter(async () =>
      fakeResponse({
        ...INVALID_KEY,
        result: `Bad request ${ETHERSCAN}/v2/api?chainid=4663&apikey=test-api-key&module=proxy`
      })
    )

    const error = await rejectionOf(adapter.fetchNonce())
    assert.include(error.message, 'apikey=<redacted>&module=proxy')
    assert.notInclude(error.message, 'test-api-key')
  })

  it('masks an echoed key in the message and in URL-encoded form', async function () {
    const adapter = makeAdapter(async () =>
      fakeResponse({
        message: `NOTOK ${ETHERSCAN}/v2/api?apikey=test-api-key`,
        result: `Bad request apikey%3Dtest-api-key%26module%3Dproxy`,
        status: '0'
      })
    )

    const error = await rejectionOf(adapter.fetchNonce())
    assert.include(error.message, 'apikey=<redacted>')
    assert.include(error.message, 'apikey%3D<redacted>%26module%3Dproxy')
    assert.notInclude(error.message, 'test-api-key')
  })

  it('rejects a broadcast that Etherscan answers with an error', async function () {
    const adapter = makeAdapter(async () => fakeResponse(INVALID_KEY))
    if (adapter.broadcast == null) throw new Error('No method')

    const error = await rejectionOf(adapter.broadcast(SIGNED_TX))
    assert.include(error.message, 'NOTOK')
    assert.include(error.message, 'Invalid API Key')
  })

  it('puts the explanation in the error of every query', async function () {
    const adapter = makeAdapter(async () => fakeResponse(INVALID_KEY))
    const { fetchBlockheight, fetchTxs } = adapter
    if (fetchBlockheight == null || fetchTxs == null) {
      throw new Error('No method')
    }

    for (const promise of [
      fetchBlockheight(),
      adapter.fetchNonce(),
      fetchTxs({ startBlock: 0, startDate: 0, tokenId: null })
    ]) {
      const error = await rejectionOf(promise)
      assert.include(error.message, 'NOTOK')
      assert.include(error.message, 'Invalid API Key')
    }

    // This method wraps every failure in its own message:
    await rejectionOf(adapter.fetchTokenBalance(null))
  })

  it('rejects every query when the key plan does not cover the chain', async function () {
    const adapter = makeAdapter(async () => fakeResponse(PAID_PLAN_REQUIRED))
    const { broadcast, fetchBlockheight, fetchTxs } = adapter
    if (broadcast == null || fetchBlockheight == null || fetchTxs == null) {
      throw new Error('No method')
    }

    for (const promise of [
      broadcast(SIGNED_TX),
      fetchBlockheight(),
      adapter.fetchNonce(),
      fetchTxs({ startBlock: 0, startDate: 0, tokenId: null })
    ]) {
      const error = await rejectionOf(promise)
      assert.include(error.message, 'Free API access is not supported')
    }
    await rejectionOf(adapter.fetchTokenBalance(null))
  })
})

describe('EvmScanAdapter keys a server refused for the chain', function () {
  it('stops asking the server after it refuses the key', async function () {
    let calls = 0
    const adapter = makeAdapter(async () => {
      ++calls
      return fakeResponse(PAID_PLAN_REQUIRED)
    })

    await rejectionOf(adapter.fetchNonce())
    assert.equal(calls, 1)

    const error = await rejectionOf(adapter.fetchNonce())
    assert.include(error.message, 'Free API access is not supported')
    assert.notInclude(error.message, 'test-api-key')
    assert.equal(calls, 1)
  })

  it('keeps asking the other servers in the list', async function () {
    const urls: string[] = []
    const adapter = makeAdapter(
      async url => {
        urls.push(url)
        return fakeResponse(
          url.startsWith(ETHERSCAN) ? PAID_PLAN_REQUIRED : BALANCE
        )
      },
      { servers: [ETHERSCAN, BASESCAN] }
    )

    for (let i = 0; i < 6; ++i) {
      const update = await adapter.fetchTokenBalance(null)
      assert.equal(update.tokenBal?.get(null), '123')
    }
    assert.isAtMost(urls.filter(url => url.startsWith(ETHERSCAN)).length, 1)
  })

  it('keeps using a key the server accepts', async function () {
    const urls: string[] = []
    const adapter = makeAdapter(
      async url => {
        urls.push(url)
        return fakeResponse(
          url.includes('apikey=free') ? PAID_PLAN_REQUIRED : BALANCE
        )
      },
      { etherscanApiKey: ['free', 'paid'] }
    )

    // The paid key answers even the call that finds the free one refused:
    for (let i = 0; i < 20; ++i) {
      const update = await adapter.fetchTokenBalance(null)
      assert.equal(update.tokenBal?.get(null), '123')
    }
    assert.isAtMost(urls.filter(url => url.includes('apikey=free')).length, 1)
  })

  it('fails without a request once every key is refused', async function () {
    const urls: string[] = []
    const adapter = makeAdapter(
      async url => {
        urls.push(url)
        return fakeResponse(PAID_PLAN_REQUIRED)
      },
      { etherscanApiKey: ['first', 'second'] }
    )

    const error = await rejectionOf(adapter.fetchNonce())
    assert.include(error.message, 'Free API access is not supported')
    assert.lengthOf(urls, 2)
    assert.isTrue(urls.some(url => url.includes('apikey=first')))
    assert.isTrue(urls.some(url => url.includes('apikey=second')))

    const again = await rejectionOf(adapter.fetchNonce())
    assert.include(again.message, 'Free API access is not supported')
    assert.notInclude(again.message, 'first')
    assert.notInclude(again.message, 'second')
    assert.lengthOf(urls, 2)
  })

  it('asks once for a key listed twice', async function () {
    const urls: string[] = []
    const adapter = makeAdapter(
      async url => {
        urls.push(url)
        return fakeResponse(PAID_PLAN_REQUIRED)
      },
      { etherscanApiKey: ['twice', 'twice'] }
    )

    const error = await rejectionOf(adapter.fetchNonce())
    assert.include(error.message, 'Free API access is not supported')
    assert.lengthOf(urls, 1)
  })

  it('asks again after the refusal lapses', async function () {
    let calls = 0
    const adapter = makeAdapter(async () => {
      ++calls
      return fakeResponse(PAID_PLAN_REQUIRED)
    })
    const realNow = Date.now
    let now = realNow()
    Date.now = () => now
    try {
      await rejectionOf(adapter.fetchNonce())
      now += 29 * 60 * 1000
      await rejectionOf(adapter.fetchNonce())
      assert.equal(calls, 1)

      now += 2 * 60 * 1000
      await rejectionOf(adapter.fetchNonce())
      assert.equal(calls, 2)
    } finally {
      Date.now = realNow
    }
  })

  it('treats an unset key the same way', async function () {
    const urls: string[] = []
    const adapter = makeAdapter(
      async url => {
        urls.push(url)
        return fakeResponse(PAID_PLAN_REQUIRED)
      },
      { etherscanApiKey: [] }
    )

    await rejectionOf(adapter.fetchNonce())
    await rejectionOf(adapter.fetchNonce())
    assert.lengthOf(urls, 1)
    assert.notInclude(urls[0], 'apikey')
  })

  it('asks again from a new adapter', async function () {
    let calls = 0
    const engineFetch: EngineFetch = async () => {
      ++calls
      return fakeResponse(PAID_PLAN_REQUIRED)
    }

    await rejectionOf(makeAdapter(engineFetch).fetchNonce())
    await rejectionOf(makeAdapter(engineFetch).fetchNonce())
    assert.equal(calls, 2)
  })

  it('does not remember other errors', async function () {
    let calls = 0
    const adapter = makeAdapter(async () => {
      ++calls
      return fakeResponse(INVALID_KEY)
    })

    await rejectionOf(adapter.fetchNonce())
    await rejectionOf(adapter.fetchNonce())
    assert.equal(calls, 2)
  })

  it('remembers the refusal only from an error reply that says it in result', async function () {
    let calls = 0
    const adapter = makeAdapter(async () => {
      ++calls
      return fakeResponse({
        message: PAID_PLAN_REQUIRED.result,
        result: null,
        status: '0'
      })
    })

    await rejectionOf(adapter.fetchNonce())
    await rejectionOf(adapter.fetchNonce())
    assert.equal(calls, 2)
  })
})

function makeAdapter(
  engineFetch: (url: string) => ReturnType<EngineFetch>,
  opts: { etherscanApiKey?: string | string[]; servers?: string[] } = {}
): EvmScanAdapter {
  const { etherscanApiKey = 'test-api-key', servers = [ETHERSCAN] } = opts
  const engine = {
    currencyInfo: { currencyCode: 'ETH' },
    engineFetch,
    error: () => undefined,
    initOptions: { etherscanApiKey },
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { chainParams: { chainId: 4663 } },
    walletLocalData: {
      publicKey: '0x3e339531147F9bBf5438a0357E59Da4CaaEaD2Ef'
    },
    warn: () => undefined
  } as unknown as EthereumEngine
  return new EvmScanAdapter(engine, { type: 'evmscan', servers })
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
