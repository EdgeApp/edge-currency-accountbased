import { assert } from 'chai'
import { describe, it } from 'mocha'
import { Client } from 'xrpl'

import { snooze } from '../../src/common/utils'
import {
  closeRippleConnection,
  HANDSHAKE_LIMIT_MS,
  openRippleConnection,
  RippleConnection
} from '../../src/ripple/rippleConnection'
import { expectRejection } from '../expectRejection'
import {
  FakeRippled,
  hideXrplErrors,
  makeAppClient,
  scaleTimers,
  useAppSocket,
  useFakeRippled
} from '../fake/fakeRippled'

// Every time in this file is 50 times shorter than it says:
const TIME_SCALE = 1 / 50

const makeClient = (server: string): Client => {
  const client = new Client(server, { connectionTimeout: HANDSHAKE_LIMIT_MS })
  client.on('error', () => {})
  return client
}

const makeLimitedAppClient = (server: string): Client =>
  makeAppClient(server, { connectionTimeout: HANDSHAKE_LIMIT_MS })

describe('rippleConnection', function () {
  this.timeout(30000)
  hideXrplErrors()
  const makeServer = useFakeRippled()
  scaleTimers(TIME_SCALE)
  useAppSocket()

  const open = (
    servers: FakeRippled[],
    opts: Partial<Parameters<typeof openRippleConnection>[0]> = {}
  ): RippleConnection =>
    openRippleConnection({
      servers: servers.map(server => server.url),
      makeClient,
      ...opts
    })

  /** Checks which server won, and that no other socket stays open. */
  const checkWinner = async (
    connection: RippleConnection,
    winner: FakeRippled,
    servers: FakeRippled[]
  ): Promise<void> => {
    const client = await connection.ready
    assert.isTrue(client.isConnected())
    assert.equal(client, connection.client)
    assert.equal(client.url, winner.url)
    await snooze(10000)
    assert.isTrue(client.isConnected())
    assert.equal(connection.candidates.size, 0)
    for (const server of servers) {
      assert.equal(server.openSockets, server === winner ? 1 : 0)
    }
    await closeRippleConnection(connection)
    await snooze(1000)
    assert.equal(winner.openSockets, 0)
  }

  it('uses the first server that answers', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    await checkWinner(open([a, b]), a, [a, b])
    assert.equal(a.handshakes, 1)
    assert.equal(b.handshakes, 0)
  })

  it('goes to the next server when one refuses', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    a.mode = 'refuses'
    await checkWinner(open([a, b]), b, [a, b])
    assert.equal(a.handshakes, 1)
  })

  it('goes to the next server when one does not open in time', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    a.mode = 'silent'
    await checkWinner(open([a, b]), b, [a, b])
    assert.equal(a.handshakes, 1)
  })

  it('waits for a slow server_info reply', async function () {
    const a = await makeServer()
    a.serverInfoDelayMs = 10000
    await checkWinner(open([a]), a, [a])
    assert.equal(a.handshakes, 1)
  })

  it('keeps one socket when both server_info replies are slow', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    a.serverInfoDelayMs = b.serverInfoDelayMs = 10000
    await checkWinner(open([a, b]), a, [a, b])
    assert.equal(b.handshakes, 1)
  })

  it('takes a second server that answers sooner than the first', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    a.serverInfoDelayMs = 15000
    await checkWinner(open([a, b]), b, [a, b])
    assert.equal(a.handshakes, 1)
  })

  for (const [name, make] of [
    ['Node', makeClient],
    ['app', makeLimitedAppClient]
  ] as const) {
    it(`skips a server that closes each socket, on the ${name} socket`, async function () {
      const [a, b] = [await makeServer(), await makeServer()]
      a.mode = 'closes'
      await checkWinner(open([a, b], { makeClient: make }), b, [a, b])
      assert.equal(a.handshakes, 1)
    })

    it(`fails when the only server closes each socket, on the ${name} socket`, async function () {
      const a = await makeServer()
      a.mode = 'closes'
      const { ready } = open([a], { makeClient: make })
      await expectRejection(ready)
      await snooze(30000)
      assert.equal(a.handshakes, 1)
      assert.equal(a.openSockets, 0)
    })

    it(`closes a socket that opens after another server won, on the ${name} socket`, async function () {
      const [a, b] = [await makeServer(), await makeServer()]
      a.handshakeDelayMs = 12000
      await checkWinner(open([a, b], { makeClient: make }), b, [a, b])
      assert.equal(a.handshakes, 1)
    })
  }

  it('fails when the only server never answers server_info', async function () {
    const a = await makeServer()
    a.mode = 'mute'
    await expectRejection(open([a]).ready)
    await snooze(5000)
    assert.isAtLeast(a.handshakes, 1)
    assert.equal(a.openSockets, 0)
  })

  it('skips a server that never answers server_info', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    a.mode = 'mute'
    await checkWinner(open([a, b]), b, [a, b])
    assert.isAtLeast(a.handshakes, 1)
  })

  it('accepts a server_info reply without a version or a network', async function () {
    for (const identity of [{ network_id: 0 }, {}]) {
      const a = await makeServer()
      a.identity = identity
      await checkWinner(open([a]), a, [a])
      assert.equal(a.handshakes, 1)
    }
  })

  it('closes an app socket that opens long after our own limit', async function () {
    const a = await makeServer()
    a.handshakeDelayMs = 75000
    await expectRejection(open([a], { makeClient: makeLimitedAppClient }).ready)
    assert.equal(a.handshakes, 1)
    await snooze(100000)
    assert.equal(a.opened, 1)
    assert.equal(a.openSockets, 0)
  })

  it('needs the long limit, since xrpl forgets a socket at its own', async function () {
    const a = await makeServer()
    a.handshakeDelayMs = 75000
    const makeShortClient = (server: string): Client =>
      makeAppClient(server, { connectionTimeout: 60000 })
    await expectRejection(open([a], { makeClient: makeShortClient }).ready)
    await snooze(100000)
    assert.equal(a.handshakes, 1)
    assert.equal(a.openSockets, 1)
  })

  it('rejects with the last error when every server fails', async function () {
    const [a, b] = [await makeServer(), await makeServer()]
    a.mode = 'refuses'
    b.mode = 'closes'
    await expectRejection(
      open([a, b]).ready,
      'Error: The XRP server closed the connection'
    )
    a.mode = 'silent'
    await expectRejection(
      open([b, a]).ready,
      'Error: The XRP server did not answer in 5000ms'
    )
  })

  it('rejects an empty list', async function () {
    await expectRejection(open([]).ready, 'Error: No XRP servers')
  })

  it('counts a malformed URL as a failed server', async function () {
    const a = await makeServer()
    const connection = open([], { servers: ['nonsense', a.url] })
    await checkWinner(connection, a, [a])
    await expectRejection(open([], { servers: ['nonsense'] }).ready)
  })

  it('makes no handshake when closed before it starts', async function () {
    const a = await makeServer()
    const connection = open([a], { startAfter: snooze(10000) })
    await closeRippleConnection(connection)
    await expectRejection(
      connection.ready,
      'Error: The XRP connection was closed'
    )
    await snooze(5000)
    assert.equal(a.handshakes, 0)
  })

  for (const [name, make] of [
    ['Node', makeClient],
    ['app', makeLimitedAppClient]
  ] as const) {
    it(`stops when closed during an attempt, on the ${name} socket`, async function () {
      const [a, b] = [await makeServer(), await makeServer()]
      a.handshakeDelayMs = 4000
      const connection = open([a, b], { makeClient: make })
      await snooze(2000)
      assert.equal(a.handshakes, 1)
      await closeRippleConnection(connection)
      await expectRejection(
        connection.ready,
        'Error: The XRP connection was closed'
      )
      await snooze(20000)
      assert.equal(a.handshakes, 1)
      assert.equal(a.openSockets, 0)
      assert.equal(b.handshakes, 0)
    })
  }

  it('closes within its limit when disconnect never resolves', async function () {
    const a = await makeServer()
    const connection = open([a])
    const client = await connection.ready
    const { disconnect } = client
    client.disconnect = async () => await new Promise(() => {})
    await closeRippleConnection(connection)

    client.disconnect = async () => {
      throw new Error('cannot close')
    }
    await closeRippleConnection(connection)
    await disconnect.call(client)
  })
})
