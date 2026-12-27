import { assert } from 'chai'
import { Disklet } from 'disklet'
import {
  EdgeCurrencyEngineOptions,
  EdgeTokenId,
  EdgeTokenMap,
  EdgeTransaction,
  EdgeTransactionEvent,
  makeFakeIo
} from 'edge-core-js'
import { ethers } from 'ethers'
import { createServer, IncomingMessage, Server, ServerResponse } from 'http'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'
import { AddressInfo } from 'net'
import fetch from 'node-fetch'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import {
  TRANSACTION_STORE_FILE,
  TXID_LIST_FILE,
  TXID_MAP_FILE
} from '../../src/common/types'
import { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import type { EthereumTools } from '../../src/ethereum/EthereumTools'
import { EthereumNetworkInfo } from '../../src/ethereum/ethereumTypes'
import { currencyInfo } from '../../src/ethereum/info/robinhoodInfo'
import { AlchemyAdapter } from '../../src/ethereum/networkAdapters/AlchemyAdapter'
import { AmberdataAdapter } from '../../src/ethereum/networkAdapters/AmberdataAdapter'
import { BlockbookAdapter } from '../../src/ethereum/networkAdapters/BlockbookAdapter'
import { BlockchairAdapter } from '../../src/ethereum/networkAdapters/BlockchairAdapter'
import { EvmScanAdapter } from '../../src/ethereum/networkAdapters/EvmScanAdapter'
import {
  NetworkAdapterConfig,
  RateLimitError
} from '../../src/ethereum/networkAdapters/networkAdapterTypes'
import { RpcAdapter } from '../../src/ethereum/networkAdapters/RpcAdapter'
import { expectRejection } from '../expectRejection'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { makeRecordingLog } from '../fake/fakeLog'
import {
  BackoffTimer,
  holdBackoffTimers,
  waitUntil
} from '../holdBackoffTimers'

const CHAIN_ID = 4663
const WALLET = new ethers.Wallet(`0x${'01'.repeat(32)}`).address
const BALANCE_CHECKER = `0x${'c'.repeat(40)}`

interface RpcRequest {
  id: number
  method: string
  params: any[]
}

/** What the server says about one transaction. */
interface Lookup {
  receipt: object | null
  tx: object | null
}

/**
 * What the server saw: a method, a token's or the checker's address,
 * `blockbook`, or `batch` for the pending-send lookup.
 */
type Ask = string

interface TestEngine {
  engine: EthereumEngine
  balances: Array<[EdgeTokenId, string]>
  blockHeights: number[]
  syncRatios: number[]
  transactions: EdgeTransactionEvent[]
  warnings: string[]
}

/** Tokens numbered from 1, keyed the way the EVM tools key them. */
function makeTokens(count: number): EdgeTokenMap {
  const tokens: EdgeTokenMap = {}
  for (let i = 1; i <= count; ++i) {
    const tokenId = i.toString(16).padStart(40, '0')
    tokens[tokenId] = {
      currencyCode: `T${i}`,
      displayName: `Token ${i}`,
      denominations: [{ name: `T${i}`, multiplier: '1' }],
      networkLocation: { contractAddress: `0x${tokenId}` }
    }
  }
  return tokens
}

const ONE_TOKEN = makeTokens(1)
const [TOKEN_ID] = Object.keys(ONE_TOKEN)

async function settle(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 50))
}

describe('EthereumEngine refresh', function () {
  this.timeout(10000)

  let server: Server
  let serverUrl: string
  let timers: BackoffTimer

  // The chain the server reports, and how it misbehaves:
  let asks: Ask[]
  let historyAsks: string[]
  let nonce: string
  let nativeBalance: string
  let tokenBalance: string
  /** What the pending-send lookup is told, by txid. */
  let lookups: Map<string, Lookup>
  let lookupNonce: string
  let broadcasts: string[]
  let failing: Set<Ask>
  /** The message of a failing reply */
  let failure: string
  /** Answers 429 while this is true. */
  let refuses: (ask: Ask) => boolean
  /** Holds the reply until the promise resolves. */
  let holds: (ask: Ask) => Promise<void> | undefined

  function getAsk(request: RpcRequest): Ask {
    return request.method === 'eth_call'
      ? request.params[0].to.toLowerCase()
      : request.method
  }

  function countAsks(ask: Ask): number {
    return asks.filter(entry => entry === ask).length
  }

  function getResult(ask: Ask): string {
    switch (ask) {
      case 'eth_chainId':
        return ethers.utils.hexValue(CHAIN_ID)
      case 'eth_getBalance':
        return nativeBalance
      case 'eth_getCode':
        return '0x'
      case 'eth_getTransactionCount':
        return nonce
      case BALANCE_CHECKER:
        // The checker is asked for the tokens first and the native asset last:
        return ethers.utils.defaultAbiCoder.encode(
          ['uint256[]'],
          [[tokenBalance, nativeBalance]]
        )
      default:
        return ethers.utils.hexZeroPad(tokenBalance, 32)
    }
  }

  function getLookupResult({ method, params }: RpcRequest): unknown {
    const lookup = lookups.get(params[0])
    switch (method) {
      case 'eth_getTransactionCount':
        return lookupNonce
      case 'eth_getTransactionReceipt':
        return lookup?.receipt ?? null
      case 'eth_getTransactionByHash':
        return lookup?.tx ?? null
    }
  }

  async function answer(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    // Only Blockbook and the explorer are asked with a GET:
    if (request.url?.startsWith('/blockbook/') === true) {
      asks.push('blockbook')
      // It lags behind the other servers:
      const reply = {
        balance: '100',
        nonce: '5',
        tokens: [],
        unconfirmedBalance: '0',
        unconfirmedTxs: 0
      }
      await holds('blockbook')
      response.end(JSON.stringify(reply))
      return
    }
    if (request.method === 'GET') {
      historyAsks.push(request.url ?? '')
      response.end(JSON.stringify({ status: '1', message: 'OK', result: [] }))
      return
    }

    let body = ''
    for await (const chunk of request) body += String(chunk)
    const parsed: RpcRequest | RpcRequest[] = JSON.parse(body)
    const ask = Array.isArray(parsed) ? 'batch' : getAsk(parsed)
    asks.push(ask)

    if (refuses(ask)) {
      response.writeHead(429)
      response.end('slow down')
      return
    }
    await holds(ask)
    response.writeHead(200, { 'Content-Type': 'application/json' })
    if (Array.isArray(parsed)) {
      response.end(
        JSON.stringify(
          parsed.map(request => ({
            id: request.id,
            jsonrpc: '2.0',
            result: getLookupResult(request)
          }))
        )
      )
      return
    }
    const { id, method, params } = parsed
    if (method === 'eth_sendRawTransaction') broadcasts.push(params[0])
    response.end(
      JSON.stringify(
        failing.has(ask)
          ? { id, jsonrpc: '2.0', error: { code: -32000, message: failure } }
          : { id, jsonrpc: '2.0', result: getResult(ask) }
      )
    )
  }

  before(async function () {
    server = createServer((request, response) => {
      answer(request, response).catch((error: unknown) => {
        response.destroy(error instanceof Error ? error : undefined)
      })
    })
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', resolve)
    })
    const { port } = server.address() as AddressInfo
    serverUrl = `http://127.0.0.1:${port}`
  })

  after(function () {
    server.close()
  })

  beforeEach(function () {
    asks = []
    historyAsks = []
    nonce = '0x5'
    nativeBalance = '0x64'
    tokenBalance = '0x7'
    lookups = new Map()
    lookupNonce = '0x5'
    broadcasts = []
    failing = new Set()
    failure = 'broken'
    refuses = () => false
    holds = () => undefined
    timers = holdBackoffTimers()
  })

  afterEach(function () {
    timers.restore()
  })

  /** Builds an engine that is on, but whose polling is not started. */
  async function makeEngine(
    opts: {
      /** The wallet's local files */
      disklet?: Disklet
      hasBalanceChecker?: boolean
      /** Adds a server that reports nonce 5 along with the balance */
      hasBlockbook?: boolean
      hasExplorer?: boolean
      /** Set for a wallet that has synced. Its history loads on demand. */
      seenTxCheckpoint?: string
      tokens?: EdgeTokenMap
    } = {}
  ): Promise<TestEngine> {
    const fakeIo = makeFakeIo()
    const {
      disklet = fakeIo.disklet,
      hasBalanceChecker = false,
      hasBlockbook = false,
      hasExplorer = false,
      seenTxCheckpoint,
      tokens = ONE_TOKEN
    } = opts
    const { log, warnings } = makeRecordingLog()
    const balances: TestEngine['balances'] = []
    const blockHeights: number[] = []
    const syncRatios: number[] = []
    const transactions: EdgeTransactionEvent[] = []

    const networkAdapterConfigs: NetworkAdapterConfig[] = [
      {
        type: 'rpc',
        servers: [serverUrl],
        ethBalCheckerContract: hasBalanceChecker ? BALANCE_CHECKER : undefined
      }
    ]
    if (hasBlockbook) {
      networkAdapterConfigs.push({
        type: 'blockbook',
        servers: [`${serverUrl}/blockbook`]
      })
    }
    if (hasExplorer) {
      networkAdapterConfigs.push({
        type: 'evmscan',
        servers: [`${serverUrl}/etherscan`]
      })
    }

    const engineOpts: EdgeCurrencyEngineOptions = {
      callbacks: {
        ...fakeEngineCallbacks,
        onBlockHeightChanged(height) {
          blockHeights.push(height)
        },
        onSyncStatusChanged({ totalRatio }) {
          syncRatios.push(totalRatio)
        },
        onTokenBalanceChanged(tokenId, balance) {
          balances.push([tokenId, balance])
        },
        onTransactions(events) {
          transactions.push(...events)
        }
      },
      customTokens: tokens,
      enabledTokenIds: Object.keys(tokens),
      log,
      seenTxCheckpoint,
      userSettings: {},
      walletLocalDisklet: disklet,
      walletLocalEncryptedDisklet: disklet,
      walletSettings: {}
    }
    const networkInfo: EthereumNetworkInfo = {
      addressQueryLookbackBlocks: 1250,
      networkAdapterConfigs,
      uriNetworks: ['robinhood'],
      ercTokenStandard: 'ERC20',
      chainParams: { chainId: CHAIN_ID, name: 'Robinhood Chain' },
      hdPathCoinType: 60,
      pluginMnemonicKeyName: 'robinhoodMnemonic',
      pluginRegularKeyName: 'robinhoodKey',
      evmGasStationUrl: null,
      networkFees: {
        default: {
          baseFee: undefined,
          baseFeeMultiplier: undefined,
          gasLimit: {
            regularTransaction: '21000',
            tokenTransaction: '300000',
            minGasLimit: '21000'
          },
          gasPrice: {
            lowFee: '1000',
            standardFeeLow: '1000',
            standardFeeHigh: '1000',
            standardFeeLowAmount: '100000000000000000',
            standardFeeHighAmount: '10000000000000000000',
            highFee: '1000',
            minGasPrice: '1000'
          },
          minPriorityFee: undefined
        }
      }
    }
    const env = {
      builtinTokens: {},
      currencyInfo,
      initOptions: {},
      io: { ...fakeIo, fetch },
      log,
      networkInfo
    } as unknown as PluginEnvironment<EthereumNetworkInfo>

    const engine = new EthereumEngine(
      env,
      {} as unknown as EthereumTools,
      {
        id: 'robinhood-wallet',
        type: 'wallet:robinhood',
        keys: { publicKey: WALLET }
      },
      {},
      engineOpts,
      currencyInfo
    )
    await engine.loadEngine()
    engine.engineOn = true
    // Loading reports the stored balances:
    balances.length = 0
    return {
      engine,
      balances,
      blockHeights,
      syncRatios,
      transactions,
      warnings
    }
  }

  /** Ends each backoff wait a bounded retry makes, until the promise settles. */
  async function releaseBackoffs(promise: Promise<unknown>): Promise<void> {
    let done = false
    const finish = (): void => {
      done = true
    }
    promise.then(finish, finish)
    await waitUntil(() => {
      timers.fire(1000)
      timers.fire(2000)
      timers.fire(4000)
      return done
    })
  }

  it('emits changed balances and stores the new nonce', async function () {
    const { engine, balances, warnings } = await makeEngine()

    await engine.refresh()

    assert.deepEqual(balances, [
      [null, '100'],
      [TOKEN_ID, '7']
    ])
    assert.equal(engine.otherData.nextNonce, '5')
    assert.sameMembers(asks, [
      'eth_getBalance',
      `0x${TOKEN_ID}`,
      'eth_getTransactionCount'
    ])
    assert.notInclude(warnings.join('\n'), 'refresh')
  })

  it('uses only the batch when the balance checker answers', async function () {
    const { engine, balances } = await makeEngine({ hasBalanceChecker: true })

    await engine.refresh()

    assert.sameDeepMembers(balances, [
      [null, '100'],
      [TOKEN_ID, '7']
    ])
    assert.equal(countAsks(BALANCE_CHECKER), 1)
    assert.equal(countAsks('eth_getBalance'), 0)
    assert.equal(countAsks(`0x${TOKEN_ID}`), 0)
  })

  it('asks for each token when the balance checker fails', async function () {
    failing.add(BALANCE_CHECKER)
    const { engine, balances } = await makeEngine({ hasBalanceChecker: true })

    await engine.refresh()

    assert.deepEqual(balances, [
      [null, '100'],
      [TOKEN_ID, '7']
    ])
    assert.equal(countAsks('eth_getBalance'), 1)
    assert.equal(countAsks(`0x${TOKEN_ID}`), 1)
  })

  it('still updates the nonce and the token when the native balance fails', async function () {
    failing.add('eth_getBalance')
    const { engine, balances, warnings } = await makeEngine()

    await engine.refresh()

    assert.deepEqual(balances, [[TOKEN_ID, '7']])
    assert.equal(engine.otherData.nextNonce, '5')
    assert.lengthOf(
      warnings.filter(line => line.startsWith('refresh error')),
      1
    )
  })

  it('still updates the balances when the nonce fails', async function () {
    failing.add('eth_getTransactionCount')
    const { engine, balances, warnings } = await makeEngine()

    await engine.refresh()

    assert.lengthOf(balances, 2)
    assert.equal(engine.otherData.nextNonce, '0')
    const errors = warnings.filter(line => line.startsWith('refresh error'))
    assert.lengthOf(errors, 1)
    assert.match(errors[0], /^refresh error in refreshNonce: /)
  })

  it('settles while a throttled nonce check is queued', async function () {
    const { engine } = await makeEngine()
    await engine.ethNetwork.acquireNonce()
    let queuedSettled = false
    engine.ethNetwork
      .acquireNonce()
      .catch(() => {})
      .finally(() => {
        queuedSettled = true
      })
    nonce = '0x6'

    await engine.refresh()

    assert.equal(engine.otherData.nextNonce, '6')
    assert.isFalse(queuedSettled)
  })

  it('asks for no history and keeps a synced wallet synced', async function () {
    const { engine, syncRatios } = await makeEngine({ hasExplorer: true })
    engine.setOneHundoSyncRatio()
    engine.walletLocalData.highestTxBlockHeight = 1234
    syncRatios.length = 0
    const { lastTransactionQueryHeight, lastTransactionDate } =
      engine.walletLocalData
    const cursors = JSON.stringify([
      lastTransactionQueryHeight,
      lastTransactionDate
    ])

    await engine.refresh()

    assert.deepEqual(historyAsks, [])
    assert.deepEqual(syncRatios, [])
    assert.isTrue(engine.syncComplete)
    assert.equal(engine.walletLocalData.highestTxBlockHeight, 1234)
    assert.equal(
      JSON.stringify([
        engine.walletLocalData.lastTransactionQueryHeight,
        engine.walletLocalData.lastTransactionDate
      ]),
      cursors
    )

    // The polled pass does ask, so the explorer above was reachable:
    await engine.ethNetwork.acquireUpdates()
    assert.isNotEmpty(historyAsks)
  })

  it('refreshes a wallet that has not finished its initial sync', async function () {
    const { engine, balances, syncRatios } = await makeEngine()

    await engine.refresh()

    assert.lengthOf(balances, 2)
    // Both balances are in, and no history is:
    assert.equal(syncRatios[syncRatios.length - 1], 0.5)
    assert.isFalse(engine.syncComplete)
  })

  describe('with a server that refuses every call', function () {
    it('gives up on each call after three retries', async function () {
      refuses = () => true
      const { engine, balances } = await makeEngine()

      await releaseBackoffs(engine.refresh())

      // The first call, the backoff's own first call, then three retries:
      assert.equal(countAsks('eth_getBalance'), 5)
      assert.equal(countAsks(`0x${TOKEN_ID}`), 5)
      assert.equal(countAsks('eth_getTransactionCount'), 5)
      assert.lengthOf(asks, 15)
      assert.notInclude(timers.delays, 8000)
      assert.deepEqual(balances, [])
    })

    it('polls a token past three retries', async function () {
      refuses = () => true
      const { engine, balances } = await makeEngine()

      const poll = engine.ethNetwork.acquireTokenBalance(TOKEN_ID)
      await waitUntil(() => {
        timers.fire(1000)
        timers.fire(2000)
        timers.fire(4000)
        return timers.delays.includes(8000)
      })
      assert.equal(countAsks(`0x${TOKEN_ID}`), 5)

      refuses = () => false
      timers.fire(8000)
      await poll
      assert.equal(countAsks(`0x${TOKEN_ID}`), 6)
      assert.deepEqual(balances, [[TOKEN_ID, '7']])
    })

    it('limits the balance checker to four attempts, then falls back', async function () {
      // ethers asks for the chain first, so let that through:
      refuses = ask => ask !== 'eth_chainId'
      const { engine } = await makeEngine({ hasBalanceChecker: true })

      await releaseBackoffs(engine.refresh())

      assert.equal(countAsks(BALANCE_CHECKER), 4)
      assert.equal(countAsks('eth_getBalance'), 5)
      assert.equal(countAsks(`0x${TOKEN_ID}`), 5)
    })

    it("limits the balance checker's chain requests too", async function () {
      refuses = () => true
      const { engine } = await makeEngine({ hasBalanceChecker: true })

      await releaseBackoffs(engine.refresh())

      assert.equal(countAsks('eth_chainId'), 4)
      assert.equal(countAsks('net_version'), 4)
      assert.equal(countAsks(BALANCE_CHECKER), 0)
      assert.equal(countAsks('eth_getBalance'), 5)
    })

    it('polls the balance checker past four attempts', async function () {
      refuses = ask => ask === BALANCE_CHECKER && countAsks(ask) < 5
      const { engine, balances } = await makeEngine({ hasBalanceChecker: true })

      await engine.ethNetwork.acquireTokenBalances()

      assert.equal(countAsks(BALANCE_CHECKER), 5)
      assert.lengthOf(balances, 2)
    })
  })

  describe('with a server that is slow to answer', function () {
    const tokens = makeTokens(30)
    const [firstId, secondId, thirdId] = Object.keys(tokens)

    /** Starts a refresh whose third token stays unanswered until `release`. */
    async function startSlowRefresh(): Promise<
      TestEngine & { refresh: Promise<void>; release: () => void }
    > {
      let release = (): void => {}
      const released = new Promise<void>(resolve => {
        release = resolve
      })
      holds = async ask => (ask === `0x${thirdId}` ? await released : undefined)
      const testEngine = await makeEngine({ tokens })
      const refresh = testEngine.engine.refresh()
      await waitUntil(() => countAsks(`0x${thirdId}`) === 1)
      return { ...testEngine, refresh, release }
    }

    async function checkStoppedAtThirdToken(
      balances: TestEngine['balances']
    ): Promise<void> {
      await waitUntil(() => balances.length === 4)
      await settle()
      assert.deepEqual(balances, [
        [null, '100'],
        [firstId, '7'],
        [secondId, '7'],
        [thirdId, '7']
      ])
      // The three tokens, the native balance and the nonce:
      assert.lengthOf(asks, 5)
    }

    it('resolves at the deadline and asks for no further token', async function () {
      const { balances, refresh, release, warnings } = await startSlowRefresh()

      timers.fire(30000)
      await refresh
      assert.lengthOf(balances, 3)
      assert.include(warnings, 'refresh still running after 30000 ms')

      release()
      await checkStoppedAtThirdToken(balances)
    })

    it('asks for no further token once the engine is killed', async function () {
      const { engine, balances, refresh, release } = await startSlowRefresh()

      await engine.killEngine()
      release()
      await refresh
      await checkStoppedAtThirdToken(balances)
    })

    it('asks for no token when the balance checker outlives the deadline', async function () {
      failing.add(BALANCE_CHECKER)
      let release = (): void => {}
      const released = new Promise<void>(resolve => {
        release = resolve
      })
      holds = async ask =>
        ask === BALANCE_CHECKER ? await released : undefined
      const { engine } = await makeEngine({ hasBalanceChecker: true })
      const refresh = engine.refresh()
      await waitUntil(() => countAsks(BALANCE_CHECKER) === 1)

      timers.fire(30000)
      await refresh
      release()
      await settle()
      assert.equal(countAsks('eth_getBalance'), 0)
      assert.equal(countAsks(`0x${TOKEN_ID}`), 0)
    })
  })

  describe('with pending sends', function () {
    const TXID_A = `0x${'a'.repeat(64)}`
    const TXID_B = `0x${'b'.repeat(64)}`
    const RECIPIENT = `0x${'0'.repeat(39)}2`

    // 21000 gas at 500 wei, half the price the rows were saved with:
    const RECEIPT = {
      blockNumber: '0x64',
      effectiveGasPrice: '0x1f4',
      gasUsed: '0x5208',
      status: '0x1'
    }
    const REVERTED = { ...RECEIPT, status: '0x0' }
    const QUEUED_TX = { blockNumber: null, gasPrice: '0x3e8' }

    /** A send of 5000000 as `saveTx` keeps it, at a quoted fee of 21000000. */
    function makeRow(
      overrides: Partial<EdgeTransaction> = {}
    ): EdgeTransaction {
      const { tokenId = null } = overrides
      const isToken = tokenId != null
      return {
        blockHeight: 0,
        currencyCode: isToken ? 'T1' : 'ETH',
        date: 1700000000,
        feeRateUsed: {},
        isSend: true,
        memos: [],
        nativeAmount: isToken ? '-5000000' : '-26000000',
        networkFee: isToken ? '0' : '21000000',
        networkFees: [],
        otherParams: {
          from: [WALLET],
          to: [RECIPIENT],
          gas: '21000',
          gasPrice: '1000',
          gasUsed: '0',
          isFromMakeSpend: true,
          nonceUsed: '5'
        },
        ourReceiveAddresses: [],
        parentNetworkFee: isToken ? '21000000' : undefined,
        signedTx: '0xaa',
        tokenId,
        txid: TXID_A,
        walletId: 'robinhood-wallet',
        ...overrides
      }
    }

    function withNonce(nonceUsed: string): EdgeTransaction['otherParams'] {
      return { ...makeRow().otherParams, nonceUsed }
    }

    /** Builds an engine that saved these rows before the refresh. */
    async function makeSender(...rows: EdgeTransaction[]): Promise<TestEngine> {
      return addRows(await makeEngine(), rows)
    }

    function addRows(
      testEngine: TestEngine,
      rows: EdgeTransaction[]
    ): TestEngine {
      const { blockHeights, engine, transactions } = testEngine
      engine.otherData.nextNonce = '5'
      engine.walletLocalData.blockHeight = 200
      for (const row of rows) engine.addTransaction(row.tokenId, row)
      engine.sendTransactionEvents()
      transactions.length = 0
      blockHeights.length = 0
      return testEngine
    }

    function getRow(
      { engine }: TestEngine,
      txid: string = TXID_A,
      tokenId: EdgeTokenId = null
    ): EdgeTransaction {
      const row = engine.transactionList[tokenId ?? ''].find(
        tx => tx.txid === txid
      )
      if (row == null) throw new Error('No such row')
      return row
    }

    /** Quotes the wallet's next send, and returns its nonce. */
    async function quoteNonce({ engine }: TestEngine): Promise<string> {
      const tx = await engine.makeSpend({
        skipChecks: true,
        spendTargets: [{ nativeAmount: '1', publicAddress: RECIPIENT }],
        tokenId: null
      })
      return tx.otherParams?.nonceUsed
    }

    async function expectBlocked(testEngine: TestEngine): Promise<void> {
      await expectRejection(
        quoteNonce(testEngine),
        'PendingFundsError: Unexpected pending transactions'
      )
    }

    /** Holds the server's reply to `ask` until `release`. */
    function holdReply(ask: Ask): () => void {
      let release = (): void => {}
      const released = new Promise<void>(resolve => {
        release = resolve
      })
      holds = async entry => (entry === ask ? await released : undefined)
      return release
    }

    /** Resolves once the refresh waits to look at a replaced send again. */
    async function waitForRecheck(): Promise<void> {
      await waitUntil(() => timers.delays.includes(3000))
    }

    it('looks nothing up without a pending send', async function () {
      const testEngine = await makeSender(makeRow({ blockHeight: 90 }))

      await testEngine.engine.refresh()

      assert.equal(countAsks('batch'), 0)
      assert.deepEqual(testEngine.transactions, [])
    })

    it('confirms mined sends at the fee they paid', async function () {
      lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
      lookups.set(TXID_B, { receipt: RECEIPT, tx: QUEUED_TX })
      const testEngine = await makeSender(
        makeRow(),
        makeRow({
          otherParams: withNonce('6'),
          tokenId: TOKEN_ID,
          txid: TXID_B
        })
      )
      await expectBlocked(testEngine)
      const savedRow = getRow(testEngine)
      const savedParams = { ...savedRow.otherParams }

      await testEngine.engine.refresh()

      const native = getRow(testEngine)
      assert.equal(native.blockHeight, 100)
      assert.equal(native.confirmations, 'confirmed')
      assert.equal(native.networkFee, '10500000')
      assert.equal(native.nativeAmount, '-15500000')
      const token = getRow(testEngine, TXID_B, TOKEN_ID)
      assert.equal(token.blockHeight, 100)
      assert.equal(token.confirmations, 'confirmed')
      assert.equal(token.networkFee, '0')
      assert.equal(token.parentNetworkFee, '10500000')
      assert.equal(token.nativeAmount, '-5000000')
      assert.sameMembers(
        testEngine.transactions.map(event => event.transaction),
        [native, token]
      )
      // Core still holds the row it was given before:
      assert.notStrictEqual(native, savedRow)
      assert.deepEqual(savedRow.otherParams, savedParams)
      assert.equal(await quoteNonce(testEngine), '7')
      assert.equal(countAsks('batch'), 1)
    })

    it('fails reverted sends, which cost only the fee', async function () {
      lookups.set(TXID_A, { receipt: REVERTED, tx: QUEUED_TX })
      lookups.set(TXID_B, { receipt: REVERTED, tx: QUEUED_TX })
      const testEngine = await makeSender(
        makeRow(),
        makeRow({ tokenId: TOKEN_ID, txid: TXID_B })
      )

      await testEngine.engine.refresh()

      const native = getRow(testEngine)
      assert.equal(native.blockHeight, 100)
      assert.equal(native.confirmations, 'failed')
      assert.equal(native.networkFee, '10500000')
      assert.equal(native.nativeAmount, '-10500000')
      const token = getRow(testEngine, TXID_B, TOKEN_ID)
      assert.equal(token.confirmations, 'failed')
      assert.equal(token.networkFee, '0')
      assert.equal(token.parentNetworkFee, '10500000')
      assert.equal(token.nativeAmount, '0')
      assert.equal(await quoteNonce(testEngine), '6')
    })

    it('settles every row of a send in two token lists', async function () {
      lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
      const testEngine = await makeSender(
        makeRow(),
        makeRow({ tokenId: TOKEN_ID })
      )

      await testEngine.engine.refresh()

      assert.equal(getRow(testEngine).blockHeight, 100)
      assert.equal(getRow(testEngine, TXID_A, TOKEN_ID).blockHeight, 100)
    })

    it('gives up on the lookup after three retries', async function () {
      refuses = ask => ask === 'batch'
      const testEngine = await makeSender(makeRow())

      await releaseBackoffs(testEngine.engine.refresh())

      assert.equal(countAsks('batch'), 5)
      assert.notInclude(timers.delays, 8000)
    })

    it('leaves a send the node still holds', async function () {
      lookups.set(TXID_A, { receipt: null, tx: QUEUED_TX })
      const testEngine = await makeSender(makeRow())
      const before = { ...getRow(testEngine) }

      await testEngine.engine.refresh()

      // Only `lastSeenTime` can differ:
      const { otherParams } = before
      assert.deepEqual({ ...getRow(testEngine), otherParams }, before)
      assert.deepEqual(testEngine.transactions, [])
      assert.deepEqual(broadcasts, [])
      await expectBlocked(testEngine)
    })

    for (const receipt of [RECEIPT, REVERTED]) {
      const name = receipt === RECEIPT ? 'mined' : 'reverted'

      it(`raises the block height to that of a ${name} send`, async function () {
        lookups.set(TXID_A, { receipt, tx: QUEUED_TX })
        const testEngine = await makeSender(makeRow())
        const { blockHeights, engine, transactions } = testEngine
        engine.walletLocalData.blockHeight = 99
        engine.walletLocalData.highestTxBlockHeight = 42

        await engine.refresh()

        assert.deepEqual(blockHeights, [100])
        assert.isAtMost(getRow(testEngine).blockHeight, engine.getBlockHeight())
        assert.equal(engine.walletLocalData.highestTxBlockHeight, 42)
        assert.lengthOf(transactions, 1)
      })
    }

    for (const height of [100, 101]) {
      it(`keeps a block height of ${height} for a send mined at 100`, async function () {
        lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
        const testEngine = await makeSender(makeRow())
        const { blockHeights, engine } = testEngine
        engine.walletLocalData.blockHeight = height
        engine.walletLocalData.highestTxBlockHeight = 42

        await engine.refresh()

        assert.equal(getRow(testEngine).blockHeight, 100)
        assert.deepEqual(blockHeights, [])
        assert.equal(engine.getBlockHeight(), height)
        assert.equal(engine.walletLocalData.highestTxBlockHeight, 42)
      })
    }

    it('moves past a mined nonce when the nonce check fails', async function () {
      failing.add('eth_getTransactionCount')
      lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
      const testEngine = await makeSender(makeRow())

      await testEngine.engine.refresh()

      assert.equal(await quoteNonce(testEngine), '6')
    })

    it('marks a raised nonce to be saved', async function () {
      // Changed balances would mark it too:
      failing.add('eth_getBalance')
      failing.add(`0x${TOKEN_ID}`)
      failing.add('eth_getTransactionCount')
      lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
      const { engine } = await makeSender(makeRow())
      engine.walletLocalDataDirty = false

      await engine.refresh()

      assert.equal(engine.otherData.nextNonce, '6')
      assert.isTrue(engine.walletLocalDataDirty)
    })

    it('takes a higher account nonce from the lookup', async function () {
      failing.add('eth_getTransactionCount')
      lookupNonce = '0x8'
      lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
      const testEngine = await makeSender(makeRow())

      await testEngine.engine.refresh()

      assert.equal(testEngine.engine.otherData.nextNonce, '8')
    })

    it('moves past a mined nonce when the nonce check lags', async function () {
      const release = holdReply('eth_getTransactionCount')
      lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
      const testEngine = await makeSender(makeRow())
      const { engine } = testEngine

      const refresh = engine.refresh()
      await waitUntil(() => engine.otherData.nextNonce === '6')
      release()
      await refresh

      assert.equal(await quoteNonce(testEngine), '6')
    })

    describe('with a Blockbook server that lags behind', function () {
      /** Its nonce comes with the native balance, which the node fails on. */
      async function makeLagging(): Promise<TestEngine> {
        failing.add('eth_getBalance')
        lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
        nonce = '0x6'
        return addRows(await makeEngine({ hasBlockbook: true }), [makeRow()])
      }

      it('keeps the mined nonce spent, also while the refresh runs', async function () {
        const testEngine = await makeLagging()
        const { balances, engine } = testEngine
        let releaseBlockbook = (): void => {}
        const blockbookReleased = new Promise<void>(resolve => {
          releaseBlockbook = resolve
        })
        let releaseToken = (): void => {}
        const tokenReleased = new Promise<void>(resolve => {
          releaseToken = resolve
        })
        holds = async ask => {
          if (ask === 'blockbook') await blockbookReleased
          if (ask === `0x${TOKEN_ID}`) await tokenReleased
        }

        const refresh = engine.refresh()
        await waitUntil(
          () =>
            engine.otherData.nextNonce === '6' &&
            countAsks('blockbook') === 1 &&
            countAsks('eth_getTransactionCount') === 1
        )
        await settle()
        releaseBlockbook()
        await waitUntil(() => balances.length === 1)
        assert.equal(await quoteNonce(testEngine), '6')

        releaseToken()
        await refresh
        assert.equal(await quoteNonce(testEngine), '6')
      })

      it('ignores its nonce in a refresh that outlives the deadline', async function () {
        const testEngine = await makeLagging()
        const { balances, engine } = testEngine
        const release = holdReply('blockbook')

        const late = engine.refresh()
        await waitUntil(
          () =>
            engine.otherData.nextNonce === '6' && countAsks('blockbook') === 1
        )
        timers.fire(30000)
        await late

        // The next refresh finds nothing pending, and ends first:
        failing.delete('eth_getBalance')
        await engine.refresh()
        const { length } = balances
        engine.updateBalance(null, '1')
        release()
        await waitUntil(() => balances.length === length + 2)

        assert.equal(engine.otherData.nextNonce, '6')
      })

      it('lets polling lower the nonce after the refresh', async function () {
        const { engine } = await makeLagging()
        await engine.refresh()
        assert.equal(engine.otherData.nextNonce, '6')

        nonce = '0x5'
        await engine.ethNetwork.refreshNonce()

        assert.equal(engine.otherData.nextNonce, '5')
      })
    })

    it('does not lower a higher nonce', async function () {
      failing.add('eth_getTransactionCount')
      lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
      const testEngine = await makeSender(makeRow())
      testEngine.engine.otherData.nextNonce = '9'

      await testEngine.engine.refresh()

      assert.equal(await quoteNonce(testEngine), '9')
    })

    it('drops a replaced send after a second look', async function () {
      failing.add('eth_getTransactionCount')
      lookupNonce = '0x8'
      const testEngine = await makeSender(makeRow())
      const { engine, transactions } = testEngine

      const refresh = engine.refresh()
      await waitForRecheck()
      assert.equal(getRow(testEngine).confirmations, 'unconfirmed')
      assert.deepEqual(transactions, [])
      timers.fire(3000)
      await refresh

      assert.equal(countAsks('batch'), 2)
      const dropped = getRow(testEngine)
      assert.equal(dropped.confirmations, 'dropped')
      assert.equal(dropped.nativeAmount, '0')
      assert.deepEqual(transactions, [{ isNew: false, transaction: dropped }])
      assert.equal(engine.otherData.nextNonce, '8')
      assert.deepEqual(broadcasts, [])
    })

    it('keeps a replaced send the second look finds in a block', async function () {
      lookupNonce = '0x6'
      const testEngine = await makeSender(makeRow())

      const refresh = testEngine.engine.refresh()
      await waitForRecheck()
      lookups.set(TXID_A, {
        receipt: null,
        tx: { ...QUEUED_TX, blockNumber: '0x64' }
      })
      timers.fire(3000)
      await refresh

      assert.equal(countAsks('batch'), 2)
      assert.equal(getRow(testEngine).confirmations, 'unconfirmed')
      assert.deepEqual(testEngine.transactions, [])
    })

    it('confirms a send whose receipt arrives by the second look', async function () {
      lookupNonce = '0x6'
      const testEngine = await makeSender(makeRow())

      const refresh = testEngine.engine.refresh()
      await waitForRecheck()
      lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
      timers.fire(3000)
      await refresh

      assert.equal(getRow(testEngine).confirmations, 'confirmed')
    })

    it('takes no second look past the deadline', async function () {
      lookupNonce = '0x6'
      const testEngine = await makeSender(makeRow())

      const refresh = testEngine.engine.refresh()
      await waitForRecheck()
      timers.fire(30000)
      await refresh
      timers.fire(3000)
      await settle()

      assert.equal(countAsks('batch'), 1)
      assert.equal(getRow(testEngine).confirmations, 'unconfirmed')
    })

    it('broadcasts nothing past the deadline', async function () {
      const release = holdReply('batch')
      const testEngine = await makeSender(makeRow())

      const refresh = testEngine.engine.refresh()
      await waitUntil(() => countAsks('batch') === 1)
      timers.fire(30000)
      await refresh
      release()
      await settle()

      assert.deepEqual(broadcasts, [])
    })

    it('broadcasts lost sends once, lowest nonce first', async function () {
      const testEngine = await makeSender(
        makeRow({
          otherParams: withNonce('6'),
          signedTx: '0xbb',
          txid: TXID_B
        }),
        makeRow()
      )

      await testEngine.engine.refresh()

      assert.deepEqual(broadcasts, ['0xaa', '0xbb'])
      assert.equal(getRow(testEngine).confirmations, 'unconfirmed')
      assert.deepEqual(testEngine.transactions, [])
      await expectBlocked(testEngine)
    })

    it('broadcasts a lost send once beside a replaced one', async function () {
      lookupNonce = '0x6'
      const testEngine = await makeSender(
        makeRow(),
        makeRow({
          otherParams: withNonce('6'),
          signedTx: '0xbb',
          txid: TXID_B
        })
      )

      const refresh = testEngine.engine.refresh()
      await waitForRecheck()
      timers.fire(3000)
      await refresh

      assert.equal(getRow(testEngine).confirmations, 'dropped')
      assert.deepEqual(broadcasts, ['0xbb'])
    })

    it('sends no second batch past the deadline', async function () {
      const release = holdReply('batch')
      const rows = Array.from({ length: 101 }, (_, i) =>
        makeRow({
          otherParams: withNonce(String(5 + i)),
          txid: `0x${i.toString(16).padStart(64, '0')}`
        })
      )
      const testEngine = await makeSender(...rows)

      const refresh = testEngine.engine.refresh()
      await waitUntil(() => countAsks('batch') === 1)
      timers.fire(30000)
      await refresh
      release()
      await settle()

      assert.equal(countAsks('batch'), 1)
    })

    it('cannot broadcast a lost send without its bytes', async function () {
      const testEngine = await makeSender(makeRow({ signedTx: '' }))

      await testEngine.engine.refresh()

      assert.equal(countAsks('batch'), 1)
      assert.deepEqual(broadcasts, [])
    })

    it('keeps a lost send whose broadcast is refused', async function () {
      failing.add('eth_sendRawTransaction')
      const testEngine = await makeSender(makeRow())

      await testEngine.engine.refresh()

      assert.deepEqual(broadcasts, ['0xaa'])
      assert.equal(getRow(testEngine).confirmations, 'unconfirmed')
      assert.lengthOf(
        testEngine.warnings.filter(line => line.includes('rebroadcast failed')),
        1
      )
    })

    describe('that were last seen almost a day ago', function () {
      const realNow = Date.now

      afterEach(function () {
        Date.now = realNow
      })

      /** Saves a send whose day is over in 5 minutes. */
      async function makeOldSender(
        ...otherRows: EdgeTransaction[]
      ): Promise<TestEngine> {
        const testEngine = await makeSender(makeRow(), ...otherRows)
        const row = getRow(testEngine)
        row.otherParams = {
          ...row.otherParams,
          lastSeenTime: Math.round(Date.now() / 1000) - 24 * 3600 + 300
        }
        testEngine.engine.transactionListDirty = false
        return testEngine
      }

      /** The next block arrives 10 minutes after the refresh. */
      function mineBlock({ engine }: TestEngine): void {
        Date.now = () => realNow() + 600000
        engine.updateBlockHeight(201)
      }

      const seen: { [name: string]: () => void } = {
        'the node still holds': () => {
          lookups.set(TXID_A, { receipt: null, tx: QUEUED_TX })
        },
        'was broadcast again': () => {},
        'the node knows after all': () => {
          failing.add('eth_sendRawTransaction')
          failure = 'already known'
        }
      }
      for (const [name, setUp] of Object.entries(seen)) {
        it(`keeps a send that ${name}`, async function () {
          setUp()
          const testEngine = await makeOldSender()
          const { engine, transactions } = testEngine

          await engine.refresh()
          assert.isTrue(engine.transactionListDirty)
          mineBlock(testEngine)

          assert.deepEqual(transactions, [])
          assert.equal(getRow(testEngine).confirmations, 'unconfirmed')
          assert.equal(getRow(testEngine).nativeAmount, '-26000000')
          await expectBlocked(testEngine)
        })
      }

      it('drops a send whose broadcast is refused', async function () {
        failing.add('eth_sendRawTransaction')
        const testEngine = await makeOldSender()

        await testEngine.engine.refresh()
        assert.isFalse(testEngine.engine.transactionListDirty)
        mineBlock(testEngine)

        assert.equal(getRow(testEngine).confirmations, 'dropped')
        assert.equal(getRow(testEngine).nativeAmount, '0')
      })

      it('keeps a send the node holds beside one mined in a new block', async function () {
        lookups.set(TXID_A, { receipt: null, tx: QUEUED_TX })
        lookups.set(TXID_B, {
          receipt: { ...RECEIPT, blockNumber: '0x12c' },
          tx: QUEUED_TX
        })
        const testEngine = await makeOldSender(
          makeRow({ otherParams: withNonce('6'), txid: TXID_B })
        )
        Date.now = () => realNow() + 600000

        await testEngine.engine.refresh()

        assert.equal(testEngine.engine.getBlockHeight(), 300)
        assert.equal(getRow(testEngine).confirmations, 'unconfirmed')
      })
    })

    describe('with the history still on disk', function () {
      /** A wallet that saved one send's rows before the app restarted. */
      async function makeStoredWallet(
        rows: { [tokenId: string]: EdgeTransaction } = { '': makeRow() }
      ): Promise<Disklet> {
        const { disklet } = makeFakeIo()
        const txid = TXID_A.slice(2)
        const mapRows = (
          pick: (row: EdgeTransaction) => unknown
        ): { [tokenId: string]: unknown } =>
          Object.fromEntries(
            Object.entries(rows).map(([tokenId, row]) => [tokenId, pick(row)])
          )
        await disklet.setText(
          TXID_LIST_FILE,
          JSON.stringify({ '': [], ...mapRows(() => [txid]) })
        )
        await disklet.setText(
          TXID_MAP_FILE,
          JSON.stringify({ '': {}, ...mapRows(() => ({ [txid]: 0 })) })
        )
        // The file always has a list for the native asset:
        await disklet.setText(
          TRANSACTION_STORE_FILE,
          JSON.stringify({ '': [], ...mapRows(row => [row]) })
        )
        return disklet
      }

      const DAY = 24 * 3600
      const WEEKS = 21 * DAY

      /** A send that the network last had some seconds ago, if that is known */
      function makeSeenRow(
        age: number | undefined,
        overrides: Partial<EdgeTransaction> = {}
      ): EdgeTransaction {
        const row = makeRow(overrides)
        if (age == null) return row
        const lastSeenTime = Math.round(Date.now() / 1000) - age
        return { ...row, otherParams: { ...row.otherParams, lastSeenTime } }
      }

      /** Restarts the app. No block has arrived since. */
      async function restart(
        rows: { [tokenId: string]: EdgeTransaction },
        opts: { tokens?: EdgeTokenMap } = {}
      ): Promise<TestEngine> {
        const disklet = await makeStoredWallet(rows)
        return await makeEngine({ ...opts, disklet, seenTxCheckpoint: '1' })
      }

      function assertDropped(row: EdgeTransaction): void {
        assert.equal(row.confirmations, 'dropped')
        assert.equal(row.nativeAmount, '0')
      }

      for (const hasNewTx of [false, true]) {
        const where = hasNewTx ? 'beside a newer transaction' : 'by itself'

        /** Puts a transaction in memory before the stored ones load. */
        const addNewTx = ({ engine, transactions }: TestEngine): void => {
          if (!hasNewTx) return
          engine.addTransaction(
            null,
            makeRow({ blockHeight: 90, txid: TXID_B })
          )
          engine.sendTransactionEvents()
          transactions.length = 0
        }

        it(`drops a lost send of weeks ago that loads ${where}`, async function () {
          const testEngine = await restart({ '': makeSeenRow(WEEKS) })
          addNewTx(testEngine)

          // The balances arrive first, and nothing else reports the drop:
          const release = holdReply('batch')
          const refresh = testEngine.engine.refresh()
          await waitUntil(() => countAsks('batch') === 1)
          await settle()
          release()
          await refresh

          assert.deepEqual(broadcasts, [])
          assertDropped(getRow(testEngine))
          const { transaction } =
            testEngine.transactions[testEngine.transactions.length - 1]
          assert.equal(transaction.txid, TXID_A)
          assertDropped(transaction)
          assert.isTrue(testEngine.engine.transactionListDirty)
        })

        it(`does not broadcast a send of unknown age that loads ${where}`, async function () {
          const testEngine = await restart({ '': makeSeenRow(undefined) })
          addNewTx(testEngine)

          await testEngine.engine.refresh()

          assert.equal(countAsks('batch'), 1)
          assert.deepEqual(broadcasts, [])
          testEngine.engine.updateBlockHeight(300)
          assert.equal(getRow(testEngine).confirmations, 'unconfirmed')
          assert.equal(getRow(testEngine).nativeAmount, '-26000000')
        })

        it(`settles a mined send of weeks ago that loads ${where}`, async function () {
          lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
          const testEngine = await restart({ '': makeSeenRow(WEEKS) })
          addNewTx(testEngine)

          await testEngine.engine.refresh()

          assert.equal(getRow(testEngine).blockHeight, 100)
          assert.equal(getRow(testEngine).confirmations, 'confirmed')
        })
      }

      it('drops the rows of a disabled token too', async function () {
        const testEngine = await restart(
          {
            '': makeSeenRow(WEEKS),
            [TOKEN_ID]: makeSeenRow(WEEKS, { tokenId: TOKEN_ID })
          },
          { tokens: {} }
        )
        assert.deepEqual(testEngine.engine.enabledTokenIds, [])

        await testEngine.engine.refresh()

        assert.deepEqual(broadcasts, [])
        assertDropped(getRow(testEngine))
        assertDropped(getRow(testEngine, TXID_A, TOKEN_ID))
      })

      it('drops a send that only a disabled token still lists', async function () {
        const testEngine = await restart(
          { [TOKEN_ID]: makeSeenRow(WEEKS, { tokenId: TOKEN_ID }) },
          { tokens: {} }
        )

        await testEngine.engine.refresh()

        assert.deepEqual(broadcasts, [])
        assertDropped(getRow(testEngine, TXID_A, TOKEN_ID))
      })

      it('broadcasts a send that one of its rows saw today', async function () {
        const testEngine = await restart({
          '': makeSeenRow(WEEKS),
          [TOKEN_ID]: makeSeenRow(60, { tokenId: TOKEN_ID })
        })

        await testEngine.engine.refresh()

        assert.deepEqual(broadcasts, ['0xaa'])
        assert.equal(getRow(testEngine).nativeAmount, '-26000000')
      })

      it('broadcasts a send that polling saw before its stored row loads', async function () {
        const testEngine = await restart({ '': makeSeenRow(WEEKS) })
        const seenTime = Math.round(Date.now() / 1000) - 60
        testEngine.engine.addTransaction(null, makeRow(), seenTime)

        await testEngine.engine.refresh()

        assert.deepEqual(broadcasts, ['0xaa'])
        assert.equal(getRow(testEngine).nativeAmount, '-26000000')
      })

      it('broadcasts until a day has passed', async function () {
        const recent = await restart({ '': makeSeenRow(DAY - 60) })
        await recent.engine.refresh()
        assert.deepEqual(broadcasts, ['0xaa'])

        const old = await restart({ '': makeSeenRow(DAY + 60) })
        await old.engine.refresh()
        assert.deepEqual(broadcasts, ['0xaa'])
        assertDropped(getRow(old))
      })

      it('drops a lost send of weeks ago that a newer one replaced', async function () {
        const testEngine = await restart({ '': makeSeenRow(WEEKS) })
        testEngine.engine.addTransaction(
          null,
          makeRow({
            otherParams: { ...withNonce('5'), replacedTxid: TXID_A },
            signedTx: '0xbb',
            txid: TXID_B
          })
        )

        await testEngine.engine.refresh()

        assertDropped(getRow(testEngine))
        assert.deepEqual(broadcasts, ['0xbb'])
      })

      it('keeps a send of weeks ago that the node still holds', async function () {
        lookups.set(TXID_A, { receipt: null, tx: QUEUED_TX })
        const testEngine = await restart({ '': makeSeenRow(WEEKS) })

        await testEngine.engine.refresh()
        testEngine.engine.updateBlockHeight(300)

        assert.deepEqual(broadcasts, [])
        assert.equal(getRow(testEngine).confirmations, 'unconfirmed')
      })

      it('looks twice before it drops a replaced send of weeks ago', async function () {
        lookupNonce = '0x6'
        const testEngine = await restart({ '': makeSeenRow(WEEKS) })

        const refresh = testEngine.engine.refresh()
        await waitForRecheck()
        assert.notEqual(getRow(testEngine).confirmations, 'dropped')
        timers.fire(3000)
        await refresh

        assert.deepEqual(broadcasts, [])
        assertDropped(getRow(testEngine))
      })

      it('looks up a stored send', async function () {
        lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
        const testEngine = await makeEngine({
          disklet: await makeStoredWallet(),
          seenTxCheckpoint: '1'
        })
        assert.deepEqual(testEngine.engine.transactionList[''], [])

        await testEngine.engine.refresh()

        assert.equal(countAsks('batch'), 1)
        assert.equal(getRow(testEngine).confirmations, 'confirmed')
      })

      it('waits for a load that something else started', async function () {
        lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
        const disklet = await makeStoredWallet()
        let release = (): void => {}
        const released = new Promise<void>(resolve => {
          release = resolve
        })
        let reads = 0
        const testEngine = await makeEngine({
          disklet: {
            ...disklet,
            async getText(path) {
              if (path === TRANSACTION_STORE_FILE) {
                ++reads
                await released
              }
              return await disklet.getText(path)
            }
          },
          seenTxCheckpoint: '1'
        })

        const history = testEngine.engine.getTransactions({ tokenId: null })
        await waitUntil(() => reads === 1)
        const refresh = testEngine.engine.refresh()
        await settle()
        release()
        await Promise.all([history, refresh])

        assert.equal(reads, 1)
        assert.equal(countAsks('batch'), 1)
        assert.equal(getRow(testEngine).confirmations, 'confirmed')
      })
    })

    describe('after an acceleration', function () {
      /** Saves a send, then its replacement at the same nonce. */
      async function makeAccelerated(): Promise<TestEngine> {
        const testEngine = await makeSender(makeRow())
        await testEngine.engine.saveTx(
          makeRow({
            otherParams: { ...withNonce('5'), replacedTxid: TXID_A },
            signedTx: '0xbb',
            txid: TXID_B
          })
        )
        testEngine.transactions.length = 0
        return testEngine
      }

      it('does not broadcast the replaced send', async function () {
        lookups.set(TXID_B, { receipt: null, tx: QUEUED_TX })
        const testEngine = await makeAccelerated()

        await testEngine.engine.refresh()

        assert.deepEqual(broadcasts, [])
        assert.equal(getRow(testEngine, TXID_B).confirmations, 'unconfirmed')
      })

      it('broadcasts only the replacement when both are lost', async function () {
        const testEngine = await makeAccelerated()

        await testEngine.engine.refresh()

        assert.deepEqual(broadcasts, ['0xbb'])
      })

      it('drops the replaced send once the replacement is mined', async function () {
        lookups.set(TXID_B, { receipt: RECEIPT, tx: QUEUED_TX })
        lookupNonce = '0x6'
        const testEngine = await makeAccelerated()

        const refresh = testEngine.engine.refresh()
        await waitUntil(() => {
          timers.fire(3000)
          return getRow(testEngine).confirmations === 'dropped'
        })
        await refresh

        assert.equal(getRow(testEngine).nativeAmount, '0')
        assert.equal(getRow(testEngine, TXID_B).blockHeight, 100)
        assert.deepEqual(broadcasts, [])
      })
    })

    it('leaves a row that settled before the reply', async function () {
      const release = holdReply('batch')
      lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
      const testEngine = await makeSender(makeRow(), makeRow({ txid: TXID_B }))
      const { engine } = testEngine

      const refresh = engine.refresh()
      await waitUntil(() => countAsks('batch') === 1)
      // One row confirms through history, and an accelerated send drops one:
      engine.addTransaction(null, makeRow({ blockHeight: 101 }))
      engine.addTransaction(
        null,
        makeRow({ confirmations: 'dropped', nativeAmount: '0', txid: TXID_B })
      )
      release()
      await refresh

      assert.equal(getRow(testEngine).blockHeight, 101)
      assert.equal(getRow(testEngine, TXID_B).confirmations, 'dropped')
      assert.deepEqual(broadcasts, [])
      assert.equal(engine.otherData.nextNonce, '5')
    })

    it('changes nothing once the engine is killed', async function () {
      const release = holdReply('batch')
      lookups.set(TXID_A, { receipt: RECEIPT, tx: QUEUED_TX })
      const testEngine = await makeSender(makeRow(), makeRow({ txid: TXID_B }))

      const refresh = testEngine.engine.refresh()
      await waitUntil(() => countAsks('batch') === 1)
      await testEngine.engine.killEngine()
      release()
      await refresh

      assert.equal(getRow(testEngine).blockHeight, 0)
      assert.deepEqual(testEngine.transactions, [])
      assert.deepEqual(broadcasts, [])
    })
  })

  describe('retry count of each adapter method', function () {
    const servers = ['https://etherscan.example.com']

    interface Row {
      name: string
      run: (engine: EthereumEngine, retries: number) => Promise<unknown>
    }
    const rows: Row[] = [
      {
        name: 'RpcAdapter.batchMulticastRpc',
        run: async (engine, retries) =>
          await new RpcAdapter(engine, {
            type: 'rpc',
            servers
          }).batchMulticastRpc([{ method: 'eth_call', params: [] }], retries)
      },
      {
        name: 'EthereumNetwork.batchMulticastRpc',
        run: async (engine, retries) =>
          await engine.ethNetwork.batchMulticastRpc(
            [{ method: 'eth_call', params: [] }],
            retries
          )
      },
      {
        name: 'EvmScanAdapter.fetchNonce',
        run: async (engine, retries) =>
          await new EvmScanAdapter(engine, {
            type: 'evmscan',
            servers
          }).fetchNonce(retries)
      },
      {
        name: 'EvmScanAdapter.fetchTokenBalance, native',
        run: async (engine, retries) =>
          await new EvmScanAdapter(engine, {
            type: 'evmscan',
            servers
          }).fetchTokenBalance(null, retries)
      },
      {
        name: 'EvmScanAdapter.fetchTokenBalance, token',
        run: async (engine, retries) =>
          await new EvmScanAdapter(engine, {
            type: 'evmscan',
            servers
          }).fetchTokenBalance(TOKEN_ID, retries)
      },
      {
        name: 'AlchemyAdapter.fetchTokenBalances',
        run: async (engine, retries) =>
          await new AlchemyAdapter(engine, {
            type: 'alchemy',
            servers
          }).fetchTokenBalances?.(retries)
      },
      {
        name: 'AmberdataAdapter.fetchNonce',
        run: async (engine, retries) =>
          await new AmberdataAdapter(engine, {
            type: 'amberdata-rpc',
            amberdataBlockchainId: '',
            servers
          }).fetchNonce(retries)
      },
      {
        name: 'BlockbookAdapter.fetchNonce',
        run: async (engine, retries) =>
          await new BlockbookAdapter(engine, {
            type: 'blockbook',
            servers
          }).fetchNonce(retries)
      },
      {
        name: 'BlockbookAdapter.fetchTokenBalance',
        run: async (engine, retries) =>
          await new BlockbookAdapter(engine, {
            type: 'blockbook',
            servers
          }).fetchTokenBalance(null, retries)
      },
      {
        name: 'BlockchairAdapter.fetchTokenBalance',
        run: async (engine, retries) =>
          await new BlockchairAdapter(engine, {
            type: 'blockchair',
            servers
          }).fetchTokenBalance(null, retries)
      }
    ]

    for (const { name, run } of rows) {
      it(name, async function () {
        const { engine } = await makeEngine()
        let calls = 0
        engine.engineFetch = async () => {
          ++calls
          throw new RateLimitError('slow down')
        }

        // One retry, which is no adapter's own limit:
        const rejection = expectRejection(run(engine, 1))
        await releaseBackoffs(rejection)
        await rejection

        // The first call, the backoff's own first call, then one retry:
        assert.equal(calls, 3)
      })
    }
  })
})
