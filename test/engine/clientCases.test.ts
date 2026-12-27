import { assert } from 'chai'
import { afterEach, describe, it } from 'mocha'

import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { holdRequests } from '../fake/fakeRequests'
import { makeFixtureEngine } from '../fake/makeFixtureEngine'
import { ClientFixture, clientFixtures } from '../fixtures/clientCaseFixtures'
import {
  ClientCaseServer,
  connectClient,
  getClientCaseAddresses,
  makeClientCaseServer
} from '../fixtures/clientCaseServers'
import { FakeFetchTransfer } from '../fixtures/fetchCaseServers'
import {
  ChainDriver,
  ChainSession,
  checkHistory,
  checkReceive,
  checkResync,
  checkSend,
  closeSessionsAfterTest,
  ExpectedTransaction,
  killAndWait,
  openSession,
  runPass,
  waitUntil
} from './engineCases'

/** An engine with its server, which the announcement test delays. */
interface ClientSession extends ChainSession {
  server: ClientCaseServer
}

const TXID_IN = '1'.repeat(64)
const TXID_OUT = '2'.repeat(64)
const TXID_GAIN = '3'.repeat(64)

// What the server has:
const received: FakeFetchTransfer = {
  amount: '3000000000000000',
  blockHeight: 3400000,
  date: 1719000000,
  fee: '10000',
  isSend: false,
  txid: TXID_IN
}
const sent: FakeFetchTransfer = {
  amount: '1000000000000000',
  blockHeight: 3400010,
  date: 1719000010,
  fee: '10000',
  isSend: true,
  txid: TXID_OUT
}
const gain: FakeFetchTransfer = {
  ...received,
  amount: '250000000000000',
  blockHeight: 3500005,
  date: 1720000005,
  txid: TXID_GAIN
}

/**
 * A wallet that has received 3000000000000000 and sent 1000000000000000.
 * `gain` adds 250000000000000 in the newest block.
 */
function makeClientDriver(fixture: ClientFixture): ChainDriver<ClientSession> {
  const { pluginId, receive, reportsOldAsNew } = fixture
  const { walletAddress } = getClientCaseAddresses(pluginId)

  const incomingTx: ExpectedTransaction = {
    blockHeight: 3400000,
    confirmations: 'confirmed',
    date: 1719000000,
    isSend: false,
    nativeAmount: '3000000000000000',
    networkFee: '0',
    ourReceiveAddresses: [walletAddress],
    txid: TXID_IN,
    ...fixture.received
  }
  const outgoingTx: ExpectedTransaction = {
    blockHeight: 3400010,
    confirmations: 'confirmed',
    date: 1719000010,
    isSend: true,
    nativeAmount: '-1000000000010000',
    networkFee: '10000',
    ourReceiveAddresses: [],
    txid: TXID_OUT,
    ...fixture.sent
  }

  return {
    expected: [
      {
        balance: '1999999999990000',
        tokenId: null,
        transactions: [outgoingTx, incomingTx]
      }
    ],
    expectedGain:
      receive == null
        ? undefined
        : {
            balance: '2249999999990000',
            tokenId: null,
            transaction: {
              ...incomingTx,
              blockHeight: 3500005,
              date: 1720000005,
              nativeAmount: '250000000000000',
              txid: TXID_GAIN
            }
          },
    reportsOldAsNew,

    async make(callbacks) {
      const server = makeClientCaseServer(pluginId, {
        balance: '1999999999990000',
        blockHeight: 3500000,
        transfers: [received, sent]
      })
      const { engine, privateKeys, tools } = await makeFixtureEngine(pluginId, {
        callbacks,
        // `holdRequests` can replace this later:
        fetch: async (uri, opts) => await server.fetch(uri, opts),
        initOptions: pluginId === 'polkadot' ? { subscanApiKey: 'fake' } : {}
      })
      const disconnectClient = connectClient(pluginId, server, tools)

      return {
        engine: engine as CurrencyEngine<any, any, any>,
        privateKeys,
        requests: server.requests,
        server,

        async close() {
          try {
            await killAndWait(engine, server.requests)
          } finally {
            disconnectClient()
          }
        },

        gain() {
          server.balance = '2249999999990000'
          server.blockHeight = 3500005
          server.transfers = [received, sent, gain]
        },

        async sync() {
          await fixture.sync(engine)
        }
      }
    }
  }
}

describe('Client library engines', function () {
  this.timeout(30000)
  afterEach(closeSessionsAfterTest)

  for (const fixture of clientFixtures) {
    const { history, pluginId, receive, resync, send } = fixture
    const driver = makeClientDriver(fixture)

    if (history != null) {
      it(`#${history} ${pluginId} lists its history`, async function () {
        await checkHistory(driver)
      })
    }

    if (receive != null) {
      it(`#${receive} ${pluginId} reports a receive once`, async function () {
        await checkReceive(driver)
      })
    }

    it(`#${resync} ${pluginId} rebuilds its history and balance on a resync`, async function () {
      await checkResync(driver)
    })

    if (send != null) {
      it(`#${send.caseId} ${pluginId} signs a send`, async function () {
        await checkSend(driver, send.sendCase)
      })
    }
  }

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1195
  it.skip('liberland does not report its old transactions as new', async function () {
    const fixture = clientFixtures.find(row => row.pluginId === 'liberland')
    if (fixture == null) throw new Error('No fixture for liberland')
    const { reports, session } = await openSession(makeClientDriver(fixture))
    const { engine, server } = session

    // The balance comes before the history:
    const history = holdRequests(server, (uri, body) =>
      body.includes('"Transfers"')
    )
    await engine.startEngine()
    await waitUntil(
      () =>
        history.isHolding() &&
        engine.getBalance({ tokenId: null }) === '1999999999990000',
      'Liberland has its balance and has asked for its history'
    )
    history.release()
    await runPass(session)
    assert.deepEqual(
      reports.transactions.map(({ isNew }) => isNew),
      [false, false]
    )
  })
})
