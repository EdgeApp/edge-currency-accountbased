import { expect } from 'chai'
import { EdgeTokenId, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { XrpEngine } from '../../src/ripple/RippleEngine'
import { fakeLog } from '../fake/fakeLog'

const ADDRESS = 'rPT1Sjq2YGrBMTttX4GZHjKu9dyfzbpAYe'
const ISSUER = 'rvYAfWj5gh67oV6fW32ZzP3Aw4Eubs59B'

/** Runs one trust line change through the engine, and returns what it adds. */
function process(
  previous: string,
  final: string,
  multiplier: string = '1000000'
): EdgeTransaction[] {
  const added: EdgeTransaction[] = []
  const engine = {
    addTransaction: (_tokenId: EdgeTokenId, tx: EdgeTransaction) =>
      added.push(tx),
    currencyInfo: { currencyCode: 'XRP', denominations: [] },
    getCurrencyCode: () => 'USD',
    getDenomination: () => ({ name: 'USD', multiplier }),
    log: fakeLog,
    processRippleDexTx: () => undefined,
    walletId: 'wallet-1',
    walletLocalData: { publicKey: ADDRESS }
  }
  const amount = (value: string): object => ({
    currency: 'USD',
    issuer: 'rrrrrrrrrrrrrrrrrrrrBZbvji',
    value
  })
  XrpEngine.prototype.processRippleTransaction.call(
    engine as unknown as XrpEngine,
    {
      meta: {
        AffectedNodes: [
          {
            ModifiedNode: {
              LedgerEntryType: 'RippleState',
              LedgerIndex: '00',
              FinalFields: {
                Balance: amount(final),
                HighLimit: { currency: 'USD', issuer: ISSUER, value: '0' },
                LowLimit: { currency: 'USD', issuer: ADDRESS, value: '100' }
              },
              PreviousFields: { Balance: amount(previous) }
            }
          }
        ],
        TransactionIndex: 0,
        TransactionResult: 'tesSUCCESS'
      },
      tx: { date: 700000000, hash: 'AB', ledger_index: 80000000 }
    } as unknown as Parameters<XrpEngine['processRippleTransaction']>[0]
  )
  return added
}

describe('processRippleTransaction', function () {
  it('records whole native amounts for a value with more decimals', function () {
    const [received] = process('0', '1.23456789012345')
    expect(received.nativeAmount).equals('1234567')
    expect(received.isSend).equals(false)

    const [sent] = process('1.23456789012345', '0')
    expect(sent.nativeAmount).equals('-1234567')
    expect(sent.isSend).equals(true)
  })

  it('reads a value the ledger writes with an exponent', function () {
    const [sent] = process('7.533731253448363e-7', '0', '1000000000000000000')
    expect(sent.nativeAmount).equals('-753373125344')
    expect(sent.isSend).equals(true)
  })

  it('keeps the direction of an amount below one native unit', function () {
    const [sent] = process('0.00000012', '0')
    expect(sent.nativeAmount).equals('0')
    expect(sent.isSend).equals(true)
  })
})
