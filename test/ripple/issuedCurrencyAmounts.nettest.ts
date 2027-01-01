/**
 * Live contract test: XRPL issued-currency amounts become whole native amounts.
 *
 * Service: the public rippled servers the engine connects to (`account_tx`).
 * Env vars: none.
 * Catalog: "XRPL account_tx: token values finer than the token's 18 decimals".
 * The two transactions are validated ledger history, so their values are fixed.
 */
import { expect } from 'chai'
import { EdgeTokenId, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'
import { Client, getBalanceChanges } from 'xrpl'

import { XrpEngine } from '../../src/ripple/RippleEngine'
import { builtinTokens } from '../../src/ripple/rippleInfo'
import { fakeLog } from '../fake/fakeLog'

const ADDRESS = 'rpK3DLr8vDhPDGEPRKSjb65gdgehDga4ZZ'
const RLUSD =
  '524C555344000000000000000000000000000000-rMxCKbEDwqr76QuheSUMdEGf4B9xJ8m5De'
const SERVER = 'wss://s2.ripple.com'

const CASES = [
  {
    ledger: 109330586,
    nativeAmount: '-617527210713748',
    txid: '496810c9c35af6d9469bf61d3580fb0081bf4988d286d48da70a79dc47f91b55',
    value: '-0.0006175272107137483'
  },
  {
    ledger: 109330599,
    nativeAmount: '-753373125344',
    txid: 'c54b227307ba8dd2c1e20c5dad52cae0e13224dac884c497ee093da635e45cf1',
    value: '-7.533731253448363e-7'
  }
]

describe('XRPL issued-currency amounts', function () {
  this.timeout(30000)

  for (const { ledger, nativeAmount, txid, value } of CASES) {
    it(`reads ${value} RLUSD as a whole native amount`, async function () {
      const client = new Client(SERVER)
      await client.connect()
      try {
        const { result } = await client.request({
          account: ADDRESS,
          command: 'account_tx',
          ledger_index_max: ledger,
          ledger_index_min: ledger
        })
        const accountTx = result.transactions.find(
          ({ tx }) => tx?.hash?.toLowerCase() === txid
        )
        if (accountTx == null || typeof accountTx.meta !== 'object') {
          throw new Error(`The server has no transaction ${txid}`)
        }

        // The server still reports the value this case is about:
        const values = getBalanceChanges(accountTx.meta)
          .filter(change => change.account === ADDRESS)
          .flatMap(change => change.balances)
          .filter(balance => balance.issuer != null)
          .map(balance => balance.value)
        expect(values).deep.equals([value])

        const added = new Map<EdgeTokenId, EdgeTransaction>()
        const engine = {
          addTransaction: (tokenId: EdgeTokenId, tx: EdgeTransaction) =>
            added.set(tokenId, tx),
          currencyInfo: { currencyCode: 'XRP', denominations: [] },
          getCurrencyCode: () => builtinTokens[RLUSD].currencyCode,
          getDenomination: () => builtinTokens[RLUSD].denominations[0],
          log: fakeLog,
          processRippleDexTx: () => undefined,
          walletId: 'wallet-1',
          walletLocalData: { publicKey: ADDRESS }
        }
        XrpEngine.prototype.processRippleTransaction.call(
          engine as unknown as XrpEngine,
          accountTx
        )
        const sent = added.get(RLUSD)
        expect(sent?.nativeAmount).equals(nativeAmount)
        expect(sent?.isSend).equals(true)
      } finally {
        await client.disconnect()
      }
    })
  }
})
