import { assert } from 'chai'
import { EdgeTokenId, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import {
  EthereumNetwork,
  EthereumNetworkUpdate
} from '../../../src/ethereum/EthereumNetwork'
import { NetworkAdapter } from '../../../src/ethereum/networkAdapters/networkAdapterTypes'

const externalTxid =
  '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
const internalTxid =
  '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'

const makeTx = (txid: string, nativeAmount: string): EdgeTransaction => ({
  blockHeight: 500,
  currencyCode: 'ETH',
  date: 1,
  isSend: false,
  memos: [],
  nativeAmount,
  networkFee: '0',
  networkFees: [],
  ourReceiveAddresses: [],
  signedTx: '',
  tokenId: null,
  txid,
  walletId: 'w'
})

const makeUpdate = (
  txs: EdgeTransaction[],
  includesInternal: boolean,
  server: string
): EthereumNetworkUpdate => ({
  blockHeight: 500,
  server,
  tokenTxs: new Map([
    [null, { blockHeight: 0, edgeTransactions: txs, includesInternal }]
  ])
})

type InternalSource = () => Promise<EthereumNetworkUpdate>

/**
 * An `EthereumNetwork` whose adapters are, in config order, a history source
 * without internal transactions (Alchemy on Robinhood) and then one
 * `fetchInternalTxs` source per entry in `internalSources` (Etherscan, then
 * Blockscout). Records what the engine was handed and which sources ran.
 */
function makeNetwork(internalSources: InternalSource[]): {
  network: EthereumNetwork
  added: EdgeTransaction[]
  called: number[]
  syncedTokenIds: EdgeTokenId[][]
} {
  const added: EdgeTransaction[] = []
  const called: number[] = []
  const syncedTokenIds: EdgeTokenId[][] = []

  const walletLocalData = {
    blockHeight: 400,
    highestTxBlockHeight: 0,
    lastTransactionDate: {},
    lastTransactionQueryHeight: {}
  }
  const engine = {
    addTransaction(tokenId: EdgeTokenId, tx: EdgeTransaction) {
      added.push(tx)
    },
    allTokensMap: {},
    currencyEngineCallbacks: { onNewTokens() {} },
    currencyInfo: { pluginId: 'test' },
    lightMode: false,
    log: Object.assign(() => {}, { warn: () => {} }),
    networkInfo: { addressQueryLookbackBlocks: 0, networkAdapterConfigs: [] },
    sendTransactionEvents() {},
    syncComplete: false,
    syncTracker: {
      setHistoryRatios(tokenIds: EdgeTokenId[]) {
        syncedTokenIds.push(tokenIds)
      }
    },
    transactionList: {},
    txIdMap: {},
    updateBlockHeight(height: number) {
      walletLocalData.blockHeight = height
    },
    walletInfo: { id: 'w' },
    walletLocalData,
    walletLocalDataDirty: false,
    warn: () => {}
  }

  const network = new EthereumNetwork(engine as unknown as EthereumEngine)
  const historySource = {
    fetchInternalTxs: null,
    fetchTxs: async () =>
      makeUpdate([makeTx(externalTxid, '1000')], false, 'alchemy')
  }
  const internalAdapters = internalSources.map((source, index) => ({
    fetchInternalTxs: async () => {
      called.push(index)
      return await source()
    },
    fetchTxs: null
  }))
  network.networkAdapters = [
    historySource,
    ...internalAdapters
  ] as unknown as NetworkAdapter[]

  return { network, added, called, syncedTokenIds }
}

const answer =
  (server: string): InternalSource =>
  async () =>
    makeUpdate([makeTx(internalTxid, '7')], true, server)

const fail: InternalSource = async () => {
  throw new Error('refused')
}

/**
 * Robinhood's native history comes from Alchemy without internal
 * transactions, and `mergeInternalTxs` asks the `fetchInternalTxs` adapters
 * in config order: Etherscan first, Blockscout only when Etherscan fails (or,
 * through `asyncWaterfall`, has not answered within 5 s).
 */
describe('acquireTxs with two internal-transaction sources', function () {
  it('merges the first source and never asks the second', async function () {
    const { network, added, called, syncedTokenIds } = makeNetwork([
      answer('etherscan'),
      answer('blockscout')
    ])

    await network.acquireTxs(null)

    assert.deepEqual(called, [0])
    assert.sameMembers(
      added.map(tx => tx.txid),
      [externalTxid, internalTxid]
    )
    assert.include(syncedTokenIds[0], null)
  })

  it('falls back to the second source when the first fails', async function () {
    const { network, added, called } = makeNetwork([fail, answer('blockscout')])

    await network.acquireTxs(null)

    assert.deepEqual(called, [0, 1])
    assert.sameMembers(
      added.map(tx => tx.txid),
      [externalTxid, internalTxid]
    )
  })

  it('applies external rows as partial when both fail', async function () {
    const { network, added, syncedTokenIds } = makeNetwork([fail, fail])

    await network.acquireTxs(null)

    assert.deepEqual(
      added.map(tx => tx.txid),
      [externalTxid]
    )
    assert.notInclude(syncedTokenIds[0], null)
  })
})
