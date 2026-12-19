import { pubkeyToAddress } from '@cosmjs/amino'
import { Secp256k1, Secp256k1Signature, sha256 } from '@cosmjs/crypto'
import { fromHex, toBech32 } from '@cosmjs/encoding'
import { decodePubkey } from '@cosmjs/proto-signing'
import { assert } from 'chai'
import { BinaryReader } from 'cosmjs-types/binary'
import { MsgSend } from 'cosmjs-types/cosmos/bank/v1beta1/tx'
import { Coin } from 'cosmjs-types/cosmos/base/v1beta1/coin'
import {
  AuthInfo,
  SignDoc,
  TxBody,
  TxRaw
} from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { afterEach, describe, it } from 'mocha'
import { base64 } from 'rfc4648'

import { CosmosTools } from '../../src/cosmos/CosmosTools'
import { CosmosEngine } from '../../src/cosmos/engine/CosmosEngine'
import { MidgardEngine } from '../../src/cosmos/engine/MidgardEngine'
import edgeCorePlugins from '../../src/index'
import {
  ACCOUNT_NUMBER,
  FakeCosmosServer,
  FakeCosmosTransfer,
  makeFakeCosmosServer
} from '../fake/fakeCosmosServers'
import { makeFixtureEngine } from '../fake/makeFixtureEngine'
import { getFixtureAddress } from '../plugin/fixtures'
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
  SendCase
} from './engineCases'

interface SendFixture {
  caseId: string
  /** What the transaction declares, in the chain's coin. */
  gasFee: string
  gasLimit: string
  /** The amount and the fee together, for the chain's coin. */
  nativeAmount: string
  /** The fee that the app shows. A token send has it as its parent fee. */
  networkFee: string
}

/** The wallet's one send of 10000000000, and what it leaves of 30000000000. */
interface OutgoingFixture {
  balance: string
  balanceAfterGain: string
  nativeAmount: string
  networkFee: string
}

interface CosmosFixture {
  addressPrefix: string
  chainId: string
  /** Midgard's name for the coin, on a chain with a Midgard server. */
  midgardAsset?: string
  nativeDenom: string
  /** `FREE_OUTGOING` if missing. */
  outgoing?: OutgoingFixture
  pluginId: keyof typeof edgeCorePlugins
  /** Its receive and send are part of the chain's own cases. */
  token?: { denom: string; tokenId: string }

  // TestRail case ids:
  history: string
  receive?: string
  resync: string
  send?: SendFixture
}

/**
 * A send whose sender paid no fee. The Cosmos SDK chains use it because the
 * engine counts a fee twice there. See the skipped test below.
 */
const FREE_OUTGOING: OutgoingFixture = {
  balance: '20000000000',
  balanceAfterGain: '22500000000',
  nativeAmount: '-10000000000',
  networkFee: '0'
}

// A Cosmos SDK chain's fee is the simulated gas of 100000, times 1.5, at the
// average price in the `chain-registry` package.
const cosmosFixtures: CosmosFixture[] = [
  {
    pluginId: 'axelar',
    addressPrefix: 'axelar',
    chainId: 'axelar-dojo-1',
    nativeDenom: 'uaxl',
    history: '781026',
    receive: '780860',
    resync: '780926',
    send: {
      caseId: '780857',
      // At 0.007 uaxl:
      gasFee: '1050',
      gasLimit: '150000',
      nativeAmount: '-500001050',
      networkFee: '1050'
    }
  },
  {
    pluginId: 'coreum',
    addressPrefix: 'core',
    chainId: 'coreum-mainnet-1',
    nativeDenom: 'ucore',
    token: {
      denom:
        'ibc/E1E3674A0E4E1EF9C69646F9AF8D9497173821826074622D831BAB73CCB99A2D',
      tokenId:
        'ibce1e3674a0e4e1ef9c69646f9af8d9497173821826074622d831bab73ccb99a2d'
    },
    history: '781044',
    receive: '780861',
    resync: '780927',
    send: {
      caseId: '780858',
      // At 0.0625 ucore:
      gasFee: '9375',
      gasLimit: '150000',
      nativeAmount: '-500009375',
      networkFee: '9375'
    }
  },
  {
    pluginId: 'cosmoshub',
    addressPrefix: 'cosmos',
    chainId: 'cosmoshub-4',
    nativeDenom: 'uatom',
    history: '779612',
    resync: '780928'
  },
  {
    pluginId: 'mayachain',
    addressPrefix: 'maya',
    chainId: 'mayachain-mainnet-v1',
    midgardAsset: 'MAYA.CACAO',
    nativeDenom: 'cacao',
    // The chain's flat fee, and the declared gas fee of 1:
    outgoing: {
      balance: '17999999999',
      balanceAfterGain: '20499999999',
      nativeAmount: '-12000000001',
      networkFee: '2000000001'
    },
    history: '781076',
    receive: '781075',
    resync: '780929',
    send: {
      caseId: '781074',
      gasFee: '1',
      gasLimit: '60000000',
      nativeAmount: '-2500000001',
      networkFee: '2000000001'
    }
  },
  {
    pluginId: 'nym',
    addressPrefix: 'n',
    chainId: 'nyx',
    nativeDenom: 'unym',
    history: '781007',
    receive: '781006',
    resync: '780939',
    send: {
      caseId: '781005',
      // At 0.025 unym:
      gasFee: '3750',
      gasLimit: '150000',
      nativeAmount: '-500003750',
      networkFee: '3750'
    }
  },
  {
    pluginId: 'osmosis',
    addressPrefix: 'osmo',
    chainId: 'osmosis-1',
    nativeDenom: 'uosmo',
    token: {
      denom:
        'ibc/27394FB092D2ECCD56123C74F36E4C1F926001CEADA9CA97EA622B25F41E5EB2',
      tokenId:
        'ibc27394fb092d2eccd56123c74f36e4c1f926001ceada9ca97ea622b25f41e5eb2'
    },
    history: '781082',
    receive: '780862',
    resync: '780930',
    send: {
      caseId: '780859',
      // At 0.1 uosmo:
      gasFee: '15000',
      gasLimit: '150000',
      nativeAmount: '-500015000',
      networkFee: '15000'
    }
  },
  {
    pluginId: 'thorchainrune',
    addressPrefix: 'thor',
    chainId: 'thorchain-mainnet-v1',
    midgardAsset: 'THOR.RUNE',
    nativeDenom: 'rune',
    // The chain's flat fee. It ignores the declared one:
    outgoing: {
      balance: '19998000000',
      balanceAfterGain: '22498000000',
      nativeAmount: '-10002000000',
      networkFee: '2000000'
    },
    history: '781101',
    receive: '781100',
    resync: '780931',
    send: {
      caseId: '781099',
      gasFee: '1',
      gasLimit: '60000000',
      nativeAmount: '-502000000',
      networkFee: '2000000'
    }
  }
]

const TXID_IN = '1'.repeat(64)
const TXID_OUT = '2'.repeat(64)
const TXID_GAIN = '3'.repeat(64)
const TXID_TOKEN_IN = '4'.repeat(64)

/** An engine with its server, which the Midgard retry test changes itself. */
interface CosmosSession extends ChainSession {
  engine: CosmosEngine
  server: FakeCosmosServer
}

/** What the server has, and what the engine makes of it. */
interface CosmosScript {
  balances: { [denom: string]: string }
  balancesAfterGain: { [denom: string]: string }
  expected: ExpectedAsset[]
  expectedGain: ExpectedGain
  gain: FakeCosmosTransfer
  transfers: FakeCosmosTransfer[]
}

/** The address of another wallet. */
function getOtherAddress({ addressPrefix }: CosmosFixture): string {
  return toBech32(addressPrefix, new Uint8Array(20).fill(7))
}

/**
 * A wallet that has received 30000000000 of the chain's coin. It has also sent
 * 10000000000 or, if `token` is given, received 25000000 tokens and sent
 * 10000000. `gain` adds 2500000000, or 1500000 tokens.
 */
function makeCosmosDriver(
  fixture: CosmosFixture,
  token?: CosmosFixture['token']
): ChainDriver<CosmosSession> {
  const {
    chainId,
    midgardAsset,
    nativeDenom,
    outgoing = FREE_OUTGOING,
    pluginId
  } = fixture
  const address = getFixtureAddress(pluginId)
  const otherAddress = getOtherAddress(fixture)
  const { receive } = fixture

  // What the server has. The other wallet's fees are not this wallet's:
  const received: FakeCosmosTransfer = {
    amount: '30000000000',
    blockHeight: 19000000,
    date: 1719000000,
    denom: nativeDenom,
    fee: '2000',
    from: otherAddress,
    to: address,
    txid: TXID_IN
  }
  const sent: FakeCosmosTransfer = {
    amount: '10000000000',
    blockHeight: 19000010,
    date: 1719000010,
    denom: nativeDenom,
    fee: outgoing.networkFee,
    from: address,
    to: otherAddress,
    txid: TXID_OUT
  }
  const gain: FakeCosmosTransfer = {
    ...received,
    amount: '2500000000',
    blockHeight: 20000005,
    date: 1720000005,
    txid: TXID_GAIN
  }

  // What the engine makes of it:
  const incoming: ExpectedTransaction = {
    blockHeight: 19000000,
    confirmations: 'confirmed',
    date: 1719000000,
    isSend: false,
    nativeAmount: '30000000000',
    networkFee: '0',
    ourReceiveAddresses: [address],
    txid: TXID_IN
  }
  const outgoingTransaction: ExpectedTransaction = {
    blockHeight: 19000010,
    confirmations: 'confirmed',
    date: 1719000010,
    isSend: true,
    nativeAmount: outgoing.nativeAmount,
    networkFee: outgoing.networkFee,
    ourReceiveAddresses: [],
    txid: TXID_OUT
  }
  const gained: ExpectedTransaction = {
    ...incoming,
    blockHeight: 20000005,
    date: 1720000005,
    nativeAmount: '2500000000',
    txid: TXID_GAIN
  }

  const coinScript: CosmosScript = {
    balances: { [nativeDenom]: outgoing.balance },
    balancesAfterGain: { [nativeDenom]: outgoing.balanceAfterGain },
    expected: [
      {
        balance: outgoing.balance,
        tokenId: null,
        transactions: [outgoingTransaction, incoming]
      }
    ],
    expectedGain: {
      balance: outgoing.balanceAfterGain,
      tokenId: null,
      transaction: gained
    },
    gain,
    transfers: [received, sent]
  }
  const makeTokenScript = (denom: string, tokenId: string): CosmosScript => ({
    balances: { [nativeDenom]: '30000000000', [denom]: '15000000' },
    balancesAfterGain: { [nativeDenom]: '30000000000', [denom]: '16500000' },
    expected: [
      { balance: '30000000000', tokenId: null, transactions: [incoming] },
      {
        balance: '15000000',
        tokenId,
        transactions: [
          { ...outgoingTransaction, nativeAmount: '-10000000' },
          {
            ...incoming,
            blockHeight: 19000005,
            date: 1719000005,
            nativeAmount: '25000000',
            txid: TXID_TOKEN_IN
          }
        ]
      }
    ],
    expectedGain: {
      balance: '16500000',
      tokenId,
      transaction: { ...gained, nativeAmount: '1500000' }
    },
    gain: { ...gain, amount: '1500000', denom },
    transfers: [
      received,
      {
        ...received,
        amount: '25000000',
        blockHeight: 19000005,
        date: 1719000005,
        denom,
        txid: TXID_TOKEN_IN
      },
      { ...sent, amount: '10000000', denom }
    ]
  })
  const script =
    token == null ? coinScript : makeTokenScript(token.denom, token.tokenId)

  return {
    expected: script.expected,
    expectedGain: receive == null ? undefined : script.expectedGain,

    async make(callbacks) {
      const server = makeFakeCosmosServer({
        chainId,
        midgardAsset,
        nativeDenom
      })
      server.address = address
      server.balances = script.balances
      server.blockHeight = 20000000
      server.transfers = script.transfers

      const fixtureEngine = await makeFixtureEngine(pluginId, {
        callbacks,
        enabledTokenIds: token == null ? [] : [token.tokenId],
        fetch: server.fetch
      })
      const engine = fixtureEngine.engine as CosmosEngine
      const tools = fixtureEngine.tools as CosmosTools
      // `disconnectClient` drops the clients, so each start connects again:
      tools.connectClient = async () => {
        tools.clients = server.clients
        ++tools.clientCount
      }

      return {
        engine,
        privateKeys: fixtureEngine.privateKeys,
        requests: server.requests,
        server,

        async close() {
          await engine.killEngine()
        },

        gain() {
          server.balances = script.balancesAfterGain
          server.blockHeight = 20000005
          server.transfers = [...script.transfers, script.gain]
        },

        async sync() {
          if (engine instanceof MidgardEngine) await engine.queryChainId()
          await engine.queryBlockheight()
          await engine.queryBalance()
          await engine.queryTransactions()
        }
      }
    }
  }
}

interface DecodedMessage {
  amount: Array<{ amount: string; denom: string }>
  fromAddress: string
  toAddress: string
}

/**
 * Reads the bank module's message, or the one of THORChain and MAYAChain, which
 * has the addresses as bytes. That one is read field by field, because the only
 * library for it is the plugin's own.
 */
function decodeMessage(
  fixture: CosmosFixture,
  message: { typeUrl: string; value: Uint8Array }
): DecodedMessage {
  const { addressPrefix, midgardAsset } = fixture
  if (midgardAsset == null) return MsgSend.decode(message.value)

  const out: DecodedMessage = { amount: [], fromAddress: '', toAddress: '' }
  const reader = new BinaryReader(message.value)
  while (reader.pos < reader.len) {
    // Each tag is the field's number and 2, the type of a field with a length:
    const tag = reader.uint32()
    switch (tag) {
      case (1 << 3) | 2:
        out.fromAddress = toBech32(addressPrefix, reader.bytes())
        break
      case (2 << 3) | 2:
        out.toAddress = toBech32(addressPrefix, reader.bytes())
        break
      case (3 << 3) | 2:
        out.amount.push(Coin.decode(reader.bytes()))
        break
      default:
        throw new Error(`Unexpected tag ${tag}`)
    }
  }
  return out
}

/** A send of 500000000 of the chain's coin, or of 2500000 tokens. */
function makeSendCase(
  fixture: CosmosFixture,
  send: SendFixture,
  token?: CosmosFixture['token']
): SendCase {
  const { addressPrefix, chainId, midgardAsset, nativeDenom, pluginId } =
    fixture
  const { gasFee, gasLimit, nativeAmount, networkFee } = send
  const address = getFixtureAddress(pluginId)
  const amount = token == null ? '500000000' : '2500000'
  const otherAddress = getOtherAddress(fixture)

  return {
    async decode({ signedTx }) {
      const { authInfoBytes, bodyBytes, signatures } = TxRaw.decode(
        fromHex(signedTx)
      )
      const { fee, signerInfos } = AuthInfo.decode(authInfoBytes)
      const { memo, messages } = TxBody.decode(bodyBytes)
      const [{ publicKey, sequence }] = signerInfos
      if (publicKey == null) throw new Error('No public key')
      const pubkey = decodePubkey(publicKey)

      // The signature covers the chain id and the account number, which the
      // transaction itself does not hold:
      const signDoc = SignDoc.encode({
        accountNumber: BigInt(ACCOUNT_NUMBER),
        authInfoBytes,
        bodyBytes,
        chainId
      }).finish()
      const isSigned = await Secp256k1.verifySignature(
        Secp256k1Signature.fromFixedLength(signatures[0]),
        sha256(signDoc),
        base64.parse(pubkey.value)
      )

      return {
        fee: fee?.amount.map(({ amount, denom }) => ({ amount, denom })),
        gasLimit: fee?.gasLimit.toString(),
        isSigned,
        memo,
        messages: messages.map(message => {
          const { amount, fromAddress, toAddress } = decodeMessage(
            fixture,
            message
          )
          return {
            amount: amount.map(({ amount, denom }) => ({ amount, denom })),
            fromAddress,
            toAddress,
            typeUrl: message.typeUrl
          }
        }),
        sequence: sequence.toString(),
        signatureCount: signatures.length,
        signer: pubkeyToAddress(pubkey, addressPrefix)
      }
    },
    expected: {
      nativeAmount: token == null ? nativeAmount : '-2500000',
      networkFee: token == null ? networkFee : '0',
      parentNetworkFee: token == null ? undefined : networkFee,
      signed: {
        fee: [{ amount: gasFee, denom: nativeDenom }],
        gasLimit,
        isSigned: true,
        memo: '',
        messages: [
          {
            amount: [{ amount, denom: token?.denom ?? nativeDenom }],
            fromAddress: address,
            toAddress: otherAddress,
            typeUrl:
              midgardAsset == null
                ? '/cosmos.bank.v1beta1.MsgSend'
                : '/types.MsgSend'
          }
        ],
        // The wallet has sent one transaction, whose sequence was 0:
        sequence: '1',
        signatureCount: 1,
        signer: address
      }
    },
    spendInfo: {
      spendTargets: [{ nativeAmount: amount, publicAddress: otherAddress }],
      tokenId: token?.tokenId ?? null
    }
  }
}

function findFixture(pluginId: string): CosmosFixture {
  const fixture = cosmosFixtures.find(fixture => fixture.pluginId === pluginId)
  if (fixture == null) throw new Error(`No Cosmos fixture for ${pluginId}`)
  return fixture
}

describe('Cosmos engines', function () {
  this.timeout(30000)
  afterEach(closeSessions)

  for (const fixture of cosmosFixtures) {
    const { history, pluginId, receive, resync, send, token } = fixture
    const driver = makeCosmosDriver(fixture)

    const condition =
      fixture.outgoing == null ? ', with a send that paid no fee' : ''
    it(`#${history} ${pluginId} lists its history${condition}`, async function () {
      await checkHistory(driver)
    })

    if (receive != null) {
      const title =
        token == null
          ? 'reports a receive once'
          : 'reports a receive and a token receive once'
      it(`#${receive} ${pluginId} ${title}`, async function () {
        await checkReceive(driver)
        if (token != null) await checkReceive(makeCosmosDriver(fixture, token))
      })
    }

    it(`#${resync} ${pluginId} rebuilds its history and balance on a resync${condition}`, async function () {
      await checkResync(driver)
    })

    if (send != null) {
      const title =
        token == null ? 'signs a send' : 'signs a send and a token send'
      it(`#${send.caseId} ${pluginId} ${title}`, async function () {
        await checkSend(driver, makeSendCase(fixture, send))
        if (token != null) {
          await checkSend(
            makeCosmosDriver(fixture, token),
            makeSendCase(fixture, send, token)
          )
        }
      })
    }
  }

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1186
  it.skip('cosmoshub counts the fee of a send once', async function () {
    const outgoing: OutgoingFixture = {
      balance: '19999995000',
      balanceAfterGain: '22499995000',
      nativeAmount: '-10000005000',
      networkFee: '5000'
    }
    await checkHistory(
      makeCosmosDriver({ ...findFixture('cosmoshub'), outgoing })
    )
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1187
  it.skip('thorchainrune waits before it repeats a failed history request', async function () {
    const { session } = await openSession(
      makeCosmosDriver(findFixture('thorchainrune'))
    )
    const { engine, server } = session

    server.historyFailures = 10
    const pass = engine.queryTransactions()
    try {
      await new Promise(resolve => setTimeout(resolve, 200))
      assert.isAbove(server.historyFailures, 0)
    } finally {
      server.historyFailures = 0
      await pass
    }
  })
})
