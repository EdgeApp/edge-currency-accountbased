import { assert } from 'chai'
import { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  EthereumNetwork,
  EthereumNetworkUpdate
} from '../../../src/ethereum/EthereumNetwork'
import {
  GetTxsParams,
  NetworkAdapter
} from '../../../src/ethereum/networkAdapters/networkAdapterTypes'

const PRIMARY = 'https://alchemy.example'
const ETHERSCAN = 'https://api.etherscan.io'
const BLOCKSCOUT = 'https://robinhoodchain.blockscout.com'

const externalTxid =
  '0x1111111111111111111111111111111111111111111111111111111111111111'
const internalTxid =
  '0x2222222222222222222222222222222222222222222222222222222222222222'

const freePlanError = new Error(
  `Unexpected response from ${ETHERSCAN} for action 'getTransactions': 0 NOTOK (results: string)`
)

const params: GetTxsParams = { startBlock: 10, startDate: 0, tokenId: null }

function makeTx(txid: string, blockHeight: number): EdgeTransaction {
  return {
    blockHeight,
    currencyCode: 'ETH',
    date: 1,
    isSend: false,
    memos: [],
    nativeAmount: '1000',
    networkFee: '0',
    networkFees: [],
    ourReceiveAddresses: [],
    signedTx: '',
    tokenId: null,
    txid,
    walletId: 'w'
  }
}

function internalUpdate(server: string): EthereumNetworkUpdate {
  return {
    blockHeight: 60,
    server,
    tokenTxs: new Map([
      [
        null,
        {
          blockHeight: 10,
          edgeTransactions: [makeTx(internalTxid, 60)],
          includesInternal: true
        }
      ]
    ])
  }
}

function makeUpdate(includesInternal?: boolean): EthereumNetworkUpdate {
  return {
    blockHeight: 50,
    server: PRIMARY,
    tokenTxs: new Map([
      [
        null,
        {
          blockHeight: 10,
          edgeTransactions: [makeTx(externalTxid, 50)],
          includesInternal
        }
      ]
    ])
  }
}

/**
 * A fake adapter: every method the engine might qualify is `null` unless the
 * test supplies it, and each supplied method records its calls in `calls`.
 */
function makeFake(
  name: string,
  calls: string[],
  methods: Partial<
    Record<keyof NetworkAdapter, (...args: any[]) => Promise<unknown>>
  >
): NetworkAdapter {
  const fake: Record<string, unknown> = {
    batchMulticastRpc: null,
    broadcast: null,
    connect: null,
    disconnect: null,
    fetchBlockheight: null,
    fetchInternalTxs: null,
    fetchNonce: null,
    fetchTokenBalance: null,
    fetchTokenBalances: null,
    fetchTxs: null,
    getBaseFeePerGas: null,
    multicastRpc: null,
    subscribeAddressSync: null
  }
  for (const [method, fn] of Object.entries(methods)) {
    fake[method] = async (...args: unknown[]) => {
      calls.push(`${name}.${method}`)
      return await fn(...args)
    }
  }
  return fake as unknown as NetworkAdapter
}

function makeNetwork(adapters: NetworkAdapter[]): {
  network: EthereumNetwork
  warnings: string[]
} {
  const warnings: string[] = []
  const network: EthereumNetwork = Object.create(EthereumNetwork.prototype)
  Object.assign(network, {
    ethEngine: {
      currencyInfo: { pluginId: 'robinhood' },
      log: () => undefined,
      warn(message: string) {
        warnings.push(message)
      }
    },
    networkAdapters: adapters
  })
  return { network, warnings }
}

async function merge(
  network: EthereumNetwork,
  update: EthereumNetworkUpdate
): Promise<void> {
  // eslint-disable-next-line @typescript-eslint/dot-notation
  await network['mergeInternalTxs'](update, params)
}

describe('EthereumNetwork mergeInternalTxs over Etherscan and Blockscout', function () {
  function makeAdapters(
    calls: string[],
    etherscan: () => Promise<EthereumNetworkUpdate>,
    blockscout: () => Promise<EthereumNetworkUpdate>
  ): NetworkAdapter[] {
    return [
      makeFake('primary', calls, { fetchTxs: async () => makeUpdate() }),
      makeFake('etherscan', calls, { fetchInternalTxs: etherscan }),
      makeFake('blockscout', calls, { fetchInternalTxs: blockscout })
    ]
  }

  it('merges Etherscan rows and never asks Blockscout', async function () {
    const calls: string[] = []
    const { network, warnings } = makeNetwork(
      makeAdapters(
        calls,
        async () => internalUpdate(ETHERSCAN),
        async () => internalUpdate(BLOCKSCOUT)
      )
    )
    const update = makeUpdate()

    await merge(network, update)

    const tuple = update.tokenTxs?.get(null)
    assert.sameMembers(tuple?.edgeTransactions.map(tx => tx.txid) ?? [], [
      externalTxid,
      internalTxid
    ])
    assert.isTrue(tuple?.includesInternal)
    assert.isUndefined(tuple?.partial)
    assert.equal(update.server, `${PRIMARY} + ${ETHERSCAN}`)
    assert.equal(update.blockHeight, 60)
    assert.deepEqual(calls, ['etherscan.fetchInternalTxs'])
    assert.lengthOf(warnings, 0)
  })

  it('falls through to Blockscout when Etherscan rejects', async function () {
    const calls: string[] = []
    const { network } = makeNetwork(
      makeAdapters(
        calls,
        async () => await Promise.reject(freePlanError),
        async () => internalUpdate(BLOCKSCOUT)
      )
    )
    const update = makeUpdate()

    await merge(network, update)

    const tuple = update.tokenTxs?.get(null)
    assert.sameMembers(tuple?.edgeTransactions.map(tx => tx.txid) ?? [], [
      externalTxid,
      internalTxid
    ])
    assert.isTrue(tuple?.includesInternal)
    assert.equal(update.server, `${PRIMARY} + ${BLOCKSCOUT}`)
    assert.deepEqual(calls, [
      'etherscan.fetchInternalTxs',
      'blockscout.fetchInternalTxs'
    ])
  })

  it('falls through to Blockscout on a build without etherscanApiKey', async function () {
    // What `getEvmScanApiKey` throws, before any fetch, when the app's
    // `ROBINHOOD_INIT` carries no `etherscanApiKey`
    const missingKeyError = new Error(
      'Missing etherscanApiKey for etherscan.io'
    )
    const calls: string[] = []
    const { network } = makeNetwork(
      makeAdapters(
        calls,
        async () => await Promise.reject(missingKeyError),
        async () => internalUpdate(BLOCKSCOUT)
      )
    )
    const update = makeUpdate()

    await merge(network, update)

    const tuple = update.tokenTxs?.get(null)
    assert.isTrue(tuple?.includesInternal)
    assert.isUndefined(tuple?.partial)
    assert.equal(update.server, `${PRIMARY} + ${BLOCKSCOUT}`)
    assert.deepEqual(calls, [
      'etherscan.fetchInternalTxs',
      'blockscout.fetchInternalTxs'
    ])
  })

  it('marks the pass partial when both reject', async function () {
    const calls: string[] = []
    const { network, warnings } = makeNetwork(
      makeAdapters(
        calls,
        async () => await Promise.reject(freePlanError),
        async () => await Promise.reject(new Error('blockscout down'))
      )
    )
    const update = makeUpdate()

    await merge(network, update)

    const tuple = update.tokenTxs?.get(null)
    assert.isTrue(tuple?.partial)
    assert.deepEqual(
      tuple?.edgeTransactions.map(tx => tx.txid),
      [externalTxid]
    )
    assert.notEqual(tuple?.includesInternal, true)
    assert.equal(update.server, PRIMARY)
    assert.lengthOf(warnings, 1)
  })

  it('asks neither when the history already includes internal rows', async function () {
    const calls: string[] = []
    const { network } = makeNetwork(
      makeAdapters(
        calls,
        async () => internalUpdate(ETHERSCAN),
        async () => internalUpdate(BLOCKSCOUT)
      )
    )
    const update = makeUpdate(true)

    await merge(network, update)

    assert.deepEqual(calls, [])
    assert.deepEqual(
      update.tokenTxs?.get(null)?.edgeTransactions.map(tx => tx.txid),
      [externalTxid]
    )
    assert.equal(update.server, PRIMARY)
  })
})

describe('EthereumNetwork with a failing Etherscan adapter', function () {
  it('broadcasts through RPC when the Etherscan proxy rejects', async function () {
    const calls: string[] = []
    const { network } = makeNetwork([
      makeFake('etherscan', calls, {
        broadcast: async () => await Promise.reject(freePlanError)
      }),
      makeFake('rpc', calls, {
        broadcast: async () => ({ result: { result: '0xabc' }, server: 'rpc' })
      })
    ])

    const result = await network.broadcastTx(makeTx(externalTxid, 0))

    assert.deepEqual(result as unknown, {
      result: { result: '0xabc' },
      server: 'rpc'
    })
  })

  const cases: Array<{
    method: 'fetchBlockheight' | 'fetchNonce' | 'fetchTokenBalance'
    update: EthereumNetworkUpdate
  }> = [
    { method: 'fetchNonce', update: { newNonce: '7', server: 'blockscout' } },
    {
      method: 'fetchBlockheight',
      update: { blockHeight: 123, server: 'blockscout' }
    },
    {
      method: 'fetchTokenBalance',
      update: { server: 'blockscout', tokenBal: new Map([[null, '5']]) }
    }
  ]
  for (const { method, update } of cases) {
    it(`falls through to Blockscout for ${method}`, async function () {
      const calls: string[] = []
      const { network } = makeNetwork([
        makeFake('rpc', calls, {
          [method]: async () => await Promise.reject(new Error('rpc down'))
        }),
        makeFake('etherscan', calls, {
          [method]: async () => await Promise.reject(freePlanError)
        }),
        makeFake('blockscout', calls, { [method]: async () => update })
      ])

      const result = await network.check(method, null)

      assert.deepEqual(result, update)
      assert.deepEqual(calls, [
        `rpc.${method}`,
        `etherscan.${method}`,
        `blockscout.${method}`
      ])
    })
  }
})
