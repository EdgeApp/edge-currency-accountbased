import { assert } from 'chai'
import { describe, it } from 'mocha'
import type { Client } from 'xrpl'

import { snooze } from '../../src/common/utils'
import { HANDSHAKE_LIMIT_MS } from '../../src/ripple/rippleConnection'
import { expectRejection } from '../expectRejection'
import { scaleTimers, useFakeRippled } from '../fake/fakeRippled'
import { makeRipplePlugin } from '../fake/fakeRippleEngines'
import { hideConsoleErrors } from '../fake/hideConsoleErrors'
import { waitUntil } from '../fake/waitUntil'

/** The 10-second retry wait, as `scaleTimers` shortens it. */
const SHORT_WAIT_MS = 20

describe('RippleTools connection', function () {
  this.timeout(30000)
  hideConsoleErrors()
  const makeServer = useFakeRippled()
  scaleTimers()

  /** Has wallets ask again and again, until eleven attempts have failed. */
  const failElevenTimes = async (
    walletCount: number,
    ask: (index: number) => Promise<void>
  ): Promise<void> => {
    // Every wallet that shares an attempt gets the same error object:
    const failures = new Set<unknown>()
    let isDone = false
    const runWallet = async (index: number): Promise<void> => {
      await snooze(index * 3)
      while (failures.size < 11) {
        if (isDone) return
        await ask(index).catch(error => failures.add(error))
        // Let timers run, so a call that wrongly succeeds cannot hang the test:
        await snooze(1)
      }
    }
    const wallets: Array<Promise<void>> = []
    for (let i = 0; i < walletCount; ++i) wallets.push(runWallet(i))
    try {
      await waitUntil(() => failures.size >= 11)
    } finally {
      isDone = true
    }
    await Promise.all(wallets)
  }

  it('makes clients with the long limit, and only for URLs that parse', async function () {
    const server = await makeServer()
    const { tools } = await makeRipplePlugin([server])
    const { connection }: any = tools.makeClient(server.url)
    assert.equal(connection.config.connectionTimeout, HANDSHAKE_LIMIT_MS)

    // xrpl's own constructor accepts this one:
    assert.throws(() => tools.makeClient('wss://'), /Invalid URL/)
  })

  it('stops a wallet that never started', async function () {
    const { tools } = await makeRipplePlugin([await makeServer()])
    await tools.disconnectApi('a')

    // `test/common/failedStart.test.ts`, which arrives with the transaction
    // database work, calls this method on an object with only this field:
    const bare: any = { rippleApiSubscribers: { a: true } }
    await tools.disconnectApi.call(bare, 'a')
    assert.deepEqual(bare.rippleApiSubscribers, {})
  })

  it('stops a wallet during an attempt', async function () {
    const server = await makeServer()
    server.handshakeDelayMs = 50
    const { tools } = await makeRipplePlugin([server])
    const started = expectRejection(tools.connectApi('a'))
    await waitUntil(() => server.handshakes === 1)
    await tools.disconnectApi('a')
    await started
    await snooze(100)
    assert.equal(server.handshakes, 1)
    assert.equal(server.openSockets, 0)
    assert.isUndefined(tools.rippleApi)
  })

  it('stops a wallet after a failed attempt', async function () {
    const server = await makeServer()
    server.mode = 'refuses'
    const { tools } = await makeRipplePlugin([server])
    await expectRejection(tools.connectApi('a'))
    await tools.disconnectApi('a')
    await snooze(100)
    assert.equal(server.handshakes, 1)
  })

  it('stops a wallet during the retry wait', async function () {
    const server = await makeServer()
    server.mode = 'refuses'
    const { tools } = await makeRipplePlugin([server])
    await expectRejection(tools.connectApi('a'))
    const retry = expectRejection(tools.connectApi('a'))
    await tools.disconnectApi('a')
    await retry
    await snooze(100)
    assert.equal(server.handshakes, 1)
  })

  it('shares one attempt and its failure between two wallets', async function () {
    const server = await makeServer()
    server.mode = 'refuses'
    const { tools, warnings } = await makeRipplePlugin([server])
    await Promise.all([
      expectRejection(tools.connectApi('a')),
      expectRejection(tools.connectApi('b'))
    ])
    assert.equal(server.handshakes, 1)
    assert.lengthOf(warnings, 2)
    assert.match(warnings[1], /^Could not connect to an XRP server: /)
    assert.match(
      warnings[0],
      /^XRP server ws:\/\/127\.0\.0\.1:\d+ did not connect: NotConnectedError .*503/
    )

    server.mode = 'answers'
    const failedAt = Date.now()
    await tools.connectApi('b')
    assert.isAtLeast(Date.now() - failedAt, SHORT_WAIT_MS - 5)
    await tools.connectApi('a')
    assert.isTrue(tools.rippleApi.isConnected())
    assert.equal(server.handshakes, 2)
    assert.equal(server.openSockets, 1)
  })

  it('logs a server that fails before another one connects', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    a.mode = 'refuses'
    const { tools, warnings } = await makeRipplePlugin([a, b])
    await tools.connectApi('a')
    assert.lengthOf(warnings, 2)
    assert.isTrue(
      warnings[0].startsWith(
        `XRP server ${a.url} did not connect: NotConnectedError `
      )
    )
    assert.equal(warnings[1], `Connected to XRP server ${b.url}`)
    await tools.disconnectApi('a')
  })

  it('logs each reason once in an outage, and its end', async function () {
    const server = await makeServer()
    const { tools, warnings } = await makeRipplePlugin([server])
    const fail = async (mode: 'refuses' | 'closes'): Promise<void> => {
      server.mode = mode
      await expectRejection(tools.connectApi('a'))
    }

    for (let i = 0; i < 3; ++i) await fail('refuses')
    assert.lengthOf(warnings, 2)
    await fail('closes')
    assert.lengthOf(warnings, 4)
    await fail('refuses')
    assert.lengthOf(warnings, 4)

    server.mode = 'answers'
    await tools.connectApi('a')
    assert.lengthOf(warnings, 5)
    assert.equal(warnings[4], `Connected to XRP server ${server.url}`)

    // The next outage logs the same reasons again:
    await tools.disconnectApi('a')
    await fail('refuses')
    assert.lengthOf(warnings, 7)
    assert.equal(warnings[5], warnings[0])
    assert.equal(warnings[6], warnings[1])
  })

  for (const mode of ['refuses', 'closes'] as const) {
    it(`makes as many attempts for ten wallets as for one, when a server ${mode}`, async function () {
      for (const walletCount of [1, 10]) {
        const server = await makeServer()
        server.mode = mode
        const { tools } = await makeRipplePlugin([server])
        const start = Date.now()
        await failElevenTimes(
          walletCount,
          async index => await tools.connectApi(`wallet${index}`)
        )

        // Eleven attempts have ten retry waits between them:
        assert.equal(server.handshakes, 11)
        assert.isAtLeast(Date.now() - start, 10 * (SHORT_WAIT_MS - 1))
      }
    })

    it(`makes as many attempts for ten reconnecting wallets as for one, when a server ${mode}`, async function () {
      for (const walletCount of [1, 10]) {
        const server = await makeServer()
        const { tools } = await makeRipplePlugin([server])
        for (let i = 0; i < walletCount; ++i) {
          await tools.connectApi(`wallet${i}`)
        }
        const failedApi = tools.rippleApi
        server.mode = mode
        server.dropSockets()
        await waitUntil(() => !failedApi.isConnected())

        const start = Date.now()
        await failElevenTimes(
          walletCount,
          async () => await tools.reconnectApi(failedApi)
        )

        assert.equal(server.handshakes, 1 + 11)
        assert.isAtLeast(Date.now() - start, 10 * (SHORT_WAIT_MS - 1))
      }
    })
  }

  it('keeps the retry wait when a wallet stops and starts again', async function () {
    const server = await makeServer()
    server.mode = 'refuses'
    const { tools } = await makeRipplePlugin([server])
    await expectRejection(tools.connectApi('a'))
    const failedAt = Date.now()
    await tools.disconnectApi('a')
    server.mode = 'answers'
    await tools.connectApi('a')
    assert.isAtLeast(Date.now() - failedAt, SHORT_WAIT_MS - 5)
    assert.equal(server.handshakes, 2)
  })

  it('keeps the socket until the last wallet stops', async function () {
    const server = await makeServer()
    const { tools } = await makeRipplePlugin([server])
    await Promise.all([tools.connectApi('a'), tools.connectApi('b')])
    await tools.disconnectApi('a')
    await snooze(50)
    assert.equal(server.openSockets, 1)
    await tools.disconnectApi('b')
    await waitUntil(() => server.openSockets === 0)
    assert.equal(server.handshakes, 1)
  })

  it('keeps the attempt until the last wallet stops', async function () {
    const server = await makeServer()
    server.handshakeDelayMs = 50
    const { tools } = await makeRipplePlugin([server])
    const a = tools.connectApi('a')
    const b = tools.connectApi('b')
    await waitUntil(() => server.handshakes === 1)
    await tools.disconnectApi('a')
    await Promise.all([a, b])
    assert.isTrue(tools.rippleApi.isConnected())

    await tools.disconnectApi('b')
    const c = expectRejection(tools.connectApi('c'))
    const d = expectRejection(tools.connectApi('d'))
    await waitUntil(() => server.handshakes === 2)
    await tools.disconnectApi('c')
    await tools.disconnectApi('d')
    await Promise.all([c, d])
    await snooze(100)
    assert.equal(server.openSockets, 0)
  })

  it('starts again while the stopped attempt is still out', async function () {
    const server = await makeServer()
    server.handshakeDelayMs = 100
    const { tools } = await makeRipplePlugin([server])
    const first = expectRejection(tools.connectApi('a'))
    await waitUntil(() => server.handshakes === 1)
    await tools.disconnectApi('a')
    server.handshakeDelayMs = 0
    await tools.connectApi('a')
    const { rippleApi } = tools
    await first
    await snooze(200)
    assert.equal(tools.rippleApi, rippleApi)
    assert.isTrue(rippleApi.isConnected())
    assert.equal(server.handshakes, 2)
    assert.equal(server.openSockets, 1)
  })

  it('starts again while the last connection is still closing', async function () {
    const server = await makeServer()
    const { tools } = await makeRipplePlugin([server])
    await tools.connectApi('a')
    const stopping = tools.disconnectApi('a')
    await tools.connectApi('a')
    await stopping
    await waitUntil(() => server.openSockets === 1)
    assert.isTrue(tools.rippleApi.isConnected())
    assert.equal(server.handshakes, 2)
    await tools.disconnectApi('a')
  })

  it('brings both wallets back after an outage', async function () {
    const server = await makeServer()
    const { tools } = await makeRipplePlugin([server])
    await Promise.all([tools.connectApi('a'), tools.connectApi('b')])
    const failedApi = tools.rippleApi

    await server.stop()
    await waitUntil(() => !failedApi.isConnected())
    await expectRejection(tools.reconnectApi(failedApi))
    assert.deepEqual(tools.rippleApiSubscribers, { a: true, b: true })
    assert.equal(tools.rippleApi, failedApi)

    await server.start()
    await tools.reconnectApi(failedApi)
    assert.notEqual(tools.rippleApi, failedApi)
    assert.isTrue(tools.rippleApi.isConnected())
    await snooze(200)
    assert.equal(server.openSockets, 1)
  })

  it('reconnects once for wallets that report the same client', async function () {
    const server = await makeServer()
    const { tools } = await makeRipplePlugin([server])
    await tools.connectApi('a')
    const failedApi = tools.rippleApi
    await Promise.all([
      tools.reconnectApi(failedApi),
      tools.reconnectApi(failedApi),
      tools.reconnectApi(failedApi)
    ])
    const { rippleApi } = tools
    assert.notEqual(rippleApi, failedApi)
    assert.equal(server.handshakes, 2)

    // A late failure on the replaced client:
    await tools.reconnectApi(failedApi)
    assert.equal(tools.rippleApi, rippleApi)
    assert.equal(server.handshakes, 2)
    await waitUntil(() => server.openSockets === 1)
    assert.isTrue(rippleApi.isConnected())

    await tools.disconnectApi('a')
    await tools.reconnectApi(rippleApi)
    await snooze(50)
    assert.equal(server.handshakes, 2)
    assert.equal(server.openSockets, 0)
  })

  it('waits for the client only while an attempt is under way', async function () {
    const server = await makeServer()
    const { tools } = await makeRipplePlugin([server])
    assert.isUndefined(await tools.waitForApi())

    server.mode = 'refuses'
    const failed = expectRejection(tools.connectApi('a'))
    assert.isUndefined(await tools.waitForApi())
    await failed

    // During the retry wait, with and without the next attempt prepared:
    assert.isUndefined(await tools.waitForApi())
    server.mode = 'answers'
    const connected = tools.connectApi('a')
    assert.isUndefined(await tools.waitForApi())
    assert.equal(server.handshakes, 1)
    await waitUntil(() => server.handshakes === 2)

    const client: Client | undefined = await tools.waitForApi()
    await connected
    assert.isDefined(client)
    assert.equal(client, tools.rippleApi)
    assert.equal(await tools.waitForApi(), client)
  })

  it('logs a failed automatic reconnect', async function () {
    const server = await makeServer()
    const { tools, warnings } = await makeRipplePlugin([server])
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown): void => {
      unhandled.push(error)
    }
    process.on('unhandledRejection', onUnhandled)
    try {
      await tools.connectApi('a')
      await server.stop()
      await waitUntil(() => warnings.length > 0)
      await snooze(50)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
    assert.match(
      warnings[0],
      /^XRP server ws:\/\/127\.0\.0\.1:\d+: reconnect .*ECONNREFUSED/
    )
    assert.deepEqual(unhandled, [])
  })
})
