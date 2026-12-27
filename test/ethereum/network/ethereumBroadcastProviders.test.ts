import { assert } from 'chai'
import { EdgeFetchFunction } from 'edge-core-js'
import { describe, it } from 'mocha'

import { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { fakeEthereumTransaction } from '../../fake/fakeEthereumTransaction'
import { makeFixtureEngine } from '../../fake/makeFixtureEngine'

describe('Ethereum broadcast providers', function () {
  this.timeout(30000)

  it('#781126 ethereum broadcasts without BlockCypher', async function () {
    const { signedTx, txid } = fakeEthereumTransaction
    const requests: Array<{ body: unknown; url: string }> = []
    const fetch: EdgeFetchFunction = async (uri, opts) => {
      requests.push({ body: opts?.body, url: uri })
      return new Response(
        JSON.stringify({ id: 1, jsonrpc: '2.0', result: txid })
      )
    }
    const { engine } = await makeFixtureEngine('ethereum', { fetch })
    const { networkAdapterConfigs } = (engine as EthereumEngine).networkInfo

    // Only the requests of the broadcast count:
    requests.length = 0
    await engine.broadcastTx(fakeEthereumTransaction)

    const rpcUrls = requests
      .filter(
        ({ body }) =>
          typeof body === 'string' &&
          body.includes('"eth_sendRawTransaction"') &&
          body.includes(`"${signedTx}"`)
      )
      .map(({ url }) => url)
    const blockbookUrls = requests
      .filter(({ url }) => url.endsWith(`/api/v2/sendtx/${signedTx}`))
      .map(({ url }) => url)
    assert.isNotEmpty(rpcUrls, 'rpc servers that got the transaction')
    assert.isNotEmpty(blockbookUrls, 'blockbook servers that got it')

    for (const { url } of requests) {
      assert.notInclude(url.toLowerCase(), 'blockcypher')
    }
    const adapterTypes = networkAdapterConfigs.map(({ type }) => type)
    assert.includeMembers(adapterTypes, ['rpc', 'blockbook'])
    assert.notInclude<string>(adapterTypes, 'blockcypher')
  })
})
