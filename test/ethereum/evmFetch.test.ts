import { assert } from 'chai'
import type { EdgeFetchOptions } from 'edge-core-js'
import { describe, it } from 'mocha'

import { snooze } from '../../src/common/utils'
import {
  getRpcConnection,
  makeEvmFetch,
  makeRpcProvider
} from '../../src/ethereum/evmFetch'
import { fakeResponse } from './evmTestEngine'

const SECRET = 'SECRET-KEY-VALUE'
const DRPC_URL = 'https://lb.drpc.org/ogrpc?network=ethereum'
const KEYED_URL = `https://rpc.test/v2/${SECRET}`

describe('getRpcConnection', function () {
  it('moves the dRPC key from the URL to a header', function () {
    assert.deepEqual(getRpcConnection(`${DRPC_URL}&dkey=${SECRET}`), {
      url: DRPC_URL,
      headers: { 'Drpc-Key': SECRET }
    })
  })

  it('leaves other servers alone', function () {
    for (const url of [DRPC_URL, KEYED_URL, `https://rpc.test/?dkey=1`]) {
      assert.deepEqual(getRpcConnection(url), { url })
    }
  })
})

describe('makeRpcProvider', function () {
  it('keeps the dRPC key out of the server URL', function () {
    const { connection } = makeRpcProvider(`${DRPC_URL}&dkey=${SECRET}`, 1)
    assert.strictEqual(connection.url, DRPC_URL)
    assert.deepEqual(connection.headers, { 'Drpc-Key': SECRET })
  })

  it('refuses a server that moved to another chain', async function () {
    const provider = makeRpcProvider(KEYED_URL, 1)
    let chainId = '0x1'
    provider.send = async () => chainId
    assert.strictEqual((await provider.getNetwork()).chainId, 1)

    // The provider reuses an answer within one tick:
    await snooze(10)
    chainId = '0x2105'
    const error: unknown = await provider
      .getNetwork()
      .catch((error: unknown) => error)
    assert.instanceOf(error, Error)
    assert.include(error.message, 'underlying network changed')
  })
})

describe('makeEvmFetch', function () {
  it('sends the dRPC key beside the headers of the request', async function () {
    const calls: Array<{ uri: string; opts?: EdgeFetchOptions }> = []
    const fetch = makeEvmFetch(async (uri, opts) => {
      calls.push({ uri: String(uri), opts })
      return fakeResponse({ result: '0x1' })
    })

    const response = await fetch(`${DRPC_URL}&dkey=${SECRET}`, {
      method: 'POST',
      headers: { Accept: 'application/json' }
    })

    assert.deepEqual(await response.json(), { result: '0x1' })
    assert.deepEqual(calls, [
      {
        uri: DRPC_URL,
        opts: {
          method: 'POST',
          headers: { Accept: 'application/json', 'Drpc-Key': SECRET }
        }
      }
    ])
  })
})
