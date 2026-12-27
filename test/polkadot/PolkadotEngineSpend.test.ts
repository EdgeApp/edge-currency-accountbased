import { assert } from 'chai'
import {
  asMaybeNetworkError,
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
import type { PolkadotTools } from '../../src/polkadot/PolkadotTools'
import type { PolkadotNetworkInfo } from '../../src/polkadot/polkadotTypes'
import { expectRejection } from '../expectRejection'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { fakeLog, makeRecordingLog } from '../fake/fakeLog'
import {
  FakePolkadotNode,
  makeFakePolkadotNode,
  makeFakePolkadotTools
} from '../fake/fakePolkadotNode'

/** The ed25519 key with this seed signs for `ADDRESS`. */
const PRIVATE_KEY = '07'.repeat(32)
const ADDRESS = '5HMuAqymF33H73ZiBpmZ3TigFzHCopV9doyb9UfQdyDgZMUp'
const RECIPIENT = '5FHneW46xGXgs5mUiveU9sbTyGBzmstUspZC92UhjJM694ty'
const BALANCE = '100000000000000'

/** How long the tests let a spend wait for the node connection. */
const WAIT_MS = 50

interface FakeNonce {
  toNumber: () => number
}

interface FakeNode extends FakePolkadotNode {
  /** How many fee estimates the engine asked this node for. */
  feeQueries: () => number
  /** Makes every later node call reject with this error, or work again. */
  failCalls: (error?: Error) => void
  /** The nonce of each payload built for signing. */
  signedNonces: number[]
  /** What the node reports about the account. */
  account: { balance: string; nonce: number }
}

/** A node API stand-in that answers the calls a spend makes. */
function makeFakeNode(): FakeNode {
  const account = { balance: BALANCE, nonce: 0 }
  const signedNonces: number[] = []
  let feeQueries = 0
  let callError: Error | undefined
  const answer = async <T>(value: T): Promise<T> => {
    if (callError != null) throw callError
    return value
  }

  const transfer = {
    paymentInfo: async () => {
      ++feeQueries
      return await answer({ partialFee: { toString: () => '200000000' } })
    },
    addSignature: () => {},
    toHex: () => '0xsigned'
  }
  // Payload building is polkadot.js internals, so it is stubbed:
  const payload = {
    toPayload: () => ({}),
    sign: () => ({ signature: '0x00' })
  }
  const node = makeFakePolkadotNode({
    createType(type: string, fields: { nonce: FakeNonce }) {
      if (type === 'SignerPayload') signedNonces.push(fields.nonce.toNumber())
      return payload
    },
    genesisHash: '0x00',
    runtimeVersion: {},
    extrinsicVersion: 4,
    query: {
      system: {
        account: async () =>
          await answer({
            nonce: { toNumber: () => account.nonce },
            data: { free: { toString: () => account.balance } }
          })
      }
    },
    rpc: {
      author: {
        submitExtrinsic: async () => await answer({ toHex: () => '0x1234' })
      },
      chain: {
        getBlock: async () =>
          await answer({
            block: { header: { number: { toNumber: () => 1 } } }
          })
      }
    },
    tx: {
      balances: { transferKeepAlive: async () => transfer }
    }
  })

  return {
    ...node,
    account,
    signedNonces,
    failCalls(error) {
      callError = error
    },
    feeQueries: () => feeQueries
  }
}

interface FakeWallet {
  engine: PolkadotEngine
  tools: PolkadotTools
  /** Every node API the tools made, oldest first. */
  nodes: FakeNode[]
}

/** Builds Liberland tools whose node connections the test finishes by hand. */
function makeFakeTools(): { tools: PolkadotTools; nodes: FakeNode[] } {
  return makeFakePolkadotTools(makeEnv(makeFakeIo()), makeFakeNode)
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
  const engineOptions: EdgeCurrencyEngineOptions = {
    callbacks: fakeEngineCallbacks,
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
  const { nodes, tools } = makeFakeTools()
  const engine = await makeFakeEngine(tools)
  return { engine, nodes, tools }
}

/** Builds a started engine that is connected to its first node. */
async function makeConnectedWallet(): Promise<FakeWallet> {
  const wallet = await makeFakeWallet()
  await wallet.engine.startEngine()
  wallet.nodes[0].connect()
  return wallet
}

const spendInfo: EdgeSpendInfo = {
  tokenId: null,
  spendTargets: [{ publicAddress: RECIPIENT, nativeAmount: '1000000000000' }]
}

function assertNetworkError(error: unknown): void {
  const networkError = asMaybeNetworkError(error)
  assert.isDefined(networkError, String(error))
  assert.strictEqual(
    networkError?.message,
    'Unable to connect to the Liberland network. Wait for the wallet to connect, then try again.'
  )
}

/** What the spend in `spendInfo` costs with the fake node's fee. */
const SPEND_TOTAL = '-1000046400000'

describe('PolkadotEngine spending before the node connects', function () {
  it('reports the network as unreachable when the node never answers', async function () {
    const { engine, nodes } = await makeFakeWallet()
    await engine.startEngine()
    // Core stops an engine only after its start resolves:
    assert.isTrue(engine.engineOn)

    assertNetworkError(await expectRejection(engine.makeSpend(spendInfo)))
    assertNetworkError(await expectRejection(engine.getMaxSpendable(spendInfo)))

    await engine.killEngine()
    assert.isFalse(engine.engineOn)
    assert.isTrue(nodes[0].isDisconnected())
  })

  it('spends once the connection finishes inside the wait', async function () {
    const { engine, nodes } = await makeFakeWallet()
    engine.apiConnectWaitMs = 1000
    await engine.startEngine()

    const spend = engine.makeSpend(spendInfo)
    const max = engine.getMaxSpendable(spendInfo)
    await snooze(10)
    nodes[0].connect()

    assert.strictEqual((await spend).nativeAmount, SPEND_TOTAL)
    assert.match(await max, /^\d+$/)
    await engine.killEngine()
  })

  it('spends at once when already connected', async function () {
    const { engine } = await makeConnectedWallet()
    engine.apiConnectWaitMs = 60000
    const tx = await engine.makeSpend(spendInfo)
    assert.strictEqual(tx.nativeAmount, SPEND_TOTAL)
    await engine.killEngine()
  })

  it('waits for an engine that was never started', async function () {
    const { engine, nodes } = await makeFakeWallet()
    assertNetworkError(await expectRejection(engine.makeSpend(spendInfo)))

    engine.apiConnectWaitMs = 1000
    const spend = engine.makeSpend(spendInfo)
    await engine.startEngine()
    nodes[0].connect()
    assert.strictEqual((await spend).nativeAmount, SPEND_TOTAL)
    await engine.killEngine()
  })

  it('waits for a dropped socket to reconnect', async function () {
    const { engine, nodes } = await makeConnectedWallet()
    nodes[0].drop()
    engine.apiConnectWaitMs = 1000
    const spend = engine.makeSpend(spendInfo)
    await snooze(10)
    nodes[0].connect()
    assert.strictEqual((await spend).nativeAmount, SPEND_TOTAL)
    await engine.killEngine()
  })

  it('spends through a new connection when a dropped socket stays down', async function () {
    const { engine, nodes, tools } = await makeFakeWallet()
    tools.apiOpenWaitMs = 20
    await engine.startEngine()
    nodes[0].connect()
    nodes[0].drop()

    engine.apiConnectWaitMs = 1000
    const spend = engine.makeSpend(spendInfo)
    while (nodes.length < 2) await snooze(5)
    const fresh = nodes[nodes.length - 1]
    fresh.connect()

    assert.strictEqual((await spend).nativeAmount, SPEND_TOTAL)
    assert.strictEqual(fresh.feeQueries(), 1)
    assert.strictEqual(nodes[0].feeQueries(), 0)
    await engine.killEngine()
  })

  it('keeps the next login connected when the old login logs out', async function () {
    // The tools outlive a logout, and the next login's engine has the
    // same wallet id:
    const { engine, nodes, tools } = await makeConnectedWallet()
    const nextEngine = await makeFakeEngine(tools)
    await nextEngine.startEngine()
    await engine.killEngine()

    assert.isFalse(nodes[0].isDisconnected())
    const tx = await nextEngine.makeSpend(spendInfo)
    assert.strictEqual(tx.nativeAmount, SPEND_TOTAL)
    await nextEngine.killEngine()
    assert.isTrue(nodes[0].isDisconnected())
  })

  it('does not use the API of a killed engine', async function () {
    const { engine, nodes, tools } = await makeConnectedWallet()
    // A sibling wallet holds the shared connection open:
    const sibling = await makeFakeEngine(tools)
    await sibling.startEngine()
    const tx = await engine.makeSpend(spendInfo)
    await engine.killEngine()

    const queries = nodes[0].feeQueries()
    assertNetworkError(await expectRejection(engine.makeSpend(spendInfo)))
    assertNetworkError(
      await expectRejection(engine.signTx(tx, { liberlandKey: PRIVATE_KEY }))
    )
    assertNetworkError(await expectRejection(engine.broadcastTx(tx)))
    assert.strictEqual(nodes[0].feeQueries(), queries)
    await sibling.killEngine()
  })

  it('gives a waiting spend the API of a restart', async function () {
    const { engine, nodes } = await makeFakeWallet()
    engine.apiConnectWaitMs = 1000
    await engine.startEngine()
    const spend = engine.makeSpend(spendInfo)
    await engine.killEngine()
    await engine.startEngine()
    nodes[1].connect()

    assert.strictEqual((await spend).nativeAmount, SPEND_TOTAL)
    assert.isTrue(nodes[0].isDisconnected())
    assert.isTrue(engine.engineOn)
    await engine.killEngine()
  })

  it('keeps its connection when restarted in the tick it stops', async function () {
    const { engine, nodes } = await makeConnectedWallet()
    const killing = engine.killEngine()
    await engine.startEngine()
    await killing
    nodes[1].connect()

    const tx = await engine.makeSpend(spendInfo)
    assert.strictEqual(tx.nativeAmount, SPEND_TOTAL)
    await engine.killEngine()
    assert.isTrue(nodes[1].isDisconnected())
  })

  it('stays off when killed during a resync', async function () {
    const { engine, nodes } = await makeConnectedWallet()
    // A logout that lands while the resync clears the cache:
    Object.assign(engine, {
      clearBlockchainCache: async () => await engine.killEngine()
    })
    await engine.resyncBlockchain()

    assert.isFalse(engine.engineOn)
    assert.strictEqual(nodes.length, 1)
    assert.isTrue(nodes[0].isDisconnected())
  })
})

describe('PolkadotEngine node calls', function () {
  const smallSpend: EdgeSpendInfo = {
    tokenId: null,
    spendTargets: [{ publicAddress: RECIPIENT, nativeAmount: '1000' }]
  }
  const dropError = new Error(
    'disconnected from wss://rpc.test: 1006:: Abnormal Closure'
  )

  it('signs and broadcasts once connected', async function () {
    const { engine } = await makeConnectedWallet()
    // Below the existential deposit, so signing checks the recipient:
    const tx = await engine.makeSpend(smallSpend)
    const signed = await engine.signTx(tx, { liberlandKey: PRIVATE_KEY })
    assert.strictEqual(signed.signedTx, '0xsigned')
    const broadcast = await engine.broadcastTx(signed)
    assert.strictEqual(broadcast.txid, '0x1234')
    await engine.killEngine()
  })

  it('names the network when the connection drops during a call', async function () {
    const { engine, nodes } = await makeConnectedWallet()
    const tx = await engine.makeSpend(smallSpend)
    nodes[0].failCalls(dropError)

    assertNetworkError(await expectRejection(engine.makeSpend(spendInfo)))
    assertNetworkError(await expectRejection(engine.getMaxSpendable(spendInfo)))
    // The recipient check cannot pass on an unknown balance:
    assertNetworkError(
      await expectRejection(engine.signTx(tx, { liberlandKey: PRIVATE_KEY }))
    )
    await engine.killEngine()
  })

  it('does not suggest a retry when the connection drops during a broadcast', async function () {
    const { engine, nodes } = await makeConnectedWallet()
    const tx = await engine.makeSpend(spendInfo)
    nodes[0].failCalls(dropError)

    const error = asMaybeNetworkError(
      await expectRejection(engine.broadcastTx(tx))
    )
    assert.strictEqual(
      error?.message,
      'Lost the connection to the Liberland network while sending. The transaction may still go through.'
    )
    await engine.killEngine()
  })

  it('passes a rejection from the node through', async function () {
    const { engine, nodes } = await makeConnectedWallet()
    const tx = await engine.makeSpend(spendInfo)
    const rejected = new Error('1010: Invalid Transaction: Payment')
    nodes[0].failCalls(rejected)
    assert.strictEqual(await expectRejection(engine.broadcastTx(tx)), rejected)
    await engine.killEngine()
  })

  it('signs with the nonce the node reports now', async function () {
    // The node comes back between two balance polls:
    const { engine, nodes } = await makeConnectedWallet()
    nodes[0].account.nonce = 7
    const tx = await engine.makeSpend(spendInfo)
    await engine.signTx(tx, { liberlandKey: PRIVATE_KEY })
    assert.deepEqual(nodes[0].signedNonces, [7])

    nodes[0].failCalls(dropError)
    assertNetworkError(
      await expectRejection(engine.signTx(tx, { liberlandKey: PRIVATE_KEY }))
    )
    await engine.killEngine()
  })

  it('replaces a connection that stops answering', async function () {
    const { engine, nodes } = await makeConnectedWallet()
    nodes[0].failCalls(
      new Error('No response received from RPC endpoint in 60s')
    )
    assertNetworkError(await expectRejection(engine.makeSpend(spendInfo)))
    assert.isTrue(nodes[0].isDisconnected())

    nodes[1].connect()
    const tx = await engine.makeSpend(spendInfo)
    assert.strictEqual(tx.nativeAmount, SPEND_TOTAL)
    await engine.killEngine()
  })

  it('ignores a poll reply that arrives after a stop', async function () {
    const { engine, nodes, tools } = await makeFakeWallet()
    // A sibling wallet holds the shared connection open:
    const sibling = await makeFakeEngine(tools)
    await sibling.startEngine()
    nodes[0].connect()
    tools.connectApi(engine)
    engine.engineOn = true
    nodes[0].account.balance = '5'

    const heightBefore = engine.walletLocalData.blockHeight
    const polls = Promise.all([
      engine.queryBalance(),
      engine.queryBlockheight()
    ])
    // Let both polls reach the node:
    await Promise.resolve()
    await Promise.resolve()
    await engine.killEngine()
    await polls
    assert.strictEqual(engine.getBalance({ tokenId: null }), BALANCE)
    assert.strictEqual(engine.walletLocalData.blockHeight, heightBefore)
    await sibling.killEngine()
  })

  it('uses a poll reply that a resync overtakes', async function () {
    const { engine, nodes } = await makeFakeWallet()
    engine.apiConnectWaitMs = 1000
    await engine.startEngine()
    // The first polls wait for the node while the wallet resyncs:
    await engine.resyncBlockchain()
    assert.strictEqual(engine.getBalance({ tokenId: null }), '0')
    nodes[1].connect()
    await snooze(20)

    assert.strictEqual(engine.getBalance({ tokenId: null }), BALANCE)
    assert.strictEqual(engine.walletLocalData.blockHeight, 1)
    await engine.killEngine()
  })

  it('logs nothing for a poll that a stop interrupts', async function () {
    const { engine, nodes } = await makeFakeWallet()
    const { errors, log } = makeRecordingLog()
    engine.log = log
    await engine.startEngine()
    nodes[0].failCalls(dropError)
    nodes[0].connect()
    await engine.killEngine()
    await snooze(20)
    assert.deepEqual(errors, [])
  })

  for (const name of ['queryBalance', 'queryBlockheight'] as const) {
    it(`logs a repeated ${name} failure once`, async function () {
      const { engine, nodes, tools } = await makeFakeWallet()
      const { errors, log } = makeRecordingLog()
      engine.log = log
      tools.connectApi(engine)
      engine.engineOn = true
      nodes[0].connect()

      nodes[0].failCalls(new Error('rate limited'))
      await engine[name]()
      await engine[name]()
      assert.deepEqual(errors, [
        `${name} failed with error: Error: rate limited`
      ])
      nodes[0].failCalls(new Error('busy'))
      await engine[name]()
      assert.strictEqual(errors.length, 2)

      // A success starts over:
      nodes[0].failCalls()
      await engine[name]()
      nodes[0].failCalls(new Error('busy'))
      await engine[name]()
      assert.strictEqual(errors.length, 3)
      await engine.killEngine()
    })
  }
})
