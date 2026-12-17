import type { ApiPromise } from '@polkadot/api'
import { assert } from 'chai'
import {
  asMaybeNetworkError,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeIo,
  EdgeSpendInfo,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { snooze } from '../../src/common/utils'
import { liberland } from '../../src/polkadot/info/liberlandInfo'
import { PolkadotEngine } from '../../src/polkadot/PolkadotEngine'
import { ApiAttempt, PolkadotTools } from '../../src/polkadot/PolkadotTools'
import type { PolkadotNetworkInfo } from '../../src/polkadot/polkadotTypes'
import { fakeLog } from '../fake/fakeLog'

/** The ed25519 key with this seed signs for `ADDRESS`. */
const PRIVATE_KEY = '07'.repeat(32)
const ADDRESS = '5HMuAqymF33H73ZiBpmZ3TigFzHCopV9doyb9UfQdyDgZMUp'
const RECIPIENT = '5FHneW46xGXgs5mUiveU9sbTyGBzmstUspZC92UhjJM694ty'
const BALANCE = '100000000000000'

/** How long the tests let a spend wait for the node connection. */
const WAIT_MS = 50

interface FakeNode {
  api: ApiPromise
  /** Drops or restores the socket; restoring tells `once('connected')`. */
  setConnected: (connected: boolean) => void
  /** How many fee estimates the engine asked this node for. */
  feeQueries: () => number
  /** How many `connected` listeners are attached right now. */
  listeners: () => number
}

/** A node API stand-in that answers the calls a spend makes. */
function makeFakeNode(): FakeNode {
  let connected = true
  let feeQueries = 0
  const listeners = new Set<() => void>()

  const transfer = {
    paymentInfo: async () => {
      ++feeQueries
      return { partialFee: { toString: () => '200000000' } }
    },
    addSignature: () => {},
    toHex: () => '0xsigned'
  }
  // Payload building is polkadot.js internals, so it is stubbed:
  const payload = {
    toPayload: () => ({}),
    sign: () => ({ signature: '0x00' })
  }
  const api = {
    get isConnected() {
      return connected
    },
    once: (type: string, listener: () => void) => {
      if (type === 'connected') listeners.add(listener)
    },
    off: (type: string, listener: () => void) => {
      if (type === 'connected') listeners.delete(listener)
    },
    consts: {
      balances: { existentialDeposit: { toString: () => '1000000000' } }
    },
    createType: () => payload,
    genesisHash: '0x00',
    runtimeVersion: {},
    extrinsicVersion: 4,
    query: {
      system: {
        account: async () => ({
          nonce: { toNumber: () => 0 },
          data: { free: { toString: () => BALANCE } }
        })
      }
    },
    rpc: {
      author: {
        submitExtrinsic: async () => ({ toHex: () => '0x1234' })
      },
      chain: {
        getBlock: async () => ({
          block: { header: { number: { toNumber: () => 1 } } }
        })
      }
    },
    tx: {
      balances: { transferKeepAlive: async () => transfer }
    },
    disconnect: async () => {
      connected = false
    }
  } as unknown as ApiPromise

  return {
    api,
    setConnected(value) {
      connected = value
      if (!value) return
      for (const listener of [...listeners]) {
        listeners.delete(listener)
        listener()
      }
    },
    feeQueries: () => feeQueries,
    listeners: () => listeners.size
  }
}

interface FakeTools {
  tools: PolkadotTools
  /** How many node connections the tools started. */
  creates: () => number
  /**
   * Finishes the oldest pending node connection with this API. Stopped
   * connections give up first, as the real ones do on their next timeout.
   */
  connect: (api: ApiPromise) => void
  /** Lets every stopped connection give up. */
  giveUp: () => void
}

interface FakeWallet extends FakeTools {
  engine: PolkadotEngine
}

/** Builds Liberland tools whose node connections the test finishes by hand. */
function makeFakeTools(): FakeTools {
  const tools = new PolkadotTools(makeEnv(makeFakeIo()))
  const pending: Array<{
    attempt: ApiAttempt
    resolve: (api: ApiPromise) => void
    reject: (error: Error) => void
  }> = []
  let creates = 0
  tools.createApi = async (
    attempt: ApiAttempt = { api: undefined, stopped: false }
  ) => {
    ++creates
    return await new Promise<ApiPromise>((resolve, reject) =>
      pending.push({ attempt, resolve, reject })
    )
  }

  const giveUp = (): void => {
    for (const entry of pending.filter(entry => entry.attempt.stopped)) {
      pending.splice(pending.indexOf(entry), 1)
      entry.reject(new Error('Stopped opening a node connection'))
    }
  }

  return {
    tools,
    creates: () => creates,
    giveUp,
    connect(api) {
      giveUp()
      const next = pending.shift()
      if (next == null) throw new Error('No connection is being created')
      next.attempt.api = api
      next.resolve(api)
    }
  }
}

function makeEnv(io: EdgeIo): PluginEnvironment<PolkadotNetworkInfo> {
  const { currencyInfo } = liberland({
    infoPayload: {},
    initOptions: {},
    io,
    log: fakeLog,
    nativeIo: {},
    pluginDisklet: io.disklet
  })

  const networkInfo: PolkadotNetworkInfo = {
    rpcNodes: ['wss://rpc.test'],
    ss58Format: 42,
    subscanBaseUrls: [],
    subscanQueryLimit: 100,
    partialFeeOffsetMultiplier: '2',
    lengthFeePerByte: '76800000',
    liberlandScanUrl: undefined
  }
  return {
    builtinTokens: {},
    currencyInfo,
    initOptions: {},
    io,
    log: fakeLog,
    networkInfo
  } as unknown as PluginEnvironment<PolkadotNetworkInfo>
}

/**
 * Builds a loaded Liberland engine for wallet-1 on these tools. Polling
 * loops never run, since the tests do not start the engine unless they
 * say so.
 */
async function makeFakeEngine(tools: PolkadotTools): Promise<PolkadotEngine> {
  const io = makeFakeIo()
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
    lightMode: true,
    log: fakeLog,
    seenTxCheckpoint: '0',
    userSettings: {},
    walletLocalDisklet: io.disklet,
    walletLocalEncryptedDisklet: io.disklet,
    walletSettings: {}
  }

  const engine = new PolkadotEngine(
    makeEnv(io),
    tools,
    { id: 'wallet-1', type: 'wallet:liberland', keys: { publicKey: ADDRESS } },
    engineOptions
  )
  await engine.loadEngine()
  engine.apiConnectWaitMs = WAIT_MS
  engine.updateBalance(null, BALANCE)
  return engine
}

/** Builds a loaded Liberland engine whose node connection the test finishes by hand. */
async function makeFakeWallet(): Promise<FakeWallet> {
  const fakeTools = makeFakeTools()
  const engine = await makeFakeEngine(fakeTools.tools)
  return { ...fakeTools, engine }
}

const spendInfo: EdgeSpendInfo = {
  tokenId: null,
  spendTargets: [{ publicAddress: RECIPIENT, nativeAmount: '1000000000000' }]
}

/** Resolves with what the promise threw, or fails if it did not throw. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error: unknown) {
    return error
  }
  throw new Error('Expected a rejection')
}

function assertNetworkError(error: unknown): void {
  const networkError = asMaybeNetworkError(error)
  assert.isDefined(networkError, String(error))
  assert.strictEqual(
    networkError?.message,
    'Unable to connect to the Liberland network. Wait for the wallet to connect, then try again.'
  )
}

describe('PolkadotEngine spending before the node connects', function () {
  it('reports the network as unreachable when the connection never finishes', async function () {
    const { engine } = await makeFakeWallet()
    const starting = engine.startEngine()

    assertNetworkError(await rejection(engine.makeSpend(spendInfo)))
    assertNetworkError(await rejection(engine.getMaxSpendable(spendInfo)))
    assert.isFalse(engine.engineOn)
    starting.catch(() => {})
  })

  it('spends once the connection finishes inside the wait', async function () {
    const { engine, connect } = await makeFakeWallet()
    engine.apiConnectWaitMs = 1000
    const node = makeFakeNode()
    const starting = engine.startEngine()

    const spend = engine.makeSpend(spendInfo)
    const max = engine.getMaxSpendable(spendInfo)
    await snooze(10)
    connect(node.api)

    const tx = await spend
    assert.strictEqual(tx.nativeAmount, '-1000046400000')
    assert.match(await max, /^\d+$/)
    await starting
    await engine.killEngine()
  })

  it('spends at once when already connected', async function () {
    const { engine, connect } = await makeFakeWallet()
    engine.apiConnectWaitMs = 60000
    const node = makeFakeNode()
    const starting = engine.startEngine()
    connect(node.api)
    await starting

    const tx = await engine.makeSpend(spendInfo)
    assert.strictEqual(tx.nativeAmount, '-1000046400000')
    assert.strictEqual(node.listeners(), 0)
    await engine.killEngine()
  })

  it('waits for an engine that was never started', async function () {
    const { engine, connect } = await makeFakeWallet()
    assertNetworkError(await rejection(engine.makeSpend(spendInfo)))

    engine.apiConnectWaitMs = 1000
    const node = makeFakeNode()
    const spend = engine.makeSpend(spendInfo)
    const starting = engine.startEngine()
    connect(node.api)
    await starting

    const tx = await spend
    assert.strictEqual(tx.nativeAmount, '-1000046400000')
    await engine.killEngine()
  })

  it('waits for a dropped socket to reconnect', async function () {
    const { engine, connect } = await makeFakeWallet()
    const node = makeFakeNode()
    const starting = engine.startEngine()
    connect(node.api)
    await starting

    node.setConnected(false)
    engine.apiConnectWaitMs = 1000
    const spend = engine.makeSpend(spendInfo)
    await snooze(10)
    node.setConnected(true)

    const tx = await spend
    assert.strictEqual(tx.nativeAmount, '-1000046400000')
    assert.strictEqual(node.listeners(), 0)
    await engine.killEngine()
  })

  it('opens a new connection when a dropped socket stays down', async function () {
    const { engine, connect, creates, tools } = await makeFakeWallet()
    const staleNode = makeFakeNode()
    const starting = engine.startEngine()
    connect(staleNode.api)
    await starting

    staleNode.setConnected(false)
    assertNetworkError(await rejection(engine.makeSpend(spendInfo)))
    assert.strictEqual(staleNode.listeners(), 0)
    assert.strictEqual(creates(), 2)
    assert.isUndefined(tools.polkadotApi)

    // Calls that time out while the new connection opens share it:
    assertNetworkError(await rejection(engine.makeSpend(spendInfo)))
    assert.strictEqual(creates(), 2)

    engine.apiConnectWaitMs = 1000
    const spend = engine.makeSpend(spendInfo)
    await snooze(10)
    const node = makeFakeNode()
    connect(node.api)

    const tx = await spend
    assert.strictEqual(tx.nativeAmount, '-1000046400000')
    assert.strictEqual(node.feeQueries(), 1)
    assert.strictEqual(staleNode.listeners(), 0)
    assert.strictEqual(tools.polkadotApi, node.api)
    await engine.killEngine()
  })

  it('stops opening a new connection after a kill', async function () {
    const { engine, connect, creates, giveUp, tools } = await makeFakeWallet()
    const staleNode = makeFakeNode()
    const starting = engine.startEngine()
    connect(staleNode.api)
    await starting

    staleNode.setConnected(false)
    assertNetworkError(await rejection(engine.makeSpend(spendInfo)))
    assert.isDefined(tools.polkadotApiPromise)
    await engine.killEngine()
    giveUp()
    await snooze(10)

    assert.strictEqual(creates(), 2)
    assert.strictEqual(tools.polkadotApiSubscribers.size, 0)
    assert.isUndefined(tools.polkadotApi)
    assert.isUndefined(tools.polkadotApiPromise)
  })

  it('keeps the next login connected when the old login logs out mid-renewal', async function () {
    // The tools outlive a logout, and the next login's engine has the
    // same wallet id:
    const { engine, connect, creates, tools } = await makeFakeWallet()
    const staleNode = makeFakeNode()
    const firstStart = engine.startEngine()
    connect(staleNode.api)
    await firstStart

    // The node goes down and the old login starts opening a new connection:
    staleNode.setConnected(false)
    assertNetworkError(await rejection(engine.makeSpend(spendInfo)))
    await engine.killEngine()

    // The next login starts, then the node answers:
    const nextEngine = await makeFakeEngine(tools)
    nextEngine.apiConnectWaitMs = 1000
    const nextStart = nextEngine.startEngine()
    const node = makeFakeNode()
    connect(node.api)
    await nextStart
    await snooze(10)

    assert.isTrue(node.api.isConnected)
    assert.strictEqual(tools.polkadotApi, node.api)
    assert.strictEqual(tools.polkadotApiSubscribers.size, 1)
    assert.strictEqual(creates(), 3)
    const tx = await nextEngine.makeSpend(spendInfo)
    assert.strictEqual(tx.nativeAmount, '-1000046400000')

    // Logging out again closes the connection:
    await nextEngine.killEngine()
    assert.isFalse(node.api.isConnected)
    assert.strictEqual(tools.polkadotApiSubscribers.size, 0)
  })

  it('gives a restart a new connection after a kill', async function () {
    const { engine, connect, creates, tools } = await makeFakeWallet()
    const staleNode = makeFakeNode()
    const firstStart = engine.startEngine()
    connect(staleNode.api)
    await firstStart

    staleNode.setConnected(false)
    assertNetworkError(await rejection(engine.makeSpend(spendInfo)))
    // What `resyncBlockchain` does while the new connection opens:
    await engine.killEngine()
    const secondStart = engine.startEngine()
    const node = makeFakeNode()
    connect(node.api)
    await secondStart
    await snooze(10)

    const tx = await engine.makeSpend(spendInfo)
    assert.strictEqual(tx.nativeAmount, '-1000046400000')
    // The kill stopped the renewal, so the restart opened its own:
    assert.strictEqual(creates(), 3)
    assert.isTrue(node.api.isConnected)
    assert.strictEqual(tools.polkadotApiSubscribers.size, 1)
    await engine.killEngine()
  })

  it('tries again when the new connection fails', async function () {
    const { engine, connect, creates, tools } = await makeFakeWallet()
    const staleNode = makeFakeNode()
    const starting = engine.startEngine()
    connect(staleNode.api)
    await starting

    const create = tools.createApi.bind(tools)
    let failNext = true
    tools.createApi = async (attempt?: ApiAttempt) => {
      if (!failNext) return await create(attempt)
      failNext = false
      throw new Error('boom')
    }
    staleNode.setConnected(false)
    assertNetworkError(await rejection(engine.makeSpend(spendInfo)))
    await snooze(10)
    assertNetworkError(await rejection(engine.makeSpend(spendInfo)))

    engine.apiConnectWaitMs = 1000
    const spend = engine.makeSpend(spendInfo)
    await snooze(10)
    const node = makeFakeNode()
    connect(node.api)
    const tx = await spend
    assert.strictEqual(tx.nativeAmount, '-1000046400000')
    assert.strictEqual(creates(), 2)
    await engine.killEngine()
  })

  it('signs and broadcasts once connected', async function () {
    const { engine, connect } = await makeFakeWallet()
    engine.apiConnectWaitMs = 1000
    const node = makeFakeNode()
    const starting = engine.startEngine()
    connect(node.api)
    await starting

    // Below the existential deposit, so signing checks the recipient:
    const tx = await engine.makeSpend({
      tokenId: null,
      spendTargets: [{ publicAddress: RECIPIENT, nativeAmount: '1000' }]
    })
    const signed = await engine.signTx(tx, { liberlandKey: PRIVATE_KEY })
    assert.strictEqual(signed.signedTx, '0xsigned')
    const broadcast = await engine.broadcastTx(signed)
    assert.strictEqual(broadcast.txid, '0x1234')
    await engine.killEngine()
  })

  it('does not use the API of a killed engine', async function () {
    const { engine, connect } = await makeFakeWallet()
    const node = makeFakeNode()
    const starting = engine.startEngine()
    connect(node.api)
    await starting
    const tx = await engine.makeSpend(spendInfo)
    await engine.killEngine()

    const queries = node.feeQueries()
    assertNetworkError(await rejection(engine.makeSpend(spendInfo)))
    assertNetworkError(
      await rejection(engine.signTx(tx, { liberlandKey: PRIVATE_KEY }))
    )
    assertNetworkError(await rejection(engine.broadcastTx(tx)))
    assert.strictEqual(node.feeQueries(), queries)
  })

  it('gives a waiting spend the API of a restart', async function () {
    const { engine, connect, creates } = await makeFakeWallet()
    engine.apiConnectWaitMs = 1000
    const node = makeFakeNode()

    // What `resyncBlockchain` does, while the first connection is pending:
    const firstStart = engine.startEngine()
    const spend = engine.makeSpend(spendInfo)
    await engine.killEngine()
    const secondStart = engine.startEngine()
    connect(node.api)
    await firstStart
    await secondStart

    const tx = await spend
    assert.strictEqual(tx.nativeAmount, '-1000046400000')
    // The kill stopped the first connection, so the restart opened its own:
    assert.strictEqual(creates(), 2)
    assert.isTrue(engine.engineOn)
    await engine.killEngine()
  })

  it('gives a spend waiting on a dropped socket the API of a restart', async function () {
    const { engine, connect } = await makeFakeWallet()
    engine.apiConnectWaitMs = 1000
    const droppedNode = makeFakeNode()
    const firstStart = engine.startEngine()
    connect(droppedNode.api)
    await firstStart

    droppedNode.setConnected(false)
    const spend = engine.makeSpend(spendInfo)
    await snooze(10)
    // What `resyncBlockchain` does while the spend waits:
    await engine.killEngine()
    const node = makeFakeNode()
    const secondStart = engine.startEngine()
    connect(node.api)
    await secondStart

    const tx = await spend
    assert.strictEqual(tx.nativeAmount, '-1000046400000')
    assert.strictEqual(droppedNode.listeners(), 0)
    await engine.killEngine()
  })

  it('stays off when killed while connecting', async function () {
    const { engine, creates, giveUp, tools } = await makeFakeWallet()

    const starting = engine.startEngine()
    await engine.killEngine()
    giveUp()
    await starting

    assert.isFalse(engine.engineOn)
    assert.strictEqual(creates(), 1)
    assert.strictEqual(tools.polkadotApiSubscribers.size, 0)
    assert.isUndefined(tools.polkadotApiPromise)
  })
})
