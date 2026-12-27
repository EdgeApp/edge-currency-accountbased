import type { ApiPromise } from '@polkadot/api'
import { assert } from 'chai'
import { makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { snooze } from '../../src/common/utils'
import { PolkadotTools } from '../../src/polkadot/PolkadotTools'
import type { PolkadotNetworkInfo } from '../../src/polkadot/polkadotTypes'
import { fakeLog } from '../fake/fakeLog'

const NODES = ['wss://a.test', 'wss://b.test', 'wss://c.test']

/** What a fake node does once the SDK dials it. */
type NodeBehavior =
  | 'ready' // Connects and loads
  | 'refused' // Fails to open a socket
  | 'event' // The same, but with an event in place of an error
  | 'silent' // Never opens a socket
  | 'slow' // Opens a socket, but loads after the socket time limit

const SOCKET_TIMEOUT = 30

/** Stands in for the SDK, and records each connection. */
class FakeTools extends PolkadotTools {
  dialed: string[][] = []
  closed: string[] = []
  protected socketTimeoutMs = SOCKET_TIMEOUT

  constructor(
    env: PluginEnvironment<PolkadotNetworkInfo>,
    private readonly behaviors: Record<string, NodeBehavior>
  ) {
    super(env)
  }

  protected makeApi(rpcNodes: string[]): ApiPromise {
    this.dialed.push(rpcNodes)
    const [node] = rpcNodes
    const behavior = this.behaviors[node] ?? 'ready'

    const fakeApi = {
      once: (event: string, callback: () => void) => {
        if (event !== 'connected') return
        if (behavior === 'ready' || behavior === 'slow') setTimeout(callback, 1)
      },
      isReadyOrError: new Promise((resolve, reject) => {
        if (behavior === 'ready') setTimeout(resolve, 2)
        if (behavior === 'slow') setTimeout(resolve, SOCKET_TIMEOUT * 3)
        if (behavior === 'event') {
          // eslint-disable-next-line prefer-promise-reject-errors
          setTimeout(() => reject({ type: 'error' }), 1)
        }
        if (behavior === 'refused') {
          setTimeout(() => reject(new Error('refused')), 1)
        }
      }),
      disconnect: async () => {
        this.closed.push(node)
      }
    }
    return fakeApi as unknown as ApiPromise
  }
}

function makeFakeTools(
  behaviors: Record<string, NodeBehavior> = {},
  rpcNodes: string[] = NODES
): {
  env: PluginEnvironment<PolkadotNetworkInfo>
  tools: FakeTools

  /** Everything the tools logged. */
  logs: string[]
} {
  const logs: string[] = []
  const record = (...args: unknown[]): void => {
    logs.push(args.join(' '))
  }
  const log = Object.assign(record, { ...fakeLog, warn: record })
  const networkInfo: PolkadotNetworkInfo = {
    rpcNodes,
    ss58Format: 0,
    subscanBaseUrls: [],
    subscanQueryLimit: 25,
    partialFeeOffsetMultiplier: '1',
    lengthFeePerByte: '1000000',
    liberlandScanUrl: undefined
  }
  const env = {
    builtinTokens: {},
    currencyInfo: {},
    io: makeFakeIo(),
    log,
    networkInfo
  } as unknown as PluginEnvironment<PolkadotNetworkInfo>
  return { env, logs, tools: new FakeTools(env, behaviors) }
}

const firstNodes = (tools: FakeTools): string[] =>
  tools.dialed.map(nodes => nodes[0])

describe('PolkadotTools connection', function () {
  it('shares one connection until the last wallet leaves', async function () {
    const { tools } = makeFakeTools()
    const [api1, api2] = await Promise.all([
      tools.connectApi('wallet-1'),
      tools.connectApi('wallet-2')
    ])
    assert.strictEqual(api1, api2)
    assert.equal(tools.dialed.length, 1)

    await tools.disconnectApi('wallet-1')
    assert.deepEqual(tools.closed, [])
    await tools.disconnectApi('wallet-2')
    assert.deepEqual(tools.closed, [NODES[0]])

    // A second kill of the same engine finds nothing left to close:
    await tools.disconnectApi('wallet-2')
    assert.deepEqual(tools.closed, [NODES[0]])
  })

  it('lets a wallet that never connected leave', async function () {
    const { tools } = makeFakeTools()
    await tools.disconnectApi('wallet-1')
    assert.deepEqual(tools.dialed, [])
  })

  it('moves past nodes that refuse or never answer', async function () {
    const { tools } = makeFakeTools({
      [NODES[0]]: 'refused',
      [NODES[1]]: 'silent'
    })
    await tools.connectApi('wallet-1')
    assert.deepEqual(tools.dialed, [
      [NODES[0], NODES[1], NODES[2]],
      [NODES[1], NODES[2], NODES[0]],
      [NODES[2], NODES[0], NODES[1]]
    ])
    assert.deepEqual(tools.closed, [NODES[0], NODES[1]])
    await tools.disconnectApi('wallet-1')
  })

  it('waits for a slow load once the socket is open', async function () {
    const { tools } = makeFakeTools({ [NODES[0]]: 'slow' })
    await tools.connectApi('wallet-1')
    assert.deepEqual(firstNodes(tools), [NODES[0]])
    await tools.disconnectApi('wallet-1')
  })

  it('returns nothing when every node fails, then can try again', async function () {
    const behaviors: Record<string, NodeBehavior> = {
      [NODES[0]]: 'refused',
      [NODES[1]]: 'event',
      [NODES[2]]: 'refused'
    }
    const { logs, tools } = makeFakeTools(behaviors)
    assert.isUndefined(await tools.connectApi('wallet-1'))
    assert.deepEqual(tools.closed, NODES)
    assert.isUndefined(await tools.connectApi('wallet-1'))

    behaviors[NODES[0]] = 'ready'
    assert.isDefined(await tools.connectApi('wallet-1'))
    assert.equal(tools.dialed.length, 7)

    // One line for the start of the outage, and one for its end:
    assert.deepEqual(logs, [
      'Polkadot connection failed: No Polkadot node answered. wss://a.test: refused, wss://b.test: The socket failed, wss://c.test: refused',
      'Polkadot connection works again after 2 failures'
    ])
    await tools.disconnectApi('wallet-1')
  })

  it('stops dialing when the last wallet leaves', async function () {
    const { logs, tools } = makeFakeTools({ [NODES[0]]: 'silent' })
    const connecting = tools.connectApi('wallet-1')
    await tools.disconnectApi('wallet-1')
    await connecting
    await snooze(SOCKET_TIMEOUT * 2)
    assert.deepEqual(firstNodes(tools), [NODES[0]])
    assert.deepEqual(tools.closed, [NODES[0]])
    assert.deepEqual(logs, [])
  })

  it('starts over when a wallet rejoins during an abort', async function () {
    const { tools } = makeFakeTools({ [NODES[0]]: 'slow' })
    const connecting = tools.connectApi('wallet-1')
    await tools.disconnectApi('wallet-1')
    assert.isDefined(await tools.connectApi('wallet-1'))
    assert.isUndefined(await connecting)

    // The aborted attempt does not go on to another node:
    assert.deepEqual(firstNodes(tools), [NODES[0], NODES[0]])
    assert.deepEqual(tools.closed, [NODES[0]])
    await tools.disconnectApi('wallet-1')
  })

  it('dials nothing if the wallet leaves before its turn', async function () {
    const { tools } = makeFakeTools({ [NODES[0]]: 'silent' })
    const first = tools.connectApi('wallet-1')
    await tools.disconnectApi('wallet-1')
    const second = tools.connectApi('wallet-1')
    await tools.disconnectApi('wallet-1')
    await Promise.all([first, second])
    await snooze(10)
    assert.equal(tools.dialed.length, 1)
  })

  it('uses the latest node list from the info server', async function () {
    const { env, tools } = makeFakeTools()
    env.networkInfo = { ...env.networkInfo, rpcNodes: ['wss://new.test'] }
    await tools.connectApi('wallet-1')
    assert.deepEqual(tools.dialed, [['wss://new.test']])
    await tools.disconnectApi('wallet-1')
  })

  it('leaves out a node address the SDK would refuse', async function () {
    const { env, logs, tools } = makeFakeTools()
    const rpcNodes = ['https://bad.test', 'wss://new.test']
    env.networkInfo = { ...env.networkInfo, rpcNodes }
    await tools.connectApi('wallet-1')
    assert.deepEqual(tools.dialed, [['wss://new.test']])
    assert.include(
      logs.join('\n'),
      'Ignoring non-WebSocket nodes: https://bad.test.'
    )
    await tools.disconnectApi('wallet-1')
  })

  it('falls back to the built-in nodes if the list is empty', async function () {
    const { env, logs, tools } = makeFakeTools()
    env.networkInfo = { ...env.networkInfo, rpcNodes: [] }
    await tools.connectApi('wallet-1')
    assert.deepEqual(tools.dialed, [NODES])
    assert.include(logs.join('\n'), 'No usable nodes')
    await tools.disconnectApi('wallet-1')
  })
})
