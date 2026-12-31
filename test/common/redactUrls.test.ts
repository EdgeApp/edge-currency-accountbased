import { assert } from 'chai'
import { EdgeIo } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { makeEngineFetch, redactUrls } from '../../src/common/utils'
import { RateLimitError } from '../../src/ethereum/networkAdapters/networkAdapterTypes'

const SECRET = 'SECRET-KEY-VALUE'
const KEYED_URL = `https://rpc.test/v2/${SECRET}`

describe('redactUrls', function () {
  it('names a quoted server by its hostname', function () {
    // ethers v5 quotes the request URL and copies it onto the error:
    const error = Object.assign(
      new Error(
        `missing response (requestMethod="POST", url="${KEYED_URL}", code=SERVER_ERROR)`
      ),
      { url: KEYED_URL, code: 'SERVER_ERROR' }
    )
    error.name = 'EthersError'

    const out = redactUrls(error, [KEYED_URL])

    assert.instanceOf(out, Error)
    const clean = out
    assert.strictEqual(clean.name, 'EthersError')
    assert.include(clean.message, 'url="rpc.test"')
    assertNoSecret(clean)
    assert.notProperty(clean, 'url')
  })

  it('cleans a URL the stack quotes but the message does not', function () {
    const error = new Error('Native fetch failed')
    error.stack = `Error: Native fetch: ${KEYED_URL}\n    at fetch`

    const out = redactUrls(error, [KEYED_URL]) as Error

    assert.notStrictEqual(out, error)
    assert.strictEqual(out.message, 'Native fetch failed')
    assertNoSecret(out)
  })

  it('keeps the original stack frames with the URL named by hostname', function () {
    const error = new Error(`failed: ${KEYED_URL}`)
    error.stack = `Error: failed: ${KEYED_URL}\n    at callerFrame (caller.ts:1:1)`

    const out = redactUrls(error, [KEYED_URL]) as Error

    assert.strictEqual(
      out.stack,
      'Error: failed: rpc.test\n    at callerFrame (caller.ts:1:1)'
    )
  })

  it('replaces a longer URL whole before its prefix', function () {
    const short = 'https://rpc.test/v2'
    const error = new Error(`failed: ${KEYED_URL}`)

    const out = redactUrls(error, [short, KEYED_URL]) as Error

    assert.strictEqual(out.message, 'failed: rpc.test')
  })

  it('returns an error that quotes no server as is', function () {
    const error = new RateLimitError('Rate limit exceeded for rpc.test')
    assert.strictEqual(redactUrls(error, [KEYED_URL]), error)
  })

  it('passes values that are not errors through', function () {
    assert.strictEqual(redactUrls(KEYED_URL, [KEYED_URL]), KEYED_URL)
    assert.isUndefined(redactUrls(undefined, [KEYED_URL]))
  })
})

describe('makeEngineFetch', function () {
  it('keeps the requested URL out of a fetch failure', async function () {
    // Android's native fetch quotes the URL it could not reach:
    const io = {
      fetch: async (url: string) => {
        throw new Error(`Native fetch: ${url}`)
      }
    } as unknown as EdgeIo
    const fetch = makeEngineFetch(io)

    const error = await fetch(KEYED_URL).then(
      () => assert.fail('fetch should reject'),
      (error: unknown) => error
    )

    assert.instanceOf(error, Error)
    assert.strictEqual(error.message, 'Native fetch: rpc.test')
    assertNoSecret(error)
  })

  it('keeps the requested URL out of a body that is not JSON', async function () {
    // node-fetch quotes the URL when the body does not parse:
    const io = {
      fetch: async (url: string) => ({
        json: async () => {
          throw new Error(`invalid json response body at ${url}`)
        },
        ok: true,
        text: async () => ''
      })
    } as unknown as EdgeIo
    const response = await makeEngineFetch(io)(KEYED_URL)

    assert.isTrue(response.ok)
    const error = await response.json().then(
      () => assert.fail('json should reject'),
      (error: unknown) => error
    )
    assert.instanceOf(error, Error)
    assert.strictEqual(error.message, 'invalid json response body at rpc.test')
    assertNoSecret(error)
  })

  it('keeps the requested URL out of a body that does not arrive', async function () {
    // node-fetch quotes the URL when the connection ends early:
    const io = {
      fetch: async (url: string) => ({
        json: async () => {},
        ok: false,
        text: async () => {
          throw new Error(`Invalid response body while trying to fetch ${url}`)
        }
      })
    } as unknown as EdgeIo
    const response = await makeEngineFetch(io)(KEYED_URL)

    const error = await response.text().then(
      () => assert.fail('text should reject'),
      (error: unknown) => error
    )
    assert.instanceOf(error, Error)
    assert.strictEqual(
      error.message,
      'Invalid response body while trying to fetch rpc.test'
    )
    assertNoSecret(error)
  })

  it('still reads a body that is JSON', async function () {
    const io = {
      fetch: async () => new Response('{"answer":42}')
    } as unknown as EdgeIo
    const response = await makeEngineFetch(io)(KEYED_URL)
    assert.deepEqual(await response.json(), { answer: 42 })
  })
})

function assertNoSecret(error: Error): void {
  assert.notInclude(error.message, SECRET)
  assert.notInclude(error.stack ?? '', SECRET)
  assert.notInclude(JSON.stringify({ ...error }), SECRET)
}
