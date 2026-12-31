import { assert } from 'chai'
import { makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'
import type { Client } from 'xrpl'

import { snooze } from '../../src/common/utils'
import { ripple } from '../../src/ripple/rippleInfo'
import type { RippleTools } from '../../src/ripple/RippleTools'
import { expectRejection } from '../expectRejection'
import { makeRecordingLog } from '../fake/fakeLog'
import {
  FakeRippled,
  hideXrplErrors,
  scaleTimers,
  useFakeRippled,
  waitUntil
} from '../fake/fakeRippled'

/** The 10-second retry wait, as `scaleTimers` shortens it. */
const SHORT_WAIT_MS = 20

describe('RippleTools connection', function () {
  this.timeout(30000)
  hideXrplErrors()
  const makeServer = useFakeRippled()
  scaleTimers()

  async function makeTools(
    ...servers: FakeRippled[]
  ): Promise<{ tools: RippleTools; warnings: string[] }> {
    const { log, warnings } = makeRecordingLog()
    const io = makeFakeIo()
    const plugin = ripple({
      infoPayload: {},
      initOptions: {},
      io,
      log,
      nativeIo: {},
      pluginDisklet: io.disklet
    })
    const tools = (await plugin.makeCurrencyTools()) as RippleTools
    tools.networkInfo = {
      ...tools.networkInfo,
      rippledServers: servers.map(server => server.url)
    }
    return { tools, warnings }
  }

  const countFailures = (warnings: string[]): number =>
    warnings.filter(line => line.startsWith('Could not connect')).length

  it('stops a wallet that never started', async function () {
    const { tools } = await makeTools(await makeServer())
    await tools.disconnectApi('a')
    const bare: any = { rippleApiSubscribers: { a: true } }
    await tools.disconnectApi.call(bare, 'a')
    assert.deepEqual(bare.rippleApiSubscribers, {})
  })

  it('stops a wallet during an attempt', async function () {
    const server = await makeServer()
    server.handshakeDelayMs = 50
    const { tools } = await makeTools(server)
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
    const { tools } = await makeTools(server)
    await expectRejection(tools.connectApi('a'))
    await tools.disconnectApi('a')
    await snooze(100)
    assert.equal(server.handshakes, 1)
  })

  it('stops a wallet during the retry wait', async function () {
    const server = await makeServer()
    server.mode = 'refuses'
    const { tools } = await makeTools(server)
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
    const { tools, warnings } = await makeTools(server)
    await Promise.all([
      expectRejection(tools.connectApi('a')),
      expectRejection(tools.connectApi('b'))
    ])
    assert.equal(server.handshakes, 1)
    assert.equal(countFailures(warnings), 1)
    assert.match(warnings[0], /NotConnectedError .*503/)

    server.mode = 'answers'
    const failedAt = Date.now()
    await tools.connectApi('b')
    assert.isAtLeast(Date.now() - failedAt, SHORT_WAIT_MS - 5)
    await tools.connectApi('a')
    assert.isTrue(tools.rippleApi.isConnected())
    assert.equal(server.handshakes, 2)
    assert.equal(server.openSockets, 1)
  })

  for (const mode of ['refuses', 'closes'] as const) {
    it(`makes as many attempts for ten wallets as for one, when a server ${mode}`, async function () {
      for (const walletCount of [1, 10]) {
        const server = await makeServer()
        server.mode = mode
        const { tools, warnings } = await makeTools(server)
        const start = Date.now()
        const runWallet = async (index: number): Promise<void> => {
          await snooze(index * 3)
          while (countFailures(warnings) <= 10) {
            await tools.connectApi(`wallet${index}`).catch(() => {})
          }
        }
        const wallets: Array<Promise<void>> = []
        for (let i = 0; i < walletCount; ++i) wallets.push(runWallet(i))
        await waitUntil(() => countFailures(warnings) >= 11)

        // Eleven attempts have ten retry waits between them:
        assert.equal(server.handshakes, 11)
        assert.isAtLeast(Date.now() - start, 10 * (SHORT_WAIT_MS - 1))
        server.mode = 'answers'
        await Promise.all(wallets)
      }
    })

    it(`makes as many attempts for ten reconnecting wallets as for one, when a server ${mode}`, async function () {
      for (const walletCount of [1, 10]) {
        const server = await makeServer()
        const { tools, warnings } = await makeTools(server)
        for (let i = 0; i < walletCount; ++i) {
          await tools.connectApi(`wallet${i}`)
        }
        const failedApi = tools.rippleApi
        server.mode = mode
        server.dropSockets()
        await waitUntil(() => !failedApi.isConnected())

        const start = Date.now()
        const runWallet = async (): Promise<void> => {
          while (countFailures(warnings) <= 10) {
            await tools.reconnectApi(failedApi).catch(() => {})
          }
        }
        const wallets: Array<Promise<void>> = []
        for (let i = 0; i < walletCount; ++i) wallets.push(runWallet())
        await waitUntil(() => countFailures(warnings) >= 11)

        assert.equal(server.handshakes, 1 + 11)
        assert.isAtLeast(Date.now() - start, 10 * (SHORT_WAIT_MS - 1))
        server.mode = 'answers'
        await Promise.all(wallets)
      }
    })
  }

  it('keeps the retry wait when a wallet stops and starts again', async function () {
    const server = await makeServer()
    server.mode = 'refuses'
    const { tools } = await makeTools(server)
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
    const { tools } = await makeTools(server)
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
    const { tools } = await makeTools(server)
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
    const { tools } = await makeTools(server)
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

  it('brings both wallets back after an outage', async function () {
    const server = await makeServer()
    const { tools } = await makeTools(server)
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
    const { tools } = await makeTools(server)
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
    const { tools } = await makeTools(server)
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
    const { tools, warnings } = await makeTools(server)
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
