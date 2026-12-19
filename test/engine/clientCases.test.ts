import { Ecc } from '@fioprotocol/fiojs'
import { FIOSDK } from '@fioprotocol/fiosdk'
import { Transactions } from '@fioprotocol/fiosdk/lib/transactions/Transactions'
import { Metadata, TypeRegistry } from '@polkadot/types'
import { signatureVerify } from '@polkadot/util-crypto'
import { assert } from 'chai'
import { EdgeCurrencyEngine } from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'
import { base16 } from 'rfc4648'

import { AlgorandEngine } from '../../src/algorand/AlgorandEngine'
import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { FioEngine } from '../../src/fio/FioEngine'
import { PolkadotEngine } from '../../src/polkadot/PolkadotEngine'
import { XrpEngine } from '../../src/ripple/RippleEngine'
import { holdRequests } from '../fake/fakeRequests'
import { makeFixtureEngine } from '../fake/makeFixtureEngine'
import {
  ClientCasePluginId,
  ClientCaseServer,
  connectClient,
  getClientCaseAddresses,
  makeClientCaseServer,
  SUBSTRATE_GENESIS_HASH,
  SUBSTRATE_VERSION,
  substrateRuntimes
} from '../fixtures/clientCaseServers'
import { FakeFetchTransfer } from '../fixtures/fetchCaseServers'
import {
  ChainDriver,
  ChainSession,
  checkHistory,
  checkReceive,
  checkResync,
  checkSend,
  closeSessions,
  ExpectedTransaction,
  openSession,
  runPass,
  SendCase,
  waitForRequests
} from './engineCases'

interface ClientFixture {
  pluginId: ClientCasePluginId
  /** What differs from the transactions that `makeClientDriver` expects. */
  received?: Partial<ExpectedTransaction>
  /** True if a first sync wrongly reports old transactions as new. */
  reportsOldAsNew?: boolean
  sent?: Partial<ExpectedTransaction>
  /** Runs one full pass. */
  sync: (engine: EdgeCurrencyEngine) => Promise<void>

  // The TestRail cases:
  history?: string
  receive?: string
  resync: string
  send?: { caseId: string; sendCase: SendCase }
}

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

/** A send of 500000000000000 of the chain's coin. */
function makeSpendInfo(pluginId: ClientCasePluginId): SendCase['spendInfo'] {
  const { otherAddress } = getClientCaseAddresses(pluginId)
  return {
    spendTargets: [
      { nativeAmount: '500000000000000', publicAddress: otherAddress }
    ],
    tokenId: null
  }
}

const FIO_CHAIN_ID =
  '21dcae42c0182200e93f954a074011f9048a7624c6fe81d3c9541a614a88bd1c'

const fioSend: SendCase = {
  async decode({ otherParams }) {
    const {
      compression,
      packed_trx: packed,
      signatures
    } = otherParams?.signedTx
    const { walletAddress } = getClientCaseAddresses('fio')
    const bytes = base16.parse(packed)
    const transactions = new Transactions(
      new FIOSDK('', walletAddress, [], globalThis.fetch).config
    )
    const transaction = await transactions.deserialize({
      chainId: FIO_CHAIN_ID,
      serializedTransaction: bytes
    })
    // A signature covers the chain, the transaction, and the hash of its
    // context-free data, which is zero if it has none:
    const payload = Buffer.concat([
      base16.parse(FIO_CHAIN_ID),
      bytes,
      Buffer.alloc(32)
    ])
    return {
      actions: transaction.actions,
      blockNumber: transaction.ref_block_num,
      blockPrefix: transaction.ref_block_prefix,
      compression,
      expiration: transaction.expiration,
      isSigned: signatures.map((signature: string) =>
        Ecc.Signature.fromString(signature).verify(payload, walletAddress)
      )
    }
  },
  expected: {
    nativeAmount: '-500002000000000',
    networkFee: '2000000000',
    signed: {
      actions: [
        {
          account: 'fio.token',
          authorization: [{ actor: 'fmkzbwm4nrbm', permission: 'active' }],
          data: {
            actor: 'fmkzbwm4nrbm',
            amount: '500000000000000',
            max_fee: '2000000000',
            payee_public_key:
              'FIO7bxrQUTbQ4mqcoefhWPz1aFieN4fA9RQAiozRz7FrUChHZ7Rb8',
            tpid: 'finance@edge'
          },
          name: 'trnsfiopubky'
        }
      ],
      // The last 16 bits of 3499900, the newest irreversible block:
      blockNumber: 26492,
      blockPrefix: 1234,
      compression: 0,
      // Three minutes after the newest block:
      expiration: '2026-12-01T00:03:00.000',
      isSigned: [true]
    }
  },
  spendInfo: makeSpendInfo('fio')
}

/** Reads a signed transaction with a registry that the engine never sees. */
function decodeSubstrate(
  pluginId: 'liberland' | 'polkadot',
  signedTx: string
): unknown {
  const { metadata, ss58Format } = substrateRuntimes[pluginId]
  const registry = new TypeRegistry()
  registry.setChainProperties(
    registry.createType('ChainProperties', { ss58Format })
  )
  registry.setMetadata(new Metadata(registry, metadata))

  const extrinsic = registry.createType('Extrinsic', signedTx)
  const { era, method, nonce, signature, signer, tip } = extrinsic
  const { specVersion, transactionVersion } = SUBSTRATE_VERSION
  const payload = registry.createType(
    'ExtrinsicPayload',
    {
      blockHash: SUBSTRATE_GENESIS_HASH,
      era,
      genesisHash: SUBSTRATE_GENESIS_HASH,
      method: method.toHex(),
      nonce,
      specVersion,
      tip,
      transactionVersion
    },
    // The top bit only says that the transaction is signed:
    { version: extrinsic.version & 0x7f }
  )
  return {
    args: method.args.map(String),
    call: `${method.section}.${method.method}`,
    isImmortal: era.isImmortalEra,
    isSigned: signatureVerify(
      payload.toU8a({ method: true }),
      signature.toU8a(),
      signer.toString()
    ).isValid,
    nonce: nonce.toNumber(),
    signer: signer.toString(),
    tip: tip.toString()
  }
}

const liberlandSend: SendCase = {
  decode: ({ signedTx }) => decodeSubstrate('liberland', signedTx),
  expected: {
    // The estimate of 160000000, less the fee of two bytes, 153600000:
    nativeAmount: '-500000006400000',
    networkFee: '6400000',
    signed: {
      args: [
        '5CDvHBym6RLoxTdX9MS1acpaDbNxaFagqM5LpBiFGjWT6o1n',
        '500000000000000'
      ],
      call: 'balances.transferKeepAlive',
      isImmortal: true,
      isSigned: true,
      // The wallet has sent one transaction, whose number was 0:
      nonce: 1,
      signer: '5Hj6Gkb8e3m4KgX4YwBfRfqtENa8o91gK3V9MVWDWXM2UbzQ',
      tip: '0'
    }
  },
  spendInfo: makeSpendInfo('liberland')
}

const polkadotSend: SendCase = {
  decode: ({ signedTx }) => decodeSubstrate('polkadot', signedTx),
  expected: {
    // The estimate of 160000000, less the fee of one byte, 1000000:
    nativeAmount: '-500000159000000',
    networkFee: '159000000',
    signed: {
      args: [
        '1ADRXEpxCcHPze36zV1imej5DNcGZ8puqopyUhbppXyGuhP',
        '500000000000000'
      ],
      call: 'balances.transferKeepAlive',
      isImmortal: true,
      isSigned: true,
      // The wallet has sent one transaction, whose number was 0:
      nonce: 1,
      signer: '16fPR5rCVq2XmDXaWaEfZpg35zZnVSZpPYDdWnVa4cNYeoWY',
      tip: '0'
    }
  },
  spendInfo: makeSpendInfo('polkadot')
}

const clientFixtures: ClientFixture[] = [
  {
    pluginId: 'algorand',
    history: '781003',
    resync: '780932',
    async sync(engine) {
      const algorandEngine = engine as AlgorandEngine
      await algorandEngine.queryBalance()
      await algorandEngine.queryTransactionParams()
      await algorandEngine.queryTransactions()
    }
  },
  {
    pluginId: 'fio',
    receive: '781063',
    resync: '780936',
    send: { caseId: '781062', sendCase: fioSend },
    async sync(engine) {
      const fioEngine = engine as FioEngine
      await fioEngine.checkBlockchainInnerLoop()
      await fioEngine.checkAccountInnerLoop()
      await fioEngine.checkTransactionsInnerLoop()
    }
  },
  {
    pluginId: 'liberland',
    // When the balance comes first. See the skipped test below:
    reportsOldAsNew: true,
    // Liberland's server does not give the fee:
    sent: { nativeAmount: '-1000000000000000', networkFee: '0' },
    history: '779980',
    receive: '781010',
    resync: '780938',
    send: { caseId: '781009', sendCase: liberlandSend },
    async sync(engine) {
      const liberlandEngine = engine as PolkadotEngine
      await liberlandEngine.queryBlockheight()
      await liberlandEngine.queryBalance()
      await liberlandEngine.queryLiberlandTransactions()
    }
  },
  {
    pluginId: 'polkadot',
    // The engine gives the sender's fee:
    received: { networkFee: '10000' },
    history: '781049',
    receive: '781048',
    resync: '780941',
    send: { caseId: '780055', sendCase: polkadotSend },
    async sync(engine) {
      const polkadotEngine = engine as PolkadotEngine
      await polkadotEngine.queryBlockheight()
      await polkadotEngine.queryBalance()
      await polkadotEngine.queryTransactions()
    }
  },
  {
    pluginId: 'ripple',
    history: '781017',
    resync: '780157',
    async sync(engine) {
      const xrpEngine = engine as XrpEngine
      await xrpEngine.checkServerInfoInnerLoop()
      await xrpEngine.checkAccountInnerLoop()
      await xrpEngine.checkTransactionsInnerLoop()
    }
  }
]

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
            await engine.killEngine()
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
  afterEach(closeSessions)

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
    await waitForRequests(session)
    assert.isTrue(history.isHolding())
    history.release()
    await runPass(session)
    assert.deepEqual(
      reports.transactions.map(({ isNew }) => isNew),
      [false, false]
    )
  })
})
