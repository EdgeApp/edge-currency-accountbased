import { assert } from 'chai'
import { makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { snooze } from '../../src/common/utils'
import type { PolkadotTools } from '../../src/polkadot/PolkadotTools'
import type { PolkadotNetworkInfo } from '../../src/polkadot/polkadotTypes'
import { fakeLog } from '../fake/fakeLog'
import {
  FakePolkadotNode,
  makeFakePolkadotNode,
  makeFakePolkadotTools
} from '../fake/fakePolkadotNode'

/** How long the tests wait for an API that never comes. */
const WAIT_MS = 20

/** Builds `PolkadotTools` whose node connections the test finishes by hand. */
function makeFakeTools(): { tools: PolkadotTools; nodes: FakePolkadotNode[] } {
  const env = {
    builtinTokens: {},
    currencyInfo: {},
    io: makeFakeIo(),
    log: fakeLog,
    networkInfo: { rpcNodes: ['wss://rpc.test'] }
  } as unknown as PluginEnvironment<PolkadotNetworkInfo>
  return makeFakePolkadotTools(env, makeFakePolkadotNode)
}

/** Stand-ins for the engines, which subscribe as themselves. */
const engine1 = { name: 'engine-1' }
const engine2 = { name: 'engine-2' }

describe('PolkadotTools node connection', function () {
  it('shares one connection between wallets', async function () {
    const { tools, nodes } = makeFakeTools()
    tools.connectApi(engine1)
    tools.connectApi(engine2)
    const first = tools.waitForApi(engine1, 1000)
    const second = tools.waitForApi(engine2, 1000)
    nodes[0].connect()

    assert.strictEqual(await first, nodes[0].api)
    assert.strictEqual(await second, nodes[0].api)
    assert.strictEqual(nodes.length, 1)

    // The last wallet out closes it:
    await tools.disconnectApi(engine1)
    assert.isFalse(nodes[0].isDisconnected())
    await tools.disconnectApi(engine2)
    assert.isTrue(nodes[0].isDisconnected())
  })

  it('gives every wallet the replacement of a dropped connection', async function () {
    const { tools, nodes } = makeFakeTools()
    tools.apiOpenWaitMs = WAIT_MS
    tools.connectApi(engine1)
    tools.connectApi(engine2)
    nodes[0].connect()
    nodes[0].drop()

    const first = tools.waitForApi(engine1, 1000)
    const second = tools.waitForApi(engine2, 1000)
    while (nodes.length < 2) await snooze(5)
    const fresh = nodes[nodes.length - 1]
    fresh.connect()
    assert.strictEqual(await first, fresh.api)
    assert.strictEqual(await second, fresh.api)
    await tools.disconnectApi(engine1)
    await tools.disconnectApi(engine2)
  })

  it('opens a new connection for a wallet that arrives as the old one closes', async function () {
    const { tools, nodes } = makeFakeTools()
    tools.connectApi(engine1)
    nodes[0].connect()
    const leaving = tools.disconnectApi(engine1)
    tools.connectApi(engine2)
    await leaving

    assert.strictEqual(nodes.length, 2)
    nodes[1].connect()
    assert.strictEqual(await tools.waitForApi(engine2, WAIT_MS), nodes[1].api)
    assert.isFalse(nodes[1].isDisconnected())
    await tools.disconnectApi(engine2)
  })

  it('stops opening a connection once the last wallet leaves', async function () {
    const { tools, nodes } = makeFakeTools()
    tools.apiOpenWaitMs = 5
    tools.connectApi(engine1)
    await tools.disconnectApi(engine1)

    assert.isTrue(nodes[0].isDisconnected())
    await snooze(6 * tools.apiOpenWaitMs)
    assert.strictEqual(nodes.length, 1)
  })

  it('gives no API to a wallet that is not connected', async function () {
    const { tools, nodes } = makeFakeTools()
    tools.connectApi(engine1)
    nodes[0].connect()
    assert.isUndefined(await tools.waitForApi(engine2, WAIT_MS))

    const waiting = tools.waitForApi(engine2, 1000)
    tools.connectApi(engine2)
    assert.strictEqual(await waiting, nodes[0].api)
    await tools.disconnectApi(engine1)
    await tools.disconnectApi(engine2)
  })
})
