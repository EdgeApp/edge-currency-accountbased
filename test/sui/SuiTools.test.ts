import { assert } from 'chai'
import { describe, it } from 'mocha'

import { updateInfoPayload } from '../../src/sui/SuiTools'
import { asSuiInfoPayload } from '../../src/sui/suiTypes'
import { makeFakeSuiEnv, makeFakeSuiGraphql } from './fakeSuiGraphql'

const GRAPHQL = 'https://graphql.example/graphql'

describe('Sui info payload', function () {
  it('accepts a payload with the JSON-RPC node lists', function () {
    const payload = asSuiInfoPayload({
      rpcNodes: ['https://rpc.example'],
      rpcNodesArchival: ['https://archival.example'],
      graphqlNodes: [GRAPHQL],
      maxRequestsPerSecond: 5
    })
    assert.deepEqual(payload.graphqlNodes, [GRAPHQL])
    assert.equal(payload.maxRequestsPerSecond, 5)
  })

  it('accepts a payload without the JSON-RPC node lists', function () {
    assert.deepEqual(asSuiInfoPayload({ graphqlNodes: [GRAPHQL] }), {
      rpcNodes: undefined,
      rpcNodesArchival: undefined,
      graphqlNodes: [GRAPHQL],
      maxRequestsPerSecond: undefined
    })
    assert.deepEqual(asSuiInfoPayload({}), {
      rpcNodes: undefined,
      rpcNodesArchival: undefined,
      graphqlNodes: undefined,
      maxRequestsPerSecond: undefined
    })
  })

  it('updates the network info and drops the JSON-RPC node lists', async function () {
    const env = makeFakeSuiEnv(makeFakeSuiGraphql({}), {
      rpcNodesArchival: ['https://built-in.example']
    })

    await updateInfoPayload(
      env,
      asSuiInfoPayload({
        rpcNodes: ['https://rpc.example'],
        rpcNodesArchival: ['https://archival.example'],
        graphqlNodes: [GRAPHQL],
        maxRequestsPerSecond: 5
      })
    )

    assert.deepEqual(env.networkInfo.graphqlNodes, [GRAPHQL])
    assert.equal(env.networkInfo.maxRequestsPerSecond, 5)
    assert.notProperty(env.networkInfo, 'rpcNodes')
    // The built-in list stays until history leaves JSON-RPC, and the
    // payload's list is not merged into it:
    assert.deepEqual(env.networkInfo.rpcNodesArchival, [
      'https://built-in.example'
    ])
    assert.equal(env.networkInfo.totalSupply, '10000000000000000000')
  })
})
