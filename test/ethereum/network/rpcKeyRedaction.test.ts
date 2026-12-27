import { assert } from 'chai'
import {
  EdgeCurrencyInfo,
  EdgeFetchFunction,
  EdgeLog,
  EdgeTransaction
} from 'edge-core-js/types'
import { createServer } from 'http'
import { describe, it } from 'mocha'
import { AddressInfo } from 'net'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { EthereumNetwork } from '../../../src/ethereum/EthereumNetwork'
import {
  EthereumInitOptions,
  EthereumNetworkInfo
} from '../../../src/ethereum/ethereumTypes'
import { callEthFeeHistory } from '../../../src/ethereum/feeAlgorithms/ethFeeHistory'
import { fetchFeesFromRpc } from '../../../src/ethereum/fees/feeProviders'
import { RpcAdapter } from '../../../src/ethereum/networkAdapters/RpcAdapter'

type EngineFetch = EthereumEngine['engineFetch']

const SECRET = 'SECRET-KEY-VALUE'
const TEMPLATE = 'https://rpc.test/v2/{{alchemyApiKey}}'
const KEYED_URL = `https://rpc.test/v2/${SECRET}`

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
  signedTx: '0x02f8',
  tokenId: null,
  txid: TXID,
  walletId: 'test-wallet'
}

describe('RpcAdapter keyed servers', function () {
  it('names the host, never the key, when a broadcast fails', async function () {
    const { engine, lines } = makeEngine(async () =>
      reply({
        error: { code: -32000, message: 'nonce too low' },
        id: 1,
        jsonrpc: '2.0'
      })
    )
    const network = makeNetwork(engine, TEMPLATE)

    const error = await network.broadcastTx(TX).then(
      () => assert.fail('broadcast should fail'),
      (error: unknown) => error
    )

    assert.isTrue(
      lines.some(line => line.startsWith('FAILURE rpc.test\n')),
      'logs the failure against the host'
    )
    assertNoSecret([...lines, String(error), (error as Error).stack ?? ''])
  })

  it('names the host, never the key, when a broadcast succeeds', async function () {
    const { engine, lines } = makeEngine(async () =>
      reply({ id: 1, jsonrpc: '2.0', result: TXID })
    )
    const network = makeNetwork(engine, TEMPLATE)

    await network.broadcastTx(TX)

    assert.isTrue(
      lines.some(line => line.startsWith('SUCCESS rpc.test\n')),
      'logs the success against the host'
    )
    assertNoSecret(lines)
  })

  it('names the host, never the key, when a reply carries an error', async function () {
    const { engine, lines } = makeEngine(async () =>
      reply({ error: { code: -32601, message: 'nope' }, id: 1, jsonrpc: '2.0' })
    )
    const adapter = new RpcAdapter(engine, {
      type: 'rpc',
      servers: [TEMPLATE]
    })

    await adapter.fetchBlockheight().catch(() => undefined)
    await adapter.multicastRpc('eth_call', []).catch(() => undefined)
    await adapter.fetchNonce().catch(() => undefined)
    await adapter.fetchTokenBalance(null).catch(() => undefined)

    const replyErrors = lines.filter(line =>
      line.includes('response object from')
    )
    assert.lengthOf(replyErrors, 4)
    for (const line of replyErrors) assert.include(line, 'from rpc.test')
    assertNoSecret(lines)
  })

  it('names the host, never the key, when a base-fee reply carries an error', async function () {
    const { engine, lines } = makeEngine(async () =>
      reply({ error: { code: -32601, message: 'nope' }, id: 1, jsonrpc: '2.0' })
    )
    engine.networkInfo.supportsEIP1559 = true
    const adapter = new RpcAdapter(engine, {
      type: 'rpc',
      servers: [TEMPLATE]
    })
    const getBaseFeePerGas = adapter.getBaseFeePerGas
    if (getBaseFeePerGas == null) return assert.fail('no base-fee reader')

    const error = await getBaseFeePerGas().then(
      () => assert.fail('base-fee read should fail'),
      (error: unknown) => error
    )

    assert.isTrue(
      lines.some(line =>
        line.includes('get_baseFeePerGas error response from rpc.test:')
      ),
      'logs the error against the host'
    )
    assertNoSecret([...lines, String(error)])
  })

  it('keeps the key out of a balance-checker failure', async function () {
    // ethers quotes the keyed URL when a server answers with an HTTP error:
    const { close, port } = await startRpcServer('eth_call')

    try {
      const { engine, lines } = makeEngine(async () => fail())
      // The request names every token, and ethers quotes the request:
      for (let i = 0; i < 200; i++) {
        const tokenId = i.toString(16).padStart(40, '0')
        engine.allTokensMap[tokenId] = {
          currencyCode: `T${i}`,
          denominations: [{ multiplier: '1', name: `T${i}` }],
          displayName: `Token ${i}`,
          networkLocation: { contractAddress: `0x${tokenId}` }
        }
      }
      const adapter = new RpcAdapter(engine, {
        type: 'rpc',
        servers: [`http://127.0.0.1:${port}/{{alchemyApiKey}}`],
        ethBalCheckerContract: '0x0000000000000000000000000000000000000003'
      })
      const fetchTokenBalances = adapter.fetchTokenBalances
      if (fetchTokenBalances == null) return assert.fail('no balance checker')

      const error = await fetchTokenBalances().then(
        () => assert.fail('balance check should fail'),
        (error: unknown) => error
      )

      assert.include(String(error), 'All rpc servers failed eth balance checks')
      assert.include(String(error), '"url":"127.0.0.1"')
      assert.include(String(error), 'code=CALL_EXCEPTION')
      assert.isBelow(String(error).length, 500)
      assertNoSecret([...lines, String(error), (error as Error).stack ?? ''])
    } finally {
      close()
    }
  })
})

describe('RPC fee readers', function () {
  it('names the host when eth_gasPrice returns invalid json', async function () {
    const networkInfo = {
      networkAdapterConfigs: [{ type: 'rpc', servers: [KEYED_URL] }],
      supportsEIP1559: false
    } as unknown as EthereumNetworkInfo

    const error = await fetchFeesFromRpc(
      makeFetch({ unexpected: true }),
      {} as unknown as EdgeCurrencyInfo,
      {} as unknown as EthereumInitOptions,
      {} as unknown as EdgeLog,
      networkInfo
    ).then(
      () => assert.fail('fee read should fail'),
      (error: unknown) => error
    )

    assert.include(String(error), 'fetchFeesFromRpc rpc.test returned')
    assertNoSecret([String(error)])
  })

  it('names the host when eth_feeHistory returns invalid json', async function () {
    const error = await callEthFeeHistory(
      makeFetch({ unexpected: true }),
      [KEYED_URL],
      5
    ).then(
      () => assert.fail('fee history should fail'),
      (error: unknown) => error
    )

    assert.include(String(error), 'eth_feeHistory rpc.test returned')
    assertNoSecret([String(error)])
  })
})

/**
 * A local JSON-RPC server that answers `failMethod` with HTTP 500 and every
 * other method with `0x1`.
 */
async function startRpcServer(
  failMethod: string
): Promise<{ close: () => void; port: number }> {
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => {
      body += String(chunk)
    })
    request.on('end', () => {
      const { id, method } = JSON.parse(body)
      if (method === failMethod) {
        response.writeHead(500)
        response.end()
        return
      }
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ id, jsonrpc: '2.0', result: '0x1' }))
    })
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  return { close: () => server.close(), port }
}

function assertNoSecret(texts: string[]): void {
  for (const text of texts) assert.notInclude(text, SECRET)
}

function makeFetch(json: unknown): EdgeFetchFunction {
  return (async () => reply(json)) as unknown as EdgeFetchFunction
}

function makeNetwork(engine: EthereumEngine, server: string): EthereumNetwork {
  const adapter = new RpcAdapter(engine, { type: 'rpc', servers: [server] })
  return Object.assign(Object.create(EthereumNetwork.prototype), {
    ethEngine: engine,
    networkAdapters: [adapter]
  })
}

/**
 * An engine holding a fake Alchemy key, which records every line it logs.
 */
function makeEngine(engineFetch: EngineFetch): {
  engine: EthereumEngine
  lines: string[]
} {
  const lines: string[] = []
  const record = (...args: unknown[]): void => {
    lines.push(args.map(arg => String(arg)).join(' '))
  }
  const engine = {
    allTokensMap: {},
    currencyInfo: {
      currencyCode: 'ETH',
      denominations: [{ multiplier: '1000000000000000000', name: 'ETH' }],
      pluginId: 'ethereum'
    },
    engineFetch,
    error: record,
    ethNetwork: {
      multicastRpc: async () => await Promise.reject(new Error('unused'))
    },
    getTokenInfo: () => undefined,
    initOptions: { alchemyApiKey: SECRET },
    log: Object.assign(record, { warn: record }),
    networkInfo: { chainParams: { chainId: 1 } },
    walletId: 'test-wallet',
    walletLocalData: {
      publicKey: '0x0000000000000000000000000000000000000001'
    },
    warn: record
  } as unknown as EthereumEngine
  return { engine, lines }
}

function reply(json: unknown): Awaited<ReturnType<EngineFetch>> {
  return {
    json: async () => json,
    ok: true,
    text: async () => JSON.stringify(json)
  } as unknown as Awaited<ReturnType<EngineFetch>>
}

function fail(): never {
  throw new Error('No request expected')
}
