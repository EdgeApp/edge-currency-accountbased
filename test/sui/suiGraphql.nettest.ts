/**
 * Live contract tests for Mysten's Sui GraphQL service
 * (https://graphql.mainnet.sui.io/graphql). No keys or env vars needed.
 *
 * Pins these odd-input catalog entries:
 * - Sui GraphQL: cursor error wording
 * - Sui: sending from an address holding 50 or more coin objects
 * - Sui GraphQL: long framework package addresses
 *
 * Every call is a read or a simulation; nothing is signed or executed.
 */
import { Transaction } from '@mysten/sui/transactions'
import { SUI_TYPE_ARG } from '@mysten/sui/utils'
import { assert } from 'chai'
import type { JsonObject } from 'edge-core-js/types'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import {
  BALANCES_QUERY,
  cleanGraphqlBalances,
  cleanGraphqlHistoryPage,
  HISTORY_QUERY,
  SuiCursorError,
  toSuiHistoryTx
} from '../../src/sui/suiGraphql'
import { makeSuiResolverClient } from '../../src/sui/suiGraphqlClient'
/** The node `suiInfo` configures for mainnet. */
const url = 'https://graphql.mainnet.sui.io/graphql'

type BuildClient = NonNullable<
  NonNullable<Parameters<Transaction['build']>[0]>['client']
>

/** An ordinary address with a SUI balance and a transaction history. */
const ACTIVE_ADDRESS =
  '0x2e4706e435195185d69597fdb69bcab9e57a0fa297a14bbfbe70196017de12be'

/** An address that has never been used. */
const EMPTY_ADDRESS = `0x${'1'.repeat(63)}7`

/**
 * The zero address. People send SUI there to burn it, so it holds far more
 * than 50 SUI coin objects.
 */
const COIN_HEAVY_ADDRESS = `0x${'0'.repeat(64)}`

const callGraphql = async (
  query: string,
  variables: JsonObject
): Promise<unknown> => {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables })
  })
  assert.isTrue(response.ok, `HTTP ${response.status}`)
  return await response.json()
}

describe('Sui GraphQL nettest', function () {
  this.timeout(60000)

  it('reads balances with the native coin type shortened', async () => {
    const { balances } = cleanGraphqlBalances(
      await callGraphql(BALANCES_QUERY, {
        address: ACTIVE_ADDRESS,
        after: null
      })
    )
    const sui = balances.find(balance => balance.coinType === SUI_TYPE_ARG)
    assert.isDefined(sui, 'no 0x2::sui::SUI balance')
    assert.isFalse(
      balances.some(balance => /^0x0{10,}2::/.test(balance.coinType)),
      'a framework coin type kept its long package address'
    )
  })

  it('reads a history page into stored transactions', async () => {
    const { transactions } = cleanGraphqlHistoryPage(
      await callGraphql(HISTORY_QUERY, { address: ACTIVE_ADDRESS, after: null })
    )
    assert.isAbove(transactions.length, 0)
    for (const tx of transactions) {
      const historyTx = toSuiHistoryTx(tx, tx.effects.balanceChanges.nodes)
      assert.strictEqual(historyTx.digest, tx.digest)
      assert.isAbove(Number(historyTx.timestampMs), 0)
      for (const change of historyTx.balanceChanges ?? []) {
        assert.notMatch(change.coinType, /^0x0{10,}2::/)
      }
    }
  })

  it('reads an unused address as empty', async () => {
    const history = cleanGraphqlHistoryPage(
      await callGraphql(HISTORY_QUERY, { address: EMPTY_ADDRESS, after: null })
    )
    assert.lengthOf(history.transactions, 0)
    assert.isFalse(history.pageInfo.hasNextPage)

    const { balances } = cleanGraphqlBalances(
      await callGraphql(BALANCES_QUERY, { address: EMPTY_ADDRESS, after: null })
    )
    assert.lengthOf(balances, 0)
  })

  it('reports a rejected history cursor as a cursor error', async () => {
    const raw = await callGraphql(HISTORY_QUERY, {
      address: ACTIVE_ADDRESS,
      after: 'not-a-cursor'
    })
    assert.throws(() => cleanGraphqlHistoryPage(raw), SuiCursorError)
  })

  it('builds and simulates a send from a coin-heavy address', async () => {
    const client = makeSuiResolverClient(callGraphql)

    const coins = await client.getCoins({ owner: COIN_HEAVY_ADDRESS })
    assert.isTrue(coins.hasNextPage, 'the address no longer holds 50+ coins')

    const tx = new Transaction()
    tx.setSender(COIN_HEAVY_ADDRESS)
    const [coin] = tx.splitCoins(tx.gas, [1])
    tx.transferObjects([coin], ACTIVE_ADDRESS)
    const transactionBlock = await tx.build({
      client: client as unknown as BuildClient
    })

    const { effects } = await client.dryRunTransactionBlock({
      transactionBlock
    })
    assert.strictEqual(effects.status.status, 'success', effects.status.error)
    const { computationCost, storageCost } = effects.gasUsed
    assert.isAbove(Number(computationCost) + Number(storageCost), 0)
  })
})
