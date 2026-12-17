import type { ApiPromise } from '@polkadot/api'
import { assert } from 'chai'
import { makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { PolkadotTools } from '../../src/polkadot/PolkadotTools'
import type { PolkadotNetworkInfo } from '../../src/polkadot/polkadotTypes'

interface FakeApi {
  api: ApiPromise
  /** Resolves once something calls `disconnect` on this API. */
  disconnected: Promise<void>
  isDisconnected: () => boolean
  /** Holds the pending `disconnect` call until called. */
  finishDisconnect: () => void
}

function makeFakeApi(): FakeApi {
  let isDisconnected = false
  let onDisconnect = (): void => {}
  let finishDisconnect = (): void => {}
  const disconnected = new Promise<void>(resolve => {
    onDisconnect = resolve
  })
  const finished = new Promise<void>(resolve => {
    finishDisconnect = resolve
  })
  const api = {
    disconnect: async () => {
      isDisconnected = true
      onDisconnect()
      await finished
    }
  } as unknown as ApiPromise
  return {
    api,
    disconnected,
    finishDisconnect,
    isDisconnected: () => isDisconnected
  }
}

interface FakeTools {
  tools: PolkadotTools
  /** How many times `connectApi` asked for a new node connection. */
  creates: () => number
  /** Finishes the oldest unfinished connection with this API. */
  finishCreate: (api: ApiPromise) => void
  /** Fails the oldest unfinished connection. */
  failCreate: (error: Error) => void
}

/** Builds `PolkadotTools` whose node connections the test finishes by hand. */
function makeFakeTools(): FakeTools {
  const env = {
    builtinTokens: {},
    currencyInfo: {},
    io: makeFakeIo(),
    networkInfo: { rpcNodes: ['wss://rpc.test'] }
  } as unknown as PluginEnvironment<PolkadotNetworkInfo>
  const tools = new PolkadotTools(env)

  const pending: Array<{
    resolve: (api: ApiPromise) => void
    reject: (error: Error) => void
  }> = []
  let creates = 0
  tools.createApi = async () => {
    ++creates
    return await new Promise<ApiPromise>((resolve, reject) => {
      pending.push({ resolve, reject })
    })
  }

  const next = (): (typeof pending)[number] => {
    const out = pending.shift()
    if (out == null) throw new Error('No connection is being created')
    return out
  }
  return {
    tools,
    creates: () => creates,
    finishCreate: api => next().resolve(api),
    failCreate: error => next().reject(error)
  }
}

/** Stand-ins for the place each engine start holds on the connection. */
const wallet1 = { name: 'wallet-1' }
const wallet2 = { name: 'wallet-2' }

describe('PolkadotTools connectApi', function () {
  it('shares one connection between wallets that connect together', async function () {
    const { tools, creates, finishCreate } = makeFakeTools()
    const { api } = makeFakeApi()

    const first = tools.connectApi(wallet1)
    const second = tools.connectApi(wallet2)
    finishCreate(api)

    assert.strictEqual(await first, api)
    assert.strictEqual(await second, api)
    assert.strictEqual(creates(), 1)
    assert.deepEqual([...tools.polkadotApiSubscribers], [wallet1, wallet2])
  })

  it('closes the connection once the last wallet leaves', async function () {
    const { tools, finishCreate } = makeFakeTools()
    const fake = makeFakeApi()

    const first = tools.connectApi(wallet1)
    finishCreate(fake.api)
    await first
    const second = tools.connectApi(wallet2)
    await second

    await tools.disconnectApi(wallet1)
    assert.isFalse(fake.isDisconnected())

    const leaving = tools.disconnectApi(wallet2)
    fake.finishDisconnect()
    await leaving
    assert.isTrue(fake.isDisconnected())
    assert.isUndefined(tools.polkadotApi)
  })

  it('creates a new connection for a wallet that arrives while the old one closes', async function () {
    const { tools, creates, finishCreate } = makeFakeTools()
    const closing = makeFakeApi()
    const fresh = makeFakeApi()

    const first = tools.connectApi(wallet1)
    finishCreate(closing.api)
    await first

    const leaving = tools.disconnectApi(wallet1)
    await closing.disconnected
    const second = tools.connectApi(wallet2)
    finishCreate(fresh.api)

    assert.strictEqual(await second, fresh.api)
    assert.strictEqual(creates(), 2)
    closing.finishDisconnect()
    await leaving
    assert.strictEqual(tools.polkadotApi, fresh.api)
  })

  it('keeps the connection for a wallet that arrives as the last one leaves', async function () {
    const { tools, creates, finishCreate } = makeFakeTools()
    const fake = makeFakeApi()

    const first = tools.connectApi(wallet1)
    finishCreate(fake.api)
    await first

    // The second wallet asks in the same tick that the first one leaves:
    const second = tools.connectApi(wallet2)
    await tools.disconnectApi(wallet1)

    assert.strictEqual(await second, fake.api)
    assert.strictEqual(creates(), 1)
    assert.isFalse(fake.isDisconnected())
    assert.deepEqual([...tools.polkadotApiSubscribers], [wallet2])
  })

  it('keeps the connection for a later login of the same wallet', async function () {
    const { tools, finishCreate } = makeFakeTools()
    const fake = makeFakeApi()
    // The tools outlive a logout, so the next login's engine for the
    // same wallet holds a place of its own:
    const oldLogin = { name: 'wallet-1' }
    const newLogin = { name: 'wallet-1' }

    const first = tools.connectApi(oldLogin)
    const second = tools.connectApi(newLogin)
    finishCreate(fake.api)
    await first
    await second
    await tools.disconnectApi(oldLogin)

    assert.isFalse(fake.isDisconnected())
    assert.strictEqual(tools.polkadotApi, fake.api)
    assert.deepEqual([...tools.polkadotApiSubscribers], [newLogin])
  })

  it('tries again after a failed connection', async function () {
    const { tools, creates, failCreate, finishCreate } = makeFakeTools()
    const { api } = makeFakeApi()

    const first = tools.connectApi(wallet1)
    failCreate(new Error('boom'))
    let error: unknown
    await first.catch((caught: unknown) => {
      error = caught
    })
    assert.instanceOf(error, Error)

    const second = tools.connectApi(wallet1)
    finishCreate(api)
    assert.strictEqual(await second, api)
    assert.strictEqual(creates(), 2)
  })
})

describe('PolkadotTools renewApi', function () {
  it('replaces a stale connection that every wallet shares', async function () {
    const { tools, creates, finishCreate } = makeFakeTools()
    const stale = makeFakeApi()
    const fresh = makeFakeApi()
    const first = tools.connectApi(wallet1)
    const second = tools.connectApi(wallet2)
    finishCreate(stale.api)
    await first
    await second

    const renewing = tools.renewApi(stale.api, wallet1)
    await stale.disconnected
    stale.finishDisconnect()
    // The other wallet finds the replacement on its own timeout:
    const following = tools.renewApi(stale.api, wallet2)
    finishCreate(fresh.api)

    assert.strictEqual(await renewing, fresh.api)
    assert.strictEqual(await following, fresh.api)
    assert.strictEqual(creates(), 2)
    assert.strictEqual(tools.polkadotApi, fresh.api)
    assert.isFalse(fresh.isDisconnected())
    assert.deepEqual([...tools.polkadotApiSubscribers], [wallet1, wallet2])
  })

  it('does not reconnect a wallet that leaves while the stale connection closes', async function () {
    const { tools, creates, finishCreate } = makeFakeTools()
    const stale = makeFakeApi()
    const first = tools.connectApi(wallet1)
    finishCreate(stale.api)
    await first

    const renewing = tools.renewApi(stale.api, wallet1)
    await stale.disconnected
    await tools.disconnectApi(wallet1)
    stale.finishDisconnect()

    let error: unknown
    await renewing.catch((caught: unknown) => {
      error = caught
    })
    assert.instanceOf(error, Error)
    assert.strictEqual(creates(), 1)
    assert.strictEqual(tools.polkadotApiSubscribers.size, 0)
    assert.isUndefined(tools.polkadotApiPromise)
  })
})

interface OpeningApi {
  api: ApiPromise
  /** Finishes loading the API, as when the node answers. */
  ready: () => void
  isDisconnected: () => boolean
}

/** Builds an API that loads once the test calls `ready`. */
function makeOpeningApi(isConnected: boolean): OpeningApi {
  let isDisconnected = false
  let ready = (): void => {}
  const api = {
    isConnected,
    disconnect: async () => {
      isDisconnected = true
    }
  } as unknown as ApiPromise
  const isReady = new Promise<ApiPromise>(resolve => {
    ready = () => resolve(api)
  })
  Object.assign(api, { isReady })
  return { api, ready, isDisconnected: () => isDisconnected }
}

/** Builds `PolkadotTools` whose `makeApi` hands out these APIs in order. */
function makeOpeningTools(apis: OpeningApi[]): PolkadotTools {
  const env = {
    builtinTokens: {},
    currencyInfo: {},
    io: makeFakeIo(),
    networkInfo: { rpcNodes: ['wss://rpc.test'] }
  } as unknown as PluginEnvironment<PolkadotNetworkInfo>
  const tools = new PolkadotTools(env)
  tools.apiOpenWaitMs = 10
  const queue = [...apis]
  tools.makeApi = () => {
    const next = queue.shift()
    if (next == null) throw new Error('No API left to make')
    return next.api
  }
  return tools
}

describe('PolkadotTools createApi', function () {
  it('replaces a connection whose socket stays closed', async function () {
    const stalled = makeOpeningApi(false)
    const fresh = makeOpeningApi(false)
    fresh.ready()
    const tools = makeOpeningTools([stalled, fresh])

    assert.strictEqual(await tools.createApi(), fresh.api)
    assert.isTrue(stalled.isDisconnected())
    assert.isFalse(fresh.isDisconnected())
  })

  it('gives a connected socket time to finish loading', async function () {
    const loading = makeOpeningApi(true)
    const tools = makeOpeningTools([loading])
    setTimeout(loading.ready, 30)

    assert.strictEqual(await tools.createApi(), loading.api)
    assert.isFalse(loading.isDisconnected())
  })
})

describe('PolkadotTools disconnectApi', function () {
  it('stops opening a connection once the last wallet leaves', async function () {
    const stalled = makeOpeningApi(false)
    const fresh = makeOpeningApi(false)
    fresh.ready()
    const tools = makeOpeningTools([stalled, fresh])

    const first = tools.connectApi(wallet1)
    await tools.disconnectApi(wallet1)
    assert.isTrue(stalled.isDisconnected())
    assert.isUndefined(tools.polkadotApiPromise)

    // The stopped attempt gives up instead of opening another socket:
    let error: unknown
    await first.catch((caught: unknown) => {
      error = caught
    })
    assert.instanceOf(error, Error)

    // The next login opens its own connection:
    assert.strictEqual(await tools.connectApi(wallet2), fresh.api)
    assert.strictEqual(tools.polkadotApi, fresh.api)
    assert.isFalse(fresh.isDisconnected())
  })

  it('closes a connection that opens as the last wallet leaves', async function () {
    const opening = makeOpeningApi(true)
    const tools = makeOpeningTools([opening])

    // The node answers in the same tick that the wallet leaves:
    const first = tools.connectApi(wallet1)
    opening.ready()
    await tools.disconnectApi(wallet1)

    let error: unknown
    await first.catch((caught: unknown) => {
      error = caught
    })
    assert.instanceOf(error, Error)
    assert.isTrue(opening.isDisconnected())
    assert.isUndefined(tools.polkadotApi)
    assert.strictEqual(tools.polkadotApiSubscribers.size, 0)
  })
})
