import { assert } from 'chai'
import { EdgeCurrencyEngineOptions, makeFakeIo } from 'edge-core-js'
import { afterEach, describe, it } from 'mocha'
import type { Client } from 'xrpl'

import type { XrpEngine } from '../../src/ripple/RippleEngine'
import { builtinTokens, ripple } from '../../src/ripple/rippleInfo'
import type { RippleTools } from '../../src/ripple/RippleTools'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { makeRecordingLog } from '../fake/fakeLog'
import {
  FakeRippled,
  hideXrplErrors,
  scaleTimers,
  useFakeRippled,
  waitUntil
} from '../fake/fakeRippled'

const [TOKEN_ID] = Object.keys(builtinTokens)

interface TestWallet {
  engine: XrpEngine
  errors: string[]
  heights: number[]
  unactivated: string[][]
}

interface TestPlugin {
  tools: RippleTools
  makeWallet: (id: string) => Promise<TestWallet>
}

describe('RippleEngine polling', function () {
  this.timeout(30000)
  hideXrplErrors()
  const makeServer = useFakeRippled()
  scaleTimers()

  const engines: XrpEngine[] = []
  afterEach(async function () {
    for (const engine of engines.splice(0)) await engine.killEngine()
  })

  async function makePlugin(server: FakeRippled): Promise<TestPlugin> {
    const io = makeFakeIo()
    const plugin = ripple({
      infoPayload: {},
      initOptions: {},
      io,
      log: makeRecordingLog().log,
      nativeIo: {},
      pluginDisklet: io.disklet
    })
    const tools = (await plugin.makeCurrencyTools()) as RippleTools
    tools.networkInfo = { ...tools.networkInfo, rippledServers: [server.url] }

    return {
      tools,
      async makeWallet(id) {
        const keys: any = await tools.createPrivateKey('wallet:ripple')
        const walletInfo = { id, type: 'wallet:ripple', keys }
        Object.assign(keys, await tools.derivePublicKey(walletInfo))

        const { log, errors } = makeRecordingLog()
        const heights: number[] = []
        const unactivated: string[][] = []
        const { disklet } = makeFakeIo()
        const opts: EdgeCurrencyEngineOptions = {
          callbacks: {
            ...fakeEngineCallbacks,
            onBlockHeightChanged(height) {
              heights.push(height)
            },
            onUnactivatedTokenIdsChanged(tokenIds) {
              unactivated.push(tokenIds)
            }
          },
          customTokens: {},
          enabledTokenIds: [],
          log,
          userSettings: {},
          walletLocalDisklet: disklet,
          walletLocalEncryptedDisklet: disklet,
          walletSettings: {}
        }
        const engine: any = await plugin.makeCurrencyEngine(walletInfo, opts)
        engines.push(engine)
        return { engine, errors, heights, unactivated }
      }
    }
  }

  /** Waits for the polls that a start makes at once. */
  const waitForFirstPolls = async (server: FakeRippled): Promise<void> => {
    for (const command of ['fee', 'account_lines', 'account_tx']) {
      await waitUntil(() => server.commands.includes(command))
    }
  }

  it('polls again after an outage', async function () {
    const server = await makeServer()
    const { tools, makeWallet } = await makePlugin(server)
    const wallets = [await makeWallet('a'), await makeWallet('b')]
    for (const { engine, heights } of wallets) {
      await engine.startEngine()
      await waitUntil(() => heights.length > 0)
    }
    await waitForFirstPolls(server)

    await server.stop()
    await waitUntil(() => !tools.rippleApi.isConnected())
    for (const { engine } of wallets) {
      await engine.checkServerInfoInnerLoop().catch(() => {})
      await engine.checkAccountInnerLoop().catch(() => {})
    }
    await server.start()

    for (const { engine, errors } of wallets) {
      // The first poll reports the dead client, and the next ones work:
      await engine.checkServerInfoInnerLoop()
      errors.length = 0
      engine.walletLocalData.blockHeight = 0
      await engine.checkServerInfoInnerLoop()
      await engine.checkAccountInnerLoop()
      await engine.checkTransactionsInnerLoop()
      assert.equal(engine.getBlockHeight(), 90000)
      assert.deepEqual(errors, [])
    }
    await waitUntil(() => server.openSockets === 1)
  })

  it('polls with one client, and reports that client when it fails', async function () {
    const server = await makeServer()
    const { tools, makeWallet } = await makePlugin(server)
    const { engine, errors } = await makeWallet('a')
    await engine.startEngine()
    await waitForFirstPolls(server)
    const { rippleApi } = tools

    const reported: Client[] = []
    tools.reconnectApi = async client => {
      reported.push(client)
    }

    // While the server answers:
    engine.otherData.recommendedFee = '0'
    engine.walletLocalData.blockHeight = 0
    engine.nonce = 0
    await engine.checkServerInfoInnerLoop()
    assert.equal(engine.otherData.recommendedFee, '12')
    assert.equal(engine.getBlockHeight(), 90000)
    await engine.checkTransactionsInnerLoop()
    assert.equal(engine.walletLocalData.lastAddressQueryHeight, 90000)
    await engine.checkAccountInnerLoop()
    assert.equal(engine.nonce, 1)
    assert.deepEqual(errors, [])
    assert.deepEqual(reported, [])

    // While it is gone:
    await server.stop()
    await waitUntil(() => !rippleApi.isConnected())
    await engine.checkServerInfoInnerLoop()
    assert.equal(engine.otherData.recommendedFee, '10')
    await engine.checkTransactionsInnerLoop()
    await engine.checkAccountInnerLoop()
    for (const [index, start] of [
      'Error fetching recommended fee: ',
      'Error fetching height: ',
      'Error fetching transactions: ',
      'Error fetching address info: '
    ].entries()) {
      assert.match(errors[index], new RegExp(`^${start}\\w+Error `))
      assert.isTrue(reported[index] === rippleApi)
    }
    assert.equal(errors.length, 4)
    assert.equal(reported.length, 4)
  })

  it('checks a new token only with a connection', async function () {
    const server = await makeServer()
    const { tools, makeWallet } = await makePlugin(server)
    const { engine, errors, unactivated } = await makeWallet('a')

    // Before the wallet has a connection:
    await engine.changeEnabledTokenIds([TOKEN_ID])
    assert.deepEqual(server.commands, [])
    assert.deepEqual(errors, [])
    await engine.changeEnabledTokenIds([])

    // While connected:
    await engine.startEngine()
    await waitForFirstPolls(server)
    await engine.changeEnabledTokenIds([TOKEN_ID])
    assert.deepEqual(unactivated, [[TOKEN_ID]])

    // When the server has just gone:
    const { rippleApi } = tools
    await server.stop()
    await waitUntil(() => !rippleApi.isConnected())
    await engine.changeEnabledTokenIds([])
    assert.match(errors[0], /^Error fetching address info: /)
    assert.match(errors[1], /^Error checking for unactivated tokens: /)
    assert.equal(errors.length, 2)
  })
})
