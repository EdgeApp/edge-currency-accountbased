import { expect } from 'chai'
import {
  EdgeCurrencyWallet,
  EdgeSpendInfo,
  EdgeTransaction
} from 'edge-core-js'
import { describe, it } from 'mocha'

import { XrpEngine } from '../../src/ripple/RippleEngine'
import { FAKE_WALLET_ID, makeFakePluginEngine } from '../fake/fakePluginEngine'

describe('XRP token activation', function () {
  it('saves each broadcast through the wallet, so the core stores it', async function () {
    this.timeout(30000)
    const engine = (await makeFakePluginEngine('ripple', {
      publicKey: 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe'
    })) as XrpEngine
    // The wallet saves to the engine too, so a call from here is a second one:
    engine.saveTx = async () => {
      throw new Error('Saved past the wallet')
    }

    const saved: EdgeTransaction[] = []
    const wallet = {
      id: FAKE_WALLET_ID,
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
