import { assert } from 'chai'
import { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import {
  EthereumNetwork,
  EthereumNetworkUpdate
} from '../../../src/ethereum/EthereumNetwork'
import {
  GetTxsParams,
  NetworkAdapter
} from '../../../src/ethereum/networkAdapters/networkAdapterTypes'
import { useFakeTimers } from '../../fakeTimers'

const externalTxid =
  '0x1111111111111111111111111111111111111111111111111111111111111111'
const internalTxid =
  '0x2222222222222222222222222222222222222222222222222222222222222222'

const params: GetTxsParams = { startBlock: 0, startDate: 0, tokenId: null }

const makeTx = (txid: string): EdgeTransaction => ({
  blockHeight: 500,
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

/** A history pass from a source that does not report internal transactions. */
const makeExternalUpdate = (): EthereumNetworkUpdate => ({
  blockHeight: 500,
  server: 'alchemy',
  tokenTxs: new Map([
    [null, { blockHeight: 0, edgeTransactions: [makeTx(externalTxid)] }]
  ])
})

/** An internal-transaction source that settles after `ms`. */
function makeSource(
  server: string,
  ms: number,
  outcome: 'resolve' | 'reject'
): NetworkAdapter {
  const fetchInternalTxs = async (): Promise<EthereumNetworkUpdate> =>
    await new Promise((resolve, reject) =>
      setTimeout(() => {
        if (outcome === 'reject') {
          reject(new Error(`${server} failed`))
          return
        }
        resolve({
          blockHeight: 600,
          server,
          tokenTxs: new Map([
            [
              null,
              {
                blockHeight: 0,
                edgeTransactions: [makeTx(internalTxid)],
                includesInternal: true
              }
            ]
          ])
        })
      }, ms)
    )
  return { fetchInternalTxs } as unknown as NetworkAdapter
}

function makeNetwork(sources: NetworkAdapter[]): {
  merge: (update: EthereumNetworkUpdate) => Promise<void>
  warnings: string[]
} {
  const warnings: string[] = []
  const engine = {
    currencyInfo: { pluginId: 'test' },
    log: Object.assign(() => {}, { warn: () => {} }),
    networkInfo: { networkAdapterConfigs: [] },
    walletInfo: { id: 'w' },
    warn(message: string) {
      warnings.push(message)
    }
  }
  const network = new EthereumNetwork(engine as unknown as EthereumEngine)
  network.networkAdapters = sources
  // eslint-disable-next-line @typescript-eslint/dot-notation
  const mergeInternalTxs = network['mergeInternalTxs'].bind(network)
  return {
    merge: async update => await mergeInternalTxs(update, params),
    warnings
  }
}

/**
 * Robinhood Chain lists Blockscout and then Etherscan as internal-transaction
 * sources. The pass should only be marked partial when neither answers.
 */
describe('mergeInternalTxs with two internal-transaction sources', function () {
  it('merges Etherscan rows when Blockscout fails', async function () {
    const { merge, warnings } = makeNetwork([
      makeSource('blockscout', 10, 'reject'),
      makeSource('etherscan', 10, 'resolve')
    ])
    const update = makeExternalUpdate()

    await merge(update)

    const tuple = update.tokenTxs?.get(null)
    assert.isTrue(tuple?.includesInternal)
    assert.isUndefined(tuple?.partial)
    assert.sameMembers(tuple?.edgeTransactions.map(tx => tx.txid) ?? [], [
      externalTxid,
      internalTxid
    ])
    assert.equal(update.blockHeight, 600)
    assert.equal(update.server, 'alchemy + etherscan')
    assert.lengthOf(warnings, 0)
  })

  it('keeps the external rows as a partial pass when both fail', async function () {
    const { merge, warnings } = makeNetwork([
      makeSource('blockscout', 10, 'reject'),
      makeSource('etherscan', 10, 'reject')
    ])
    const update = makeExternalUpdate()

    await merge(update)

    const tuple = update.tokenTxs?.get(null)
    assert.isTrue(tuple?.partial)
    assert.isUndefined(tuple?.includesInternal)
    assert.deepEqual(
      tuple?.edgeTransactions.map(tx => tx.txid),
      [externalTxid]
    )
    assert.lengthOf(warnings, 1)
  })

  it('leaves the pass alone when no source qualifies', async function () {
    const { merge } = makeNetwork([])
    const update = makeExternalUpdate()

    await merge(update)

    const tuple = update.tokenTxs?.get(null)
    assert.isUndefined(tuple?.partial)
    assert.isUndefined(tuple?.includesInternal)
    assert.equal(update.server, 'alchemy')
  })

  it('waits for a slow Blockscout after Etherscan fails fast', async function () {
    const clock = useFakeTimers()
    try {
      const { merge } = makeNetwork([
        makeSource('blockscout', 7000, 'resolve'),
        makeSource('etherscan', 10, 'reject')
      ])
      const update = makeExternalUpdate()
      let merged = false
      merge(update).then(() => {
        merged = true
      }, assert.fail)

      // Etherscan starts after the 5 s stagger and fails at once, while
      // Blockscout is still on its way:
      await clock.advance(6990)
      assert.isFalse(merged)
      await clock.advance(20)
      assert.isTrue(merged)

      const tuple = update.tokenTxs?.get(null)
      assert.isTrue(tuple?.includesInternal)
      assert.isUndefined(tuple?.partial)
      assert.equal(update.server, 'alchemy + blockscout')
    } finally {
      clock.restore()
    }
  })
})
