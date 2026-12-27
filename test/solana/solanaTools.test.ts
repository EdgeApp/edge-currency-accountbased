import { assert } from 'chai'
import { EdgeFetchFunction, EdgeToken, makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import {
  makeCurrencyTools,
  updateInfoPayload
} from '../../src/solana/SolanaTools'
import { fakeLog } from '../fake/fakeLog'
import {
  FAKE_SOLANA_KEY,
  keyedSolanaEnv,
  makeFakeSolanaEnv
} from '../fake/fakeSolana'

describe('SolanaTools', function () {
  it('connects to the nodes the info server sends', async function () {
    const env = makeFakeSolanaEnv()

    // The plugin builds its tools before the first info payload arrives:
    const tools = await makeCurrencyTools(env)
    await updateInfoPayload(env, {
      rpcNodes: ['https://override.test'],
      rpcNodesArchival: ['https://archive-override.test']
    })
    await tools.connectClient()

    assert.deepEqual(
      tools.connections.map(connection => connection.rpcEndpoint),
      ['https://override.test']
    )
    assert.deepEqual(
      tools.archiveConnections.map(connection => connection.rpcEndpoint),
      ['https://archive-override.test']
    )
  })

  it('keeps the API key of a node out of a failed request', async function () {
    const env = makeFakeSolanaEnv({
      ...keyedSolanaEnv,
      io: {
        ...makeFakeIo(),
        // Platform fetches quote the normalized URL, with a path slash:
        fetch: async url => {
          throw new Error(`Native fetch: ${new URL(url).href}`)
        }
      }
    })
    const tools = await makeCurrencyTools(env)
    await tools.connectClient()

    const error = await tools.connections[0].getSlot().then(
      () => assert.fail('getSlot should reject'),
      (error: unknown) => error
    )

    assert.include(String(error), 'helius.test')
    assert.notInclude(String(error), FAKE_SOLANA_KEY)
  })

  it('keeps the API key of a node out of a refused request', async function () {
    const env = makeFakeSolanaEnv({
      ...keyedSolanaEnv,
      io: {
        ...makeFakeIo(),
        fetch: async url => {
          const { pathname, search } = new URL(url)
          return new Response(`Cannot POST ${pathname}${search}`, {
            status: 403
          })
        }
      }
    })
    const tools = await makeCurrencyTools(env)
    await tools.connectClient()

    const error = await tools.connections[0].getSlot().then(
      () => assert.fail('getSlot should reject'),
      (error: unknown) => error
    )

    assert.include(String(error), 'Cannot POST /?api-key=***')
    assert.notInclude(String(error), FAKE_SOLANA_KEY)
  })

  it('logs why a token lookup failed', async function () {
    const { tokens, warnings } = await lookUpToken(async () => {
      throw new Error('offline')
    })

    assert.deepEqual(tokens, [])
    assert.lengthOf(warnings, 1)
    assert.include(warnings[0], `getTokenDetails failed for ${MINT}`)
    assert.include(warnings[0], 'offline')
  })

  it('logs a refused token lookup briefly and without the key', async function () {
    const { warnings } = await lookUpToken(
      async url =>
        new Response(`Forbidden: ${url} ${'.'.repeat(10000)}`, { status: 403 })
    )

    assert.lengthOf(warnings, 1)
    assert.include(warnings[0], 'Forbidden: helius.test')
    assert.notInclude(warnings[0], FAKE_SOLANA_KEY)
    assert.isBelow(warnings[0].length, 500)
  })

  it('logs nothing for an address that is not a token', async function () {
    const { tokens, warnings } = await lookUpToken(async (_url, init = {}) => {
      const { id } = JSON.parse(String(init.body))
      const result = { context: { slot: 1 }, value: null }
      return new Response(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })

    assert.deepEqual(tokens, [])
    assert.deepEqual(warnings, [])
  })
})

const MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

/** Looks `MINT` up on a keyed node that answers through `fetch` */
async function lookUpToken(
  fetch: EdgeFetchFunction
): Promise<{ tokens: EdgeToken[]; warnings: string[] }> {
  const warnings: string[] = []
  const env = makeFakeSolanaEnv({
    ...keyedSolanaEnv,
    io: { ...makeFakeIo(), fetch },
    log: Object.assign(() => undefined, {
      ...fakeLog,
      warn: (...args: unknown[]) => {
        warnings.push(args.map(String).join(''))
      }
    })
  })
  const tools = await makeCurrencyTools(env)
  const tokens = await tools.getTokenDetails({ contractAddress: MINT })
  return { tokens, warnings }
}
