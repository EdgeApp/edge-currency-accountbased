import { assert } from 'chai'
import type { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { RpcAdapter } from '../../../src/ethereum/networkAdapters/RpcAdapter'

// Stands in for the secret `alchemyApiKey` from the plugin's init options:
const API_KEY = 'alchemy-secret-key'
const SERVER = 'https://robinhood-mainnet.g.alchemy.com/v2/{{alchemyApiKey}}'

interface Harness {
  adapter: RpcAdapter
  fetchedUrls: string[]
  logs: string[]
}

/**
 * Builds an RPC adapter whose every request gets a JSON-RPC error reply,
 * the path that writes the server into a log line and an Error.
 */
function makeAdapter(
  server: string = SERVER,
  ethBalCheckerContract?: string
): Harness {
  const fetchedUrls: string[] = []
  const logs: string[] = []
  const engine = {
    allTokensMap: {},
    currencyInfo: { pluginId: 'robinhood' },
    initOptions: { alchemyApiKey: API_KEY },
    networkInfo: { chainParams: { chainId: 4663 }, supportsEIP1559: true },
    walletLocalData: {
      publicKey: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
    },
    error(message: string) {
      logs.push(message)
    },
    warn(message: string) {
      logs.push(message)
    },
    async engineFetch(url: string) {
      fetchedUrls.push(url)
      return {
        ok: true,
        json: async () => ({
          id: 4663,
          jsonrpc: '2.0',
          error: { code: -32000, message: 'execution reverted' }
        })
      }
    }
  }
  const adapter = new RpcAdapter(engine as unknown as EthereumEngine, {
    type: 'rpc',
    servers: [server],
    ethBalCheckerContract
  })
  return { adapter, fetchedUrls, logs }
}

async function errorMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise
  } catch (error: unknown) {
    return error instanceof Error ? error.message : JSON.stringify(error)
  }
  throw new Error('Expected a rejection')
}

describe('RpcAdapter with a keyed server', function () {
  const tx: EdgeTransaction = {
    blockHeight: 0,
    currencyCode: 'ETH',
    date: 0,
    isSend: true,
    memos: [],
    nativeAmount: '-1',
    networkFee: '0',
    networkFees: [],
    ourReceiveAddresses: [],
    signedTx: '0x00',
    tokenId: null,
    txid: '0x00',
    walletId: ''
  }
  const calls: Array<[string, (adapter: RpcAdapter) => Promise<unknown>]> = [
    ['fetchBlockheight', async adapter => await adapter.fetchBlockheight()],
    ['getBaseFeePerGas', async adapter => await adapter.getBaseFeePerGas?.()],
    [
      'multicastRpc',
      async adapter => await adapter.multicastRpc('eth_chainId', [])
    ],
    ['fetchNonce', async adapter => await adapter.fetchNonce()],
    ['broadcast', async adapter => await adapter.broadcast(tx)]
  ]

  for (const [name, call] of calls) {
    it(`keeps the key out of ${name} logs and errors`, async function () {
      const { adapter, fetchedUrls, logs } = makeAdapter()

      const message = await errorMessage(call(adapter))

      // The request itself still carries the key:
      assert.include(fetchedUrls[0], API_KEY)
      assert.isNotEmpty(logs)
      for (const text of [message, ...logs]) {
        assert.notInclude(text, API_KEY)
      }
    })
  }
  it('keeps the key out of fetchTokenBalances errors', async function () {
    // ethers sends this request itself and quotes the URL in its error.
    // A local node that knows the chain but fails every call reaches that
    // error offline:
    const node = createServer((req, res) => {
      let body = ''
      req.on('data', (chunk: string) => {
        body += chunk
      })
      req.on('end', () => {
        const { id, method } = JSON.parse(body)
        if (method !== 'eth_chainId') {
          res.writeHead(500).end('node failure')
          return
        }
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ id, jsonrpc: '2.0', result: '0x1237' }))
      })
    })
    await new Promise<void>(resolve => node.listen(0, '127.0.0.1', resolve))
    const { port } = node.address() as AddressInfo
    try {
      const { adapter } = makeAdapter(
        `http://127.0.0.1:${port}/v2/{{alchemyApiKey}}`,
        '0x8950F12786CAE64F94a02733A260ca6FecDaeD7f'
      )

      const { fetchTokenBalances } = adapter
      if (fetchTokenBalances == null) throw new Error('No balance checker')
      const message = await errorMessage(fetchTokenBalances())

      assert.include(message, `"url":"http://127.0.0.1:${port}"`)
      assert.notInclude(message, API_KEY)
    } finally {
      node.close()
    }
  })
})
