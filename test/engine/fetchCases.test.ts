import { Transaction, TransferTransaction } from '@hashgraph/sdk'
import { assert } from 'chai'
import { afterEach, describe, it } from 'mocha'
import { base16, base64 } from 'rfc4648'

import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { holdRequests } from '../fake/fakeRequests'
import { makeFixtureEngine } from '../fake/makeFixtureEngine'
import {
  FetchFixture,
  fetchFixtures,
  hederaSend,
  PAID_OUTGOING
} from '../fixtures/fetchCaseFixtures'
import {
  FakeFetchTransfer,
  FetchCasePluginId,
  FetchCaseServer,
  getFetchCaseAddresses,
  makeFetchCaseServer,
  refuseClients,
  SOLANA_TOKEN_ID
} from '../fixtures/fetchCaseServers'
import {
  ChainDriver,
  ChainSession,
  checkHistory,
  checkReceive,
  checkResync,
  checkSend,
  closeSessionsAfterTest,
  ExpectedAsset,
  ExpectedGain,
  ExpectedTransaction,
  killAndWait,
  openSession,
  runPass,
  waitForRequests,
  waitUntil
} from './engineCases'

/** What an engine test and its server agree on. */
interface FetchScript {
  balance: string
  expected: ExpectedAsset[]
  /** Missing on a chain that has no receive case. */
  expectedGain?: ExpectedGain
  tokenBalance?: string
  transfers: FakeFetchTransfer[]
}

/** An engine with its server, which the retry tests change themselves. */
interface FetchSession extends ChainSession {
  server: FetchCaseServer
}

const TXID_IN = '1'.repeat(64)
const TXID_OUT = '2'.repeat(64)
const TXID_GAIN = '3'.repeat(64)
const TXID_TOKEN_IN = '4'.repeat(64)

// What the server has:
const received: FakeFetchTransfer = {
  amount: '30000000000',
  blockHeight: 3400000,
  date: 1719000000,
  fee: '10000',
  isSend: false,
  txid: TXID_IN
}
const sent: FakeFetchTransfer = {
  amount: '10000000000',
  blockHeight: 3400010,
  date: 1719000010,
  fee: '10000',
  isSend: true,
  txid: TXID_OUT
}
const gain: FakeFetchTransfer = {
  ...received,
  amount: '2500000000',
  blockHeight: 3500005,
  date: 1720000005,
  txid: TXID_GAIN
}

/**
 * A wallet that has received 30000000000 and sent 10000000000. `gain` adds
 * 2500000000 in the newest block.
 */
function makeCoinScript(fixture: FetchFixture): FetchScript {
  const { gained, outgoing = PAID_OUTGOING, pluginId, receive } = fixture
  const { balance, balanceAfterGain, nativeAmount, networkFee } = outgoing
  const { walletAddress } = getFetchCaseAddresses(pluginId)

  const incomingTx: ExpectedTransaction = {
    blockHeight: 3400000,
    confirmations: 'confirmed',
    date: 1719000000,
    isSend: false,
    nativeAmount: '30000000000',
    // Most of these engines give the sender's fee for a receive:
    networkFee: '10000',
    ourReceiveAddresses: [walletAddress],
    txid: TXID_IN,
    ...fixture.received
  }
  const outgoingTx: ExpectedTransaction = {
    blockHeight: 3400010,
    confirmations: 'confirmed',
    date: 1719000010,
    isSend: true,
    nativeAmount,
    networkFee,
    ourReceiveAddresses: [],
    txid: TXID_OUT,
    ...fixture.sent
  }

  return {
    balance,
    expected: [
      { balance, tokenId: null, transactions: [outgoingTx, incomingTx] }
    ],
    expectedGain:
      receive == null
        ? undefined
        : {
            balance: balanceAfterGain,
            tokenId: null,
            transaction: {
              ...incomingTx,
              blockHeight: 3500005,
              date: 1720000005,
              nativeAmount: '2500000000',
              txid: TXID_GAIN,
              ...gained
            }
          },
    transfers: [received, { ...sent, fee: networkFee }]
  }
}

/**
 * A Solana wallet that has received 30000000000 lamports, and that has
 * received 25 USDC and sent 10. It has sent no SOL, because the engine counts
 * the fee of a SOL send twice. See the skipped test below.
 */
function makeSolanaTokenScript(): FetchScript {
  const { walletAddress } = getFetchCaseAddresses('solana')
  const incomingTx: ExpectedTransaction = {
    blockHeight: 3400000,
    confirmations: 'confirmed',
    date: 1719000000,
    isSend: false,
    nativeAmount: '30000000000',
    // The engine gives the sender's fee for a receive:
    networkFee: '10000',
    ourReceiveAddresses: [walletAddress],
    txid: TXID_IN
  }
  const tokenFeeTx: ExpectedTransaction = {
    blockHeight: 3400010,
    confirmations: 'confirmed',
    date: 1719000010,
    isSend: true,
    nativeAmount: '-10000',
    // The engine gives the fee of a token send only in the token's own
    // transaction, as its `parentNetworkFee`:
    networkFee: '0',
    ourReceiveAddresses: [],
    txid: TXID_OUT
  }

  return {
    balance: '29999990000',
    expected: [
      {
        balance: '29999990000',
        tokenId: null,
        transactions: [tokenFeeTx, incomingTx]
      },
      {
        balance: '15000000',
        tokenId: SOLANA_TOKEN_ID,
        transactions: [
          {
            ...tokenFeeTx,
            nativeAmount: '-10000000',
            parentNetworkFee: '10000'
          },
          {
            ...incomingTx,
            blockHeight: 3400005,
            date: 1719000005,
            nativeAmount: '25000000',
            networkFee: '0',
            txid: TXID_TOKEN_IN
          }
        ]
      }
    ],
    tokenBalance: '15000000',
    transfers: [
      received,
      {
        ...received,
        amount: '25000000',
        blockHeight: 3400005,
        date: 1719000005,
        isToken: true,
        txid: TXID_TOKEN_IN
      },
      { ...sent, amount: '10000000', isToken: true }
    ]
  }
}

function makeFetchDriver(
  fixture: FetchFixture,
  script: FetchScript = makeCoinScript(fixture)
): ChainDriver<FetchSession> {
  const { pluginId, reportsOldAsNew } = fixture
  const { balance, expected, expectedGain, tokenBalance, transfers } = script

  return {
    expected,
    expectedGain,
    reportsOldAsNew,

    async make(callbacks) {
      const server = makeFetchCaseServer(pluginId, {
        balance,
        blockHeight: 3500000,
        tokenBalance: tokenBalance ?? '0',
        transfers
      })
      const { engine, privateKeys } = await makeFixtureEngine(pluginId, {
        callbacks,
        enabledTokenIds: tokenBalance == null ? [] : [SOLANA_TOKEN_ID],
        // `holdRequests` can replace this later:
        fetch: async (uri, opts) => await server.fetch(uri, opts)
      })
      const restoreClients = refuseClients(engine, server.requests)

      return {
        engine: engine as CurrencyEngine<any, any, any>,
        privateKeys,
        requests: server.requests,
        server,

        beforeResync() {
          server.isResyncing = pluginId === 'hedera'
        },

        async close() {
          try {
            await killAndWait(engine, server.requests)
          } finally {
            restoreClients()
          }
        },

        gain() {
          if (expectedGain == null) throw new Error('No expected gain')
          server.balance = expectedGain.balance
          server.blockHeight = 3500005
          server.transfers = [...transfers, gain]
        },

        async sync() {
          await fixture.sync(engine, server)
        }
      }
    }
  }
}

function findFixture(pluginId: FetchCasePluginId): FetchFixture {
  const fixture = fetchFixtures.find(fixture => fixture.pluginId === pluginId)
  if (fixture == null) throw new Error(`No fixture for ${pluginId}`)
  return fixture
}

describe('Fetch engines', function () {
  this.timeout(30000)
  afterEach(closeSessionsAfterTest)

  for (const fixture of fetchFixtures) {
    const { history, outgoing, pluginId, receive, resync, send } = fixture
    const driver = makeFetchDriver(fixture)

    if (history != null) {
      const title =
        outgoing == null
          ? 'lists its history'
          : 'lists its history, with a send that paid no fee'
      it(`#${history} ${pluginId} ${title}`, async function () {
        await checkHistory(driver)
      })
    }

    if (receive != null) {
      it(`#${receive} ${pluginId} reports a receive once`, async function () {
        await checkReceive(driver)
      })
    }

    if (resync != null) {
      it(`#${resync} ${pluginId} rebuilds its history and balance on a resync`, async function () {
        await checkResync(driver)
      })
    }

    if (send != null) {
      it(`#${send.caseId} ${pluginId} signs a send`, async function () {
        await checkSend(driver, send.sendCase)
      })
    }
  }

  it('#780156 solana rebuilds its history and balances of SOL and a token on a resync, without a SOL send', async function () {
    await checkResync(
      makeFetchDriver(findFixture('solana'), makeSolanaTokenScript())
    )
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1194
  it.skip('filecoin does not report its old transactions as new', async function () {
    await checkHistory(
      makeFetchDriver({ ...findFixture('filecoin'), reportsOldAsNew: false })
    )
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1188
  it.skip('solana counts the fee of a send once', async function () {
    await checkHistory(
      makeFetchDriver({ ...findFixture('solana'), outgoing: PAID_OUTGOING })
    )
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1189
  it.skip('stellar gives its own address for a receive', async function () {
    await checkHistory(
      makeFetchDriver({
        ...findFixture('stellar'),
        received: { parentNetworkFee: '0' }
      })
    )
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1190
  it.skip('hedera rebuilds its balance on a resync without another poll', async function () {
    const { session } = await openSession(
      makeFetchDriver(findFixture('hedera'))
    )
    const { beforeResync, engine } = session
    await engine.startEngine()
    await runPass(session)

    beforeResync?.()
    await engine.resyncBlockchain()
    await new Promise(resolve => setTimeout(resolve, 200))
    assert.equal(engine.getBalance({ tokenId: null }), PAID_OUTGOING.balance)
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1196
  it.skip('hedera rebuilds its history on a resync during a history pass', async function () {
    const driver = makeFetchDriver(findFixture('hedera'))
    const { session } = await openSession(driver)
    const { beforeResync, engine, server } = session

    // The first pass has every transaction, and asks for the time after them:
    const pass = holdRequests(server, uri => {
      const [, after] = uri.match(/timestamp=gt:(\d+)/) ?? []
      return after != null && Number(after) > sent.date
    })
    await engine.startEngine()
    await waitUntil(pass.isHolding, 'Hedera has asked for later transactions')

    // It ends after the wipe, and before the engine has found its account:
    const lookup = holdRequests(server, uri => uri.includes('/accounts?'))
    beforeResync?.()
    try {
      // A resync may wait for the pass, so it can end only after the release:
      const resync = engine.resyncBlockchain()
      await waitForRequests(session)
      pass.release()
      await resync
      await waitForRequests(session)
    } finally {
      pass.release()
      lookup.release()
    }

    await runPass(session)
    const transactions = await engine.getTransactions({ tokenId: null })
    assert.deepEqual(
      transactions.map(({ txid }) => txid),
      [TXID_OUT, TXID_IN]
    )
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1197
  it.skip('hedera lists a send once after its broadcast', async function () {
    const { session } = await openSession(
      makeFetchDriver(findFixture('hedera'))
    )
    const { engine, privateKeys, server } = session
    await engine.startEngine()
    await runPass(session)

    const unsigned = await engine.makeSpend(hederaSend.spendInfo)
    const signed = await engine.signTx(unsigned, privateKeys)
    const transaction = Transaction.fromBytes(base64.parse(signed.signedTx))
    const transactionHash = await transaction.getTransactionHash()
    const { transactionId } = transaction
    const validStart = transactionId?.validStart
    if (validStart == null) throw new Error('No valid start')

    // The SDK's own client would go online:
    Object.assign(TransferTransaction.prototype, {
      execute: async () => ({ transactionHash, transactionId })
    })
    try {
      // As the core does:
      await engine.saveTx(await engine.broadcastTx(signed))
    } finally {
      Reflect.deleteProperty(TransferTransaction.prototype, 'execute')
    }

    server.transfers = [
      ...server.transfers,
      {
        ...sent,
        amount: '500000000',
        date: validStart.seconds.toNumber(),
        txid: base16.stringify(transactionHash),
        validStartNanos: validStart.nanos.toNumber()
      }
    ]
    await runPass(session)
    const transactions = await engine.getTransactions({ tokenId: null })
    assert.deepEqual(
      transactions.map(({ nativeAmount }) => nativeAmount),
      ['-500010000', '-10000010000', '30000000000']
    )
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1198
  it.skip('hedera reports a receive after its first sync as new', async function () {
    const { reports, session } = await openSession(
      makeFetchDriver(findFixture('hedera'))
    )
    const { engine, server } = session
    await engine.startEngine()
    await runPass(session)

    // The engine asks only for what is later than its last pass:
    const date = Math.floor(Date.now() / 1000)
    server.transfers = [...server.transfers, { ...gain, date }]
    await runPass(session)
    const gains = reports.transactions.filter(
      ({ transaction }) => transaction.txid === TXID_GAIN
    )
    assert.deepEqual(
      gains.map(({ isNew }) => isNew),
      [true]
    )
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1191
  it.skip('cardano drops an output that another device spent on a resync', async function () {
    const script = makeCoinScript(findFixture('cardano'))
    const { session } = await openSession(
      makeFetchDriver(findFixture('cardano'), {
        ...script,
        balance: '30000000000',
        transfers: [received]
      })
    )
    const { engine, server } = session
    await engine.startEngine()
    await runPass(session)

    server.balance = script.balance
    server.transfers = script.transfers
    await runPass(session)
    await engine.resyncBlockchain()
    await runPass(session)
    assert.equal(engine.getBalance({ tokenId: null }), '19999990000')
  })

  for (const pluginId of ['hedera', 'ton'] as const) {
    // https://github.com/EdgeApp/edge-currency-accountbased/issues/1187
    it.skip(`${pluginId} waits before it repeats a failed history request`, async function () {
      const { session } = await openSession(
        makeFetchDriver(findFixture(pluginId))
      )
      const { server, sync } = session

      server.historyFailures = 10
      const pass = sync()
      try {
        await new Promise(resolve => setTimeout(resolve, 200))
        assert.isAbove(server.historyFailures, 0)
      } finally {
        server.historyFailures = 0
        await pass
      }
    })
  }
})
