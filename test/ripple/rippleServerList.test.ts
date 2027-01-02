import { assert } from 'chai'
import { describe, it } from 'mocha'
import type { Client } from 'xrpl'

import { snooze } from '../../src/common/utils'
import type { RippleTools } from '../../src/ripple/RippleTools'
import { FakeRippled, scaleTimers, useFakeRippled } from '../fake/fakeRippled'
import { makeRipplePlugin, useRippleEngines } from '../fake/fakeRippleEngines'
import { hideConsoleErrors } from '../fake/hideConsoleErrors'
import { waitUntil } from '../fake/waitUntil'

const listOf = (...servers: FakeRippled[]): { rippledServers: string[] } => ({
  rippledServers: servers.map(server => server.url)
})

/** The client gives its address with a trailing slash. */
const assertServer = (client: Client, server: FakeRippled): void => {
  assert.equal(client.url, new URL(server.url).href)
}

const getClient = (tools: RippleTools): Client => {
  const client = tools.connection?.client
  if (client == null) throw new Error('Not connected')
  return client
}

describe('XRP server list', function () {
  this.timeout(30000)
  hideConsoleErrors()
  const makeServer = useFakeRippled()
  scaleTimers()
  const makePlugin = useRippleEngines()

  it('replaces the built-in servers', async function () {
    const server = await makeServer()
    const { tools } = await makeRipplePlugin([server])
    assert.deepEqual(tools.networkInfo.rippledServers, [server.url])
    assert.equal(tools.networkInfo.defaultFee, '10')
  })

  it('keeps the list in use when an update has no usable one', async function () {
    const server = await makeServer()
    const { plugin, tools, warnings } = await makeRipplePlugin([server])
    await plugin.updateInfoPayload?.({})
    assert.lengthOf(warnings, 0)

    const unusable = [
      [],
      [''],
      ['s2.test'],
      ['https://s2.test'],
      ['wss://'],
      ['wss://s2.test:512333'],
      [7],
      's2.test'
    ]
    for (const rippledServers of unusable) {
      await plugin.updateInfoPayload?.({ rippledServers })
    }
    assert.lengthOf(warnings, unusable.length)
    assert.deepEqual(tools.networkInfo.rippledServers, [server.url])
  })

  it('takes a list of secure addresses', async function () {
    const { plugin, tools, warnings } = await makeRipplePlugin([
      await makeServer()
    ])
    // No wallet is connected, so this opens no socket:
    const rippledServers = ['wss://s2.test', 'wss://s3.test:51233']
    await plugin.updateInfoPayload?.({ rippledServers })
    assert.deepEqual(tools.networkInfo.rippledServers, rippledServers)
    assert.lengthOf(warnings, 0)
  })

  it('skips an address that does not parse', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    const { plugin, tools, makeWallet } = await makePlugin(a)
    await plugin.updateInfoPayload?.({ rippledServers: ['nonsense', b.url] })
    const { engine } = await makeWallet('a')
    await engine.startEngine()
    assertServer(getClient(tools), b)
  })

  it('moves a connected wallet at its next connection', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    const { plugin, tools, makeWallet } = await makePlugin(a)
    const { engine } = await makeWallet('a')
    await engine.startEngine()
    const client = getClient(tools)

    await plugin.updateInfoPayload?.(listOf(b))
    assert.isTrue(client.isConnected())
    assert.equal(getClient(tools), client)
    assert.equal(b.handshakes, 0)

    await tools.reconnectApi(client)
    assertServer(getClient(tools), b)
    await waitUntil(() => a.openSockets === 0)
  })

  it('passes over servers that leave the list during a handshake', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    const c = await makeServer()
    a.handshakeDelayMs = 50
    const { plugin, tools } = await makeRipplePlugin([a, b])
    const connecting = tools.connectApi('a')
    await waitUntil(() => a.handshakes === 1)
    await plugin.updateInfoPayload?.(listOf(c))

    await connecting
    assertServer(getClient(tools), c)
    assertServer(tools.rippleApi, c)
    await waitUntil(() => a.openSockets === 0)
    assert.equal(a.handshakes, 1)
    assert.equal(b.handshakes, 0)
    await tools.disconnectApi('a')
  })

  it('leaves a server that drops the wallet after the list did', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    // Without an engine, whose polls would replace a dropped client:
    const { plugin, tools } = await makeRipplePlugin([a])
    await tools.connectApi('a')

    // While its server is in the list, xrpl reconnects by itself:
    const client = getClient(tools)
    a.dropSockets()
    await waitUntil(() => a.handshakes === 2 && client.isConnected())
    assert.equal(getClient(tools), client)

    await plugin.updateInfoPayload?.(listOf(b))
    a.dropSockets()
    await waitUntil(() => b.openSockets === 1)
    // Longer than the 100ms xrpl waits before its own reconnect:
    await snooze(500)
    assertServer(getClient(tools), b)
    assert.equal(a.handshakes, 2)
    assert.equal(a.openSockets, 0)
    assert.equal(b.handshakes, 1)
    await tools.disconnectApi('a')
  })

  it('leaves a server that leaves the list while xrpl reconnects', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    const { plugin, tools } = await makeRipplePlugin([a])
    await tools.connectApi('a')

    a.dropSockets()
    await waitUntil(() => !getClient(tools).isConnected())
    await plugin.updateInfoPayload?.(listOf(b))
    await waitUntil(() => b.openSockets === 1)
    await waitUntil(() => a.openSockets === 0)
    // The socket opens before the connection is ready:
    await tools.waitForApi()
    assertServer(getClient(tools), b)
    await tools.disconnectApi('a')
  })

  it('keeps a later list when another wallet starts', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    const { plugin, tools, makeWallet } = await makePlugin(a)
    await plugin.updateInfoPayload?.(listOf(b))
    const { engine } = await makeWallet('a')
    await engine.startEngine()
    assertServer(getClient(tools), b)
    assert.equal(a.handshakes, 0)
  })

  it('uses a list that arrives during the retry wait', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    await a.stop()
    const { plugin, tools, makeWallet } = await makePlugin(a)
    const { engine } = await makeWallet('a')
    await engine.startEngine()

    await waitUntil(() => tools.connection != null && tools.retryWait != null)
    const { connection } = tools
    await plugin.updateInfoPayload?.(listOf(b))
    await waitUntil(() => engine.engineOn)
    assert.equal(tools.connection, connection)
    assertServer(getClient(tools), b)
  })
})
