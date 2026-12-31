import { assert } from 'chai'
import { describe, it } from 'mocha'

import type { XrpEngine } from '../../src/ripple/RippleEngine'
import { builtinTokens } from '../../src/ripple/rippleInfo'
import {
  hideXrplErrors,
  scaleTimers,
  useFakeRippled,
  waitUntil
} from '../fake/fakeRippled'
import { useRippleEngines } from '../fake/fakeRippleEngines'

const [TOKEN_ID] = Object.keys(builtinTokens)

describe('RippleEngine start', function () {
  this.timeout(30000)
  hideXrplErrors()
  const makeServer = useFakeRippled()
  scaleTimers()
  const makePlugin = useRippleEngines()

  const nap = async (ms: number): Promise<void> => {
    await new Promise(resolve => setTimeout(resolve, ms))
  }

  it('retries an offline start until a server answers', async function () {
    const server = await makeServer()
    await server.stop()
    const { warnings, makeWallet } = await makePlugin(server)

    const a = await makeWallet('a')
    await a.engine.startEngine()
    assert.isFalse(a.engine.engineOn)

    // A second wallet joins during the outage:
    const b = await makeWallet('b')
    await b.engine.startEngine()
    assert.isFalse(b.engine.engineOn)

    // Several attempts fail, and each wallet logs only its first failure:
    await waitUntil(() => warnings.length >= 4)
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
    await nap(100)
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

    await nap(150)
    await waitUntil(() => server.openSockets === 0)
    assert.equal(server.handshakes, 1)
    assert.isFalse(engine.engineOn)
    assert.deepEqual(heights, [])
    assert.deepEqual(server.commands, [])
    assert.deepEqual(errors, [])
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
      await nap(100)
      assert.isTrue(engine.engineOn)
      assert.isTrue(tools.rippleApi.isConnected())
      assert.equal(server.handshakes, 2)
      assert.equal(server.openSockets, 1)
      assert.deepEqual(errors, [])
    })
  }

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
    await nap(100)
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
