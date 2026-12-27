import { assert } from 'chai'
import { describe, it } from 'mocha'

import { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import {
  EthereumNetwork,
  EthereumNetworkUpdate
} from '../../../src/ethereum/EthereumNetwork'
import { NetworkAdapter } from '../../../src/ethereum/networkAdapters/networkAdapterTypes'
import { fakeLog } from '../../fake/fakeLog'

const UPDATE: EthereumNetworkUpdate = { server: 'rpc.test' }

/**
 * An `EthereumNetwork` with one adapter, which runs `onRequest` before each
 * answer, and the list of updates the network applied.
 */
function makeNetwork(onRequest: (network: EthereumNetwork) => void): {
  network: EthereumNetwork
  applied: EthereumNetworkUpdate[]
} {
  const engine = {
    allTokensMap: {},
    lightMode: false,
    log: fakeLog,
    networkInfo: { addressQueryLookbackBlocks: 0, networkAdapterConfigs: [] },
    walletInfo: { id: 'w' },
    walletLocalData: { lastTransactionDate: {}, lastTransactionQueryHeight: {} }
  }
  const network = new EthereumNetwork(engine as unknown as EthereumEngine)
  const answer = async (): Promise<EthereumNetworkUpdate> => {
    onRequest(network)
    return UPDATE
  }
  network.networkAdapters = [
    {
      fetchTokenBalance: answer,
      fetchTokenBalances: answer,
      fetchTxs: answer
    } as unknown as NetworkAdapter
  ]
  const applied: EthereumNetworkUpdate[] = []
  network.processEthereumNetworkUpdate = update => {
    applied.push(update)
  }
  return { network, applied }
}

describe('EthereumNetwork late updates', function () {
  it('applies balances and transactions while the engine runs', async function () {
    const { network, applied } = makeNetwork(() => {})

    await network.acquireTokenBalances()
    await network.acquireTokenBalance(null)
    await network.acquireTxs(null)

    assert.deepEqual(applied, [UPDATE, UPDATE, UPDATE])
  })

  it('drops balances and transactions that arrive after a stop', async function () {
    const { network, applied } = makeNetwork(network => {
      network.stop()
    })

    await network.acquireTokenBalances()
    await network.acquireTokenBalance(null)
    await network.acquireTxs(null)

    assert.deepEqual(applied, [])
  })
})
