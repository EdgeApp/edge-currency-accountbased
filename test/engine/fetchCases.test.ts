import { PublicKey, Transaction, TransferTransaction } from '@hashgraph/sdk'
import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519'
import { Transaction as SuiTransaction } from '@mysten/sui/transactions'
import { localForger } from '@taquito/local-forging'
import { b58Encode, PrefixV2, verifySignature } from '@taquito/utils'
import { signVerify } from '@ton/crypto'
import { beginCell, Cell, loadMessageRelaxed } from '@ton/ton'
import { assert } from 'chai'
import { EdgeCurrencyEngine } from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'
import { base16, base64 } from 'rfc4648'

import { CardanoEngine } from '../../src/cardano/CardanoEngine'
import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { FilecoinEngine } from '../../src/filecoin/FilecoinEngine'
import { HederaEngine } from '../../src/hedera/HederaEngine'
import { SolanaEngine } from '../../src/solana/SolanaEngine'
import { StellarEngine } from '../../src/stellar/StellarEngine'
import { SuiEngine } from '../../src/sui/SuiEngine'
import { TezosEngine } from '../../src/tezos/TezosEngine'
import { TonEngine } from '../../src/ton/TonEngine'
import { TronEngine } from '../../src/tron/TronEngine'
import { holdRequests } from '../fake/fakeRequests'
import { makeFixtureEngine } from '../fake/makeFixtureEngine'
import {
  FakeFetchTransfer,
  FetchCasePluginId,
  FetchCaseServer,
  getFetchCaseAddresses,
  HEDERA_PUBLIC_KEY,
  makeFetchCaseServer,
  SOLANA_TOKEN_ID,
  SUI_COIN,
  TEZOS_BLOCK_HASH,
  TEZOS_PUBLIC_KEY
} from '../fixtures/fetchCaseServers'
import {
  ChainDriver,
  ChainSession,
  checkHistory,
  checkReceive,
  checkResync,
  checkSend,
  closeSessions,
  ExpectedAsset,
  ExpectedGain,
  ExpectedTransaction,
  openSession,
  runPass,
  SendCase,
  waitForRequests,
  waitUntil
} from './engineCases'

/** The wallet's one send of 10000000000, and what it leaves of 30000000000. */
interface OutgoingFixture {
  balance: string
  balanceAfterGain: string
  nativeAmount: string
  networkFee: string
}

interface FetchFixture {
  /** `PAID_OUTGOING` if missing. */
  outgoing?: OutgoingFixture
  pluginId: FetchCasePluginId
  /** True if a first sync wrongly reports old transactions as new. */
  reportsOldAsNew?: boolean
  /** Runs one pass of everything that the engine polls. */
  sync: (engine: EdgeCurrencyEngine, server: FetchCaseServer) => Promise<void>

  // Where the engine's transactions differ from the server's:
  gained?: Partial<ExpectedTransaction>
  received?: Partial<ExpectedTransaction>
  sent?: Partial<ExpectedTransaction>

  // TestRail case ids:
  history?: string
  receive?: string
  resync?: string
  send?: { caseId: string; sendCase: SendCase }
}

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

const PAID_OUTGOING: OutgoingFixture = {
  balance: '19999990000',
  balanceAfterGain: '22499990000',
  nativeAmount: '-10000010000',
  networkFee: '10000'
}

/**
 * A send whose sender paid no fee. Solana uses it because the engine counts a
 * fee twice there. See the skipped test below.
 */
const FREE_OUTGOING: OutgoingFixture = {
  balance: '20000000000',
  balanceAfterGain: '22500000000',
  nativeAmount: '-10000000000',
  networkFee: '0'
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

const { walletAddress: SUI_ADDRESS } = getFetchCaseAddresses('sui')
const SUI_PUBLIC_KEY = 'aDs/GnjvqfAk/1dCFVb8ic5j1yyAh7zxG/3oqXcCKrw='
const TON_PUBLIC_KEY =
  '66992384a1963131434bd7ba1e1c58e1af4a42d781a284510aa9b4f56a1c89f3'

function toHex(bytes: Uint8Array): string {
  return base16.stringify(bytes).toLowerCase()
}

/** A send of 500000000 of the chain's coin. */
function makeSpendInfo(pluginId: FetchCasePluginId): SendCase['spendInfo'] {
  const { otherAddress } = getFetchCaseAddresses(pluginId)
  return {
    spendTargets: [{ nativeAmount: '500000000', publicAddress: otherAddress }],
    tokenId: null
  }
}

const hederaSend: SendCase = {
  decode({ signedTx }) {
    const transaction = Transaction.fromBytes(base64.parse(signedTx))
    if (!(transaction instanceof TransferTransaction)) {
      throw new Error('Not a transfer')
    }
    const { hbarTransfers, maxTransactionFee, transactionId } = transaction
    return {
      isSigned:
        PublicKey.fromString(HEDERA_PUBLIC_KEY).verifyTransaction(transaction),
      maxFee: maxTransactionFee?.toTinybars().toString(),
      memo: transaction.transactionMemo,
      payer: transactionId?.accountId?.toString(),
      transfers: [...(hbarTransfers ?? [])].map(([account, amount]) => [
        account.toString(),
        amount.toTinybars().toString()
      ])
    }
  },
  expected: {
    // The plugin gives the most that it allows the fee to be:
    nativeAmount: '-600000000',
    networkFee: '100000000',
    signed: {
      isSigned: true,
      maxFee: '100000000',
      memo: '',
      payer: '0.0.1234',
      transfers: [
        ['0.0.1234', '-500000000'],
        ['0.0.5678', '500000000']
      ]
    }
  },
  spendInfo: makeSpendInfo('hedera')
}

const suiSend: SendCase = {
  async decode({ signedTx }) {
    const { bytes, signature } = JSON.parse(signedTx)
    const { commands, gasData, inputs, sender } =
      SuiTransaction.from(bytes).getData()
    return {
      commands: commands.map(({ $kind, SplitCoins, TransferObjects }) => ({
        $kind,
        ...SplitCoins,
        ...TransferObjects
      })),
      gasData,
      inputs: inputs.map(({ Pure }) => toHex(base64.parse(Pure?.bytes ?? ''))),
      isSigned: await new Ed25519PublicKey(SUI_PUBLIC_KEY).verifyTransaction(
        base64.parse(bytes),
        signature
      ),
      sender
    }
  },
  expected: {
    // Computation and storage, less the rebate:
    nativeAmount: '-501747880',
    networkFee: '1747880',
    signed: {
      commands: [
        {
          $kind: 'SplitCoins',
          amounts: [{ $kind: 'Input', Input: 0 }],
          coin: { $kind: 'GasCoin', GasCoin: true }
        },
        {
          $kind: 'TransferObjects',
          address: { $kind: 'Input', Input: 1 },
          objects: [{ $kind: 'Result', Result: 0 }]
        }
      ],
      gasData: {
        // The fee, and a margin of 1000 gas units at the price of 750:
        budget: '2497880',
        owner: SUI_ADDRESS,
        payment: [SUI_COIN],
        price: '750'
      },
      inputs: [
        // 500000000, as a little-endian number:
        '0065cd1d00000000',
        // The recipient:
        '7ba661f0e68dcfa31c8c20f21d42bc0b973920ee79904bd5683c9259a9925fdf'
      ],
      isSigned: true,
      sender: SUI_ADDRESS
    }
  },
  spendInfo: makeSpendInfo('sui')
}

const tezosSend: SendCase = {
  async decode({ signedTx }) {
    // The last 64 bytes are the signature:
    const operation = signedTx.slice(0, -128)
    const signature = b58Encode(
      base16.parse(signedTx.slice(-128)),
      PrefixV2.Ed25519Signature
    )
    const { branch, contents } = await localForger.parse(operation)
    return {
      branch,
      contents,
      isSigned: verifySignature(
        operation,
        TEZOS_PUBLIC_KEY,
        signature,
        new Uint8Array([3])
      )
    }
  },
  expected: {
    nativeAmount: '-500001350',
    networkFee: '1350',
    signed: {
      branch: TEZOS_BLOCK_HASH,
      contents: [
        {
          amount: '500000000',
          // The account's counter is 7:
          counter: '8',
          destination: 'tz1TC6ETpRC1awG3Sq226TgMx4wHbJRTzod6',
          fee: '1350',
          gas_limit: '10600',
          kind: 'transaction',
          source: 'tz1QJabWdrGAfBmz9xMkFn2YLhfp8ffpYfwd',
          storage_limit: '277'
        }
      ],
      isSigned: true
    }
  },
  spendInfo: makeSpendInfo('tezos')
}

const tonSend: SendCase = {
  decode({ signedTx }) {
    // The body of a v5r1 wallet's message, which ends with the signature:
    const slice = Cell.fromBoc(
      Buffer.from(base64.parse(signedTx))
    )[0].beginParse()
    const signedBits = slice.remainingBits - 512
    const payload = beginCell()
      .storeBits(slice.clone().loadBits(signedBits))
      .storeRef(slice.clone().loadRef())
      .endCell()
    const signature = slice.clone().skip(signedBits).loadBuffer(64)

    const opcode = slice.loadUint(32).toString(16)
    const walletId = slice.loadInt(32)
    slice.skip(32) // The time when it expires
    const seqno = slice.loadUint(32)

    const actions = slice.loadRef().beginParse()
    const otherActions = actions.loadRef().beginParse().remainingBits
    actions.skip(32) // The opcode of "send a message"
    const sendMode = actions.loadUint(8)
    const { info } = loadMessageRelaxed(actions.loadRef().beginParse())
    if (info.type !== 'internal') throw new Error('Not an internal message')

    return {
      amount: info.value.coins.toString(),
      bounce: info.bounce,
      isSigned: signVerify(
        payload.hash(),
        signature,
        Buffer.from(base16.parse(TON_PUBLIC_KEY))
      ),
      opcode,
      otherActions,
      recipient: info.dest.toString(),
      sendMode,
      seqno,
      walletId
    }
  },
  expected: {
    nativeAmount: '-504400200',
    networkFee: '4400200',
    signed: {
      amount: '500000000',
      bounce: false,
      isSigned: true,
      // "sign", for a signed message from outside the chain:
      opcode: '7369676e',
      otherActions: 0,
      recipient: 'EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N',
      // Pay the fee separately, and ignore errors:
      sendMode: 3,
      // The wallet has sent one transaction, whose number was 0:
      seqno: 1,
      // Mainnet (-239) and workchain 0:
      walletId: 2147483409
    }
  },
  spendInfo: makeSpendInfo('ton')
}

const fetchFixtures: FetchFixture[] = [
  {
    pluginId: 'cardano',
    received: { networkFee: '0' },
    // The change comes back to the wallet's own address:
    sent: {
      ourReceiveAddresses: [getFetchCaseAddresses('cardano').walletAddress]
    },
    resync: '780933',
    async sync(engine) {
      const cardanoEngine = engine as CardanoEngine
      await cardanoEngine.queryBlockheight()
      await cardanoEngine.queryBalance()
      await cardanoEngine.queryTransactions()
    }
  },
  {
    pluginId: 'filecoin',
    gained: { confirmations: 1 },
    receive: '781061',
    // See the skipped test below:
    reportsOldAsNew: true,
    resync: '780934',
    async sync(engine) {
      const filecoinEngine = engine as FilecoinEngine
      await filecoinEngine.checkBalance()
      await filecoinEngine.checkBlockHeight()
      // A scan does nothing while the one that `startEngine` began is running:
      await waitUntil(
        () => !filecoinEngine.isScanning,
        'Filecoin has ended its scan'
      )
      await filecoinEngine.checkTransactions()
    }
  },
  {
    pluginId: 'hedera',
    // The engine gives every transaction a height of 1:
    received: { blockHeight: 1 },
    sent: { blockHeight: 1 },
    history: '779577',
    resync: '780937',
    send: { caseId: '781068', sendCase: hederaSend },
    async sync(engine) {
      const hederaEngine = engine as HederaEngine
      await hederaEngine.checkAccountCreationStatus()
      await hederaEngine.queryBalance()
      await hederaEngine.getNewTransactions()
    }
  },
  {
    pluginId: 'solana',
    outgoing: FREE_OUTGOING,
    history: '781092',
    async sync(engine) {
      const solanaEngine = engine as SolanaEngine
      await solanaEngine.queryBalance()
      await solanaEngine.queryTransactions()
    }
  },
  {
    pluginId: 'stellar',
    received: {
      // Wrong: this is the sender. See the skipped test below.
      ourReceiveAddresses: [getFetchCaseAddresses('stellar').otherAddress],
      parentNetworkFee: '0'
    },
    sent: { parentNetworkFee: '0' },
    history: '781013',
    resync: '780942',
    async sync(engine, server) {
      const stellarEngine = engine as StellarEngine
      await stellarEngine.queryFee()
      // This returns before its request ends:
      await stellarEngine.checkBlockchainInnerLoop()
      await waitUntil(
        () => stellarEngine.walletLocalData.blockHeight === server.blockHeight,
        "Stellar has the server's block height"
      )
      await stellarEngine.checkAccountInnerLoop()
      await stellarEngine.checkTransactionsInnerLoop()
    }
  },
  {
    pluginId: 'sui',
    history: '781097',
    receive: '781096',
    resync: '780943',
    send: { caseId: '781095', sendCase: suiSend },
    async sync(engine) {
      const suiEngine = engine as SuiEngine
      await suiEngine.queryBalance()
      await suiEngine.queryTransactions()
    }
  },
  {
    pluginId: 'tezos',
    history: '781114',
    receive: '781113',
    resync: '780944',
    send: { caseId: '779637', sendCase: tezosSend },
    async sync(engine) {
      const tezosEngine = engine as TezosEngine
      await tezosEngine.checkBlockchainInnerLoop()
      await tezosEngine.checkAccountInnerLoop()
      await tezosEngine.checkTransactionsInnerLoop()
    }
  },
  {
    pluginId: 'ton',
    // The engine does not ask for a transaction's block. A received one's id is
    // its hash, and a sent one's id is the hash of the message that began it:
    gained: {
      blockHeight: 1,
      txid: 'QS/cSEz+uZijhtszULtFfAFAshA15unkus0gDF5FCys='
    },
    received: {
      blockHeight: 1,
      txid: 'PnA1ul6piaDH5EXPkU583m65bxBoFgXQo8WK3E1z+wo='
    },
    sent: {
      blockHeight: 1,
      txid: 'ea9452044dccd8a3528b1b584588bc58434b435efde087bd69e4bd715d857d8a'
    },
    history: '781105',
    receive: '781104',
    resync: '780945',
    send: { caseId: '781103', sendCase: tonSend },
    async sync(engine) {
      const tonEngine = engine as TonEngine
      await tonEngine.queryBalance()
      await tonEngine.queryTransactions()
    }
  },
  {
    pluginId: 'tron',
    received: { networkFee: '0' },
    history: '781107',
    resync: '780946',
    async sync(engine) {
      const tronEngine = engine as TronEngine
      await tronEngine.checkBlockchainInnerLoop()
      await tronEngine.checkUpdateNetworkFees()
      await tronEngine.checkAccountInnerLoop()
      await tronEngine.checkTokenBalances()
      await tronEngine.queryTransactions()
    }
  }
]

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

      return {
        engine: engine as CurrencyEngine<any, any, any>,
        privateKeys,
        requests: server.requests,
        server,

        beforeResync() {
          server.isResyncing = pluginId === 'hedera'
        },

        async close() {
          await engine.killEngine()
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
  afterEach(closeSessions)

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
    await engine.resyncBlockchain()
    pass.release()
    await waitForRequests(session)
    lookup.release()

    await runPass(session)
    const transactions = await engine.getTransactions({ tokenId: null })
    assert.deepEqual(
      transactions.map(({ txid }) => txid),
      [TXID_OUT, TXID_IN]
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
