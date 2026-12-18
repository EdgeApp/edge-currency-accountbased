import { assert } from 'chai'
import { EdgeFetchFunction, EdgeTransaction } from 'edge-core-js'
import { describe, it } from 'mocha'

import { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { makeFixtureEngine } from '../../fake/makeFixtureEngine'

const SIGNED_TX = '0x02f8'

const TXID =
  '0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789'

const TX: EdgeTransaction = {
  blockHeight: 0,
  currencyCode: 'ETH',
  date: 1,
  isSend: true,
  memos: [],
  nativeAmount: '-1000',
  networkFee: '21000',
  networkFees: [],
  ourReceiveAddresses: [],
  signedTx: SIGNED_TX,
  tokenId: null,
  txid: TXID,
  walletId: 'test-wallet'
}

describe('Ethereum broadcast providers', function () {
  this.timeout(30000)

  it('#781126 ethereum broadcasts without BlockCypher', async function () {
    const requests: Array<{ body: unknown; url: string }> = []
    const fetch: EdgeFetchFunction = async (uri, opts) => {
      requests.push({ body: opts?.body, url: uri })
      return new Response(
        JSON.stringify({ id: 1, jsonrpc: '2.0', result: TXID })
      )
    }
    const { engine } = await makeFixtureEngine('ethereum', { fetch })
    const { networkAdapterConfigs } = (engine as EthereumEngine).networkInfo

    // Only the requests of the broadcast count:
    requests.length = 0
    const { txid } = await engine.broadcastTx(TX)
    assert.equal(txid, TXID)

    const rpcUrls = requests
      .filter(
        ({ body }) =>
          typeof body === 'string' &&
          body.includes('"eth_sendRawTransaction"') &&
          body.includes(`"${SIGNED_TX}"`)
      )
      .map(({ url }) => url)
    const blockbookUrls = requests
      .filter(({ url }) => url.endsWith(`/api/v2/sendtx/${SIGNED_TX}`))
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
