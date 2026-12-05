import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519'
import { assert } from 'chai'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeIo,
  EdgeSpendInfo,
  EdgeTransaction,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { SuiEngine } from '../../src/sui/SuiEngine'
import { currencyInfo } from '../../src/sui/suiInfo'
import { SuiTools } from '../../src/sui/SuiTools'
import type { SuiNetworkInfo } from '../../src/sui/suiTypes'
import { fakeLog } from '../fake/fakeLog'

const GRAPHQL_URL = 'https://graphql.test'
const GRAPHQL_URL_2 = 'https://graphql2.test'

const PUBLIC_KEY = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE='
const ADDRESS = new Ed25519PublicKey(PUBLIC_KEY).toSuiAddress()
const OTHER_ADDRESS = `0x${'ab'.repeat(32)}`

const SUI_REPR =
  '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'

interface GraphqlBody {
  query: string
  variables: { after?: string | null; digest?: string }
}

type Handler = (body: GraphqlBody) => unknown

const makeGraphqlBalanceChanges = (
  amounts: string[],
  hasNextPage: boolean
): unknown => ({
  pageInfo: { hasNextPage, endCursor: 'MA==' },
  nodes: amounts.map(amount => ({
    amount,
    coinType: { repr: SUI_REPR },
    owner: { address: ADDRESS }
  }))
})

/** A transaction as `HISTORY_QUERY` returns it. */
const makeGraphqlTx = (
  digest: string,
  balanceChanges = makeGraphqlBalanceChanges(['5'], false)
): unknown => ({
  digest,
  transactionBcs: 'AAAA',
  signatures: [{ signatureBytes: 'AA==' }],
  effects: {
    timestamp: '2023-11-14T22:13:20.000Z',
    checkpoint: { sequenceNumber: 100 },
    gasEffects: {
      gasSummary: {
        computationCost: 1000,
        storageCost: 2000,
        storageRebate: 500,
        nonRefundableStorageFee: 5
      }
    },
    balanceChanges
  }
})

/** One `HISTORY_QUERY` page. */
const historyPage = (
  txs: unknown[],
  endCursor: string | null,
  hasNextPage = false
): unknown => ({
  data: {
    address: {
      transactions: { pageInfo: { hasNextPage, endCursor }, nodes: txs }
    }
  }
})

/** How the service answers a cursor it cannot read. */
const CURSOR_REJECTED = {
  data: { address: null },
  errors: [
    { message: 'Invalid cursor: bad base64', path: ['address', 'transactions'] }
  ]
}

/** One `BALANCES_QUERY` page. */
const balancesPage = (
  nodes: Array<{ repr: string; total: string; coin: string }>,
  endCursor: string | null = 'b1',
  hasNextPage = false
): unknown => ({
  data: {
    address: {
      balances: {
        pageInfo: { hasNextPage, endCursor },
        nodes: nodes.map(({ repr, total, coin }) => ({
          coinType: { repr },
          totalBalance: total,
          coinBalance: coin
        }))
      }
    }
  }
})

/** Names a request by its operation, for asserting what the engine sent. */
const describeRequest = (body: GraphqlBody): string => {
  const { after, digest } = body.variables
  if (body.query.includes('executeTransaction')) return 'execute'
  if (body.query.includes('balances(')) return `balances ${String(after)}`
  if (body.query.includes('transactions(')) return `history ${String(after)}`
  if (body.query.includes('transaction(')) {
    return `balanceChanges ${String(digest)} ${String(after)}`
  }
  return 'other'
}

interface FakeSui {
  engine: SuiEngine

  /** Every request the engine sent, in order, as `describeRequest` names it. */
  requests: string[]
}

/**
 * Builds a loaded, running `SuiEngine` and real `SuiTools` over a fake
 * `fetch`, so requests go through the same throttle and cleaners as in the
 * app. The engine loops are not started.
 */
async function makeFakeSui(graphql: {
  [url: string]: Handler
}): Promise<FakeSui> {
  const requests: string[] = []

  const fetch = async (
    uri: string,
    init?: { body?: unknown }
  ): Promise<unknown> => {
    const handler = graphql[uri]
    if (handler == null) throw new Error(`Unexpected request to ${uri}`)
    const body = JSON.parse(String(init?.body)) as GraphqlBody
    requests.push(describeRequest(body))
    const json = handler(body)
    return { ok: true, status: 200, json: async () => json }
  }

  const io: EdgeIo = { ...makeFakeIo(), fetch: fetch as EdgeIo['fetch'] }

  const networkInfo: SuiNetworkInfo = {
    network: 'mainnet',
    pluginMnemonicKeyName: 'suiMnemonic',
    totalSupply: '10000000000000000000',
    graphqlNodes: Object.keys(graphql),
    maxRequestsPerSecond: 1000
  }

  const env = {
    builtinTokens: {},
    currencyInfo,
    initOptions: {},
    io,
    log: fakeLog,
    networkInfo
  } as unknown as PluginEnvironment<SuiNetworkInfo>

  const callbacks: EdgeCurrencyEngineCallbacks = {
    onAddressChanged() {},
    onAddressesChecked() {},
    onBalanceChanged() {},
    onBlockHeightChanged() {},
    onNewTokens() {},
    onSeenTxCheckpoint() {},
    onStakingStatusChanged() {},
    onSubscribeAddresses() {},
    onSyncStatusChanged() {},
    onTokenBalanceChanged() {},
    onTransactions() {},
    onTransactionsChanged() {},
    onTxidsChanged() {},
    onUnactivatedTokenIdsChanged() {},
    onWcNewContractCall() {}
  }

  const engineOptions: EdgeCurrencyEngineOptions = {
    callbacks,
    customTokens: {},
    enabledTokenIds: [],
    log: fakeLog,
    seenTxCheckpoint: '0',
    userSettings: {},
    walletLocalDisklet: io.disklet,
    walletLocalEncryptedDisklet: io.disklet,
    walletSettings: {}
  }

  const engine = new SuiEngine(
    env,
    new SuiTools(env),
    { id: 'wallet-1', type: 'wallet:sui', keys: { publicKey: PUBLIC_KEY } },
    engineOptions
  )
  await engine.loadEngine()
  engine.engineOn = true
  return { engine, requests }
}

/** The transactions a sweep added, as `[txid, nativeAmount]`. */
const added = (engine: SuiEngine): string[][] =>
  engine.transactionEvents.map(({ transaction }) => [
    transaction.txid,
    transaction.nativeAmount
  ])

const rejection = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error: unknown) {
    return error
  }
  throw new Error('Expected a rejection')
}

/** Answers history from a table of pages keyed by the cursor sent. */
const historyFrom =
  (pages: { [after: string]: unknown }): Handler =>
  body => {
    const reply = pages[String(body.variables.after)]
    if (reply == null) {
      throw new Error(`Unexpected cursor ${String(body.variables.after)}`)
    }
    return reply
  }

describe('SuiEngine history sweep', function () {
  it('walks every page and saves the last cursor', async function () {
    const { engine, requests } = await makeFakeSui({
      [GRAPHQL_URL]: historyFrom({
        null: historyPage([makeGraphqlTx('a')], 'c1', true),
        c1: historyPage([makeGraphqlTx('b')], 'c2')
      })
    })

    assert.equal(await engine.queryTransactionsInner(), true)

    assert.deepEqual(requests, ['history null', 'history c1'])
    assert.deepEqual(added(engine), [
      ['a', '5'],
      ['b', '5']
    ])
    assert.equal(engine.otherData.historyCursor, 'c2')
  })

  it('resumes from the saved cursor', async function () {
    const { engine, requests } = await makeFakeSui({
      [GRAPHQL_URL]: historyFrom({
        c2: historyPage([makeGraphqlTx('c')], 'c3')
      })
    })
    engine.otherData.historyCursor = 'c2'

    await engine.queryTransactionsInner()

    assert.deepEqual(requests, ['history c2'])
    assert.deepEqual(added(engine), [['c', '5']])
    assert.equal(engine.otherData.historyCursor, 'c3')
  })

  it('keeps the saved cursor through an empty page', async function () {
    const { engine } = await makeFakeSui({
      [GRAPHQL_URL]: historyFrom({ c2: historyPage([], 'c3') })
    })
    engine.otherData.historyCursor = 'c2'

    assert.equal(await engine.queryTransactionsInner(), true)

    assert.equal(engine.otherData.historyCursor, 'c2')
  })

  it('saves no cursor for an address with no transactions', async function () {
    const { engine } = await makeFakeSui({
      [GRAPHQL_URL]: historyFrom({ null: historyPage([], 'empty') })
    })

    assert.equal(await engine.queryTransactionsInner(), true)

    assert.equal(engine.otherData.historyCursor, undefined)
  })

  it('walks from the start when the service rejects the cursor', async function () {
    const { engine, requests } = await makeFakeSui({
      [GRAPHQL_URL]: historyFrom({
        old: CURSOR_REJECTED,
        null: historyPage([makeGraphqlTx('a')], 'c1')
      })
    })
    engine.otherData.historyCursor = 'old'

    assert.equal(await engine.queryTransactionsInner(), true)

    assert.deepEqual(requests, ['history old', 'history null'])
    assert.equal(engine.otherData.historyCursor, 'c1')
  })

  it('drops the saved cursor after repeated uncoded failures', async function () {
    const { engine } = await makeFakeSui({
      [GRAPHQL_URL]: () => ({ data: null, errors: [{ message: 'Bad cursor' }] })
    })
    engine.otherData.historyCursor = 'old'

    for (let i = 0; i < 4; ++i) {
      await rejection(engine.queryTransactionsInner())
      assert.equal(engine.otherData.historyCursor, 'old')
    }
    await rejection(engine.queryTransactionsInner())
    assert.equal(engine.otherData.historyCursor, undefined)
  })

  it('keeps the saved cursor through coded failures', async function () {
    const { engine } = await makeFakeSui({
      [GRAPHQL_URL]: () => ({
        data: null,
        errors: [
          {
            message: 'Request timed out',
            extensions: { code: 'REQUEST_TIMEOUT' }
          }
        ]
      })
    })
    engine.otherData.historyCursor = 'old'

    for (let i = 0; i < 6; ++i) {
      await rejection(engine.queryTransactionsInner())
    }
    assert.equal(engine.otherData.historyCursor, 'old')
  })

  it('throws when a page does not advance', async function () {
    const { engine } = await makeFakeSui({
      [GRAPHQL_URL]: historyFrom({
        null: historyPage([makeGraphqlTx('a')], null, true)
      })
    })

    const error = await rejection(engine.queryTransactionsInner())

    assert.match(String(error), /did not advance/)
    assert.equal(engine.otherData.historyCursor, undefined)
  })

  it('gathers balance changes past the first page', async function () {
    const { engine, requests } = await makeFakeSui({
      [GRAPHQL_URL]: body =>
        body.variables.digest == null
          ? historyPage(
              [makeGraphqlTx('a', makeGraphqlBalanceChanges(['5'], true))],
              'c1'
            )
          : {
              data: {
                transaction: {
                  effects: {
                    balanceChanges: makeGraphqlBalanceChanges(['7'], false)
                  }
                }
              }
            }
    })

    await engine.queryTransactionsInner()

    assert.deepEqual(requests, ['history null', 'balanceChanges a MA=='])
    assert.deepEqual(added(engine), [['a', '12']])
  })

  it('tries the next GraphQL node when one fails', async function () {
    const { engine } = await makeFakeSui({
      [GRAPHQL_URL]: () => {
        throw new Error('Network request failed')
      },
      [GRAPHQL_URL_2]: historyFrom({
        null: historyPage([makeGraphqlTx('a')], 'c1')
      })
    })

    assert.equal(await engine.queryTransactionsInner(), true)

    assert.deepEqual(added(engine), [['a', '5']])
  })

  it('sends nothing once the engine stops', async function () {
    const { engine, requests } = await makeFakeSui({
      [GRAPHQL_URL]: historyFrom({})
    })
    engine.engineOn = false

    assert.equal(await engine.queryTransactionsInner(), false)

    assert.deepEqual(requests, [])
  })

  it('sets the direction from the sign of the balance change', async function () {
    const { engine } = await makeFakeSui({
      [GRAPHQL_URL]: historyFrom({
        null: historyPage(
          [
            makeGraphqlTx('in'),
            // A self-send leaves only the gas it paid:
            makeGraphqlTx('self', makeGraphqlBalanceChanges(['-2500'], false))
          ],
          'c1'
        )
      })
    })

    await engine.queryTransactionsInner()

    const txs = engine.transactionEvents.map(event => event.transaction)
    const pick = (tx: EdgeTransaction): unknown[] => [
      tx.txid,
      tx.isSend,
      tx.ourReceiveAddresses,
      tx.nativeAmount,
      tx.networkFee
    ]
    assert.deepEqual(txs.map(pick), [
      ['in', false, [ADDRESS], '5', '2500'],
      ['self', true, [], '-2500', '2500']
    ])
  })
})

describe('SuiEngine balances', function () {
  it('reads every page and zeroes missing balances', async function () {
    const { engine, requests } = await makeFakeSui({
      [GRAPHQL_URL]: body =>
        body.variables.after == null
          ? balancesPage([], 'b1', true)
          : balancesPage([{ repr: SUI_REPR, total: '300', coin: '200' }], 'b2')
    })
    engine.updateBalance(null, '999')

    await engine.queryBalance()

    assert.deepEqual(requests, ['balances null', 'balances b1'])
    assert.equal(engine.getBalance({ tokenId: null }), '300')

    const { engine: empty } = await makeFakeSui({
      [GRAPHQL_URL]: () => balancesPage([])
    })
    empty.updateBalance(null, '999')
    await empty.queryBalance()
    assert.equal(empty.getBalance({ tokenId: null }), '0')
  })

  it('ignores a node reporting more SUI than exists', async function () {
    const { engine } = await makeFakeSui({
      [GRAPHQL_URL]: () =>
        balancesPage([
          { repr: SUI_REPR, total: '10000000000000000001', coin: '1' }
        ])
    })
    engine.updateBalance(null, '42')

    await engine.queryBalance()

    assert.equal(engine.getBalance({ tokenId: null }), '42')
  })
})

describe('SuiEngine spends', function () {
  const spendInfo = (nativeAmount: string): EdgeSpendInfo => ({
    tokenId: null,
    spendTargets: [{ publicAddress: OTHER_ADDRESS, nativeAmount }]
  })

  /** An engine whose SUI is 300 in total, 200 of it in Coin objects. */
  const makeFunded = async (): Promise<{
    engine: SuiEngine
    builds: () => number
  }> => {
    const { engine } = await makeFakeSui({
      [GRAPHQL_URL]: () =>
        balancesPage([{ repr: SUI_REPR, total: '300', coin: '200' }])
    })
    await engine.queryBalance()
    let count = 0
    engine.buildAndDryRun = async () => {
      ++count
      return { serialized: new Uint8Array([1]), networkFee: '10' }
    }
    return { engine, builds: () => count }
  }

  it('spends from Coin objects with the fee on top', async function () {
    const { engine } = await makeFunded()

    const tx = await engine.makeSpend(spendInfo('150'))

    assert.equal(tx.nativeAmount, '-160')
    assert.equal(tx.networkFee, '10')
  })

  it('refuses before building an amount the Coin objects lack', async function () {
    const { engine, builds } = await makeFunded()

    const error = await rejection(engine.makeSpend(spendInfo('250')))

    assert.equal((error as Error).name, 'InsufficientFundsError')
    assert.equal(builds(), 0)
  })

  it('refuses an amount the fee pushes past the Coin objects', async function () {
    const { engine } = await makeFunded()

    const error = await rejection(engine.makeSpend(spendInfo('195')))

    assert.equal((error as Error).name, 'InsufficientFundsError')
    assert.equal((error as { networkFee?: string }).networkFee, '10')
  })

  it('reports a wallet with no gas coin as insufficient funds', async function () {
    const { engine } = await makeFakeSui({ [GRAPHQL_URL]: () => ({}) })
    const raw = engine as unknown as {
      buildAndDryRunOnce: () => Promise<unknown>
    }
    raw.buildAndDryRunOnce = async () => {
      throw new Error('No valid gas coins found for the transaction.')
    }

    const error = await rejection(engine.buildAndDryRun('AA=='))

    assert.equal((error as Error).name, 'InsufficientFundsError')
  })

  it('rebuilds once when an input object was stale', async function () {
    this.timeout(10000)
    const { engine } = await makeFakeSui({ [GRAPHQL_URL]: () => ({}) })
    const raw = engine as unknown as {
      buildAndDryRunOnce: () => Promise<unknown>
    }
    let calls = 0
    raw.buildAndDryRunOnce = async () => {
      if (++calls === 1) {
        throw new Error(
          'Object 0x1 version 0x5 is not available for consumption'
        )
      }
      return { serialized: new Uint8Array([1]), networkFee: '10' }
    }

    const result = await engine.buildAndDryRun('AA==')

    assert.equal(calls, 2)
    assert.equal(result.networkFee, '10')
  })
})

describe('SuiEngine broadcast', function () {
  const signed = (): EdgeTransaction =>
    ({
      currencyCode: 'SUI',
      nativeAmount: '-160',
      networkFee: '10',
      signedTx: JSON.stringify({ bytes: 'AAAA', signature: 'AA==' }),
      tokenId: null,
      txid: '',
      date: 0
    } as unknown as EdgeTransaction)

  const executed = (status: string): unknown => ({
    data: {
      executeTransaction: {
        effects: {
          digest: 'D1',
          status,
          executionError:
            status === 'SUCCESS' ? null : { message: 'InsufficientGas' }
        }
      }
    }
  })

  it('returns the digest the service executed', async function () {
    const { engine, requests } = await makeFakeSui({
      [GRAPHQL_URL]: () => executed('SUCCESS')
    })

    const tx = await engine.broadcastTx(signed())

    assert.equal(tx.txid, 'D1')
    assert.deepEqual(requests, ['execute'])
  })

  it('returns a transaction that ran and failed, since it is on chain', async function () {
    const { engine } = await makeFakeSui({
      [GRAPHQL_URL]: () => executed('FAILURE')
    })

    const tx = await engine.broadcastTx(signed())

    assert.equal(tx.txid, 'D1')
  })

  it('throws when every node refuses the transaction', async function () {
    const { engine } = await makeFakeSui({
      [GRAPHQL_URL]: () => ({
        data: null,
        errors: [
          {
            message: 'Invalid user signature',
            extensions: { code: 'BAD_USER_INPUT' }
          }
        ]
      })
    })

    const error = await rejection(engine.broadcastTx(signed()))

    assert.match(String(error), /Invalid user signature/)
  })
})
