import { expect } from 'chai'
import {
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeTransaction,
  makeFakeIo,
  makeMemoryTxDatabase
} from 'edge-core-js'
import { describe, it } from 'mocha'

import plugins from '../../src/index'
import { XrpEngine } from '../../src/ripple/RippleEngine'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { fakeLog } from '../fake/fakeLog'
import { makeMemoryPluginStore, makeReadOnlyDisklet } from '../fake/fakeStorage'

const WALLET_ID = 'wallet-1'

describe('XRP token activation', function () {
  it('saves each broadcast through the wallet, so the core stores it', async function () {
    this.timeout(30000)
    const fakeIo = makeFakeIo()
    const plugin = plugins.ripple({
      infoPayload: {},
      initOptions: {},
      io: fakeIo,
      log: fakeLog,
      nativeIo: {},
      pluginDatabase: makeMemoryPluginStore(),
      pluginDisklet: fakeIo.disklet
    })
    const engine = (await plugin.makeCurrencyEngine(
      {
        id: WALLET_ID,
        type: plugin.currencyInfo.walletType,
        keys: { publicKey: 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe' }
      },
      {
        callbacks: fakeEngineCallbacks,
        customTokens: {},
        enabledTokenIds: [],
        legacyDisklet: makeReadOnlyDisklet(fakeIo.disklet),
        log: fakeLog,
        txDatabase: await makeMemoryTxDatabase({
          walletId: WALLET_ID,
          pluginId: 'ripple'
        }),
        userSettings: {},
        walletLocalEncryptedDisklet: fakeIo.disklet,
        walletSettings: {}
      }
    )) as XrpEngine
    // The wallet saves to the engine too, so a call from here is a second one:
    engine.saveTx = async () => {
      throw new Error('Saved past the wallet')
    }

    const saved: EdgeTransaction[] = []
    const wallet = {
      id: WALLET_ID,
      makeSpend: async ({ otherParams }: EdgeSpendInfo) => ({
        otherParams,
        signedTx: '',
        tokenId: null,
        txid: ''
      }),
      signTx: async (tx: EdgeTransaction) => ({ ...tx, signedTx: 'signed' }),
      broadcastTx: async (tx: EdgeTransaction) => ({
        ...tx,
        txid: `tx-${String(tx.otherParams?.activateTokenId)}`
      }),
      saveTx: async (tx: EdgeTransaction) => {
        saved.push(tx)
      }
    } as unknown as EdgeCurrencyWallet

    const activateTokenIds = Object.keys(engine.allTokensMap).slice(0, 2)
    const quote = await engine.engineActivateWallet({
      activateTokenIds,
      paymentInfo: { wallet, tokenId: null }
    })
    const { transactions } = await quote.approve()
    const txids = activateTokenIds.map(tokenId => `tx-${tokenId}`)
    expect(txids.length).equals(2)
    expect(saved.map(tx => tx.txid)).deep.equals(txids)
    expect(saved).deep.equals(transactions)
  })
})
