import { assert } from 'chai'
import { makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import {
  makeCurrencyTools,
  updateInfoPayload
} from '../../src/solana/SolanaTools'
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
})
