import { assert } from 'chai'
import { describe, it } from 'mocha'

import { snooze } from '../../src/common/utils'
import {
  makePolkadotConnection,
  PolkadotConnection
} from '../../src/polkadot/polkadotConnection'
import { makeRecordingLog } from '../fake/fakeLog'
import {
  FakePolkadotNode,
  makeFakePolkadotNode
} from '../fake/fakePolkadotNode'

const OPEN_WAIT_MS = 20
const LOAD_WAIT_MS = 100

interface FakeConnection {
  connection: PolkadotConnection
  /** Reports a load error for each API, oldest first. */
  loadErrors: Array<(error: unknown) => void>
  /** Every API the connection made, oldest first. */
  nodes: FakePolkadotNode[]
  usableCount: () => number
  warnings: string[]
}

function makeFakeConnection(): FakeConnection {
  const loadErrors: Array<(error: unknown) => void> = []
  const nodes: FakePolkadotNode[] = []
  const { log, warnings } = makeRecordingLog()
  let usableCount = 0
  const connection = makePolkadotConnection({
    loadWaitMs: LOAD_WAIT_MS,
    log,
    makeApi(onLoadError) {
      loadErrors.push(onLoadError)
      const node = makeFakePolkadotNode()
      nodes.push(node)
      return node.api
    },
    onUsable() {
      ++usableCount
    },
    openWaitMs: OPEN_WAIT_MS
  })
  return {
    connection,
    loadErrors,
    nodes,
    usableCount: () => usableCount,
    warnings
  }
}

describe('polkadotConnection', function () {
  it('offers the API only once it is loaded', async function () {
    const { connection, nodes, usableCount, warnings } = makeFakeConnection()
    assert.isUndefined(connection.getApi())
    nodes[0].openSocket()
    assert.isUndefined(connection.getApi())
    assert.strictEqual(usableCount(), 0)

    nodes[0].connect()
    assert.strictEqual(connection.getApi(), nodes[0].api)
    assert.strictEqual(usableCount(), 1)
    await snooze(LOAD_WAIT_MS + 2 * OPEN_WAIT_MS)
    assert.strictEqual(nodes.length, 1)
    assert.deepEqual(warnings, [])
    await connection.close()
  })

  it('replaces an API whose socket stays closed', async function () {
    const { connection, nodes } = makeFakeConnection()
    await snooze(1.5 * OPEN_WAIT_MS)
    assert.isAtLeast(nodes.length, 2)
    assert.isTrue(nodes[0].isDisconnected())

    // The replaced API no longer counts:
    const latest = nodes[nodes.length - 1]
    nodes[0].connect()
    assert.isUndefined(connection.getApi())
    latest.connect()
    assert.strictEqual(connection.getApi(), latest.api)
    await connection.close()
  })

  it('gives an open socket longer to load', async function () {
    const { connection, nodes } = makeFakeConnection()
    nodes[0].openSocket()
    await snooze(2 * OPEN_WAIT_MS)
    assert.strictEqual(nodes.length, 1)

    await snooze(LOAD_WAIT_MS + OPEN_WAIT_MS)
    assert.isAtLeast(nodes.length, 2)
    assert.isTrue(nodes[0].isDisconnected())
    await connection.close()
  })

  it('replaces an API that failed to load on an open socket', async function () {
    const { connection, nodes } = makeFakeConnection()
    nodes[0].openSocket()
    nodes[0].fail(new Error('FATAL: Unable to initialize the API'))
    await snooze(2 * OPEN_WAIT_MS)
    assert.isAtLeast(nodes.length, 2)
    assert.isTrue(nodes[0].isDisconnected())
    await connection.close()
  })

  it('keeps an API whose socket comes back in time', async function () {
    const { connection, nodes, usableCount } = makeFakeConnection()
    nodes[0].connect()
    nodes[0].drop()
    assert.isUndefined(connection.getApi())
    nodes[0].connect()
    assert.strictEqual(connection.getApi(), nodes[0].api)
    assert.strictEqual(usableCount(), 2)
    await snooze(2 * OPEN_WAIT_MS)
    assert.strictEqual(nodes.length, 1)
    await connection.close()
  })

  it('logs each cause of an outage once', async function () {
    const { connection, nodes, warnings } = makeFakeConnection()
    nodes[0].connect()
    nodes[0].drop()
    await snooze(5 * OPEN_WAIT_MS)
    assert.isAtLeast(nodes.length, 3)
    assert.deepEqual(warnings, [
      'Node connection is down: disconnected',
      'Node connection is down: timed out'
    ])

    // A socket that opens but cannot load the API is a new cause:
    const latest = nodes[nodes.length - 1]
    latest.openSocket()
    latest.fail(new Error('FATAL: Unable to initialize the API'))
    assert.deepEqual(warnings.slice(2), [
      'Node connection is down: FATAL: Unable to initialize the API'
    ])

    // The next outage logs again:
    latest.connect()
    latest.drop()
    assert.deepEqual(warnings.slice(3), [
      'Node connection is down: disconnected'
    ])
    await connection.close()
  })

  it('hears a load error from the API itself', async function () {
    const { connection, loadErrors, warnings } = makeFakeConnection()
    loadErrors[0](new Error('no metadata'))
    assert.deepEqual(warnings, ['Node connection is down: no metadata'])
    await connection.close()
  })

  it('replaces a loaded API whose socket fails without closing', async function () {
    const { connection, nodes } = makeFakeConnection()
    nodes[0].connect()
    nodes[0].fail(new Error('socket error'))
    assert.isUndefined(connection.getApi())
    await snooze(2 * OPEN_WAIT_MS)
    assert.isAtLeast(nodes.length, 2)
    assert.isTrue(nodes[0].isDisconnected())
    await connection.close()
  })

  it('replaces an API that lost the node on an open socket', async function () {
    const { connection, nodes, warnings } = makeFakeConnection()
    const silent = new Error('No response received from RPC endpoint in 60s')
    nodes[0].connect()
    connection.reportLost(nodes[0].api, silent)
    assert.strictEqual(nodes.length, 2)
    assert.isTrue(nodes[0].isDisconnected())
    assert.deepEqual(warnings, [`Node connection is down: ${silent.message}`])

    // Another wallet's report about the old API changes nothing:
    connection.reportLost(nodes[0].api, silent)
    assert.strictEqual(nodes.length, 2)
    nodes[1].connect()
    assert.strictEqual(connection.getApi(), nodes[1].api)

    // A closed socket is already reopening, so only its close code is new:
    nodes[1].drop()
    const closed = new Error('disconnected from wss://rpc.test: 1006:: Closed')
    connection.reportLost(nodes[1].api, closed)
    assert.strictEqual(nodes.length, 2)
    assert.deepEqual(warnings.slice(1), [
      'Node connection is down: disconnected',
      `Node connection is down: ${closed.message}`
    ])
    await connection.close()
  })

  it('stops replacing the API once closed', async function () {
    const { connection, nodes, warnings } = makeFakeConnection()
    await connection.close()
    assert.isTrue(nodes[0].isDisconnected())
    await snooze(3 * OPEN_WAIT_MS)
    assert.strictEqual(nodes.length, 1)
    assert.isUndefined(connection.getApi())
    assert.deepEqual(warnings, [])
  })
})
