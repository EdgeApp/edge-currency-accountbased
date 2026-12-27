import type { ApiPromise } from '@polkadot/api'
import { assert } from 'chai'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeIo,
  EdgeSyncStatus,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { snooze } from '../../src/common/utils'
import { polkadot } from '../../src/polkadot/info/polkadotInfo'
import { PolkadotEngine } from '../../src/polkadot/PolkadotEngine'
import { PolkadotTools } from '../../src/polkadot/PolkadotTools'
import type {
  PolkadotNetworkInfo,
  SubscanTx
} from '../../src/polkadot/polkadotTypes'
import { fakeLog } from '../fake/fakeLog'

const RELAY_URL = 'https://relay.subscan.test/api'
const ASSET_HUB_URL = 'https://assethub.subscan.test/api'
const ADDRESS = '15oF4uVJwmo4TdGW7VfQxNLavjCXviqxT9S1MgbjMNHr6Sp5'

/** How Subscan answers once the shared API key is over its limit. */
const THROTTLED = {
  status: 429,
  body: {
    code: 20008,
    message: 'You have reached the rate limit, please try again later.'
  }
}

/** An account with no transfers. */
const EMPTY = {
  status: 200,
  body: { code: 0, message: 'Success', data: { count: 0, transfers: null } }
}

/** Answers the node queries `startEngine` makes, for an empty account. */
const fakeApi = {
  consts: {
    balances: { existentialDeposit: { toString: () => '10000000000' } }
  },
  query: {
    system: {
      account: async () => ({
        nonce: { toNumber: () => 0 },
        data: { free: { toString: () => '0' } }
      })
    }
  },
  rpc: {
    chain: {
      getBlock: async () => ({
        block: { header: { number: { toNumber: () => 1 } } }
      })
    }
  },
  disconnect: async () => {}
} as unknown as ApiPromise

interface SubscanReply {
  status: number
  body: unknown
}

/** The paging fields the engine sends with each transfers query. */
interface SubscanRequest {
  row: number
  page: number
  order?: string

  /** Set on Liberland queries, which use GraphQL instead. */
  operationName?: string
}

interface FakePolkadot {
  engine: PolkadotEngine
  tools: PolkadotTools

  /** Every Subscan URL the engine asked, in order. */
  requests: string[]

  /** Every txid the engine reported to the core, in order. */
  txids: string[]

  /** The ones the user would get a notification for. */
  newTxids: string[]

  /** Every checkpoint the engine asked the core to save, in order. */
  checkpoints: string[]

  /** Every sync status the engine reported, in order. */
  syncStatuses: EdgeSyncStatus[]

  /** Everything the engine logged, in order. */
  logs: string[]
}

/**
 * Builds a loaded `PolkadotEngine` over a fake `fetch` and a fake node API,
 * so the history pass runs through the real Subscan client.
 */
async function makeFakePolkadot(
  reply: (
    uri: string,
    request: SubscanRequest
  ) => SubscanReply | Promise<SubscanReply>,
  opts: {
    lightMode?: boolean
    liberlandScanUrl?: string

    /** True for a wallet that has never finished a sync. */
    isFirstSync?: boolean
    enabledTokenIds?: string[]
    subscanApiKey?: string
  } = {}
): Promise<FakePolkadot> {
  const {
    enabledTokenIds = [],
    isFirstSync = false,
    lightMode,
    liberlandScanUrl,
    subscanApiKey = 'test-key'
  } = opts
  const logs: string[] = []
  const record = (message: string): void => {
    logs.push(message)
  }
  const log = Object.assign(record, { ...fakeLog, warn: record, error: record })
  const requests: string[] = []
  const txids: string[] = []
  const newTxids: string[] = []
  const checkpoints: string[] = []
  const syncStatuses: EdgeSyncStatus[] = []

  const fetch = async (
    uri: string,
    opts: { body: string }
  ): Promise<unknown> => {
    requests.push(uri)
    const { status, body } = await reply(uri, JSON.parse(opts.body))
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => body,
      text: async () => JSON.stringify(body)
    }
  }

  const io: EdgeIo = { ...makeFakeIo(), fetch: fetch as EdgeIo['fetch'] }

  const { currencyInfo } = polkadot({
    infoPayload: {},
    initOptions: {},
    io,
    log: fakeLog,
    nativeIo: {},
    pluginDisklet: io.disklet
  })

  const networkInfo: PolkadotNetworkInfo = {
    rpcNodes: ['wss://rpc.test'],
    ss58Format: 0,
    subscanBaseUrls: [RELAY_URL, ASSET_HUB_URL],
    subscanQueryLimit: 25,
    partialFeeOffsetMultiplier: '1',
    lengthFeePerByte: '1000000',
    liberlandScanUrl
  }

  const env = {
    builtinTokens: Object.fromEntries(
      enabledTokenIds.map(tokenId => [
        tokenId,
        {
          currencyCode: tokenId,
          displayName: tokenId,
          denominations: [{ name: tokenId, multiplier: '1' }],
          networkLocation: { contractAddress: tokenId }
        }
      ])
    ),
    currencyInfo,
    initOptions: { subscanApiKey },
    io,
    log,
    networkInfo
  } as unknown as PluginEnvironment<PolkadotNetworkInfo>

  const callbacks: EdgeCurrencyEngineCallbacks = {
    onAddressChanged() {},
    onAddressesChecked() {},
    onBalanceChanged() {},
    onBlockHeightChanged() {},
    onNewTokens() {},
    onSeenTxCheckpoint(checkpoint) {
      checkpoints.push(checkpoint)
    },
    onStakingStatusChanged() {},
    onSubscribeAddresses() {},
    onSyncStatusChanged(status) {
      syncStatuses.push(status)
    },
    onTokenBalanceChanged() {},
    onTransactions(events) {
      for (const { isNew, transaction } of events) {
        txids.push(transaction.txid)
        if (isNew) newTxids.push(transaction.txid)
      }
    },
    onTransactionsChanged() {},
    onTxidsChanged() {},
    onUnactivatedTokenIdsChanged() {},
    onWcNewContractCall() {}
  }

  const engineOptions: EdgeCurrencyEngineOptions = {
    callbacks,
    customTokens: {},
    enabledTokenIds,
    lightMode,
    log,
    seenTxCheckpoint: isFirstSync ? undefined : '0',
    userSettings: {},
    walletLocalDisklet: io.disklet,
    walletLocalEncryptedDisklet: io.disklet,
    walletSettings: {}
  }

  const tools = new PolkadotTools(env)
  tools.connectApi = async () => fakeApi

  const engine = new PolkadotEngine(
    env,
    tools,
    { id: 'wallet-1', type: 'wallet:polkadot', keys: { publicKey: ADDRESS } },
    engineOptions
  )
  await engine.loadEngine()
  return {
    engine,
    tools,
    requests,
    txids,
    newTxids,
    checkpoints,
    syncStatuses,
    logs
  }
}

const transfersUrl = (baseUrl: string): string => `${baseUrl}/v2/scan/transfers`

/** A transfer into the test wallet, at block `n`. */
const makeTransfer = (n: number): SubscanTx => ({
  from: '1zugcag7cJVBtVRnFxv5Qftn7xKAnR6YJ9x4x3XLgGgmNnS',
  to: ADDRESS,
  success: true,
  hash: `0x${n}`,
  block_num: n,
  block_timestamp: 1700000000 + n,
  module: 'balances',
  amount: '1',
  fee: '0'
})

/**
 * Answers transfer queries the way Subscan does, paging the given
 * Asset Hub transfers (oldest first) and leaving the relay chain empty.
 */
const subscanAccount =
  (transfers: SubscanTx[]) =>
  (uri: string, request: SubscanRequest): SubscanReply => {
    if (uri !== transfersUrl(ASSET_HUB_URL)) return EMPTY
    const ordered =
      request.order === 'asc' ? transfers : [...transfers].reverse()
    const start = request.page * request.row
    return {
      status: 200,
      body: {
        code: 0,
        message: 'Success',
        data: {
          count: transfers.length,
          transfers: ordered.slice(start, start + request.row)
        }
      }
    }
  }

/** True if the engine keeps running a query. */
const hasLoop = (engine: PolkadotEngine, name: string): boolean =>
  // `tasks` is private, and nothing public tells which queries run:
  (engine as any).tasks.has(name)

/** Waits up to a second for something the engine does in the background. */
async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100; ++i) {
    if (check()) return
    await snooze(10)
  }
  throw new Error('Timed out waiting for the engine')
}

/** What a pass logs if one chain's history fails. */
const historyFailure = (baseUrl: string, cause: string): string =>
  `History from ${baseUrl} failed: Error: ${cause} (4 tries)`

/** What a pass logs once Subscan has throttled one of its queries. */
const throttledError = (baseUrl: string): string =>
  historyFailure(
    baseUrl,
    `Subscan ${transfersUrl(baseUrl)} failed with 429: ${JSON.stringify(
      THROTTLED.body
    )}`
  )

describe('PolkadotEngine history sync', function () {
  // Each retry waits a second, as the throttle reply's Retry-After asks:
  this.timeout(10000)

  it('finishes when Subscan answers', async function () {
    const { engine, requests, syncStatuses } = await makeFakePolkadot(
      () => EMPTY
    )

    await engine.queryTransactions()

    assert.deepEqual(requests, [
      transfersUrl(RELAY_URL),
      transfersUrl(ASSET_HUB_URL)
    ])
    // History is done, the balance is not:
    assert.deepEqual(syncStatuses[syncStatuses.length - 1], { totalRatio: 0.5 })
  })

  it('rides out a brief throttle', async function () {
    let throttled = true
    const { engine, requests, syncStatuses } = await makeFakePolkadot(() => {
      if (!throttled) return EMPTY
      throttled = false
      return THROTTLED
    })

    await engine.queryTransactions()

    assert.deepEqual(requests, [
      transfersUrl(RELAY_URL),
      transfersUrl(RELAY_URL),
      transfersUrl(ASSET_HUB_URL)
    ])
    assert.deepEqual(syncStatuses[syncStatuses.length - 1], { totalRatio: 0.5 })
  })

  it('gives up on a lasting throttle and lets the next poll ask again', async function () {
    let throttled = true
    const { engine, logs, requests, syncStatuses } = await makeFakePolkadot(
      () => (throttled ? THROTTLED : EMPTY)
    )

    await engine.queryTransactions()
    // Each chain says what went wrong with it:
    assert.include(logs, throttledError(RELAY_URL))
    assert.include(logs, throttledError(ASSET_HUB_URL))
    // The first try plus three retries, on each chain:
    assert.deepEqual(requests, [
      ...Array(4).fill(transfersUrl(RELAY_URL)),
      ...Array(4).fill(transfersUrl(ASSET_HUB_URL))
    ])
    // History never claimed to be complete:
    assert.notDeepInclude(syncStatuses, { totalRatio: 0.5 })

    // The next poll is not stuck behind the failed one:
    throttled = false
    requests.length = 0
    await engine.queryTransactions()
    assert.deepEqual(requests, [
      transfersUrl(RELAY_URL),
      transfersUrl(ASSET_HUB_URL)
    ])
    assert.deepEqual(syncStatuses[syncStatuses.length - 1], { totalRatio: 0.5 })
  })

  it("does not wait on another wallet's history pass", async function () {
    let answerStuck: (reply: SubscanReply) => void = () => {}
    const stuckReply = new Promise<SubscanReply>(resolve => {
      answerStuck = resolve
    })
    const stuck = await makeFakePolkadot(async () => await stuckReply)
    const fresh = await makeFakePolkadot(() => EMPTY)

    // A sweep's temporary wallet syncs while the user's wallets are mid-pass:
    const stuckPass = stuck.engine.queryTransactions()
    await fresh.engine.queryTransactions()
    assert.deepEqual(fresh.syncStatuses[fresh.syncStatuses.length - 1], {
      totalRatio: 0.5
    })

    answerStuck(EMPTY)
    await stuckPass
  })
})

describe('PolkadotEngine history paging', function () {
  // A lasting throttle costs three one-second retries:
  this.timeout(10000)

  it('reads every transfer, one Subscan-sized page at a time', async function () {
    const transfers = Array.from({ length: 60 }, (_, i) => makeTransfer(i + 1))
    const pages: SubscanRequest[] = []
    const account = subscanAccount(transfers)
    const { engine, txids } = await makeFakePolkadot((uri, request) => {
      if (uri === transfersUrl(ASSET_HUB_URL)) pages.push(request)
      return account(uri, request)
    })

    await engine.queryTransactions()

    assert.deepEqual(
      pages.map(({ row, page, order }) => ({ row, page, order })),
      [0, 1, 2].map(page => ({ row: 25, page, order: 'asc' }))
    )
    assert.deepEqual(
      txids,
      transfers.map(tx => tx.hash)
    )
  })

  it('picks up a transfer made since the last pass', async function () {
    const transfers = Array.from({ length: 60 }, (_, i) => makeTransfer(i + 1))
    const pages: number[] = []
    const account = subscanAccount(transfers)
    const { engine, txids } = await makeFakePolkadot((uri, request) => {
      if (uri === transfersUrl(ASSET_HUB_URL)) pages.push(request.page)
      return account(uri, request)
    })
    await engine.queryTransactions()

    transfers.push(makeTransfer(61))
    pages.length = 0
    txids.length = 0
    await engine.queryTransactions()

    // Only the last page, which now holds the new transfer:
    assert.deepEqual(pages, [2])
    assert.include(txids, '0x61')
  })

  it('keeps the newest transfers when there are more than the engine holds', async function () {
    // The engine holds 2500:
    const transfers = Array.from({ length: 2610 }, (_, i) =>
      makeTransfer(i + 1)
    )
    const kept = async (): Promise<string[]> => {
      const list = await engine.getTransactions({ tokenId: null })
      return list.map(tx => tx.txid)
    }
    const pages: number[] = []
    const account = subscanAccount(transfers)
    const { engine } = await makeFakePolkadot((uri, request) => {
      if (uri === transfersUrl(ASSET_HUB_URL)) pages.push(request.page)
      return account(uri, request)
    })

    await engine.queryTransactions()
    const newest = transfers.slice(110).map(tx => tx.hash)
    assert.deepEqual(await kept(), newest.reverse())

    // Later transfers still get in:
    transfers.push(makeTransfer(2611))
    pages.length = 0
    await engine.queryTransactions()
    assert.deepEqual(pages, [104])
    assert.deepEqual(await kept(), ['0x2611', ...newest.slice(0, -1)])

    // Reading them all again changes nothing:
    engine.otherData.subscanUrlMap = {}
    await engine.queryTransactions()
    assert.deepEqual(await kept(), ['0x2611', ...newest.slice(0, -1)])
  })

  it('keeps old DOT transfers among many asset transfers', async function () {
    const transfers = Array.from({ length: 2610 }, (_, i) => ({
      ...makeTransfer(i + 1),
      module: i < 10 ? 'balances' : 'assets'
    }))
    const { engine, txids } = await makeFakePolkadot(subscanAccount(transfers))
    await engine.queryTransactions()
    assert.deepEqual(
      txids,
      transfers.slice(0, 10).map(tx => tx.hash)
    )
  })

  it('finds new transfers after Subscan drops some old ones', async function () {
    const transfers = Array.from({ length: 150 }, (_, i) => makeTransfer(i + 1))
    const { engine, logs, txids } = await makeFakePolkadot(
      subscanAccount(transfers)
    )
    await engine.queryTransactions()

    transfers.splice(100)
    await engine.queryTransactions()
    assert.include(logs, `${ASSET_HUB_URL} went from 150 transfers to 100`)

    transfers.push(makeTransfer(151))
    await engine.queryTransactions()
    assert.include(txids, '0x151')
  })

  it('resumes after the last page a failed pass finished', async function () {
    const transfers = Array.from({ length: 60 }, (_, i) => makeTransfer(i + 1))
    const pages: number[] = []
    const account = subscanAccount(transfers)
    let throttled = true
    const { engine, logs, txids } = await makeFakePolkadot((uri, request) => {
      if (uri === transfersUrl(ASSET_HUB_URL)) pages.push(request.page)
      if (throttled && request.page === 1) return THROTTLED
      return account(uri, request)
    })

    await engine.queryTransactions()
    assert.include(logs, throttledError(ASSET_HUB_URL))

    throttled = false
    pages.length = 0
    await engine.queryTransactions()

    assert.deepEqual(pages, [1, 2])
    assert.deepEqual(
      txids,
      transfers.map(tx => tx.hash)
    )
  })
})

describe('PolkadotEngine partial history', function () {
  this.timeout(10000)

  const history = Array.from({ length: 60 }, (_, i) => makeTransfer(i + 1))

  it('does not call old transfers new after an interrupted first sync', async function () {
    const account = subscanAccount(history)
    let throttled = true
    const { engine, txids, newTxids, checkpoints } = await makeFakePolkadot(
      (uri, request) =>
        throttled && request.page === 1 ? THROTTLED : account(uri, request),
      { isFirstSync: true }
    )
    await engine.queryTransactions()
    engine.updateBlockHeight(1000)
    assert.equal(txids.length, 25)
    assert.deepEqual(checkpoints, [])

    throttled = false
    await engine.queryTransactions()
    assert.equal(txids.length, 60)
    assert.deepEqual(newTxids, [])
    assert.deepEqual(checkpoints, ['60'])

    // From here on, a transfer is news:
    history.push(makeTransfer(61))
    await engine.queryTransactions()
    history.pop()
    assert.deepEqual(newTxids, ['0x61'])
  })

  it('reads the current chain while a legacy chain fails, then finishes both', async function () {
    const account = subscanAccount(history)
    let throttled = true
    const fake = await makeFakePolkadot((uri, request) =>
      throttled && uri === transfersUrl(RELAY_URL)
        ? THROTTLED
        : account(uri, request)
    )
    const { engine, logs, requests, syncStatuses, txids } = fake
    await engine.queryTransactions()
    await engine.queryTransactions()
    assert.equal(txids.length, 60)
    assert.notDeepInclude(syncStatuses, { totalRatio: 0.5 })

    // The legacy chain still gets its turn, and then never again:
    throttled = false
    requests.length = 0
    await engine.queryTransactions()
    await engine.queryTransactions()
    assert.deepEqual(requests, [
      transfersUrl(RELAY_URL),
      transfersUrl(ASSET_HUB_URL),
      transfersUrl(ASSET_HUB_URL)
    ])
    // Two failed passes in a row, but one line for each change:
    assert.deepEqual(
      logs.filter(line => line.startsWith('History from')),
      [
        throttledError(RELAY_URL),
        `History from ${RELAY_URL} works again after 2 failures`
      ]
    )
    assert.deepInclude(syncStatuses, { totalRatio: 0.5 })
  })

  it('logs one cause once, whatever time the reply carries', async function () {
    let time = 1766800000
    const { engine, logs } = await makeFakePolkadot(uri =>
      uri === transfersUrl(RELAY_URL)
        ? { status: 200, body: { code: 10004, message: `Down at ${++time}` } }
        : EMPTY
    )
    await engine.queryTransactions()
    await engine.queryTransactions()
    assert.equal(logs.filter(line => line.startsWith('History from')).length, 1)
  })

  it('fails on an empty page when transfers are missing', async function () {
    const { engine, logs, syncStatuses } = await makeFakePolkadot(uri =>
      uri === transfersUrl(RELAY_URL)
        ? EMPTY
        : {
            status: 200,
            body: { code: 0, message: 'Success', data: { count: 5 } }
          }
    )
    await engine.queryTransactions()
    assert.include(
      logs,
      historyFailure(
        ASSET_HUB_URL,
        `Subscan ${ASSET_HUB_URL} sent no transfers for page 0, but has 5 and we have read 0`
      )
    )
    assert.notDeepInclude(syncStatuses, { totalRatio: 0.5 })
  })

  it('reports an error code that comes with HTTP 200', async function () {
    const { engine, logs } = await makeFakePolkadot(() => ({
      status: 200,
      body: { code: 10004, message: 'Record Not Found' }
    }))
    await engine.queryTransactions()
    assert.include(
      logs,
      historyFailure(
        RELAY_URL,
        `Subscan ${transfersUrl(
          RELAY_URL
        )} failed with code 10004: Record Not Found`
      )
    )
  })

  it('reads past a transfer in an unknown format', async function () {
    const rows: unknown[] = [makeTransfer(1), { hash: '0x2' }, makeTransfer(3)]
    const { engine, txids } = await makeFakePolkadot(
      subscanAccount(rows as SubscanTx[])
    )
    await engine.queryTransactions()
    assert.deepEqual(txids, ['0x1', '0x3'])
  })
})

describe('PolkadotEngine without a Subscan key', function () {
  it('says why there is no history', async function () {
    const { engine, logs, requests } = await makeFakePolkadot(() => EMPTY, {
      subscanApiKey: ''
    })
    await engine.startEngine()
    assert.include(
      logs,
      'No Subscan API key, so there is no transaction history'
    )
    assert.equal(requests.length, 0)
    await engine.killEngine()
  })
})

describe('PolkadotEngine light mode', function () {
  const fullSync = async (syncStatuses: EdgeSyncStatus[]): Promise<void> =>
    await waitFor(() => syncStatuses.some(status => status.totalRatio === 1))

  it('fully syncs without asking Subscan, as a sweep needs', async function () {
    const { engine, requests, syncStatuses } = await makeFakePolkadot(
      () => THROTTLED,
      { lightMode: true }
    )

    await engine.startEngine()
    await fullSync(syncStatuses)
    assert.deepEqual(requests, [])
    await engine.killEngine()
  })

  it('still syncs history outside light mode', async function () {
    const { engine, requests, syncStatuses } = await makeFakePolkadot(
      () => EMPTY
    )

    await engine.startEngine()
    await fullSync(syncStatuses)
    assert.deepEqual(requests, [
      transfersUrl(RELAY_URL),
      transfersUrl(ASSET_HUB_URL)
    ])
    await engine.killEngine()
  })
})

describe('PolkadotEngine without a node', function () {
  const unreachable = async (): Promise<ApiPromise> =>
    await new Promise<ApiPromise>(() => {})

  it('loads history while the node is unreachable', async function () {
    const { engine, tools, txids } = await makeFakePolkadot(
      subscanAccount([makeTransfer(1)])
    )
    tools.connectApi = unreachable

    await engine.startEngine()
    await waitFor(() => txids.length === 1)
    await engine.killEngine()
  })

  it('reloads history on resync while the node is unreachable', async function () {
    const { engine, tools, txids } = await makeFakePolkadot(
      subscanAccount([makeTransfer(1)])
    )
    tools.connectApi = unreachable

    await engine.startEngine()
    await waitFor(() => txids.length === 1)
    await engine.resyncBlockchain()
    await waitFor(() => txids.length === 2)
    await engine.killEngine()
  })

  it('stays stopped if killed while a resync clears its data', async function () {
    const { engine, requests } = await makeFakePolkadot(() => EMPTY)
    await engine.startEngine()
    await waitFor(() => requests.length === 2)

    const resync = engine.resyncBlockchain()
    await engine.killEngine()
    await resync
    assert.equal(engine.engineOn, false)
    assert.equal(requests.length, 2)
  })

  it('allows a spend only once this wallet has its nonce', async function () {
    const { engine, tools } = await makeFakePolkadot(() => EMPTY)
    let answer = (): void => {}
    tools.connectApi = async () =>
      ({
        ...fakeApi,
        query: {
          system: {
            account: async (address: string) => {
              await new Promise<void>(resolve => {
                answer = resolve
              })
              return await fakeApi.query.system.account(address)
            }
          }
        }
      } as unknown as ApiPromise)

    await engine.connectNode()
    const loading = engine.queryBalance()
    assert.throws(() => engine.api, 'Polkadot node is not connected')
    answer()
    await loading
    assert.isDefined(engine.api)
    await engine.killEngine()
    assert.throws(() => engine.api, 'Polkadot node is not connected')
  })

  it('ignores node replies that arrive after a kill', async function () {
    const { engine } = await makeFakePolkadot(() => EMPTY)
    await engine.connectNode()
    const queries = [engine.queryBalance(), engine.queryBlockheight()]
    await engine.killEngine()
    engine.nonce = 7
    await Promise.all(queries)
    assert.equal(engine.nonce, 7)
    assert.equal(engine.getBlockHeight(), 0)
  })

  it('logs a node outage once when it starts and once when it ends', async function () {
    const { engine, logs, tools } = await makeFakePolkadot(() => EMPTY)
    let isDown = false
    tools.connectApi = async () =>
      ({
        ...fakeApi,
        rpc: {
          chain: {
            getBlock: async () => {
              if (isDown) throw new Error('disconnected')
              return await fakeApi.rpc.chain.getBlock()
            }
          }
        }
      } as unknown as ApiPromise)
    await engine.connectNode()

    isDown = true
    await engine.queryBlockheight()
    await engine.queryBlockheight()
    isDown = false
    await engine.queryBlockheight()
    await engine.queryBlockheight()
    assert.deepEqual(
      logs.filter(line => line.includes('queryBlockheight')),
      [
        'queryBlockheight failed: Error: disconnected',
        'queryBlockheight works again after 2 failures'
      ]
    )
    await engine.killEngine()
  })

  it('connects once a node answers', async function () {
    const { engine, tools } = await makeFakePolkadot(() => EMPTY)
    let isDown = true
    let attempts = 0
    tools.connectApi = async () => {
      ++attempts
      return isDown ? undefined : fakeApi
    }
    await engine.startEngine()
    await waitFor(() => attempts === 1)
    assert.throws(() => engine.api, 'Polkadot node is not connected')

    // The loop asks again on its own, after a delay too long for a test:
    assert.isTrue(hasLoop(engine, 'connectNode'))
    isDown = false
    await engine.connectNode()
    await waitFor(() => engine.getBlockHeight() === 1)
    assert.isDefined(engine.api)
    assert.isFalse(hasLoop(engine, 'connectNode'))
    assert.isTrue(hasLoop(engine, 'queryBalance'))
    assert.isTrue(hasLoop(engine, 'queryBlockheight'))
    await engine.killEngine()
  })

  it('follows the chain and allows a spend while a token query fails', async function () {
    const { engine, logs, tools } = await makeFakePolkadot(() => EMPTY, {
      enabledTokenIds: ['1']
    })
    tools.connectApi = async () =>
      ({
        ...fakeApi,
        query: {
          ...fakeApi.query,
          assets: {
            account: async () => {
              throw new Error('no such pallet')
            }
          }
        }
      } as unknown as ApiPromise)
    await engine.startEngine()
    await waitFor(() => engine.getBlockHeight() === 1)
    await waitFor(() =>
      logs.includes('queryBalance failed: Error: no such pallet')
    )
    assert.isDefined(engine.api)
    await engine.killEngine()
  })

  it('does not start node queries after a kill', async function () {
    const { engine, tools } = await makeFakePolkadot(() => EMPTY)
    let connect: (api: ApiPromise) => void = () => {}
    tools.connectApi = async () =>
      await new Promise<ApiPromise>(resolve => {
        connect = resolve
      })

    await engine.startEngine()
    await engine.killEngine()
    connect(fakeApi)
    await snooze(10)
    assert.equal(engine.minimumAddressBalance, '0')
  })
})

describe('PolkadotEngine stale history pass', function () {
  this.timeout(10000)

  /** Holds back the first reply, and answers the rest right away. */
  function holdFirst(
    reply: (uri: string, request: SubscanRequest) => SubscanReply
  ): {
    reply: (uri: string, request: SubscanRequest) => Promise<SubscanReply>
    release: () => void
  } {
    let release = (): void => {}
    const held = new Promise<void>(resolve => {
      release = resolve
    })
    let isFirst = true
    return {
      release: () => release(),
      async reply(uri, request) {
        const out = reply(uri, request)
        if (isFirst) {
          isFirst = false
          await held
        }
        return out
      }
    }
  }

  it('resyncs past a request that never answers', async function () {
    const held = holdFirst(subscanAccount([makeTransfer(1)]))
    const { engine, txids } = await makeFakePolkadot(held.reply)

    await engine.startEngine()
    await engine.resyncBlockchain()
    await waitFor(() => txids.length > 0)
    assert.deepEqual(txids, ['0x1'])
    await engine.killEngine()
  })

  it('ignores a reply that arrives after the engine stopped', async function () {
    const held = holdFirst(subscanAccount([makeTransfer(1)]))
    const { engine, requests, syncStatuses } = await makeFakePolkadot(
      held.reply
    )

    const pass = engine.queryTransactions()
    await engine.killEngine()
    const statusCount = syncStatuses.length
    held.release()
    await pass

    assert.deepEqual(requests, [transfersUrl(RELAY_URL)])
    assert.equal(syncStatuses.length, statusCount)
  })

  it('stops retrying once the engine stops', async function () {
    const { engine, requests } = await makeFakePolkadot(() => THROTTLED)

    const pass = engine.queryTransactions()
    await snooze(50)
    await engine.killEngine()
    await pass
    assert.equal(requests.length, 1)
  })
})

describe('PolkadotEngine stale Liberland pass', function () {
  const noRows = {
    nodes: [],
    pageInfo: { hasNextPage: false },
    totalCount: 0
  }

  it('logs a Liberland outage once, and its end', async function () {
    let reply: SubscanReply = { status: 502, body: 'Bad gateway' }
    const { engine, logs } = await makeFakePolkadot(() => reply, {
      liberlandScanUrl: 'https://liberland.test'
    })
    await engine.queryLiberlandTransactions()
    await engine.queryLiberlandTransactions()

    reply = { status: 200, body: { errors: [{ message: 'Busy' }] } }
    await engine.queryLiberlandTransactions()

    reply = {
      status: 200,
      body: { data: { transfers: noRows, merits: noRows } }
    }
    await engine.queryLiberlandTransactions()
    await engine.queryLiberlandTransactions()

    const label = 'Liberland Transfers at https://liberland.test'
    const historyLogs = logs.filter(line =>
      line.startsWith('Liberland history')
    )
    assert.deepEqual(historyLogs, [
      `Liberland history failed: Error: ${label} failed with 502: "Bad gateway"`,
      `Liberland history failed: Error: ${label} failed: [{"message":"Busy"}]`,
      'Liberland history works again after 3 failures'
    ])
  })

  it('saves a first checkpoint once Liberland history is read', async function () {
    const { engine, checkpoints } = await makeFakePolkadot(
      () => ({
        status: 200,
        body: { data: { transfers: noRows, merits: noRows } }
      }),
      { isFirstSync: true, liberlandScanUrl: 'https://liberland.test' }
    )
    engine.networkInfo.subscanBaseUrls = []
    await engine.startEngine()
    await waitFor(() => checkpoints.length > 0)
    assert.deepEqual(checkpoints, ['0'])
    await engine.killEngine()
  })

  for (const heldQuery of ['Transfers', 'Merits']) {
    it(`stops at the ${heldQuery} query once the engine stops`, async function () {
      const queries: Array<string | undefined> = []
      let release = (): void => {}
      const held = new Promise<void>(resolve => {
        release = resolve
      })
      const { engine, syncStatuses } = await makeFakePolkadot(
        async (_uri, { operationName }) => {
          queries.push(operationName)
          if (operationName === heldQuery) await held
          return {
            status: 200,
            body: { data: { transfers: noRows, merits: noRows } }
          }
        },
        { liberlandScanUrl: 'https://liberland.test' }
      )

      const pass = engine.queryLiberlandTransactions()
      while (!queries.includes(heldQuery)) await snooze(1)
      await engine.killEngine()
      const statusCount = syncStatuses.length
      release()
      await pass

      assert.equal(queries[queries.length - 1], heldQuery)
      assert.equal(syncStatuses.length, statusCount)
    })
  }
})

describe('PolkadotEngine saved transfer counts', function () {
  const history = Array.from({ length: 150 }, (_, i) => makeTransfer(i + 1))

  it('rereads a history an older version may have skipped', async function () {
    const { engine, txids } = await makeFakePolkadot(subscanAccount(history))
    engine.setOtherData({
      subscanUrlMap: {
        [RELAY_URL]: { txCount: 0 },
        [ASSET_HUB_URL]: { txCount: 150 }
      }
    })

    await engine.queryTransactions()
    assert.equal(txids.length, 150)

    // Only once:
    await engine.queryTransactions()
    assert.equal(txids.length, 150)
    assert.equal(engine.otherData.countsOldestFirst, true)
  })

  it('keeps a count that fit in one page', async function () {
    const { engine, txids } = await makeFakePolkadot(
      subscanAccount(history.slice(0, 99))
    )
    engine.setOtherData({
      subscanUrlMap: {
        [RELAY_URL]: { txCount: 0 },
        [ASSET_HUB_URL]: { txCount: 99 }
      }
    })

    await engine.queryTransactions()
    assert.equal(txids.length, 0)
  })
})
