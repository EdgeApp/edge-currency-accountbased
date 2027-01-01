import { PublicKey, Transaction, TransferTransaction } from '@hashgraph/sdk'
import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519'
import { Transaction as SuiTransaction } from '@mysten/sui/transactions'
import { localForger } from '@taquito/local-forging'
import { b58Encode, PrefixV2, verifySignature } from '@taquito/utils'
import { signVerify } from '@ton/crypto'
import { beginCell, Cell, loadMessageRelaxed } from '@ton/ton'
import { EdgeCurrencyEngine } from 'edge-core-js/types'
import { base16, base64 } from 'rfc4648'

import { CardanoEngine } from '../../src/cardano/CardanoEngine'
import { FilecoinEngine } from '../../src/filecoin/FilecoinEngine'
import { HederaEngine } from '../../src/hedera/HederaEngine'
import { SolanaEngine } from '../../src/solana/SolanaEngine'
import { StellarEngine } from '../../src/stellar/StellarEngine'
import { SuiEngine } from '../../src/sui/SuiEngine'
import { TezosEngine } from '../../src/tezos/TezosEngine'
import { TonEngine } from '../../src/ton/TonEngine'
import { TronEngine } from '../../src/tron/TronEngine'
import { ExpectedTransaction, SendCase, waitUntil } from '../engine/engineCases'
import {
  FetchCasePluginId,
  FetchCaseServer,
  getFetchCaseAddresses,
  HEDERA_PUBLIC_KEY,
  SUI_COIN,
  TEZOS_BLOCK_HASH,
  TEZOS_PUBLIC_KEY
} from './fetchCaseServers'

// The engine tests' chains whose servers `fetchCaseServers.ts` scripts, with
// what each send expects.

/** The wallet's one send of 10000000000, and what it leaves of 30000000000. */
interface OutgoingFixture {
  balance: string
  balanceAfterGain: string
  nativeAmount: string
  networkFee: string
}

export interface FetchFixture {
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

export const PAID_OUTGOING: OutgoingFixture = {
  balance: '19999990000',
  balanceAfterGain: '22499990000',
  nativeAmount: '-10000010000',
  networkFee: '10000'
}

/**
 * A send whose sender paid no fee. Solana uses it because the engine counts a
 * fee twice there. `fetchCases.test.ts` has a skipped test.
 */
const FREE_OUTGOING: OutgoingFixture = {
  balance: '20000000000',
  balanceAfterGain: '22500000000',
  nativeAmount: '-10000000000',
  networkFee: '0'
}

const { walletAddress: SUI_ADDRESS } = getFetchCaseAddresses('sui')
const SUI_PUBLIC_KEY = 'aDs/GnjvqfAk/1dCFVb8ic5j1yyAh7zxG/3oqXcCKrw='
const TON_PUBLIC_KEY =
  '66992384a1963131434bd7ba1e1c58e1af4a42d781a284510aa9b4f56a1c89f3'

export function toHex(bytes: Uint8Array): string {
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

export const hederaSend: SendCase = {
  decode({ signedTx, txid }) {
    const transaction = Transaction.fromBytes(base64.parse(signedTx))
    if (!(transaction instanceof TransferTransaction)) {
      throw new Error('Not a transfer')
    }
    const { hbarTransfers, maxTransactionFee, transactionId } = transaction
    const validStart = transactionId?.validStart?.toDate().valueOf() ?? 0
    return {
      hasTransactionId: txid === transactionId?.toString(),
      isSigned:
        PublicKey.fromString(HEDERA_PUBLIC_KEY).verifyTransaction(transaction),
      maxFee: maxTransactionFee?.toTinybars().toString(),
      memo: transaction.transactionMemo,
      payer: transactionId?.accountId?.toString(),
      startsNow: Math.abs(Date.now() - validStart) < 10000,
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
      // Wrong: the history names the transaction by its hash.
      // `fetchCases.test.ts` has a skipped test.
      hasTransactionId: true,
      isSigned: true,
      maxFee: '100000000',
      memo: '',
      payer: '0.0.1234',
      startsNow: true,
      transfers: [
        ['0.0.1234', '-500000000'],
        ['0.0.5678', '500000000']
      ]
    }
  },
  spendInfo: makeSpendInfo('hedera')
}

const suiSend: SendCase = {
  async decode({ signedTx, txid }) {
    const { bytes, signature } = JSON.parse(signedTx)
    const transaction = SuiTransaction.from(bytes)
    const { commands, gasData, inputs, sender } = transaction.getData()
    return {
      commands: commands.map(({ $kind, SplitCoins, TransferObjects }) => ({
        $kind,
        ...SplitCoins,
        ...TransferObjects
      })),
      gasData,
      hasRightTxid: txid === (await transaction.getDigest()),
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
      hasRightTxid: true,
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
          // The fee and the two limits are the constants of `tezosInfo.ts`:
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

export const tonSend: SendCase = {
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
    const secondsLeft = slice.loadUint(32) - Date.now() / 1000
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
      // The library's default is a minute after signing:
      expiresInAMinute: secondsLeft > 50 && secondsLeft <= 60,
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
      expiresInAMinute: true,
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

export const fetchFixtures: FetchFixture[] = [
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
    // `fetchCases.test.ts` has a skipped test for this:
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
    // Wrong: the engine gives every transaction a height of 1.
    // `fetchCases.test.ts` has a skipped test for what that breaks.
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
      // Wrong: this is the sender. `fetchCases.test.ts` has a skipped test.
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
