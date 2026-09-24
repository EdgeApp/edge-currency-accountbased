import { Transactions } from '@fioprotocol/fiosdk/lib/transactions/Transactions'
import { assert } from 'chai'
import { EdgeTokenId, EdgeTransaction } from 'edge-core-js'
import { describe, it } from 'mocha'

import {
  FindTransaction,
  FioEngine,
  GetTransactionList,
  parseAction
} from '../../src/fio/FioEngine'
import { asFioHistoryNodeAction } from '../../src/fio/fioSchema'
import fioactions from '../fixtures/fioactions.json'

describe('FioEngine.signTx', function () {
  const { createRawTransaction } = Transactions.prototype
  afterEach(function () {
    Transactions.prototype.createRawTransaction = createRawTransaction
  })

  /** The tpid an engine with no balance signs with. */
  async function signedTpid(
    transactionList: Record<string, unknown[]>,
    stored: Record<string, unknown[]>
  ): Promise<unknown> {
    let tpid: unknown
    Transactions.prototype.createRawTransaction = async opts => {
      tpid = opts.data.tpid
      throw new Error('captured')
    }
    const engine = Object.assign(Object.create(FioEngine.prototype), {
      getBalance: () => '0',
      async loadTransactions() {
        this.transactionList = stored
      },
      networkInfo: { apiUrls: ['https://fio.test/v1/'] },
      tpid: 'finance@edge',
      transactionList,
      walletInfo: { keys: { publicKey: 'FIO5' } }
    })
    let error: unknown
    await engine
      .signTx(
        {
          otherParams: {
            txParams: { action: 'trnsfiopubky', account: 'fio.token', data: {} }
          }
        },
        { fioKey: '5' }
      )
      .catch((e: unknown) => {
        error = e
      })
    assert.include(String(error), 'captured')
    return tpid
  }

  it('signs for a wallet with no history in memory', async function () {
    assert.equal(await signedTpid({}, {}), undefined)
  })

  it('reads the stored history to decide on the tpid', async function () {
    const stored = { '': [{ nativeAmount: '5' }] }
    assert.equal(await signedTpid({ '': [] }, stored), 'finance@edge')
  })
})

describe(`Fio engine`, function () {
  it('parseAction', function () {
    const transactions: Record<string, EdgeTransaction[]> = { '': [] }
    const findTransaction: FindTransaction = (
      tokenId: EdgeTokenId,
      txid: string
    ) => transactions[tokenId ?? ''].findIndex(tx => tx.txid === txid)

    const getTransactionList: GetTransactionList = (tokenId: EdgeTokenId) =>
      transactions[tokenId ?? '']

    for (const rawAction of fioactions.input) {
      const action = asFioHistoryNodeAction(rawAction)
      const result = parseAction({
        action,
        actor: 'wpvee4fsdbvu',
        tokenId: null,
        currencyCode: 'FIO',
        denom: {
          name: 'FIO',
          multiplier: '1000000000',
          symbol: 'ᵮ'
        },
        highestTxHeight: 0,
        publicKey: 'FIO73pdX8TKfEn4XRnzS6C2T65QW2RtrD6NBNzoAYxUg9D1BtgR5f',
        walletId: 'FIO_fake_walletId',
        findTransaction,
        getTransactionList
      })
      const { transaction } = result
      if (transaction != null) {
        transactions[''].push(transaction)
      }
    }

    assert.equal(
      JSON.stringify(transactions, null, 2),
      JSON.stringify(fioactions.output, null, 2)
    )
  })
})
