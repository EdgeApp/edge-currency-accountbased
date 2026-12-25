import { assert } from 'chai'
import {
  EdgeCurrencyEngineOptions,
  EdgeTokenId,
  EdgeTokenMap,
  makeFakeIo
} from 'edge-core-js'
import { ethers } from 'ethers'
import { createServer, IncomingMessage, Server, ServerResponse } from 'http'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'
import { AddressInfo } from 'net'
import fetch from 'node-fetch'

import { PluginEnvironment } from '../../src/common/innerPlugin'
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

/** What the server saw: a method, or a token's or the checker's address. */
type Ask = string

interface TestEngine {
  engine: EthereumEngine
  balances: Array<[EdgeTokenId, string]>
  syncRatios: number[]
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
  let failing: Set<Ask>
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

  async function answer(
    request: IncomingMessage,
    response: ServerResponse
  ): Promise<void> {
    // Only the explorer is asked with a GET:
    if (request.method === 'GET') {
      historyAsks.push(request.url ?? '')
      response.end(JSON.stringify({ status: '1', message: 'OK', result: [] }))
      return
    }

    let body = ''
    for await (const chunk of request) body += String(chunk)
    const rpcRequest: RpcRequest = JSON.parse(body)
    const ask = getAsk(rpcRequest)
    asks.push(ask)

    if (refuses(ask)) {
      response.writeHead(429)
      response.end('slow down')
      return
    }
    await holds(ask)
    const { id } = rpcRequest
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(
      JSON.stringify(
        failing.has(ask)
          ? { id, jsonrpc: '2.0', error: { code: -32000, message: 'broken' } }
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
    failing = new Set()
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
      hasBalanceChecker?: boolean
      hasExplorer?: boolean
      tokens?: EdgeTokenMap
    } = {}
  ): Promise<TestEngine> {
    const {
      hasBalanceChecker = false,
      hasExplorer = false,
      tokens = ONE_TOKEN
    } = opts
    const fakeIo = makeFakeIo()
    const { log, warnings } = makeRecordingLog()
    const balances: TestEngine['balances'] = []
    const syncRatios: number[] = []

    const networkAdapterConfigs: NetworkAdapterConfig[] = [
      {
        type: 'rpc',
        servers: [serverUrl],
        ethBalCheckerContract: hasBalanceChecker ? BALANCE_CHECKER : undefined
      }
    ]
    if (hasExplorer) {
      networkAdapterConfigs.push({
        type: 'evmscan',
        servers: [`${serverUrl}/etherscan`]
      })
    }

    const engineOpts: EdgeCurrencyEngineOptions = {
      callbacks: {
        ...fakeEngineCallbacks,
        onSyncStatusChanged({ totalRatio }) {
          syncRatios.push(totalRatio)
        },
        onTokenBalanceChanged(tokenId, balance) {
          balances.push([tokenId, balance])
        }
      },
      customTokens: tokens,
      enabledTokenIds: Object.keys(tokens),
      log,
      userSettings: {},
      walletLocalDisklet: fakeIo.disklet,
      walletLocalEncryptedDisklet: fakeIo.disklet,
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
      networkFees: {}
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
    return { engine, balances, syncRatios, warnings }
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
