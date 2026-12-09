import { assert } from 'chai'
import { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import {
  EthereumNetwork,
  EthereumNetworkUpdate
} from '../../../src/ethereum/EthereumNetwork'
import type { GetTxsParams } from '../../../src/ethereum/networkAdapters/networkAdapterTypes'
import { NetworkAdapter } from '../../../src/ethereum/networkAdapters/networkAdapterTypes'

const PARAMS: GetTxsParams = { startBlock: 100, startDate: 0, tokenId: null }

const makeTx = (txid: string): EdgeTransaction => ({
  blockHeight: 150,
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
})

const EXTERNAL_TXID = `0x${'1'.repeat(64)}`
const ETHERSCAN_TXID = `0x${'2'.repeat(64)}`
const BLOCKSCOUT_TXID = `0x${'3'.repeat(64)}`

/**
 * Robinhood Chain's adapters as the engine sees them for internal
 * transactions: Alchemy and the RPC adapter do not serve them, then
 * Etherscan (`internalTxsSource`), then Blockscout.
 */
function makeRobinhoodNetwork(sources: {
  etherscan: () => Promise<EthereumNetworkUpdate>
  blockscout: () => Promise<EthereumNetworkUpdate>
}): EthereumNetwork {
  const engine = {
    currencyInfo: { pluginId: 'robinhood' },
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: { networkAdapterConfigs: [] },
    walletInfo: { id: 'w' },
    warn: () => undefined
  }
  const network = new EthereumNetwork(engine as unknown as EthereumEngine)
  network.networkAdapters = [
    { fetchInternalTxs: null },
    { fetchInternalTxs: null },
    { fetchInternalTxs: sources.etherscan },
    { fetchInternalTxs: sources.blockscout }
  ] as unknown as NetworkAdapter[]
  return network
}

function makeInternalUpdate(txid: string, server: string) {
  return async (): Promise<EthereumNetworkUpdate> => ({
    blockHeight: 150,
    server,
    tokenTxs: new Map([
      [
        null,
        {
          blockHeight: 100,
          edgeTransactions: [makeTx(txid)],
          includesInternal: true
        }
      ]
    ])
  })
}

async function failing(): Promise<EthereumNetworkUpdate> {
  throw new Error('Free API access is not supported for this chain')
}

/** An Alchemy history pass, which never includes internal transactions */
function makeExternalUpdate(): EthereumNetworkUpdate {
  return {
    blockHeight: 150,
    server: 'alchemy',
    tokenTxs: new Map([
      [null, { blockHeight: 100, edgeTransactions: [makeTx(EXTERNAL_TXID)] }]
    ])
  }
}

async function mergeInternalTxs(
  network: EthereumNetwork,
  update: EthereumNetworkUpdate
): Promise<void> {
  const internals = network as unknown as {
    mergeInternalTxs: (
      update: EthereumNetworkUpdate,
      params: GetTxsParams
    ) => Promise<void>
  }
  await internals.mergeInternalTxs(update, PARAMS)
}

describe('Robinhood internal transaction sources', function () {
  it('takes Etherscan rows without asking Blockscout', async function () {
    let blockscoutCalls = 0
    const network = makeRobinhoodNetwork({
      etherscan: makeInternalUpdate(ETHERSCAN_TXID, 'etherscan'),
      blockscout: async () => {
        ++blockscoutCalls
        return await makeInternalUpdate(BLOCKSCOUT_TXID, 'blockscout')()
      }
    })
    const update = makeExternalUpdate()

    await mergeInternalTxs(network, update)

    const tuple = update.tokenTxs?.get(null)
    assert.equal(blockscoutCalls, 0)
    assert.isTrue(tuple?.includesInternal)
    assert.notEqual(tuple?.partial, true)
    assert.sameMembers(tuple?.edgeTransactions.map(tx => tx.txid) ?? [], [
      EXTERNAL_TXID,
      ETHERSCAN_TXID
    ])
  })

  it('falls back to Blockscout when Etherscan refuses', async function () {
    const network = makeRobinhoodNetwork({
      etherscan: failing,
      blockscout: makeInternalUpdate(BLOCKSCOUT_TXID, 'blockscout')
    })
    const update = makeExternalUpdate()

    await mergeInternalTxs(network, update)

    const tuple = update.tokenTxs?.get(null)
    assert.isTrue(tuple?.includesInternal)
    assert.notEqual(tuple?.partial, true)
    assert.sameMembers(tuple?.edgeTransactions.map(tx => tx.txid) ?? [], [
      EXTERNAL_TXID,
      BLOCKSCOUT_TXID
    ])
  })

  it('marks the pass partial when both fail', async function () {
    const network = makeRobinhoodNetwork({
      etherscan: failing,
      blockscout: failing
    })
    const update = makeExternalUpdate()

    await mergeInternalTxs(network, update)

    const tuple = update.tokenTxs?.get(null)
    assert.isTrue(tuple?.partial)
    assert.notEqual(tuple?.includesInternal, true)
  })
})
