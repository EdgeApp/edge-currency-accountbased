import { assert } from 'chai'
import { describe, it } from 'mocha'

import { snooze } from '../../src/common/utils'
import type { XrpEngine } from '../../src/ripple/RippleEngine'
import { builtinTokens } from '../../src/ripple/rippleInfo'
import { expectRejection } from '../expectRejection'
import { scaleTimers, useFakeRippled } from '../fake/fakeRippled'
import { useRippleEngines } from '../fake/fakeRippleEngines'
import { hideConsoleErrors } from '../fake/hideConsoleErrors'
import { waitUntil } from '../fake/waitUntil'

const [TOKEN_ID] = Object.keys(builtinTokens)

describe('RippleEngine start', function () {
  this.timeout(30000)
  hideConsoleErrors()
  const makeServer = useFakeRippled()
  scaleTimers()
  const makePlugin = useRippleEngines()

  it('retries an offline start until a server answers', async function () {
    const server = await makeServer()
    await server.stop()
    const { tools, warnings, makeWallet } = await makePlugin(server)

    const a = await makeWallet('a')
    await a.engine.startEngine()
    assert.isFalse(a.engine.engineOn)

    // A second wallet joins during the outage:
    const b = await makeWallet('b')
    await b.engine.startEngine()
    assert.isFalse(b.engine.engineOn)

    // Several attempts follow, and only the first failure is logged:
    const attempts = new Set<unknown>()
    await waitUntil(() => {
      if (tools.connection != null) attempts.add(tools.connection)
      return attempts.size >= 4
    })
    assert.lengthOf(warnings, 2)
    for (const { errors } of [a, b]) {
      assert.equal(errors.length, 1)
      assert.match(errors[0], /^Error connecting to server /)
    }

    await server.start()
    for (const { engine, heights } of [a, b]) {
      await waitUntil(() => heights.includes(90000))
      await waitUntil(() => engine.syncComplete)
      assert.isTrue(engine.engineOn)
    }
    assert.equal(server.handshakes, 1)
    assert.equal(server.openSockets, 1)
  })

  it('stops while the retry waits', async function () {
    const server = await makeServer()
    await server.stop()
    const { tools, warnings, makeWallet } = await makePlugin(server)
    const { engine } = await makeWallet('a')

    // Before the wallet asks again:
    await engine.startEngine()
    assert.isUndefined(tools.connection)
    await engine.killEngine()

    // After it asked again, while the attempt waits:
    await engine.startEngine()
    await waitUntil(() => tools.connection != null)
    await engine.killEngine()

    const failures = warnings.length
    await server.start()
    await snooze(100)
    assert.equal(server.handshakes, 0)
    assert.equal(warnings.length, failures)
    assert.isFalse(engine.engineOn)
  })

  it('stays stopped when the server answers late', async function () {
    const server = await makeServer()
    server.handshakeDelayMs = 50
    const { makeWallet } = await makePlugin(server)
    const { engine, errors, heights } = await makeWallet('a')

    const starting = engine.startEngine()
    await waitUntil(() => server.handshakes === 1)
    await engine.killEngine()
    await starting

    await snooze(150)
    await waitUntil(() => server.openSockets === 0)
    assert.equal(server.handshakes, 1)
    assert.isFalse(engine.engineOn)
    assert.deepEqual(heights, [])
    assert.deepEqual(server.commands, [])
    assert.deepEqual(errors, [])
  })

  it('stops in the same tick as it starts', async function () {
    const server = await makeServer()
    const { tools, makeWallet } = await makePlugin(server)
    const { engine, errors } = await makeWallet('a')
    const starting = engine.startEngine()
    await engine.killEngine()
    await starting
    await snooze(100)
    assert.equal(server.openSockets, 0)
    assert.isUndefined(tools.connection)
    assert.isFalse(engine.engineOn)
    assert.deepEqual(errors, [])
  })

  it('stays stopped when the attempt goes on for another wallet', async function () {
    const server = await makeServer()
    server.handshakeDelayMs = 50
    const { makeWallet } = await makePlugin(server)
    const a = await makeWallet('a')
    const b = await makeWallet('b')
    const starting = [a.engine.startEngine(), b.engine.startEngine()]
    await waitUntil(() => server.handshakes === 1)
    await a.engine.killEngine()
    await Promise.all(starting)
    await waitUntil(() => b.heights.length > 0)
    assert.isTrue(b.engine.engineOn)
    assert.isFalse(a.engine.engineOn)
    assert.deepEqual(a.heights, [])
    assert.equal(server.handshakes, 1)
  })

  for (const [name, restart] of [
    [
      'stop and a start',
      async (engine: XrpEngine) => {
        await engine.killEngine()
        await engine.startEngine()
      }
    ],
    [
      'resync',
      async (engine: XrpEngine) => {
        await engine.resyncBlockchain()
      }
    ]
  ] as const) {
    it(`finishes one start after a ${name} during the attempt`, async function () {
      const server = await makeServer()
      server.handshakeDelayMs = 50
      const { tools, makeWallet } = await makePlugin(server)
      const { engine, errors, heights } = await makeWallet('a')

      const starting = engine.startEngine()
      await waitUntil(() => server.handshakes === 1)
      await restart(engine)
      await starting

      await waitUntil(() => heights.length > 0)
      await snooze(100)
      assert.isTrue(engine.engineOn)
      assert.isTrue(tools.rippleApi.isConnected())
      assert.equal(server.handshakes, 2)
      assert.equal(server.openSockets, 1)
      assert.deepEqual(errors, [])
    })
  }

  it('keeps a new engine connected when an old one of the same wallet stops', async function () {
    const server = await makeServer()
    server.handshakeDelayMs = 50
    const { tools, makeWallet } = await makePlugin(server)
    const old = await makeWallet('a')
    const next = await makeWallet('a')

    // As after a logout and a login while the wallet connects:
    const oldStart = old.engine.startEngine()
    await waitUntil(() => server.handshakes === 1)
    const nextStart = next.engine.startEngine()
    await oldStart
    await old.engine.killEngine()
    await nextStart
    await waitUntil(() => next.heights.length > 0)
    assert.isTrue(next.engine.engineOn)
    assert.isTrue(tools.rippleApi.isConnected())
    assert.equal(server.handshakes, 1)

    // The new engine also comes back after an outage:
    const { rippleApi } = tools
    await server.stop()
    await waitUntil(() => !rippleApi.isConnected())
    await server.start()
    await next.engine.checkServerInfoInnerLoop()
    assert.isTrue(tools.rippleApi.isConnected())

    await next.engine.killEngine()
    await waitUntil(() => server.openSockets === 0)
    assert.deepEqual(tools.rippleApiSubscribers, {})
  })

  it('stays connected when a start follows a stop at once', async function () {
    const server = await makeServer()
    const { tools, makeWallet } = await makePlugin(server)
    const { engine } = await makeWallet('a')
    await engine.startEngine()
    const stopping = engine.killEngine()
    await engine.startEngine()
    await stopping
    await snooze(50)
    assert.isTrue(engine.engineOn)
    assert.isTrue(tools.rippleApi.isConnected())
    assert.equal(server.openSockets, 1)

    // Starting twice holds one subscription, so one stop ends it:
    await engine.startEngine()
    assert.lengthOf(Object.keys(tools.rippleApiSubscribers), 1)
    await engine.killEngine()
    await waitUntil(() => server.openSockets === 0)
  })

  it('resyncs while the retry waits', async function () {
    const server = await makeServer()
    await server.stop()
    const { makeWallet } = await makePlugin(server)
    const { engine, heights } = await makeWallet('a')
    await engine.startEngine()

    const resyncing = engine.resyncBlockchain()
    await server.start()
    await resyncing
    await waitUntil(() => heights.length > 0)
    await snooze(100)
    assert.isTrue(engine.engineOn)
    assert.equal(server.handshakes, 1)
    assert.equal(server.openSockets, 1)
  })

  it('keeps one wallet polling when the other stops', async function () {
    const server = await makeServer()
    await server.stop()
    const { makeWallet } = await makePlugin(server)
    const a = await makeWallet('a')
    const b = await makeWallet('b')
    await Promise.all([a.engine.startEngine(), b.engine.startEngine()])
    await a.engine.killEngine()

    await server.start()
    await waitUntil(() => b.heights.length > 0)
    assert.isFalse(a.engine.engineOn)
    assert.deepEqual(a.heights, [])

    b.engine.walletLocalData.blockHeight = 0
    await b.engine.checkServerInfoInnerLoop()
    assert.equal(b.engine.getBlockHeight(), 90000)
    assert.equal(server.openSockets, 1)

    await b.engine.killEngine()
    await waitUntil(() => server.openSockets === 0)
  })

  it('checks a token enabled during the outage once connected', async function () {
    const server = await makeServer()
    await server.stop()
    const { tools, makeWallet } = await makePlugin(server)
    const { engine, unactivated } = await makeWallet('a')
    await engine.startEngine()

    // The attempt that waits must not hold the call up:
    await waitUntil(() => tools.connection != null && tools.retryWait != null)
    const { connection } = tools
    await engine.changeEnabledTokenIds([TOKEN_ID])
    assert.isTrue(tools.connection === connection)
    assert.deepEqual(unactivated, [])

    await server.start()
    await waitUntil(() => unactivated.length > 0)
    assert.deepEqual(unactivated, [[TOKEN_ID]])
  })

  it('says that it is not connected when a spend needs a server', async function () {
    const server = await makeServer()
    await server.stop()
    const { makeWallet } = await makePlugin(server)
    const { engine } = await makeWallet('a')
    await engine.startEngine()

    const message = 'Error: The wallet is not connected to an XRP server yet'
    const transaction: any = { signedTx: '00' }
    const activation: any = {
      tokenId: null,
      spendTargets: [],
      otherParams: { activateTokenId: TOKEN_ID }
    }
    const swap: any = {
      type: 'MakeTxDexSwap',
      fromNativeAmount: '1',
      toNativeAmount: '1',
      toTokenId: TOKEN_ID
    }
    await expectRejection(engine.broadcastTx(transaction), message)
    await expectRejection(engine.checkTrustLines('r', TOKEN_ID), message)
    await expectRejection(engine.makeSpend(activation), message)
    await expectRejection(engine.otherMethods.makeTx(swap), message)
  })

  it('logs a start that fails after connecting', async function () {
    const server = await makeServer()
    await server.stop()
    const { makeWallet } = await makePlugin(server)
    const { engine, errors } = await makeWallet('a')
    await engine.startEngine()
    ;(engine as any).addToLoop = () => {
      throw new Error('no loops')
    }

    await server.start()
    await waitUntil(() => errors.length > 1)
    assert.match(errors[1], /^Error starting the engine: +Error: no loops/)
  })
})
