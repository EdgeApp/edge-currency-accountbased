import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519'
import { Transaction } from '@mysten/sui/transactions'
import { normalizeSuiAddress } from '@mysten/sui/utils'
import { assert } from 'chai'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeIo,
  makeFakeIo
} from 'edge-core-js'
import {
  asMaybeInsufficientFundsError,
  EdgeLog,
  EdgeSpendInfo,
  EdgeTokenMap,
  EdgeTransaction,
  JsonObject
} from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { SuiEngine } from '../../src/sui/SuiEngine'
import {
  BALANCE_CHANGES_QUERY,
  BALANCES_QUERY,
  COINS_QUERY,
  EXECUTE_MUTATION,
  GAS_PRICE_QUERY,
  MOVE_FUNCTION_QUERY,
  OBJECTS_QUERY,
  SIMULATE_QUERY,
  TRANSACTION_PAGE_QUERY
} from '../../src/sui/suiGraphql'
import { currencyInfo } from '../../src/sui/suiInfo'
import { SuiTools } from '../../src/sui/SuiTools'
import type { SuiNetworkInfo } from '../../src/sui/suiTypes'

const GRAPHQL_URL = 'https://graphql.test'
const GRAPHQL_URL_2 = 'https://graphql2.test'

const PUBLIC_KEY = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE='
const ADDRESS = new Ed25519PublicKey(PUBLIC_KEY).toSuiAddress()
const OTHER =
  '0x7ba661f0e68dcfa31c8c20f21d42bc0b973920ee79904bd5683c9259a9925fdf'
const DIGEST = '2WbsXjQJuKV2xc3du8GXwhCzch9gppCe89rb65c3nqZm'

/** The native coin type as GraphQL writes it, at full length. */
const LONG_SUI =
  '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'
const USDC_TYPE =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'
const USDC_ID =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7usdcUSDC'

const builtinTokens: EdgeTokenMap = {
  [USDC_ID]: {
    currencyCode: 'USDC',
    denominations: [{ multiplier: '1000000', name: 'USDC' }],
    displayName: 'USD Coin',
    networkLocation: { contractAddress: USDC_TYPE }
  }
}

/** computation + storage - rebate for the default simulation. */
const SIMULATED_FEE = String(1000000 + 1976000 - 978120)

//
// Replies, shaped the way the service answered on 2026-12-07
//

type QueryName =
  | 'history'
  | 'balanceChanges'
  | 'balances'
  | 'coins'
  | 'gasPrice'
  | 'simulate'
  | 'execute'
  | 'objects'
  | 'moveFunction'

const QUERY_NAMES = new Map<string, QueryName>([
  [TRANSACTION_PAGE_QUERY, 'history'],
  [BALANCE_CHANGES_QUERY, 'balanceChanges'],
  [BALANCES_QUERY, 'balances'],
  [COINS_QUERY, 'coins'],
  [GAS_PRICE_QUERY, 'gasPrice'],
  [SIMULATE_QUERY, 'simulate'],
  [EXECUTE_MUTATION, 'execute'],
  [OBJECTS_QUERY, 'objects'],
  [MOVE_FUNCTION_QUERY, 'moveFunction']
])

/** Answers one query. A throw is a network failure. */
type Handler = (variables: JsonObject) => unknown
type Handlers = Record<QueryName, Handler>

const makeGraphqlBalanceChanges = (
  amounts: string[],
  hasNextPage: boolean
): unknown => ({
  pageInfo: { hasNextPage, endCursor: 'MA==' },
  nodes: amounts.map(amount => ({
    amount,
    coinType: { repr: LONG_SUI },
    owner: { address: ADDRESS }
  }))
})

/** A history row. The default is a 5 mist receive from another address. */
const makeGraphqlTx = (
  digest: string,
  opts: {
    sender?: string | null
    balanceChanges?: unknown
    storageRebate?: number
  } = {}
): unknown => {
  const {
    sender = OTHER,
    balanceChanges = makeGraphqlBalanceChanges(['5'], false),
    storageRebate = 500
  } = opts
  return {
    sender: sender == null ? null : { address: sender },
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
          storageRebate,
          nonRefundableStorageFee: 5
        }
      },
      balanceChanges
    }
  }
}

/** The gas `makeGraphqlTx` charges: 1000 + 2000 - 500. */
const HISTORY_GAS = '2500'

const historyPage = (
  nodes: unknown[],
  hasNextPage: boolean,
  endCursor: string | null
): unknown => ({
  data: {
    address: {
      transactions: { pageInfo: { hasNextPage, endCursor }, nodes }
    }
  }
})

/** What the service answers when it no longer accepts the `after` cursor. */
const cursorRejection = (after: string): unknown => ({
  data: { address: null },
  errors: [
    {
      message: `Invalid cursor: ${after}`,
      path: ['address', 'transactions']
    }
  ]
})

/** History answered by the `after` cursor each request carries. */
const historyByCursor =
  (pages: { [after: string]: unknown }): Handler =>
  variables => {
    const after = typeof variables.after === 'string' ? variables.after : '-'
    const page = pages[after]
    if (page == null) throw new Error(`No history page after ${after}`)
    return page
  }

const balanceRow = (
  repr: string,
  totalBalance: string | null,
  coinBalance: string | null,
  addressBalance: string | null = '0'
): unknown => ({
  coinType: { repr },
  totalBalance,
  coinBalance,
  addressBalance
})

const balancesPage = (
  nodes: unknown[],
  hasNextPage = false,
  endCursor: string | null = null
): unknown => ({
  data: {
    address: { balances: { pageInfo: { hasNextPage, endCursor }, nodes } }
  }
})

const coinsPage = (coins: Array<{ id: number; balance: string }>): unknown => ({
  data: {
    address: {
      objects: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: coins.map(({ id, balance }) => {
          const address = normalizeSuiAddress(id.toString(16))
          return {
            address,
            version: 7,
            digest: DIGEST,
            contents: { json: { id: address, balance } },
            previousTransaction: { digest: DIGEST }
          }
        })
      }
    }
  }
})

const simulation = (
  status: 'SUCCESS' | 'FAILURE',
  gasSummary = {
    computationCost: 1000000,
    storageCost: 1976000,
    storageRebate: 978120,
    nonRefundableStorageFee: 9880
  }
): unknown => ({
  data: {
    simulateTransaction: {
      effects: {
        status,
        executionError:
          status === 'FAILURE' ? { message: 'InsufficientCoinBalance' } : null,
        gasEffects: { gasSummary }
      }
    }
  }
})

const execution = (digest: string, status: 'SUCCESS' | 'FAILURE'): unknown => ({
  data: {
    executeTransaction: {
      effects: {
        digest,
        status,
        executionError:
          status === 'FAILURE' ? { message: 'InsufficientGas' } : null
      }
    }
  }
})

const unexpected =
  (name: string): Handler =>
  () => {
    throw new Error(`Unexpected ${name} query`)
  }

const defaultHandlers = (): Handlers => ({
  history: () => historyPage([], false, null),
  balanceChanges: unexpected('balanceChanges'),
  balances: () =>
    balancesPage([balanceRow(LONG_SUI, '10000000000', '10000000000')]),
  coins: variables =>
    coinsPage([
      {
        id: String(variables.type).includes('::usdc::') ? 0xa01 : 0xc01,
        balance: '10000000000'
      }
    ]),
  gasPrice: () => ({ data: { epoch: { referenceGasPrice: '750' } } }),
  simulate: () => simulation('SUCCESS'),
  execute: () => execution(DIGEST, 'SUCCESS'),
  objects: unexpected('objects'),
  moveFunction: unexpected('moveFunction')
})

//
// Harness
//

interface FakeRequest {
  url: string
  name: QueryName
  variables: JsonObject
}

interface FakeSui {
  engine: SuiEngine

  /** Each node's handlers, which a test may replace mid-way. */
  handlers: { [url: string]: Handlers }

  /** Every request the engine sent, in order. */
  requests: FakeRequest[]

  /** Each `onNewTokens` call. */
  newTokens: string[][]

  /** Each history ratio the engine reported. */
  historyRatios: number[]

  /** Each warning the engine logged. */
  warnings: string[]
}

/**
 * Builds a loaded `SuiEngine` and real `SuiTools` over a fake `fetch`, so
 * every call runs through the same client, transport, throttle and cleaners
 * as in the app.
 */
async function makeFakeSui(
  opts: {
    nodes?: { [url: string]: Partial<Handlers> }
    enabledTokenIds?: string[]
  } = {}
): Promise<FakeSui> {
  const { nodes = { [GRAPHQL_URL]: {} }, enabledTokenIds = [] } = opts
  const requests: FakeRequest[] = []
  const newTokens: string[][] = []
  const historyRatios: number[] = []
  const warnings: string[] = []

  const handlers: { [url: string]: Handlers } = {}
  for (const [url, overrides] of Object.entries(nodes)) {
    handlers[url] = { ...defaultHandlers(), ...overrides }
  }

  const fetch = async (
    uri: string,
    init?: { body?: unknown }
  ): Promise<unknown> => {
    const node = handlers[uri]
    if (node == null) throw new Error(`Unexpected request to ${uri}`)
    const body = JSON.parse(String(init?.body)) as {
      query: string
      variables: JsonObject
    }
    const name = QUERY_NAMES.get(body.query)
    if (name == null) throw new Error(`Unexpected query ${body.query}`)
    requests.push({ url: uri, name, variables: body.variables })
    const json = node[name](body.variables)
    return { ok: true, status: 200, json: async () => json }
  }

  const io: EdgeIo = { ...makeFakeIo(), fetch: fetch as EdgeIo['fetch'] }

  const log: EdgeLog = Object.assign(() => undefined, {
    warn(...args: unknown[]) {
      warnings.push(args.map(arg => String(arg)).join(' '))
    },
    error() {},
    crash() {},
    breadcrumb() {}
  })

  const networkInfo: SuiNetworkInfo = {
    network: 'mainnet',
    pluginMnemonicKeyName: 'suiMnemonic',
    totalSupply: '10000000000000000000',
    graphqlNodes: Object.keys(nodes),
    maxRequestsPerSecond: 1000
  }

  const env = {
    builtinTokens,
    currencyInfo,
    initOptions: {},
    io,
    log,
    networkInfo
  } as unknown as PluginEnvironment<SuiNetworkInfo>

  const callbacks: EdgeCurrencyEngineCallbacks = {
    onAddressChanged() {},
    onAddressesChecked() {},
    onBalanceChanged() {},
    onBlockHeightChanged() {},
    onNewTokens(tokenIds) {
      newTokens.push(tokenIds)
    },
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
    enabledTokenIds,
    log,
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
  engine.syncTracker.setHistoryRatios = (_tokenIds, ratio) => {
    historyRatios.push(ratio)
  }
  return { engine, handlers, requests, newTokens, historyRatios, warnings }
}

/** The requests of one kind, as the `after` cursor each carried. */
const cursorsAsked = (fake: FakeSui, name: QueryName): string[] =>
  fake.requests
    .filter(request => request.name === name)
    .map(({ variables }) =>
      typeof variables.after === 'string' ? variables.after : '-'
    )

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

const spendInfo = (
  nativeAmount: string,
  tokenId: string | null = null
): EdgeSpendInfo => ({
  tokenId,
  spendTargets: [{ publicAddress: OTHER, nativeAmount }]
})

/** Transaction bytes a dApp would hand `makeTx`, built on the fake node. */
const dappBytes = async (engine: SuiEngine): Promise<Uint8Array> => {
  const tx = new Transaction()
  const [coin] = tx.splitCoins(tx.gas, [1000])
  tx.transferObjects([coin], OTHER)
  tx.setSender(ADDRESS)
  return await tx.build({ client: engine.tools.getClient(GRAPHQL_URL) })
}

const signedTransaction = (): EdgeTransaction => ({
  blockHeight: 0,
  currencyCode: 'SUI',
  date: 0,
  isSend: true,
  memos: [],
  nativeAmount: '-1000',
  networkFee: '0',
  networkFees: [],
  ourReceiveAddresses: [],
  signedTx: JSON.stringify({ bytes: 'AAAA', signature: 'BBBB' }),
  tokenId: null,
  txid: 'SIGNED_DIGEST',
  walletId: 'wallet-1'
})

//
// History
//

describe('SuiEngine history sweep', function () {
  it('reads a single page and saves its cursor', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: () =>
            historyPage([makeGraphqlTx('a'), makeGraphqlTx('b')], false, 'c1')
        }
      }
    })

    assert.isTrue(await fake.engine.queryTransactionsInner())

    assert.deepEqual(cursorsAsked(fake, 'history'), ['-'])
    assert.deepEqual(added(fake.engine), [
      ['a', '5'],
      ['b', '5']
    ])
    assert.equal(fake.engine.otherData.txCursor, 'c1')
  })

  it('pages to the end, saving each cursor', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: historyByCursor({
            '-': historyPage([makeGraphqlTx('a')], true, 'c1'),
            c1: historyPage([makeGraphqlTx('b')], true, 'c2'),
            c2: historyPage([], false, null)
          })
        }
      }
    })

    assert.isTrue(await fake.engine.queryTransactionsInner())

    assert.deepEqual(cursorsAsked(fake, 'history'), ['-', 'c1', 'c2'])
    assert.deepEqual(added(fake.engine), [
      ['a', '5'],
      ['b', '5']
    ])
    assert.equal(fake.engine.otherData.txCursor, 'c2')
  })

  it('keeps the last saved cursor when a page fails', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: historyByCursor({
            '-': historyPage([makeGraphqlTx('a')], true, 'c1')
          })
        }
      }
    })

    const error = await rejection(fake.engine.queryTransactionsInner())

    assert.match(String(error), /No history page after c1/)
    assert.equal(fake.engine.otherData.txCursor, 'c1')
    assert.deepEqual(added(fake.engine), [['a', '5']])

    // The next pass continues from that cursor:
    fake.handlers[GRAPHQL_URL].history = () =>
      historyPage([makeGraphqlTx('b')], false, 'c2')
    assert.isTrue(await fake.engine.queryTransactionsInner())
    assert.deepEqual(cursorsAsked(fake, 'history'), ['-', 'c1', 'c1'])
    assert.equal(fake.engine.otherData.txCursor, 'c2')
  })

  it('moves to the next node when one fails', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: () => {
            throw new Error('Node down')
          }
        },
        [GRAPHQL_URL_2]: {
          history: () => historyPage([makeGraphqlTx('a')], false, 'c1')
        }
      }
    })

    assert.isTrue(await fake.engine.queryTransactionsInner())

    assert.deepEqual(added(fake.engine), [['a', '5']])
    assert.equal(fake.engine.otherData.txCursor, 'c1')
  })

  it('moves to the next node when one stalls', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: () => historyPage([makeGraphqlTx('a')], true, null)
        },
        [GRAPHQL_URL_2]: {
          history: historyByCursor({
            '-': historyPage([makeGraphqlTx('a')], true, 'c1'),
            c1: historyPage([makeGraphqlTx('b')], false, 'c2')
          })
        }
      }
    })

    assert.isTrue(await fake.engine.queryTransactionsInner())

    assert.equal(fake.engine.otherData.txCursor, 'c2')
    assert.includeDeepMembers(added(fake.engine), [
      ['a', '5'],
      ['b', '5']
    ])
  })

  it('reports a failed node even when another stalls', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: () => historyPage([makeGraphqlTx('a')], true, null)
        },
        [GRAPHQL_URL_2]: {
          history: () => {
            throw new Error('Node down')
          }
        }
      }
    })

    const error = await rejection(fake.engine.queryTransactionsInner())
    assert.match(String(error), /Node down/)
  })

  it('fails once every node has failed', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: () => {
            throw new Error('Node down')
          }
        }
      }
    })

    const error = await rejection(fake.engine.queryTransactionsInner())
    assert.match(String(error), /Node down/)
    assert.isUndefined(fake.engine.otherData.txCursor)
  })

  it('gathers balance changes past the first page', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: () =>
            historyPage(
              [
                makeGraphqlTx('a', {
                  balanceChanges: makeGraphqlBalanceChanges(['5'], true)
                })
              ],
              false,
              'c1'
            ),
          balanceChanges: () => ({
            data: {
              transaction: {
                effects: {
                  balanceChanges: makeGraphqlBalanceChanges(['7'], false)
                }
              }
            }
          })
        }
      }
    })

    await fake.engine.queryTransactionsInner()

    const asked = fake.requests.filter(r => r.name === 'balanceChanges')
    assert.deepEqual(
      asked.map(r => r.variables),
      [{ digest: 'a', after: 'MA==' }]
    )
    assert.deepEqual(added(fake.engine), [['a', '12']])
  })

  it('sets the direction from the sender and the SUI the wallet lost', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: () =>
            historyPage(
              [
                makeGraphqlTx('received'),
                makeGraphqlTx('system', { sender: null }),
                makeGraphqlTx('sent', {
                  sender: ADDRESS,
                  balanceChanges: makeGraphqlBalanceChanges(
                    ['-100002500'],
                    false
                  )
                }),
                makeGraphqlTx('self', {
                  sender: ADDRESS,
                  balanceChanges: makeGraphqlBalanceChanges(
                    [`-${HISTORY_GAS}`],
                    false
                  )
                }),
                makeGraphqlTx('sponsored', {
                  balanceChanges: makeGraphqlBalanceChanges(
                    [`-${HISTORY_GAS}`],
                    false
                  )
                })
              ],
              false,
              'c1'
            )
        }
      }
    })

    await fake.engine.queryTransactionsInner()

    assert.deepEqual(
      fake.engine.transactionEvents.map(({ transaction }) => [
        transaction.txid,
        transaction.nativeAmount,
        transaction.networkFee,
        transaction.isSend,
        transaction.ourReceiveAddresses
      ]),
      [
        ['received', '5', HISTORY_GAS, false, [ADDRESS]],
        ['system', '5', HISTORY_GAS, false, [ADDRESS]],
        // A send records the raw balance change, gas included:
        ['sent', '-100002500', HISTORY_GAS, true, []],
        // A send to oneself moves only the gas:
        ['self', `-${HISTORY_GAS}`, HISTORY_GAS, true, []],
        // Paying gas for another sender is spending too:
        ['sponsored', `-${HISTORY_GAS}`, HISTORY_GAS, true, []]
      ]
    )
  })

  it('records a fee the storage rebate outweighs as zero', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: () =>
            historyPage(
              [
                makeGraphqlTx('merge', {
                  sender: ADDRESS,
                  storageRebate: 9000,
                  balanceChanges: makeGraphqlBalanceChanges(['6000'], false)
                })
              ],
              false,
              'c1'
            )
        }
      }
    })

    await fake.engine.queryTransactionsInner()

    const [{ transaction }] = fake.engine.transactionEvents
    assert.equal(transaction.nativeAmount, '6000')
    assert.equal(transaction.networkFee, '0')
    assert.deepEqual(transaction.networkFees, [
      { tokenId: null, nativeAmount: '0' }
    ])
  })

  it('continues past an empty page that carries a cursor', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: historyByCursor({
            '-': historyPage([], true, 'c1'),
            c1: historyPage([makeGraphqlTx('a')], false, 'c2')
          })
        }
      }
    })

    assert.isTrue(await fake.engine.queryTransactionsInner())

    assert.deepEqual(cursorsAsked(fake, 'history'), ['-', 'c1'])
    assert.deepEqual(added(fake.engine), [['a', '5']])
    assert.equal(fake.engine.otherData.txCursor, 'c2')
  })

  it('walks again from the start when the cursor is rejected', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: historyByCursor({
            stale: cursorRejection('stale'),
            '-': historyPage([makeGraphqlTx('a')], false, 'c1')
          })
        }
      }
    })
    fake.engine.otherData.txCursor = 'stale'

    assert.isTrue(await fake.engine.queryTransactionsInner())

    assert.deepEqual(cursorsAsked(fake, 'history'), ['stale', '-'])
    assert.deepEqual(added(fake.engine), [['a', '5']])
    assert.equal(fake.engine.otherData.txCursor, 'c1')
  })

  it('walks again only once a session', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: variables =>
            typeof variables.after === 'string'
              ? cursorRejection(variables.after)
              : historyPage([makeGraphqlTx('a')], false, 'c1')
        }
      }
    })
    fake.engine.otherData.txCursor = 'stale'
    await fake.engine.queryTransactionsInner()

    const error = await rejection(fake.engine.queryTransactionsInner())

    assert.match(String(error), /rejected cursor/)
    assert.deepEqual(cursorsAsked(fake, 'history'), ['stale', '-', 'c1'])
    assert.equal(fake.engine.otherData.txCursor, 'c1')
  })

  it('walks again after a resync', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: variables =>
            typeof variables.after === 'string'
              ? cursorRejection(variables.after)
              : historyPage([makeGraphqlTx('a')], false, 'c1')
        }
      }
    })
    fake.engine.otherData.txCursor = 'stale'
    await fake.engine.queryTransactionsInner()

    await fake.engine.resyncBlockchain()
    await fake.engine.killEngine()
    fake.engine.otherData.txCursor = 'stale'

    assert.isTrue(await fake.engine.queryTransactionsInner())
    assert.equal(fake.engine.otherData.txCursor, 'c1')
  })

  it('reports history complete after a full sweep', async function () {
    const fake = await makeFakeSui()
    fake.engine.engineOn = true

    await fake.engine.queryTransactionsInnerLoop()

    assert.deepEqual(fake.historyRatios, [1])
  })

  it('stops without completing when a page has no cursor', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: () => historyPage([makeGraphqlTx('a')], true, null)
        }
      }
    })
    fake.engine.engineOn = true

    await fake.engine.queryTransactionsInnerLoop()

    assert.deepEqual(cursorsAsked(fake, 'history'), ['-'])
    assert.deepEqual(fake.historyRatios, [])
    assert.isTrue(fake.warnings.some(text => text.includes('stalled')))
  })

  it('stops without completing when the cursor repeats', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          history: () => historyPage([], true, 'c1')
        }
      }
    })
    fake.engine.otherData.txCursor = 'c1'
    fake.engine.engineOn = true

    await fake.engine.queryTransactionsInnerLoop()

    assert.deepEqual(cursorsAsked(fake, 'history'), ['c1'])
    assert.deepEqual(fake.historyRatios, [])
    assert.isTrue(fake.warnings.some(text => text.includes('stalled')))
  })
})

//
// Balances
//

describe('SuiEngine queryBalance', function () {
  it('reads the native balance from its full-length type', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '15000000000', '5000000000', '10000000000')
            ])
        }
      }
    })

    await fake.engine.queryBalance()

    assert.equal(fake.engine.getBalance({ tokenId: null }), '15000000000')
    assert.equal(fake.engine.getSpendableBalance(null), '5000000000')
  })

  it('reports tokens the wallet has not enabled', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '1000', '1000'),
              balanceRow(USDC_TYPE, '2000000', '2000000'),
              balanceRow('0x123::unknown::COIN', '9', '9')
            ])
        }
      }
    })

    await fake.engine.queryBalance()

    assert.deepEqual(fake.newTokens, [[USDC_ID]])
    assert.equal(fake.engine.getBalance({ tokenId: USDC_ID }), '2000000')
  })

  it('pages through the balances', async function () {
    const fake = await makeFakeSui({
      enabledTokenIds: [USDC_ID],
      nodes: {
        [GRAPHQL_URL]: {
          balances: variables =>
            variables.after == null
              ? balancesPage([balanceRow(LONG_SUI, '1000', '1000')], true, 'b1')
              : balancesPage([balanceRow(USDC_TYPE, '2000000', '2000000')])
        }
      }
    })

    await fake.engine.queryBalance()

    assert.deepEqual(cursorsAsked(fake, 'balances'), ['-', 'b1'])
    assert.equal(fake.engine.getBalance({ tokenId: null }), '1000')
    assert.equal(fake.engine.getBalance({ tokenId: USDC_ID }), '2000000')
    assert.deepEqual(fake.newTokens, [])
  })

  it('sets a balance the service stops listing to zero', async function () {
    const fake = await makeFakeSui({ enabledTokenIds: [USDC_ID] })
    fake.handlers[GRAPHQL_URL].balances = () =>
      balancesPage([
        balanceRow(LONG_SUI, '1000', '1000'),
        balanceRow(USDC_TYPE, '2000000', '2000000')
      ])
    await fake.engine.queryBalance()

    fake.handlers[GRAPHQL_URL].balances = () => balancesPage([])
    await fake.engine.queryBalance()

    assert.equal(fake.engine.getBalance({ tokenId: null }), '0')
    assert.equal(fake.engine.getBalance({ tokenId: USDC_ID }), '0')
    assert.equal(fake.engine.getSpendableBalance(USDC_ID), '0')
  })

  it('rebuilds amounts the service leaves null', async function () {
    const fake = await makeFakeSui({
      enabledTokenIds: [USDC_ID],
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, null, '3000', '4000'),
              balanceRow(USDC_TYPE, '2000000', null, null)
            ])
        }
      }
    })

    await fake.engine.queryBalance()

    assert.equal(fake.engine.getBalance({ tokenId: null }), '7000')
    assert.equal(fake.engine.getSpendableBalance(null), '3000')
    assert.equal(fake.engine.getBalance({ tokenId: USDC_ID }), '2000000')
    assert.equal(fake.engine.getSpendableBalance(USDC_ID), '2000000')
  })

  it('reads an address holding only coin objects', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([balanceRow(LONG_SUI, '2500000000', '2500000000')])
        }
      }
    })

    await fake.engine.queryBalance()

    assert.equal(fake.engine.getBalance({ tokenId: null }), '2500000000')
    assert.equal(fake.engine.getSpendableBalance(null), '2500000000')
  })

  it('keeps the old balance when the native total is impossible', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(
                LONG_SUI,
                '340282366920938463463374607429894374056',
                '0'
              )
            ])
        }
      }
    })

    await fake.engine.queryBalance()

    assert.equal(fake.engine.getBalance({ tokenId: null }), '0')
    assert.isTrue(
      fake.warnings.some(text => text.includes('queryBalance error'))
    )
  })
})

//
// Spending
//

describe('SuiEngine spending', function () {
  it('builds a native send priced by the simulation', async function () {
    const fake = await makeFakeSui()
    await fake.engine.queryBalance()

    const tx = await fake.engine.makeSpend(spendInfo('1000000000'))

    assert.equal(tx.networkFee, SIMULATED_FEE)
    assert.equal(tx.nativeAmount, `-${1000000000 + Number(SIMULATED_FEE)}`)
    const coinTypes = fake.requests
      .filter(r => r.name === 'coins')
      .map(r => r.variables.type)
    assert.deepEqual(coinTypes, ['0x2::coin::Coin<0x2::sui::SUI>'])
  })

  it('builds a token send from coins found on the node', async function () {
    const fake = await makeFakeSui({ enabledTokenIds: [USDC_ID] })
    fake.handlers[GRAPHQL_URL].balances = () =>
      balancesPage([
        balanceRow(LONG_SUI, '10000000000', '10000000000'),
        balanceRow(USDC_TYPE, '10000000', '10000000')
      ])
    await fake.engine.queryBalance()

    const tx = await fake.engine.makeSpend(spendInfo('1000000', USDC_ID))

    assert.equal(tx.nativeAmount, '-1000000')
    assert.equal(tx.networkFee, '0')
    assert.equal(tx.parentNetworkFee, SIMULATED_FEE)
    const coinTypes = fake.requests
      .filter(r => r.name === 'coins')
      .map(r => r.variables.type)
    assert.deepEqual(coinTypes, [
      `0x2::coin::Coin<${USDC_TYPE}>`,
      '0x2::coin::Coin<0x2::sui::SUI>'
    ])
  })

  it('quotes a fee the storage rebate outweighs as zero', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          // The live simulation of a send from 0x0, which pays with 50 coins:
          simulate: () =>
            simulation('SUCCESS', {
              computationCost: 100000,
              storageCost: 1976000,
              storageRebate: 49395060,
              nonRefundableStorageFee: 4940
            })
        }
      }
    })
    await fake.engine.queryBalance()

    const tx = await fake.engine.makeSpend(spendInfo('1000000000'))

    assert.equal(tx.networkFee, '0')
    assert.equal(tx.nativeAmount, '-1000000000')
  })

  it('refuses a native send larger than the coin balance', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '10000000000', '1000000000', '9000000000')
            ])
        }
      }
    })
    await fake.engine.queryBalance()

    const error = await rejection(
      fake.engine.makeSpend(spendInfo('2000000000'))
    )

    assert.isNull(asMaybeInsufficientFundsError(error)?.tokenId)
    assert.notInclude(
      fake.requests.map(r => r.name),
      'simulate'
    )
  })

  it('refuses a native send the coins cannot cover with the fee', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '10000000000', '1000000000', '9000000000')
            ])
        }
      }
    })
    await fake.engine.queryBalance()

    const error = await rejection(
      fake.engine.makeSpend(spendInfo('1000000000'))
    )

    assert.equal(
      asMaybeInsufficientFundsError(error)?.networkFee,
      SIMULATED_FEE
    )
  })

  it('refuses a send from an address with no SUI coins', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '5000000000', '0', '5000000000')
            ])
        }
      }
    })
    await fake.engine.queryBalance()

    const error = await rejection(
      fake.engine.makeSpend(spendInfo('1000000000'))
    )

    assert.isNull(asMaybeInsufficientFundsError(error)?.tokenId)
  })

  it('refuses a token send larger than the token coins', async function () {
    const fake = await makeFakeSui({
      enabledTokenIds: [USDC_ID],
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '10000000000', '10000000000'),
              balanceRow(USDC_TYPE, '10000000', '1000000', '9000000')
            ])
        }
      }
    })
    await fake.engine.queryBalance()

    const error = await rejection(
      fake.engine.makeSpend(spendInfo('2000000', USDC_ID))
    )

    assert.equal(asMaybeInsufficientFundsError(error)?.tokenId, USDC_ID)
  })

  it('refuses a token send whose fee the SUI coins cannot cover', async function () {
    const fake = await makeFakeSui({
      enabledTokenIds: [USDC_ID],
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '10000000000', '1000', '9999999000'),
              balanceRow(USDC_TYPE, '10000000', '10000000')
            ])
        }
      }
    })
    await fake.engine.queryBalance()

    const error = await rejection(
      fake.engine.makeSpend(spendInfo('1000000', USDC_ID))
    )

    const insufficient = asMaybeInsufficientFundsError(error)
    assert.isNull(insufficient?.tokenId)
    assert.equal(insufficient?.networkFee, SIMULATED_FEE)
  })

  it('rejects a token send whose simulation fails', async function () {
    const fake = await makeFakeSui({ enabledTokenIds: [USDC_ID] })
    fake.handlers[GRAPHQL_URL].balances = () =>
      balancesPage([
        balanceRow(LONG_SUI, '10000000000', '10000000000'),
        balanceRow(USDC_TYPE, '10000000', '10000000')
      ])
    fake.handlers[GRAPHQL_URL].simulate = () => simulation('FAILURE')
    await fake.engine.queryBalance()

    const error = await rejection(
      fake.engine.makeSpend(spendInfo('1000000', USDC_ID))
    )

    assert.match(
      String(error),
      /Sui transaction simulation failed: InsufficientCoinBalance/
    )
  })

  it('rejects a native send whose simulation fails', async function () {
    const fake = await makeFakeSui({
      nodes: { [GRAPHQL_URL]: { simulate: () => simulation('FAILURE') } }
    })
    await fake.engine.queryBalance()

    const error = await rejection(
      fake.engine.makeSpend(spendInfo('1000000000'))
    )

    assert.match(String(error), /InsufficientCoinBalance/)
  })

  it('falls back to the stored total before the first balance query', async function () {
    const fake = await makeFakeSui()
    fake.engine.updateBalance(null, '5000000000')

    const tx = await fake.engine.makeSpend(spendInfo('1000000000'))

    assert.equal(tx.networkFee, SIMULATED_FEE)
  })

  it('maps a build with no gas coins to insufficient funds', async function () {
    const fake = await makeFakeSui({
      nodes: { [GRAPHQL_URL]: { coins: () => coinsPage([]) } }
    })
    fake.engine.updateBalance(null, '5000000000')

    const error = await rejection(
      fake.engine.makeSpend(spendInfo('1000000000'))
    )

    assert.isNull(asMaybeInsufficientFundsError(error)?.tokenId)
  })

  it('leaves 0.1 SUI of the coin balance behind as the native max', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '10000000000', '500000000', '9500000000')
            ])
        }
      }
    })
    await fake.engine.queryBalance()

    const max = await fake.engine.getMaxSpendable(spendInfo('0'))

    assert.equal(max, '400000000')
  })

  it('refuses a native max from less than 0.1 SUI of coins', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '10000000000', '50000000', '9950000000')
            ])
        }
      }
    })
    await fake.engine.queryBalance()

    const error = await rejection(fake.engine.getMaxSpendable(spendInfo('0')))

    assert.isNull(asMaybeInsufficientFundsError(error)?.tokenId)
  })

  it('offers the token coin balance as the token max', async function () {
    const fake = await makeFakeSui({
      enabledTokenIds: [USDC_ID],
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '10000000000', '10000000000'),
              balanceRow(USDC_TYPE, '10000000', '3000000', '7000000')
            ])
        }
      }
    })
    await fake.engine.queryBalance()

    const max = await fake.engine.getMaxSpendable(spendInfo('0', USDC_ID))

    assert.equal(max, '3000000')
  })
})

describe('SuiEngine makeTx', function () {
  it('prices a dApp transaction', async function () {
    const fake = await makeFakeSui()
    await fake.engine.queryBalance()
    const unsignedTx = await dappBytes(fake.engine)

    const tx = await fake.engine.otherMethods.makeTx({
      type: 'MakeTx',
      unsignedTx
    })

    assert.equal(tx.networkFee, SIMULATED_FEE)
    assert.equal(tx.nativeAmount, '0')
  })

  it('refuses a fee the SUI coins cannot cover', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '10000000000', '1000', '9999999000')
            ])
        }
      }
    })
    await fake.engine.queryBalance()
    const unsignedTx = await dappBytes(fake.engine)

    const error = await rejection(
      fake.engine.otherMethods.makeTx({ type: 'MakeTx', unsignedTx })
    )

    assert.equal(
      asMaybeInsufficientFundsError(error)?.networkFee,
      SIMULATED_FEE
    )
  })

  it('refuses an address with no SUI coins', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          balances: () =>
            balancesPage([
              balanceRow(LONG_SUI, '5000000000', '0', '5000000000')
            ])
        }
      }
    })
    await fake.engine.queryBalance()
    const unsignedTx = await dappBytes(fake.engine)

    const error = await rejection(
      fake.engine.otherMethods.makeTx({ type: 'MakeTx', unsignedTx })
    )

    assert.isNull(asMaybeInsufficientFundsError(error)?.tokenId)
  })

  it('rejects a transaction whose simulation fails', async function () {
    const fake = await makeFakeSui()
    await fake.engine.queryBalance()
    const unsignedTx = await dappBytes(fake.engine)
    fake.handlers[GRAPHQL_URL].simulate = () => simulation('FAILURE')

    const error = await rejection(
      fake.engine.otherMethods.makeTx({ type: 'MakeTx', unsignedTx })
    )

    assert.match(
      String(error),
      /Sui transaction simulation failed: InsufficientCoinBalance/
    )
  })
})

//
// Broadcast
//

describe('SuiEngine broadcastTx', function () {
  it('takes the txid from the effects', async function () {
    const fake = await makeFakeSui()

    const tx = await fake.engine.broadcastTx(signedTransaction())

    assert.equal(tx.txid, DIGEST)
    const sent = fake.requests.filter(r => r.name === 'execute')
    assert.deepEqual(
      sent.map(r => r.variables),
      [{ bytes: 'AAAA', signatures: ['BBBB'] }]
    )
  })

  it('keeps the signed digest when the effects have none', async function () {
    const fake = await makeFakeSui({
      nodes: { [GRAPHQL_URL]: { execute: () => execution('', 'SUCCESS') } }
    })

    const tx = await fake.engine.broadcastTx(signedTransaction())

    assert.equal(tx.txid, 'SIGNED_DIGEST')
  })

  it('rejects a reply with errors and no effects', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          execute: () => ({
            data: null,
            errors: [{ message: 'Transaction validator signing failed' }]
          })
        }
      }
    })

    const error = await rejection(fake.engine.broadcastTx(signedTransaction()))

    assert.match(String(error), /Sui broadcast failed/)
    assert.match(String(error), /Transaction validator signing failed/)
  })

  it('returns the txid of a transaction that executed and failed', async function () {
    const fake = await makeFakeSui({
      nodes: { [GRAPHQL_URL]: { execute: () => execution(DIGEST, 'FAILURE') } }
    })

    const tx = await fake.engine.broadcastTx(signedTransaction())

    assert.equal(tx.txid, DIGEST)
    assert.isTrue(fake.warnings.some(text => text.includes('InsufficientGas')))
  })

  it('returns the txid when errors come with effects', async function () {
    const fake = await makeFakeSui({
      nodes: {
        [GRAPHQL_URL]: {
          execute: () => ({
            ...(execution(DIGEST, 'SUCCESS') as object),
            errors: [{ message: 'Indexer lagging' }]
          })
        }
      }
    })

    const tx = await fake.engine.broadcastTx(signedTransaction())

    assert.equal(tx.txid, DIGEST)
    assert.isTrue(fake.warnings.some(text => text.includes('Indexer lagging')))
  })
})
