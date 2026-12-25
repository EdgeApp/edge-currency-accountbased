import { assert } from 'chai'
import { Disklet } from 'disklet'
import { EdgeCurrencyEngine, EdgeTransaction, makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { PluginEnvironment } from '../../src/common/innerPlugin'
import { makeTokenSyncTracker } from '../../src/common/SyncTracker'
import { TRANSACTION_STORE_FILE, TXID_LIST_FILE } from '../../src/common/types'
import { currencyInfo } from '../../src/ethereum/info/ethereumInfo'
import { expectRejection } from '../expectRejection'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { fakeLog } from '../fake/fakeLog'

type Tools = ConstructorParameters<typeof CurrencyEngine>[1]

const STORED_TX: EdgeTransaction = {
  blockHeight: 100,
  currencyCode: 'ETH',
  date: 1700000000,
  isSend: true,
  memos: [],
  nativeAmount: '-1',
  networkFee: '1',
  networkFees: [],
  ourReceiveAddresses: [],
  signedTx: '',
  tokenId: null,
  txid: 'a',
  walletId: 'wallet-1'
}

/** An engine whose stored transactions are still on disk. */
async function makeEngine(
  wrapDisklet: (disklet: Disklet) => Partial<Disklet>
): Promise<EdgeCurrencyEngine> {
  const io = makeFakeIo()
  await io.disklet.setText(
    TRANSACTION_STORE_FILE,
    JSON.stringify({ '': [STORED_TX] })
  )
  const disklet = { ...io.disklet, ...wrapDisklet(io.disklet) }

  const env: Partial<PluginEnvironment<{}>> = {
    builtinTokens: {},
    currencyInfo,
    io,
    log: fakeLog
  }
  const engine = new CurrencyEngine(
    env as PluginEnvironment<{}>,
    { currencyInfo, io } as unknown as Tools,
    { id: 'wallet-1', type: 'wallet:ethereum', keys: { publicKey: '0x0' } },
    {
      callbacks: fakeEngineCallbacks,
      customTokens: {},
      enabledTokenIds: [],
      log: fakeLog,
      // Without a checkpoint, loadEngine would load them:
      seenTxCheckpoint: '1',
      userSettings: {},
      walletLocalDisklet: disklet,
      walletLocalEncryptedDisklet: disklet,
      walletSettings: {}
    },
    makeTokenSyncTracker
  )
  await engine.loadEngine()
  return engine
}

describe('stored transactions', function () {
  it('reach every caller that asks during the load', async function () {
    let reads = 0
    const engine = await makeEngine(disklet => ({
      async getText(path) {
        if (path === TRANSACTION_STORE_FILE) ++reads
        return await disklet.getText(path)
      }
    }))

    const answers = await Promise.all([
      engine.getTransactions({ tokenId: null }),
      engine.getTransactions({ tokenId: null })
    ])

    assert.deepEqual(answers, [[STORED_TX], [STORED_TX]])
    assert.equal(reads, 1)
  })

  it('load again after a load that rejected', async function () {
    let isFailing = true
    const engine = await makeEngine(disklet => ({
      async setText(path, text) {
        // The first load has no list of txids to read, and saves one:
        if (isFailing && path === TXID_LIST_FILE) {
          isFailing = false
          throw new Error('disk full')
        }
        await disklet.setText(path, text)
      }
    }))

    await expectRejection(
      engine.getTransactions({ tokenId: null }),
      'Error: disk full'
    )
    assert.lengthOf(await engine.getTransactions({ tokenId: null }), 1)
  })
})
