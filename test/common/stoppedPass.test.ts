import algosdk from 'algosdk'
import { expect } from 'chai'
import { afterEach, describe, it } from 'mocha'

import { AlgorandEngine } from '../../src/algorand/AlgorandEngine'
import { CardanoEngine } from '../../src/cardano/CardanoEngine'
import { MidgardEngine } from '../../src/cosmos/engine/MidgardEngine'
import { EosEngine } from '../../src/eos/EosEngine'
import { FioEngine } from '../../src/fio/FioEngine'
import { HederaEngine } from '../../src/hedera/HederaEngine'
import { PolkadotEngine } from '../../src/polkadot/PolkadotEngine'
import { XrpEngine } from '../../src/ripple/RippleEngine'
import { SolanaEngine } from '../../src/solana/SolanaEngine'
import { StellarEngine } from '../../src/stellar/StellarEngine'
import { TonEngine } from '../../src/ton/TonEngine'
import { TronEngine } from '../../src/tron/TronEngine'
import { fakeLog } from '../fake/fakeLog'
import { makeDeferred } from '../fake/makeDeferred'
import fioactions from '../fixtures/fioactions.json'

type Request = () => Promise<unknown>

/** An engine with only the members its transaction pass reaches. */
function makeEngine(prototype: object, members: object): any {
  return Object.assign(Object.create(prototype), {
    enabledTokenIds: [],
    killCount: 0,
    log: fakeLog,
    sendTransactionEvents: () => {},
    syncTracker: { setHistoryRatios: () => {}, updateHistoryRatio: () => {} },
    walletLocalDataDirty: false,
    warn: () => {},
    ...members
  })
}

/** Each engine whose pass goes on after a request that fails. */
const engines: Array<{
  name: string
  make: (request: Request) => any
  run: (engine: any) => Promise<void>
}> = [
  {
    name: 'MidgardEngine',
    make: request =>
      makeEngine(MidgardEngine.prototype, {
        engineFetch: request,
        networkInfo: { midgardConnectionInfo: { url: '', headers: {} } },
        otherData: {
          midgardTxQueryParams: { mostRecentHeight: '5', mostRecentTxId: 'A' }
        },
        tools: { initOptions: {} },
        walletInfo: { keys: { bech32Address: 'thor1' } }
      }),
    run: engine => engine.queryTransactions()
  },
  {
    name: 'TonEngine',
    make: request =>
      makeEngine(TonEngine.prototype, {
        otherData: { mostRecentLogicalTime: '5', mostRecentHash: 'A' },
        tools: { getTonCenterClients: () => [{ getTransactions: request }] },
        wallet: {}
      }),
    run: engine => engine.queryTransactions()
  },
  {
    name: 'HederaEngine',
    make: request =>
      makeEngine(HederaEngine.prototype, {
        // This one repeats a page the server refuses:
        engineFetch: async () => {
          await request().catch(() => {})
          return { ok: false, text: async () => 'down' }
        },
        mirrorNodes: [''],
        otherData: { hederaAccount: '0.0.1', latestTimestamp: '5' }
      }),
    run: engine => engine.getNewTransactions()
  },
  {
    name: 'FioEngine',
    make: request => makeFioEngine(request),
    run: engine => engine.checkTransactionsInnerLoop()
  }
]

describe('a transaction pass over a failing server', function () {
  for (const { name, make, run } of engines) {
    it(`goes on until the engine stops, then ends: ${name}`, async function () {
      let requests = 0
      const engine = make(async () => {
        ++requests
        if (requests === 3) ++engine.killCount
        // A pass that never ends hangs here, rather than spinning:
        if (requests > 5) await new Promise(() => {})
        throw new Error('down')
      })
      const before = JSON.stringify(engine.otherData)
      await run(engine)
      expect(requests).equals(3)
      expect(JSON.stringify(engine.otherData)).equals(before)
    })
  }

  /** The last page of a history, which would end the pass normally. */
  const emptyPages: Array<[number, unknown]> = [
    [
      0,
      {
        ok: true,
        json: async () => ({ actions: [], meta: { nextPageToken: '' } })
      }
    ],
    [1, []]
  ]
  for (const [index, page] of emptyPages) {
    const { name, make, run } = engines[index]
    it(`records nothing from a page that arrives after a stop: ${name}`, async function () {
      const engine = make(async () => {
        ++engine.killCount
        return page
      })
      const goesOn = (): void => {
        throw new Error('The pass went on')
      }
      engine.syncTracker = {
        setHistoryRatios: goesOn,
        updateHistoryRatio: goesOn
      }
      const before = JSON.stringify(engine.otherData)
      await run(engine)
      expect(JSON.stringify(engine.otherData)).equals(before)
      expect(engine.walletLocalDataDirty).equals(false)
    })
  }
})

/** Answers the nth request of a pass, counting from 1. */
type Answer = (request: number) => unknown

const { lookupAccountTransactions } = algosdk.Indexer.prototype

/**
 * Passes over a history that never ends, by the loop that reads it. `make`
 * gets the server, which answers each request with `answer`.
 */
const longPasses: Array<{
  name: string
  answer: Answer
  make: (request: Request) => any
  run: (engine: any) => Promise<void>
}> = [
  {
    name: 'Solana signatures',
    answer: n => [{ signature: String(n) }],
    make: request => makeSolanaEngine({ getSignaturesForAddress: request }, 1),
    run: engine => engine.queryTransactions()
  },
  {
    name: 'Solana transactions',
    // A chunk of failed transactions, which the pass only steps over:
    answer: () => Array(50).fill({ meta: { err: 'failed' } }),
    make: request =>
      makeSolanaEngine({
        getSignaturesForAddress: async () =>
          Array.from({ length: 500 }, (_, i) => ({ signature: String(i) })),
        getTransactions: request
      }),
    run: engine => engine.queryTransactions()
  },
  {
    name: 'Solana transactions one at a time',
    answer: () => ({ meta: { err: 'failed' } }),
    make: request =>
      makeSolanaEngine({
        getSignaturesForAddress: async () =>
          Array.from({ length: 50 }, (_, i) => ({ signature: String(i) })),
        getTransactions: async () => {
          throw new Error('One of them is bad')
        },
        getTransaction: request
      }),
    run: engine => engine.queryTransactions()
  },
  ...(['mainnet', 'trc20'] as const).map(type => ({
    name: `Tron ${type}`,
    answer: () => ({
      data: [],
      meta: { links: { next: 'more' }, page_size: 200 },
      success: true
    }),
    make: (request: Request) =>
      makeEngine(TronEngine.prototype, {
        multicastServers: request,
        otherData: { txQueryCache: { [type]: { timestamp: 0, txid: '' } } },
        walletLocalData: { publicKey: '' },
        // The other one is not under test:
        ...(type === 'trc20' ? { fetchTrxTransactions: async () => {} } : {})
      }),
    run: (engine: any) => engine.queryTransactionsInnerLoop()
  })),
  {
    name: 'Algorand',
    answer: n => ({
      'current-round': 100,
      'next-token': 'more',
      transactions: [
        {
          'confirmed-round': 100,
          fee: 1,
          'first-valid': 1,
          id: String(n),
          'round-time': 1,
          sender: '',
          'tx-type': 'pay'
        }
      ]
    }),
    make: request => {
      const query = {
        minRound: () => query,
        nextToken: () => query,
        do: request
      }
      algosdk.Indexer.prototype.lookupAccountTransactions = () => query as any
      return makeEngine(AlgorandEngine.prototype, {
        networkInfo: { indexerServers: ['http://127.0.0.1:1'] },
        otherData: { latestRound: 1 },
        processAlgorandTransaction: () => {},
        walletLocalData: { blockHeight: 100, publicKey: '' }
      })
    },
    run: engine => engine.queryTransactionsInner()
  },
  {
    name: 'Cardano txids',
    answer: n => [{ tx_hash: String(n), block_height: n }],
    make: request => makeCardanoEngine(request),
    run: engine => engine.queryTransactions()
  },
  {
    name: 'Cardano transactions',
    answer: () => [],
    make: request =>
      makeCardanoEngine(async (path: string) =>
        path === 'tx_info'
          ? await request()
          : Array.from({ length: 1000 }, (_, i) => ({
              tx_hash: String(i),
              block_height: 1
            }))
      ),
    run: engine => engine.queryTransactions()
  },
  {
    name: 'Polkadot',
    answer: () => ({ data: { count: 1000, transfers: [] } }),
    make: request =>
      makeEngine(PolkadotEngine.prototype, {
        fetchSubscan: request,
        networkInfo: { subscanBaseUrls: ['a'], subscanQueryLimit: 100 },
        otherData: { subscanUrlMap: {} },
        queryTxMutex: async (callback: () => Promise<void>) => await callback(),
        walletInfo: { keys: { publicKey: '' } }
      }),
    run: engine => engine.queryTransactions()
  },
  {
    name: 'Liberland dollars',
    answer: n => makeLiberlandPage('transfers', n),
    make: request => makeLiberlandEngine(request),
    run: engine => engine.queryLiberlandTransactions()
  },
  {
    name: 'Liberland merits',
    answer: n => makeLiberlandPage('merits', n),
    make: request =>
      makeLiberlandEngine(async (_endpoint: string, operation: string) => {
        if (operation === 'Merits') return await request()
        const page = makeLiberlandPage('transfers', 0)
        page.data.transfers.pageInfo.hasNextPage = false
        return page
      }),
    run: engine => engine.queryLiberlandTransactions()
  },
  {
    name: 'Stellar',
    answer: n => ({ records: [{ paging_token: String(n) }] }),
    make: request => {
      const next = async (): Promise<unknown> =>
        Object.assign((await request()) as object, { next })
      return makeEngine(StellarEngine.prototype, {
        multicastServers: next,
        otherData: { lastPagingToken: '0' },
        processTransaction: async (tx: any) => tx.paging_token,
        walletLocalData: { blockHeight: 5, publicKey: '' }
      })
    },
    run: engine => engine.checkTransactionsInnerLoop()
  },
  {
    name: 'FIO',
    answer: n => ({ actions: [{ ...fioactions.input[0], block_num: n }] }),
    make: request => makeFioEngine(request),
    run: engine => engine.checkTransactionsInnerLoop()
  },
  ...(['getIncomingTransactions', 'getOutgoingTransactions'] as const).map(
    name => ({
      name: `EOS ${name}`,
      answer: (n: number) => ({ actions: Array(10).fill({ block_num: n }) }),
      make: (request: Request) => {
        const engine = makeEngine(EosEngine.prototype, {
          accountNameChecked: true,
          allTokensMap: { token: { currencyCode: 'TOK' } },
          currencyInfo: { currencyCode: 'EOS' },
          enabledTokenIds: ['token'],
          error: () => {},
          // After a stop, a request for anything else counts too:
          multicastServers: async (func: string) =>
            func === name || engine.killCount > 0
              ? await request()
              : { actions: [] },
          otherData: {
            accountName: 'me',
            highestTxHeight: {},
            lastQueryActionSeq: {}
          },
          processIncomingTransaction: (action: any) => action.block_num,
          processOutgoingTransaction: (action: any) => action.block_num
        })
        return engine
      },
      run: (engine: any) => engine.checkTransactionsInnerLoop()
    })
  )
]

/** Every node says it has a long history, and `request` gets its pages. */
function makeFioEngine(request: Request): any {
  return makeEngine(FioEngine.prototype, {
    actor: 'me',
    error: () => {},
    networkInfo: { historyNodeUrls: Array(10).fill('') },
    otherData: { highestTxHeight: 0 },
    processTransaction: (action: any) => action.block_num,
    requestHistory: async (_node: number, params: { pos: number }) =>
      params.pos === -1
        ? { actions: [{ ...fioactions.input[0], account_action_seq: 10000 }] }
        : await request()
  })
}

function makeSolanaEngine(connection: object, txQueryLimit = 1000): any {
  return makeEngine(SolanaEngine.prototype, {
    base58PublicKey: '11111111111111111111111111111111',
    error: () => {},
    networkInfo: { txQueryLimit },
    otherData: { newestTxid: { '': '' } },
    tools: { archiveConnections: [connection] },
    usedTokenIdSet: new Set([''])
  })
}

function makeCardanoEngine(
  fetchPostKoios: (path: string) => Promise<unknown>
): any {
  return makeEngine(CardanoEngine.prototype, {
    fetchPostKoios,
    otherData: {
      latestQueryTransactionsBlockHeight: 0,
      latestQueryTransactionsTxid: ''
    },
    walletInfo: { keys: { bech32Address: '' } }
  })
}

function makeLiberlandEngine(
  fetchLiberlandScan: (endpoint: string, operation: string) => Promise<unknown>
): any {
  return makeEngine(PolkadotEngine.prototype, {
    addTransaction: () => {},
    fetchLiberlandScan,
    getCurrencyCode: () => 'LLD',
    getDenomination: () => ({ name: 'LLD', multiplier: '1' }),
    networkInfo: { liberlandScanUrl: 'http://127.0.0.1:1' },
    otherData: { newestTxid: { '': 'old', '1': 'old' } },
    walletInfo: { keys: { publicKey: 'me' } }
  })
}

/** A page with one transfer, and more pages after it. */
function makeLiberlandPage(kind: 'transfers' | 'merits', n: number): any {
  const id = String(n)
  const events = { nodes: [{ id }] }
  const block = {
    number: '100',
    timestamp: '2023-01-01T00:00:00',
    extrinsics: { nodes: [{ hash: `0x${n}`, events }] }
  }
  return {
    data: {
      [kind]: {
        nodes: [
          { id, fromId: 'me', toId: 'you', value: '1', block, eventIndex: 0 }
        ],
        pageInfo: { hasNextPage: true, endCursor: id },
        totalCount: 1000
      }
    }
  }
}

describe('a transaction pass over a long history', function () {
  afterEach(function () {
    Object.assign(algosdk.Indexer.prototype, { lookupAccountTransactions })
  })

  for (const { name, answer, make, run } of longPasses) {
    it(`ends when the engine stops: ${name}`, async function () {
      let requests = 0
      const engine = make(async () => {
        ++requests
        if (requests === 3) ++engine.killCount
        // A pass that never ends hangs here, rather than spinning:
        if (requests > 5) await new Promise(() => {})
        return answer(requests)
      })
      // A pass that was stopped has no more progress to report:
      const report = (): void => {
        if (engine.killCount > 0) throw new Error('The pass went on')
      }
      engine.syncTracker = {
        setHistoryRatios: report,
        updateHistoryRatio: report
      }
      await run(engine)
      expect(requests).equals(3)
    })
  }

  for (const name of ['Liberland dollars', 'Liberland merits']) {
    it(`reads the rest after a stop partway: ${name}`, async function () {
      const pass = longPasses.find(pass => pass.name === name)
      if (pass == null) throw new Error('No such pass')
      let requests = 0
      const engine = pass.make(async () => {
        if (++requests === 3) ++engine.killCount
        if (requests > 5) throw new Error('The pass went on')
        return pass.answer(requests)
      })
      await pass.run(engine)
      expect(engine.otherData.newestTxid).deep.equals({ '': 'old', '1': 'old' })
    })

    it(`reads the rest after a request that fails: ${name}`, async function () {
      const pass = longPasses.find(pass => pass.name === name)
      if (pass == null) throw new Error('No such pass')
      let requests = 0
      const engine = pass.make(async () => {
        if (++requests === 3) throw new Error('down')
        return pass.answer(requests)
      })
      let error: unknown
      await pass.run(engine).catch((e: unknown) => {
        error = e
      })
      expect(String(error)).includes('down')
      expect(engine.otherData.newestTxid).deep.equals({ '': 'old', '1': 'old' })
    })

    it(`leaves what a resync cleared alone: ${name}`, async function () {
      const pass = longPasses.find(pass => pass.name === name)
      if (pass == null) throw new Error('No such pass')
      let requests = 0
      const engine = pass.make(async () => {
        if (++requests === 3) {
          ++engine.killCount
          engine.otherData = { newestTxid: {} }
        }
        return pass.answer(requests)
      })
      await pass.run(engine)
      expect(engine.otherData.newestTxid).deep.equals({})
    })
  }

  it('stores where to stop reading once it is done: Liberland', async function () {
    const engine = makeLiberlandEngine(async (_endpoint, operation) => {
      const kind = operation === 'Merits' ? 'merits' : 'transfers'
      const page = makeLiberlandPage(kind, kind === 'merits' ? 2 : 1)
      page.data[kind].pageInfo.hasNextPage = false
      return page
    })
    await engine.queryLiberlandTransactions()
    expect(engine.otherData.newestTxid).deep.equals({ '': '0x1', '1': '0x2' })
    expect(engine.walletLocalDataDirty).equals(true)
  })
})

describe('Tron passes, which run one at a time across wallets', function () {
  /** A wallet whose passes wait for `answer`, and what they did. */
  const makeWallet = (
    answer: Promise<unknown>
  ): { engine: any; events: string[] } => {
    const events: string[] = []
    const engine = makeEngine(TronEngine.prototype, {
      leaveQueue: () => {},
      queryTransactionsInnerLoop: async () => {
        events.push('start')
        await answer
        events.push('end')
      },
      tasks: new Map()
    })
    return { engine, events }
  }
  const tick = async (): Promise<void> => {
    await new Promise(resolve => setTimeout(resolve, 0))
  }

  it('settle at a stop while they wait for another wallet', async function () {
    const answer = makeDeferred<undefined>()
    const other = makeWallet(answer.promise)
    const { engine, events } = makeWallet(Promise.resolve())
    const running = other.engine.queryTransactions()
    const stale = engine.queryTransactions()
    await engine.killEngine()
    await stale
    expect(other.events).deep.equals(['start'])

    // The next pass still waits its turn, and is the only one that runs:
    const next = engine.queryTransactions()
    await tick()
    expect(events).deep.equals([])
    answer.resolve(undefined)
    await Promise.all([running, next])
    expect(events).deep.equals(['start', 'end'])
  })

  it('settle after a stop only once they end, when they run', async function () {
    const answer = makeDeferred<undefined>()
    const { engine, events } = makeWallet(answer.promise)
    const pass = engine.queryTransactions().then(() => events.push('settled'))
    await engine.killEngine()
    await tick()
    expect(events).deep.equals(['start'])
    answer.resolve(undefined)
    await pass
    expect(events).deep.equals(['start', 'end', 'settled'])
  })

  it('pass on the error of one that fails', async function () {
    const failure = Promise.reject(new Error('down'))
    const { engine } = makeWallet(failure)
    let error: unknown
    await engine.queryTransactions().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('down')
    // And the lock is free again:
    const { engine: other, events } = makeWallet(Promise.resolve())
    await other.queryTransactions()
    expect(events).deep.equals(['start', 'end'])
  })
})

describe('a balance pass that a resync leaves behind', function () {
  it('does not take a cleared EOS name for a wallet with no account', async function () {
    const balances: string[] = []
    let onRequest = (): void => {}
    const engine = makeEngine(EosEngine.prototype, {
      error: () => {},
      multicastServers: async (func: string) => {
        onRequest()
        return func === 'getCurrencyBalance' ? [] : undefined
      },
      otherData: { accountName: '' },
      updateBalance: (_tokenId: string | null, balance: string) => {
        balances.push(balance)
      },
      walletLocalData: { publicKey: 'EOS1' }
    })

    // The lookup of the name, and then the balance, outlive a resync:
    onRequest = () => ++engine.killCount
    await engine.checkAccountInnerLoop()
    engine.otherData.accountName = 'edge'
    await engine.checkAccountInnerLoop()
    expect(balances).deep.equals([])

    // A pass that nothing cuts short reports both:
    onRequest = () => {}
    await engine.checkAccountInnerLoop()
    engine.otherData.accountName = ''
    await engine.checkAccountInnerLoop()
    expect(balances).deep.equals(['0', '0'])
  })

  // What each pass asks for, in order:
  const ripplePasses: Array<[string, string[]]> = [
    ['checkAccountInnerLoop', ['account_info']],
    ['checkServerInfoInnerLoop', ['fee', 'server_info']],
    ['checkTransactionsInnerLoop', ['account_tx']]
  ]
  for (const [pass, commands] of ripplePasses) {
    it(`does not close the new XRP connection, in ${pass}`, async function () {
      let reconnects = 0
      let killAt: string | undefined
      const engine = makeEngine(XrpEngine.prototype, {
        error: () => {},
        networkInfo: { defaultFee: '10' },
        otherData: { recommendedFee: '10' },
        tools: {
          reconnectApi: async () => ++reconnects,
          rippleApi: {
            request: async ({ command }: { command: string }) => {
              if (command === killAt) ++engine.killCount
              throw new Error('disconnected')
            }
          }
        },
        walletLocalData: { publicKey: 'r1' }
      })
      for (const [i, command] of commands.entries()) {
        reconnects = 0
        killAt = command
        await engine[pass]()
        // Only the requests before the kill count:
        expect(reconnects).equals(i)
      }

      reconnects = 0
      killAt = undefined
      await engine[pass]()
      expect(reconnects).equals(commands.length)
    })
  }
})
