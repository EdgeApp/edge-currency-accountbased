import { assert } from 'chai'
import { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { BlockscoutAdapter } from '../../../src/ethereum/networkAdapters/BlockscoutAdapter'
import { EvmScanAdapter } from '../../../src/ethereum/networkAdapters/EvmScanAdapter'

type EngineFetch = EthereumEngine['engineFetch']

const ETHERSCAN = 'https://api.etherscan.io'
const INSTANCE = 'https://robinhoodchain.blockscout.com'
const ADDRESS = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'

// Captured 2026-12-15 from a keyless
// https://api.etherscan.io/v2/api?chainid=4663&module=proxy&action=eth_blockNumber
// (the same reply comes back for txlistinternal, balance and
// eth_sendRawTransaction on that chain):
const ETHERSCAN_PLAN_REFUSAL = {
  message: 'NOTOK',
  result:
    'Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage. https://etherscan.io/apis',
  status: '0'
}

// Captured 2026-12-15 from
// https://etc.blockscout.com/api?module=proxy&action=eth_sendRawTransaction:
const BLOCKSCOUT_UNKNOWN_MODULE = {
  message: 'Unknown module',
  result: null,
  status: '0'
}

const signedTx: EdgeTransaction = {
  signedTx: '0xf86b',
  tokenId: null,
  txid: '0xabc'
} as unknown as EdgeTransaction

describe('EvmScanAdapter broadcast', function () {
  it('fails on a plan refusal instead of reporting a send', async function () {
    const adapter = new EvmScanAdapter(
      makeEngine(async () => fakeResponse(ETHERSCAN_PLAN_REFUSAL)),
      { type: 'evmscan', servers: [ETHERSCAN] }
    )

    const error = await rejectionOf(adapter.broadcast(signedTx))
    assert.match(error.message, /refused the broadcast/)
    assert.match(error.message, /Free API access is not supported/)
  })

  it('fails on a Blockscout envelope, which it inherits', async function () {
    const adapter = new BlockscoutAdapter(
      makeEngine(async () => fakeResponse(BLOCKSCOUT_UNKNOWN_MODULE)),
      { type: 'blockscout', servers: [INSTANCE] }
    )

    const error = await rejectionOf(adapter.broadcast(signedTx))
    assert.match(error.message, /refused the broadcast: Unknown module/)
  })

  it('still accepts a JSON-RPC transaction id', async function () {
    const adapter = new EvmScanAdapter(
      makeEngine(async () =>
        fakeResponse({ id: 1, jsonrpc: '2.0', result: '0xabc' })
      ),
      { type: 'evmscan', servers: [ETHERSCAN] }
    )

    // `broadcastResponseHandler` passes the JSON-RPC body through as is:
    const { result } = await adapter.broadcast(signedTx)
    assert.propertyVal(result, 'result', '0xabc')
  })
})

function makeEngine(
  engineFetch: EngineFetch,
  opts: {
    etherscanApiKey?: string | string[]
    disableEvmScanInternal?: boolean
  } = { etherscanApiKey: 'test-api-key' }
): EthereumEngine {
  const { etherscanApiKey, disableEvmScanInternal } = opts
  return {
    allTokensMap: {},
    currencyInfo: {
      currencyCode: 'ETH',
      denominations: [{ multiplier: '1000000000000000000', name: 'ETH' }],
      pluginId: 'robinhood'
    },
    engineFetch,
    error: () => undefined,
    initOptions: { etherscanApiKey },
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { chainParams: { chainId: 4663 }, disableEvmScanInternal },
    walletId: 'wallet',
    walletLocalData: { publicKey: ADDRESS },
    warn: () => undefined
  } as unknown as EthereumEngine
}

function fakeResponse(json: unknown): Awaited<ReturnType<EngineFetch>> {
  return { json: async () => json, ok: true } as unknown as Awaited<
    ReturnType<EngineFetch>
  >
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error: unknown) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected the request to reject')
}
