import { assert } from 'chai'
import { EdgeToken } from 'edge-core-js/types'
import { ethers } from 'ethers'
import { createServer } from 'http'
import { describe, it } from 'mocha'
import { AddressInfo } from 'net'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { RpcAdapter } from '../../../src/ethereum/networkAdapters/RpcAdapter'

const HELD = '00000000000000000000000000000000000000aa'
const EMPTY = '00000000000000000000000000000000000000bb'
const UNLISTED = '00000000000000000000000000000000000000cc'

describe('RpcAdapter balance checker', function () {
  it('matches each balance to its token and reports the ones held', async function () {
    // The contract answers in query order, newest token first, native last:
    const { close, port } = await startCheckerServer(['0', '25', '1000'])

    try {
      const { adapter, errors } = makeAdapter(port, {
        [HELD]: makeToken(HELD),
        [EMPTY]: makeToken(EMPTY)
      })

      const update = await adapter.fetchTokenBalances?.()

      assert.deepEqual(
        [...(update?.tokenBal ?? [])],
        [
          [EMPTY, '0'],
          [HELD, '25'],
          [null, '1000']
        ]
      )
      assert.deepEqual(update?.detectedTokenIds, [HELD])
      assert.isEmpty(errors)
    } finally {
      close()
    }
  })

  it('skips and logs a balance for a token the engine does not list', async function () {
    const { close, port } = await startCheckerServer(['25', '1000'])

    try {
      const { adapter, errors } = makeAdapter(port, {
        // Listed under a different id than its contract address:
        [HELD]: makeToken(UNLISTED)
      })

      const update = await adapter.fetchTokenBalances?.()

      assert.deepEqual([...(update?.tokenBal ?? [])], [[null, '1000']])
      assert.lengthOf(errors, 1)
      assert.include(errors[0], `missing builtinToken: 0x${UNLISTED}`)
    } finally {
      close()
    }
  })

  it('refuses a reply with the wrong number of balances', async function () {
    const { close, port } = await startCheckerServer(['1000'])

    try {
      const { adapter } = makeAdapter(port, { [HELD]: makeToken(HELD) })

      const error = await adapter.fetchTokenBalances?.().then(
        () => assert.fail('balance check should fail'),
        (error: unknown) => error
      )

      assert.include(String(error), 'balances length mismatch')
    } finally {
      close()
    }
  })
})

/**
 * A local JSON-RPC server whose balance-checker contract holds `balances`.
 */
async function startCheckerServer(
  balances: string[]
): Promise<{ close: () => void; port: number }> {
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => {
      body += String(chunk)
    })
    request.on('end', () => {
      const { id, method } = JSON.parse(body)
      const result =
        method === 'eth_call'
          ? ethers.utils.defaultAbiCoder.encode(['uint256[]'], [balances])
          : '0x1'
      response.writeHead(200, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ id, jsonrpc: '2.0', result }))
    })
  })
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address() as AddressInfo
  return { close: () => server.close(), port }
}

function makeAdapter(
  port: number,
  allTokensMap: Record<string, EdgeToken>
): { adapter: RpcAdapter; errors: string[] } {
  const errors: string[] = []
  const record = (...args: unknown[]): void => {
    errors.push(args.map(arg => String(arg)).join(' '))
  }
  const engine = {
    allTokensMap,
    currencyInfo: { currencyCode: 'ETH', pluginId: 'ethereum' },
    error: record,
    initOptions: {},
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { chainParams: { chainId: 1 } },
    walletLocalData: {
      publicKey: '0x0000000000000000000000000000000000000001'
    },
    warn: () => undefined
  } as unknown as EthereumEngine
  const adapter = new RpcAdapter(engine, {
    type: 'rpc',
    servers: [`http://127.0.0.1:${port}`],
    ethBalCheckerContract: '0x0000000000000000000000000000000000000003'
  })
  return { adapter, errors }
}

function makeToken(address: string): EdgeToken {
  return {
    currencyCode: 'TKN',
    denominations: [{ multiplier: '1', name: 'TKN' }],
    displayName: 'Token',
    networkLocation: { contractAddress: `0x${address}` }
  }
}
