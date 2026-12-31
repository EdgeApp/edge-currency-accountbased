import { assert } from 'chai'
import { describe, it } from 'mocha'
import type { Client } from 'xrpl'

import { builtinTokens } from '../../src/ripple/rippleInfo'
import { expectRejection } from '../expectRejection'
import { FakeRippled, scaleTimers, useFakeRippled } from '../fake/fakeRippled'
import { useRippleEngines } from '../fake/fakeRippleEngines'
import { hideConsoleErrors } from '../fake/hideConsoleErrors'
import { waitUntil } from '../fake/waitUntil'

const [TOKEN_ID] = Object.keys(builtinTokens)

describe('RippleEngine polling', function () {
  this.timeout(30000)
  hideConsoleErrors()
  const makeServer = useFakeRippled()
  scaleTimers()
  const makePlugin = useRippleEngines()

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

    // xrpl quotes the request, which holds the wallet's address:
    const { publicKey } = engine.walletLocalData
    assert.isNotEmpty(publicKey)
    for (const line of errors) assert.notInclude(line, publicKey)
    for (const line of errors.slice(2)) {
      assert.include(line, '"account":"<address>"')
    }
  })

  it('uses the default fee while no server can be reached', async function () {
    const server = await makeServer()
    const { tools, makeWallet } = await makePlugin(server)
    const { engine } = await makeWallet('a')
    await engine.startEngine()
    await waitForFirstPolls(server)
    await server.stop()
    await waitUntil(() => !tools.rippleApi.isConnected())

    engine.otherData.recommendedFee = '5000'
    await expectRejection(engine.checkServerInfoInnerLoop())
    assert.equal(engine.otherData.recommendedFee, '10')
  })

  it('keeps to its client when another one replaces it mid-poll', async function () {
    const server = await makeServer()
    const { tools, makeWallet } = await makePlugin(server)
    const { engine } = await makeWallet('a')
    const reported: Client[] = []
    tools.reconnectApi = async client => {
      reported.push(client)
    }

    /** A client that is replaced during its first request. */
    const makeReplaced = (next: any, reply?: object): any => ({
      balanceCalls: 0,
      async getBalances() {
        ++this.balanceCalls
        return []
      },
      async request() {
        tools.rippleApi = next
        if (reply == null) throw new Error('gone')
        return reply
      }
    })

    // The fee request and the height request use one client each:
    const last = makeReplaced(undefined)
    const second = makeReplaced(last)
    const first = makeReplaced(second)
    tools.rippleApi = first
    await engine.checkServerInfoInnerLoop()
    assert.lengthOf(reported, 2)
    assert.isTrue(reported[0] === first)
    assert.isTrue(reported[1] === second)

    for (const poll of [
      async () => await engine.checkTransactionsInnerLoop(),
      async () => await engine.checkAccountInnerLoop()
    ]) {
      reported.length = 0
      const failed = makeReplaced(last)
      tools.rippleApi = failed
      await poll()
      assert.lengthOf(reported, 1)
      assert.isTrue(reported[0] === failed)
    }

    // An account poll finishes on the client it started with:
    reported.length = 0
    const answered = makeReplaced(last, {
      result: { account_data: { Balance: '0', Sequence: 1 } }
    })
    tools.rippleApi = answered
    await engine.checkAccountInnerLoop()
    assert.equal(answered.balanceCalls, 1)
    assert.equal(last.balanceCalls, 0)
    assert.deepEqual(reported, [])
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
