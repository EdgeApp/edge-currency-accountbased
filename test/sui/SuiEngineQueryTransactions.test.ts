import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519'
import { Transaction } from '@mysten/sui/transactions'
import { assert } from 'chai'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeIo,
  EdgeLog,
  EdgeSpendInfo,
  EdgeTokenMap,
  EdgeTransaction,
  EdgeTransactionEvent,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import {
  TRANSACTION_STORE_FILE,
  TXID_LIST_FILE,
  TXID_MAP_FILE
} from '../../src/common/types'
import { snooze } from '../../src/common/utils'
import { SuiEngine } from '../../src/sui/SuiEngine'
import { currencyInfo } from '../../src/sui/suiInfo'
import { SuiTools } from '../../src/sui/SuiTools'
import type { SuiNetworkInfo } from '../../src/sui/suiTypes'

const URL_1 = 'https://graphql1.test'
const URL_2 = 'https://graphql2.test'

const PUBLIC_KEY = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE='
const ADDRESS = new Ed25519PublicKey(PUBLIC_KEY).toSuiAddress()
const OTHER = '0x' + 'b'.repeat(64)
const SPONSOR = '0x' + 'c'.repeat(64)

const SUI_REPR =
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

/** A base58 digest that decodes to 32 zero bytes. */
const OBJECT_DIGEST = '11111111111111111111111111111111'

/** Computation 1000 plus storage 2000, less a 500 rebate. */
const GAS = {
  computationCost: 1000,
  storageCost: 2000,
  storageRebate: 500,
  nonRefundableStorageFee: 5
}
const FEE = '2500'

//
// GraphQL fixtures
//

interface GraphqlBody {
  query: string
  variables: { [name: string]: unknown }
}

type Kind =
  | 'history'
  | 'balanceChanges'
  | 'balances'
  | 'coins'
  | 'objects'
  | 'gasPrice'
  | 'simulate'
  | 'execute'

/** Names a request by the query it carries. */
const kindOf = (query: string): Kind => {
  if (query.includes('simulateTransaction')) return 'simulate'
  if (query.includes('executeTransaction')) return 'execute'
  if (query.includes('multiGetObjects')) return 'objects'
  if (query.includes('referenceGasPrice')) return 'gasPrice'
  if (query.includes('transactions(first')) return 'history'
  if (query.includes('transaction(digest')) return 'balanceChanges'
  if (query.includes('balances(first')) return 'balances'
  if (query.includes('objects(first')) return 'coins'
  throw new Error(`Unexpected query ${query}`)
}

/** Answers one kind of request. A throw or rejection is a network failure. */
type Handler = (variables: GraphqlBody['variables']) => unknown

type Service = Partial<Record<Kind, Handler>>

type Change = [amount: string, coinType?: string, owner?: string | null]

const makeChanges = (
  changes: Change[],
  hasNextPage = false
): { pageInfo: object; nodes: object[] } => ({
  pageInfo: { hasNextPage, endCursor: hasNextPage ? 'bc1' : 'bc0' },
  nodes: changes.map(([amount, coinType = SUI_REPR, owner = ADDRESS]) => ({
    amount,
    coinType: { repr: coinType },
    owner: owner == null ? null : { address: owner }
  }))
})

/** A transaction node as `ADDRESS_TRANSACTIONS_QUERY` returns it. */
const makeTx = (
  digest: string,
  opts: {
    changes?: Change[]
    moreChanges?: boolean
    sender?: string | null
    sponsor?: string | null
    gas?: object
  } = {}
): object => {
  const {
    changes = [['5']],
    moreChanges = false,
    sender = OTHER,
    gas = GAS
  } = opts
  const sponsor = opts.sponsor === undefined ? sender : opts.sponsor
  return {
    digest,
    sender: sender == null ? null : { address: sender },
    gasInput: { gasSponsor: sponsor == null ? null : { address: sponsor } },
    transactionBcs: 'AAAA',
    signatures: [{ signatureBytes: 'AA==' }],
    effects: {
      timestamp: '2023-11-14T22:13:20.000Z',
      checkpoint: { sequenceNumber: 100 },
      gasEffects: { gasSummary: gas },
      balanceChanges: makeChanges(changes, moreChanges)
    }
  }
}

const historyPage = (
  nodes: object[],
  endCursor: string | null,
  hasNextPage = false
): unknown => ({
  data: {
    address: { transactions: { pageInfo: { hasNextPage, endCursor }, nodes } }
  }
})

/** Serves history pages keyed by the `after` cursor ("null" for none). */
const historyByCursor =
  (pages: { [after: string]: unknown }): Handler =>
  variables => {
    const page = pages[String(variables.after)]
    if (page == null)
      throw new Error(`No page after ${String(variables.after)}`)
    return page
  }

const CURSOR_ERROR = {
  data: { address: null },
  errors: [
    { message: 'Failed to parse cursor', path: ['address', 'transactions'] }
  ]
}

const balancesReply = (balances: Array<[string, string]>): unknown => ({
  data: {
    address: {
      balances: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: balances.map(([repr, totalBalance]) => ({
          coinType: { repr },
          totalBalance
        }))
      }
    }
  }
})

const coinId = (n: number): string => '0x' + n.toString(16).padStart(64, '0')

const coinsReply = (
  balances: string[],
  endCursor: string | null = null,
  hasNextPage = false,
  first = 1
): unknown => ({
  data: {
    address: {
      objects: {
        pageInfo: { hasNextPage, endCursor },
        nodes: balances.map((balance, i) => ({
          address: coinId(first + i),
          version: 7,
          digest: OBJECT_DIGEST,
          contents: { json: { id: coinId(first + i), balance } }
        }))
      }
    }
  }
})

const simulateReply = (
  status: 'SUCCESS' | 'FAILURE' = 'SUCCESS',
  message: string | null = null
): unknown => ({
  data: {
    simulateTransaction: {
      effects: {
        status,
        executionError: message == null ? null : { message },
        gasEffects: { gasSummary: GAS }
      }
    }
  }
})

const isSuiCoins = (variables: GraphqlBody['variables']): boolean =>
  String(variables.type).includes('sui::SUI')

/** Token coins from `tokenCoins`, and one big SUI coin to pay gas with. */
const coinsHandler =
  (tokenCoins: Handler): Handler =>
  variables =>
    isSuiCoins(variables)
      ? coinsReply(['5000000000'], null, false, 100)
      : tokenCoins(variables)

/** A wallet holding 1 SUI and 1 USDC, with a node that can build sends. */
const fundedService = (service: Service = {}): Service => ({
  balances: () =>
    balancesReply([
      [SUI_REPR, '1000000000'],
      [USDC_TYPE, '1000000']
    ]),
  gasPrice: () => ({ data: { epoch: { referenceGasPrice: 1000 } } }),
  simulate: () => simulateReply(),
  coins: coinsHandler(() => coinsReply(['1000000'])),
  objects: variables => objectsReply(variables),
  ...service
})

/** Every object asked for, owned by the wallet at version 9. */
const objectsReply = (variables: GraphqlBody['variables']): unknown => ({
  data: {
    multiGetObjects: (variables.keys as Array<{ address: string }>).map(
      key => ({
        address: key.address,
        version: 9,
        digest: OBJECT_DIGEST,
        owner: { __typename: 'AddressOwner' }
      })
    )
  }
})

//
// Engine harness
//

interface FakeSui {
  engine: SuiEngine

  /** Every request the engine sent, in order, as "url kind after". */
  requests: string[]

  /** Each batch handed to `onTransactions`. */
  batches: EdgeTransactionEvent[][]

  /** Every warning the engine logged. */
  warnings: string[]
}

/**
 * Builds a loaded `SuiEngine` and real `SuiTools` over a fake `fetch`, so the
 * engine runs through the same throttle and cleaners as in the app. The
 * engine counts as running, but its poll loops are not started.
 */
async function makeFakeSui(services: {
  [url: string]: Service
}): Promise<FakeSui> {
  const requests: string[] = []
  const batches: EdgeTransactionEvent[][] = []
  const warnings: string[] = []

  const fetch = async (
    uri: string,
    init?: { body?: unknown }
  ): Promise<unknown> => {
    const service = services[uri]
    if (service == null) throw new Error(`Unexpected request to ${uri}`)
    const body = JSON.parse(String(init?.body)) as GraphqlBody
    const kind = kindOf(body.query)
    const { after } = body.variables
    requests.push(
      after === undefined ? `${uri} ${kind}` : `${uri} ${kind} ${String(after)}`
    )
    const handler = service[kind]
    if (handler == null) throw new Error(`No ${kind} handler at ${uri}`)
    const json = await handler(body.variables)
    return { ok: true, status: 200, json: async () => json }
  }

  const io: EdgeIo = { ...makeFakeIo(), fetch: fetch as EdgeIo['fetch'] }

  const log: EdgeLog = Object.assign(() => undefined, {
    warn(...args: unknown[]) {
      warnings.push(args.map(String).join(' '))
    },
    error() {},
    crash() {},
    breadcrumb() {}
  })

  const networkInfo: SuiNetworkInfo = {
    network: 'mainnet',
    pluginMnemonicKeyName: 'suiMnemonic',
    totalSupply: '10000000000000000000',
    graphqlNodes: Object.keys(services),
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
    onNewTokens() {},
    onSeenTxCheckpoint() {},
    onStakingStatusChanged() {},
    onSubscribeAddresses() {},
    onSyncStatusChanged() {},
    onTokenBalanceChanged() {},
    onTransactions(events) {
      batches.push(events)
    },
    onTransactionsChanged() {},
    onTxidsChanged() {},
    onUnactivatedTokenIdsChanged() {},
    onWcNewContractCall() {}
  }

  const engineOptions: EdgeCurrencyEngineOptions = {
    callbacks,
    customTokens: {},
    enabledTokenIds: [USDC_ID],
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
  engine.engineOn = true
  return { engine, requests, batches, warnings }
}

/** Every transaction handed to the GUI, in order. */
const sent = (batches: EdgeTransactionEvent[][]): EdgeTransaction[] =>
  batches.flat().map(event => event.transaction)

/** The transactions handed to the GUI, as `[txid, currencyCode, nativeAmount]`. */
const summary = (batches: EdgeTransactionEvent[][]): string[][] =>
  sent(batches).map(tx => [tx.txid, tx.currencyCode, tx.nativeAmount])

const rejection = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error: unknown) {
    return error
  }
  throw new Error('Expected a rejection')
}

const errorName = (error: unknown): string | undefined =>
  error instanceof Error ? error.name : undefined

const spendInfo = (
  nativeAmount: string,
  tokenId: string | null = null
): EdgeSpendInfo => ({
  tokenId,
  spendTargets: [{ publicAddress: OTHER, nativeAmount }]
})

//
// History
//

describe('SuiEngine history sweep', function () {
  it('reads a single page and saves its cursor', async function () {
    const { engine, requests, batches } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({
          null: historyPage([makeTx('a'), makeTx('b')], 'c1')
        })
      }
    })
    assert.isTrue(await engine.queryTransactionsInner())
    assert.deepEqual(requests, [`${URL_1} history null`])
    assert.deepEqual(summary(batches), [
      ['a', 'SUI', '5'],
      ['b', 'SUI', '5']
    ])
    assert.equal(engine.otherData.historyCursor, 'c1')
  })

  it('saves the cursor after each page and hands each page over', async function () {
    const { engine, requests, batches } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({
          null: historyPage([makeTx('a')], 'c1', true),
          c1: historyPage([makeTx('b')], 'c2')
        })
      }
    })
    assert.isTrue(await engine.queryTransactionsInner())
    assert.deepEqual(requests, [`${URL_1} history null`, `${URL_1} history c1`])
    assert.deepEqual(
      batches.map(batch => batch.map(event => event.transaction.txid)),
      [['a'], ['b']]
    )
    assert.equal(engine.otherData.historyCursor, 'c2')
  })

  it('resumes from the saved cursor', async function () {
    const { engine, requests } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({ c1: historyPage([makeTx('b')], 'c2') })
      }
    })
    engine.otherData.historyCursor = 'c1'
    assert.isTrue(await engine.queryTransactionsInner())
    assert.deepEqual(requests, [`${URL_1} history c1`])
    assert.equal(engine.otherData.historyCursor, 'c2')
  })

  it('leaves the cursor alone on an empty tail page', async function () {
    const { engine, batches } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({ c2: historyPage([], 'c3') })
      }
    })
    engine.otherData.historyCursor = 'c2'
    assert.isTrue(await engine.queryTransactionsInner())
    assert.equal(engine.otherData.historyCursor, 'c2')
    assert.deepEqual(batches, [])
  })

  it('moves past an empty page without saving its cursor', async function () {
    const { engine, requests } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({ null: historyPage([], 'e1', true) })
      }
    })
    const error = await rejection(engine.queryTransactionsInner())
    assert.match(String(error), /No page after e1/)
    assert.deepEqual(requests, [`${URL_1} history null`, `${URL_1} history e1`])
    assert.isUndefined(engine.otherData.historyCursor)
  })

  it('starts over when the node rejects the saved cursor', async function () {
    const { engine, requests, batches, warnings } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({
          old: CURSOR_ERROR,
          null: historyPage([makeTx('a')], 'c1')
        })
      }
    })
    engine.otherData.historyCursor = 'old'
    assert.isTrue(await engine.queryTransactionsInner())
    assert.deepEqual(requests, [
      `${URL_1} history old`,
      `${URL_1} history null`
    ])
    assert.deepEqual(summary(batches), [['a', 'SUI', '5']])
    assert.equal(engine.otherData.historyCursor, 'c1')
    assert.isTrue(warnings.some(line => line.includes('rejected the saved')))
  })

  it('keeps the cursor when the node fails without it too', async function () {
    const { engine, requests } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({ old: CURSOR_ERROR })
      }
    })
    engine.otherData.historyCursor = 'old'
    await rejection(engine.queryTransactionsInner())
    assert.deepEqual(requests, [
      `${URL_1} history old`,
      `${URL_1} history null`
    ])
    assert.equal(engine.otherData.historyCursor, 'old')
  })

  it('does not treat an error deeper in the page as a bad cursor', async function () {
    const { engine, requests } = await makeFakeSui({
      [URL_1]: {
        history: () => ({
          data: { address: null },
          errors: [
            {
              message: 'Request timed out',
              path: ['address', 'transactions', 'nodes', 3, 'effects']
            }
          ]
        })
      }
    })
    engine.otherData.historyCursor = 'c1'
    const error = await rejection(engine.queryTransactionsInner())
    assert.match(String(error), /Request timed out/)
    assert.deepEqual(requests, [`${URL_1} history c1`])
    assert.equal(engine.otherData.historyCursor, 'c1')
  })

  it('stops when the service repeats the cursor it was sent', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({ c1: historyPage([makeTx('a')], 'c1', true) })
      }
    })
    engine.otherData.historyCursor = 'c1'
    const error = await rejection(engine.queryTransactionsInner())
    assert.match(String(error), /stopped advancing/)
  })

  it('tries the next node when one fails', async function () {
    const { engine, batches } = await makeFakeSui({
      [URL_1]: {
        history: () => {
          throw new Error('Connection refused')
        }
      },
      [URL_2]: {
        history: historyByCursor({ null: historyPage([makeTx('a')], 'c1') })
      }
    })
    assert.isTrue(await engine.queryTransactionsInner())
    assert.deepEqual(summary(batches), [['a', 'SUI', '5']])
    assert.equal(engine.otherData.historyCursor, 'c1')
  })

  it('gathers balance changes past the first page', async function () {
    const { engine, requests, batches } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({
          null: historyPage([makeTx('a', { moreChanges: true })], 'c1')
        }),
        balanceChanges: () => ({
          data: {
            transaction: { effects: { balanceChanges: makeChanges([['7']]) } }
          }
        })
      }
    })
    assert.isTrue(await engine.queryTransactionsInner())
    assert.include(requests, `${URL_1} balanceChanges bc1`)
    assert.deepEqual(summary(batches), [['a', 'SUI', '12']])
  })

  it('stops when the balance changes repeat their cursor', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({
          null: historyPage([makeTx('a', { moreChanges: true })], 'c1')
        }),
        balanceChanges: () => ({
          data: {
            transaction: {
              effects: { balanceChanges: makeChanges([['7']], true) }
            }
          }
        })
      }
    })
    const error = await rejection(engine.queryTransactionsInner())
    assert.match(String(error), /stopped advancing through the balance changes/)
    assert.isUndefined(engine.otherData.historyCursor)
  })

  it('stops when the balance changes give no cursor', async function () {
    const tx = makeTx('a') as {
      effects: { balanceChanges: { pageInfo: object } }
    }
    tx.effects.balanceChanges.pageInfo = { hasNextPage: true, endCursor: null }
    const { engine } = await makeFakeSui({
      [URL_1]: { history: historyByCursor({ null: historyPage([tx], 'c1') }) }
    })
    const error = await rejection(engine.queryTransactionsInner())
    assert.match(String(error), /stopped advancing through the balance changes/)
    assert.isUndefined(engine.otherData.historyCursor)
  })

  it('shows partial progress while more pages remain', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({
          null: historyPage([makeTx('a')], 'c1', true),
          c1: historyPage([makeTx('b')], 'c2')
        })
      }
    })
    const updates: Array<[string | null, number]> = []
    const { updateHistoryRatio } = engine.syncTracker
    engine.syncTracker.updateHistoryRatio = (tokenId, ratio, minStep) => {
      updates.push([tokenId, ratio])
      updateHistoryRatio(tokenId, ratio, minStep)
    }
    assert.isTrue(await engine.queryTransactionsInner())
    assert.deepEqual(updates, [
      [null, 0.5],
      [USDC_ID, 0.5]
    ])
  })

  it('keeps the previous cursor when a page fails partway', async function () {
    const { engine, batches } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({
          null: historyPage([makeTx('a')], 'c1', true),
          c1: historyPage(
            [makeTx('b'), makeTx('c', { moreChanges: true })],
            'c2'
          )
        }),
        balanceChanges: () => {
          throw new Error('Connection reset')
        }
      }
    })
    await engine.queryTransactions()
    assert.equal(engine.otherData.historyCursor, 'c1')
    // The first page still reached the GUI, and nothing from the second did:
    assert.deepEqual(summary(batches), [['a', 'SUI', '5']])
  })

  it('writes nothing in a pass that runs after killEngine', async function () {
    const { engine, requests, batches } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({ null: historyPage([makeTx('a')], 'c1') })
      }
    })
    await engine.killEngine()
    await engine.queryTransactions()
    assert.deepEqual(requests, [])
    assert.deepEqual(batches, [])
    assert.isUndefined(engine.otherData.historyCursor)
  })

  it('drops the page in flight when the engine is killed', async function () {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const pages = historyByCursor({
      null: historyPage([makeTx('a')], 'c1', true),
      c1: historyPage([makeTx('b')], 'c2')
    })
    const { engine, requests, batches } = await makeFakeSui({
      [URL_1]: {
        history: async variables => {
          if (variables.after === null) await gate
          return pages(variables)
        }
      }
    })
    const pass = engine.queryTransactions()
    while (requests.length === 0) await snooze(1)
    const kill = engine.killEngine()
    release()
    await kill
    await pass
    assert.deepEqual(requests, [`${URL_1} history null`])
    assert.deepEqual(batches, [])
    assert.isUndefined(engine.otherData.historyCursor)
  })
})

//
// Transaction contents
//

describe('SuiEngine transaction entries', function () {
  const sweepOne = async (tx: object): Promise<EdgeTransaction[]> => {
    const { engine, batches } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({ null: historyPage([tx], 'c1') })
      }
    })
    await engine.queryTransactionsInner()
    return sent(batches)
  }

  it('records a send at its net change, gas included once', async function () {
    const txs = await sweepOne(
      makeTx('a', { sender: ADDRESS, changes: [['-1002500']] })
    )
    assert.lengthOf(txs, 1)
    const [tx] = txs
    assert.equal(tx.nativeAmount, '-1002500')
    assert.equal(tx.networkFee, FEE)
    assert.isTrue(tx.isSend)
    assert.deepEqual(tx.ourReceiveAddresses, [])
  })

  it('records a receive with our address and no fee', async function () {
    const [tx] = await sweepOne(makeTx('a', { changes: [['5']] }))
    assert.equal(tx.networkFee, '0')
    assert.isFalse(tx.isSend)
    assert.deepEqual(tx.ourReceiveAddresses, [ADDRESS])
  })

  it('records a token send with the gas as the parent fee', async function () {
    const txs = await sweepOne(
      makeTx('a', {
        sender: ADDRESS,
        changes: [['-2500'], ['-100', USDC_TYPE]]
      })
    )
    const native = txs.find(tx => tx.tokenId == null)
    const token = txs.find(tx => tx.tokenId === USDC_ID)
    assert.equal(native?.networkFee, FEE)
    assert.equal(native?.nativeAmount, '-2500')
    assert.equal(token?.currencyCode, 'USDC')
    assert.equal(token?.nativeAmount, '-100')
    assert.equal(token?.networkFee, '0')
    assert.equal(token?.parentNetworkFee, FEE)
    assert.deepEqual(token?.networkFees, [{ tokenId: null, nativeAmount: FEE }])
    assert.isTrue(token?.isSend)
  })

  it('records the incoming leg of our own swap as a receive', async function () {
    const txs = await sweepOne(
      makeTx('a', {
        sender: ADDRESS,
        changes: [['-1002500'], ['100', USDC_TYPE]]
      })
    )
    const native = txs.find(tx => tx.tokenId == null)
    const token = txs.find(tx => tx.tokenId === USDC_ID)
    assert.isTrue(native?.isSend)
    assert.isFalse(token?.isSend)
    assert.deepEqual(token?.ourReceiveAddresses, [ADDRESS])
  })

  it('charges no fee for a sponsored send', async function () {
    const [tx] = await sweepOne(
      makeTx('a', {
        sender: ADDRESS,
        sponsor: SPONSOR,
        changes: [['-100', USDC_TYPE]]
      })
    )
    assert.equal(tx.tokenId, USDC_ID)
    assert.isTrue(tx.isSend)
    assert.equal(tx.parentNetworkFee, '0')
  })

  it('reads a genesis transaction as a receive', async function () {
    const [tx] = await sweepOne({
      ...makeTx('a', {
        sender: null,
        sponsor: null,
        changes: [['1000']],
        gas: {
          computationCost: 0,
          storageCost: 0,
          storageRebate: 0,
          nonRefundableStorageFee: 0
        }
      }),
      transactionBcs: null,
      signatures: null
    })
    assert.equal(tx.nativeAmount, '1000')
    assert.equal(tx.networkFee, '0')
    assert.isFalse(tx.isSend)
    assert.equal(tx.signedTx, '')
  })

  it('floors a storage rebate larger than the cost at a zero fee', async function () {
    const [tx] = await sweepOne(
      makeTx('a', {
        sender: ADDRESS,
        changes: [['3000']],
        gas: {
          computationCost: 1000,
          storageCost: 1000,
          storageRebate: 5000,
          nonRefundableStorageFee: 50
        }
      })
    )
    assert.equal(tx.networkFee, '0')
  })

  it('skips coin types the wallet does not know', async function () {
    const txs = await sweepOne(
      makeTx('a', { changes: [['5', '0x' + 'd'.repeat(64) + '::meme::MEME']] })
    )
    assert.deepEqual(txs, [])
  })

  /** Send `a` as the JSON-RPC engine stored it, with the fee counted twice. */
  const staleSend: EdgeTransaction = {
    txid: 'a',
    date: 1700000000,
    currencyCode: 'SUI',
    confirmations: 'confirmed',
    blockHeight: 100,
    nativeAmount: '-1005000',
    networkFee: FEE,
    networkFees: [],
    ourReceiveAddresses: [],
    signedTx: '',
    isSend: true,
    memos: [],
    tokenId: null,
    walletId: 'wallet-1'
  }
  /** A receive the walk below does not reach again. */
  const storedReceive: EdgeTransaction = {
    ...staleSend,
    txid: 'b',
    date: 1600000000,
    blockHeight: 50,
    nativeAmount: '7',
    networkFee: '0',
    isSend: false
  }
  /** A USDC receive the walk below does not reach again. */
  const storedTokenReceive: EdgeTransaction = {
    ...storedReceive,
    txid: 'c',
    currencyCode: 'USDC',
    nativeAmount: '9',
    tokenId: USDC_ID
  }
  /**
   * Writes rows to disk the way an earlier session saved them, keyed by
   * token, with '' for the native currency.
   */
  const storeRows = async (
    engine: SuiEngine,
    rows: EdgeTransaction[],
    tokenRows: EdgeTransaction[] = []
  ): Promise<void> => {
    const list = { '': rows, [USDC_ID]: tokenRows }
    const txidList: { [key: string]: string[] } = {}
    const txidMap: { [key: string]: { [txid: string]: number } } = {}
    for (const [key, keyRows] of Object.entries(list)) {
      txidList[key] = keyRows.map(row => row.txid)
      txidMap[key] = Object.fromEntries(keyRows.map((row, i) => [row.txid, i]))
    }
    const disklet = engine.walletLocalDisklet
    await disklet.setText(TRANSACTION_STORE_FILE, JSON.stringify(list))
    await disklet.setText(TXID_LIST_FILE, JSON.stringify(txidList))
    await disklet.setText(TXID_MAP_FILE, JSON.stringify(txidMap))
  }
  /** Runs the engine's periodic save once. */
  const save = async (engine: SuiEngine): Promise<void> => {
    const saver = engine as unknown as { saveWalletLoop: () => Promise<void> }
    await saver.saveWalletLoop()
  }
  const amounts = (txs: EdgeTransaction[]): string[] =>
    txs.map(tx => tx.nativeAmount).sort((a, b) => a.localeCompare(b))
  const sendHistory = {
    null: historyPage(
      [makeTx('a', { sender: ADDRESS, changes: [['-1002500']] })],
      'c1'
    )
  }

  it('replaces a row stored with the fee counted twice', async function () {
    const { engine, batches } = await makeFakeSui({
      [URL_1]: { history: historyByCursor(sendHistory) }
    })
    engine.addTransaction(null, staleSend)
    engine.sendTransactionEvents()
    batches.length = 0

    await engine.queryTransactionsInner()
    assert.deepEqual(
      batches
        .flat()
        .map(event => [event.isNew, event.transaction.nativeAmount]),
      [[false, '-1002500']]
    )
    assert.equal(engine.transactionList[''][0].nativeAmount, '-1002500')
  })

  it('replaces a row still on disk when walking from the start', async function () {
    const { engine, batches } = await makeFakeSui({
      [URL_1]: { history: historyByCursor(sendHistory) }
    })
    await storeRows(engine, [staleSend])

    await engine.queryTransactionsInner()
    assert.deepEqual(
      batches
        .flat()
        .map(event => [event.isNew, event.transaction.nativeAmount]),
      [[false, '-1002500']]
    )
    const txs = await engine.getTransactions({ tokenId: null })
    assert.deepEqual(amounts(txs), ['-1002500'])
  })

  it('replaces a row still on disk when resuming from a saved cursor', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: { history: historyByCursor({ c1: sendHistory.null }) }
    })
    await storeRows(engine, [staleSend])
    engine.otherData.historyCursor = 'c1'

    await engine.queryTransactionsInner()
    const txs = await engine.getTransactions({ tokenId: null })
    assert.deepEqual(amounts(txs), ['-1002500'])
  })

  it('replaces a row still on disk when an empty page comes first', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({
          null: historyPage([], 'e1', true),
          e1: sendHistory.null
        })
      }
    })
    await storeRows(engine, [staleSend])

    await engine.queryTransactionsInner()
    const txs = await engine.getTransactions({ tokenId: null })
    assert.deepEqual(amounts(txs), ['-1002500'])
  })

  it('leaves the stored rows unread on an empty walk from the start', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: { history: historyByCursor({ null: historyPage([], 'e1') }) }
    })
    const disklet = engine.walletLocalDisklet
    const reads: string[] = []
    engine.walletLocalDisklet = {
      ...disklet,
      getText: async (path: string) => {
        reads.push(path)
        return await disklet.getText(path)
      }
    }

    await engine.queryTransactionsInner()
    assert.deepEqual(reads, [])
  })

  it('saves the replaced row over the stored one', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: { history: historyByCursor(sendHistory) }
    })
    await storeRows(engine, [staleSend])

    await engine.queryTransactionsInner()
    await save(engine)
    const stored = JSON.parse(
      await engine.walletLocalDisklet.getText(TRANSACTION_STORE_FILE)
    ) as { [key: string]: EdgeTransaction[] }
    assert.deepEqual(amounts(stored['']), ['-1002500'])
  })

  it('keeps stored rows the walk does not reach', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: { history: historyByCursor(sendHistory) }
    })
    await storeRows(engine, [staleSend, storedReceive], [storedTokenReceive])

    await engine.queryTransactionsInner()
    const native = await engine.getTransactions({ tokenId: null })
    assert.deepEqual(amounts(native), ['-1002500', '7'])
    const token = await engine.getTransactions({ tokenId: USDC_ID })
    assert.deepEqual(amounts(token), ['9'])
  })

  it('replaces a row still on disk while another load is reading it', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: { history: historyByCursor(sendHistory) }
    })
    await storeRows(engine, [staleSend])
    // Slow disk reads keep the first load going while the walk runs.
    const disklet = engine.walletLocalDisklet
    engine.walletLocalDisklet = {
      ...disklet,
      getText: async (path: string) => {
        await snooze(50)
        return await disklet.getText(path)
      }
    }

    const [early] = await Promise.all([
      engine.getTransactions({ tokenId: null }),
      engine.queryTransactionsInner()
    ])
    assert.lengthOf(early, 1)
    const txs = await engine.getTransactions({ tokenId: null })
    assert.deepEqual(amounts(txs), ['-1002500'])
  })

  it('reads the disk again after a load fails', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: { history: historyByCursor(sendHistory) }
    })
    const disklet = engine.walletLocalDisklet
    engine.walletLocalDisklet = {
      ...disklet,
      getText: async () => await Promise.reject(new Error('Disk unreadable')),
      setText: async () => await Promise.reject(new Error('Disk unwritable'))
    }
    assert.match(
      String(await rejection(engine.queryTransactionsInner())),
      /Disk unwritable/
    )

    engine.walletLocalDisklet = disklet
    await storeRows(engine, [staleSend, storedReceive])
    await engine.queryTransactionsInner()
    const txs = await engine.getTransactions({ tokenId: null })
    assert.deepEqual(amounts(txs), ['-1002500', '7'])
  })

  it('replaces a row still on disk after the node rejects the cursor', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: {
        history: historyByCursor({ ...sendHistory, old: CURSOR_ERROR })
      }
    })
    engine.otherData.historyCursor = 'old'
    await storeRows(engine, [staleSend])

    await engine.queryTransactionsInner()
    const txs = await engine.getTransactions({ tokenId: null })
    assert.deepEqual(
      txs.map(tx => tx.nativeAmount),
      ['-1002500']
    )
  })
})

//
// Balances
//

describe('SuiEngine balances', function () {
  it('reads native and token balances', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: {
        balances: () =>
          balancesReply([
            [SUI_REPR, '123'],
            [USDC_TYPE, '45']
          ])
      }
    })
    await engine.queryBalance()
    assert.equal(engine.getBalance({ tokenId: null }), '123')
    assert.equal(engine.getBalance({ tokenId: USDC_ID }), '45')
  })

  it('moves past a node that returns no address', async function () {
    // The funded node answers after the race has asked the other one,
    // whichever node the shuffle tries first:
    this.timeout(5000)
    const funded = fundedService()
    const { engine, requests } = await makeFakeSui({
      [URL_1]: { balances: () => ({ data: { address: null } }) },
      [URL_2]: {
        balances: async variables => {
          await snooze(1500)
          return funded.balances?.(variables)
        }
      }
    })
    await engine.queryBalance()
    assert.include(requests, `${URL_1} balances null`)
    assert.equal(engine.getBalance({ tokenId: null }), '1000000000')
    assert.equal(engine.getBalance({ tokenId: USDC_ID }), '1000000')
  })

  it('stops when the balances repeat their cursor', async function () {
    const { engine, requests } = await makeFakeSui({
      [URL_1]: {
        balances: () => ({
          data: {
            address: {
              balances: {
                pageInfo: { hasNextPage: true, endCursor: 'b1' },
                nodes: []
              }
            }
          }
        })
      }
    })
    await engine.queryBalance()
    assert.deepEqual(requests, [
      `${URL_1} balances null`,
      `${URL_1} balances b1`
    ])
    assert.equal(engine.getBalance({ tokenId: null }), '0')
  })

  it('zeroes balances the reply leaves out', async function () {
    let empty = false
    const { engine } = await makeFakeSui({
      [URL_1]: {
        balances: () =>
          empty
            ? balancesReply([])
            : balancesReply([
                [SUI_REPR, '123'],
                [USDC_TYPE, '45']
              ])
      }
    })
    await engine.queryBalance()
    empty = true
    await engine.queryBalance()
    assert.equal(engine.getBalance({ tokenId: null }), '0')
    assert.equal(engine.getBalance({ tokenId: USDC_ID }), '0')
  })
})

//
// Spending
//

describe('SuiEngine spending', function () {
  const shortService = fundedService({
    coins: coinsHandler(() => coinsReply(['10']))
  })

  it('quotes a native send from the dry run', async function () {
    const { engine } = await makeFakeSui({ [URL_1]: fundedService() })
    await engine.queryBalance()
    const tx = await engine.makeSpend(spendInfo('1000'))
    assert.equal(tx.networkFee, FEE)
    assert.equal(tx.nativeAmount, '-3500')
  })

  it('quotes a fee the storage rebate outweighs as zero', async function () {
    // The live gas summary of a send from the coin-heavy address 0x0, where
    // merging 50 gas coins frees more storage than the send uses:
    const gasSummary = {
      computationCost: '100000',
      storageCost: '1976000',
      storageRebate: '49395060',
      nonRefundableStorageFee: '498940'
    }
    const { engine } = await makeFakeSui({
      [URL_1]: fundedService({
        simulate: () => ({
          data: {
            simulateTransaction: {
              effects: {
                status: 'SUCCESS',
                executionError: null,
                gasEffects: { gasSummary }
              }
            }
          }
        })
      })
    })
    await engine.queryBalance()
    const tx = await engine.makeSpend(spendInfo('1000'))
    assert.equal(tx.networkFee, '0')
    assert.equal(tx.nativeAmount, '-1000')
  })

  it('gathers token coins across pages', async function () {
    const { engine, requests } = await makeFakeSui({
      [URL_1]: fundedService({
        coins: coinsHandler(variables =>
          variables.after === 'k1'
            ? coinsReply(['50'], null, false, 2)
            : coinsReply(['60'], 'k1', true, 1)
        )
      })
    })
    await engine.queryBalance()
    const tx = await engine.makeSpend(spendInfo('100', USDC_ID))
    assert.includeMembers(requests, [
      `${URL_1} coins null`,
      `${URL_1} coins k1`
    ])
    assert.equal(tx.nativeAmount, '-100')
    assert.equal(tx.networkFee, '0')
    assert.equal(tx.parentNetworkFee, FEE)
  })

  it('resolves token coins at their current version when building', async function () {
    const { engine, requests } = await makeFakeSui({ [URL_1]: fundedService() })
    await engine.queryBalance()
    const tx = await engine.makeSpend(spendInfo('100', USDC_ID))
    assert.include(requests, `${URL_1} objects`)
    // The coin list read version 7, and the object lookup answers version 9:
    const inputs = Transaction.from(String(tx.otherParams?.unsignedBase64))
      .getData()
      .inputs.map(input => input.Object?.ImmOrOwnedObject)
      .filter(ref => ref != null)
    assert.isAbove(inputs.length, 0)
    for (const ref of inputs) assert.equal(String(ref?.version), '9')
  })

  it('moves to the next node when one is short on coins', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: shortService,
      [URL_2]: fundedService()
    })
    await engine.queryBalance()
    const tx = await engine.makeSpend(spendInfo('100', USDC_ID))
    assert.equal(tx.nativeAmount, '-100')
  })

  it('reports insufficient funds once every node is short', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: shortService,
      [URL_2]: shortService
    })
    await engine.queryBalance()
    const error = await rejection(engine.makeSpend(spendInfo('100', USDC_ID)))
    assert.equal(errorName(error), 'InsufficientFundsError')
  })

  it('rejects a send the dry run says would abort', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: fundedService({
        simulate: () => simulateReply('FAILURE', 'MoveAbort in 0x2::coin')
      })
    })
    await engine.queryBalance()
    const error = await rejection(engine.makeSpend(spendInfo('100', USDC_ID)))
    assert.notEqual(errorName(error), 'InsufficientFundsError')
    assert.match(String(error), /would fail: MoveAbort in 0x2::coin/)
  })

  it('reports insufficient funds when a near-max send cannot cover gas', async function () {
    // The SDK's own budget estimate runs first and passes, as it does live,
    // since it simulates without gas coins:
    let simulations = 0
    const { engine } = await makeFakeSui({
      [URL_1]: fundedService({
        simulate: () =>
          ++simulations === 1
            ? simulateReply()
            : simulateReply(
                'FAILURE',
                'Error in 1st command, Insufficient coin balance for operation.'
              )
      })
    })
    await engine.queryBalance()
    const error = await rejection(engine.makeSpend(spendInfo('999990000')))
    assert.equal(errorName(error), 'InsufficientFundsError')
    assert.equal(simulations, 2)
  })

  it('reports insufficient funds when the gas coins are below the budget', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: fundedService({
        simulate: () => ({
          data: null,
          errors: [
            {
              message:
                'Balance of gas object 10 is lower than the needed amount: 2000000'
            }
          ]
        })
      })
    })
    await engine.queryBalance()
    const error = await rejection(engine.makeSpend(spendInfo('100', USDC_ID)))
    assert.equal(errorName(error), 'InsufficientFundsError')
  })
})

describe('SuiEngine makeTx', function () {
  /** A native send as a dapp or swap provider would hand it over. */
  const unsignedSend = async (): Promise<Uint8Array> => {
    const tx = new Transaction()
    tx.setSender(ADDRESS)
    tx.transferObjects([tx.splitCoins(tx.gas, [100])], OTHER)
    tx.setGasPayment([
      { objectId: coinId(1), version: 7, digest: OBJECT_DIGEST }
    ])
    tx.setGasPrice(1000)
    tx.setGasBudget(2000000)
    return await tx.build()
  }

  const makeTx = async (engine: SuiEngine): Promise<EdgeTransaction> =>
    await engine.otherMethods.makeTx({
      type: 'MakeTx',
      unsignedTx: await unsignedSend()
    })

  it('quotes a pre-built transaction from the dry run', async function () {
    const { engine } = await makeFakeSui({ [URL_1]: fundedService() })
    await engine.queryBalance()
    const tx = await makeTx(engine)
    assert.equal(tx.networkFee, FEE)
    assert.equal(tx.nativeAmount, '0')
    assert.isString(tx.otherParams?.unsignedBase64)
  })

  it('rejects a transaction the dry run says would abort', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: fundedService({
        simulate: () => simulateReply('FAILURE', 'MoveAbort in 0x2::coin')
      })
    })
    await engine.queryBalance()
    const error = await rejection(makeTx(engine))
    assert.notEqual(errorName(error), 'InsufficientFundsError')
    assert.match(String(error), /would fail: MoveAbort in 0x2::coin/)
  })

  it('reports insufficient funds when the fee is above the balance', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: fundedService({
        balances: () => balancesReply([[SUI_REPR, '10']])
      })
    })
    await engine.queryBalance()
    const error = await rejection(makeTx(engine))
    assert.equal(errorName(error), 'InsufficientFundsError')
  })

  it('reports insufficient funds even when a later node times out', async function () {
    // The timeout lands after the other node's answer whichever node the
    // shuffle tries first, so the race always rejects with the timeout:
    this.timeout(5000)
    const { engine } = await makeFakeSui({
      [URL_1]: fundedService({
        simulate: () => ({
          data: null,
          errors: [
            {
              message:
                'Balance of gas object 10 is lower than the needed amount: 2000000'
            }
          ]
        })
      }),
      [URL_2]: fundedService({
        simulate: async () => {
          await snooze(1500)
          throw new Error('Request timed out')
        }
      })
    })
    await engine.queryBalance()
    const error = await rejection(makeTx(engine))
    assert.equal(errorName(error), 'InsufficientFundsError')
  })
})

describe('SuiEngine broadcast', function () {
  const signed = (): EdgeTransaction =>
    ({
      txid: '',
      tokenId: null,
      signedTx: JSON.stringify({ bytes: 'AAAA', signature: 'AA==' })
    } as unknown as EdgeTransaction)

  const executeReply = (digest: string, status: string): unknown => ({
    data: { executeTransaction: { effects: { digest, status } } }
  })

  it('returns the digest the node reports', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: { execute: () => executeReply('D1', 'SUCCESS') }
    })
    const tx = await engine.broadcastTx(signed())
    assert.equal(tx.txid, 'D1')
  })

  it('rejects a transaction that aborted on chain', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: { execute: () => executeReply('D2', 'FAILURE') }
    })
    const error = await rejection(engine.broadcastTx(signed()))
    assert.match(String(error), /D2 failed on chain/)
  })

  it('rejects when the node refuses the transaction', async function () {
    const { engine } = await makeFakeSui({
      [URL_1]: {
        execute: () => ({
          data: null,
          errors: [{ message: 'Invalid user signature' }]
        })
      }
    })
    const error = await rejection(engine.broadcastTx(signed()))
    assert.match(String(error), /Invalid user signature/)
  })
})
