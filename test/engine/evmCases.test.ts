import { assert } from 'chai'
import { ethers } from 'ethers'
import { afterEach, describe, it } from 'mocha'

import { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import { EthereumFees } from '../../src/ethereum/ethereumTypes'
import edgeCorePlugins from '../../src/index'
import {
  FakeEvmServer,
  FakeEvmTransfer,
  makeFakeEvmServer,
  ZERO_ADDRESS
} from '../fake/fakeEvmServer'
import { makeFixtureEngine } from '../fake/makeFixtureEngine'
import {
  ChainDriver,
  ChainSession,
  checkHistory,
  checkReceive,
  checkResync,
  checkSend,
  closeSessions,
  ExpectedAsset,
  ExpectedTransaction,
  openSession,
  SendCase
} from './engineCases'

interface SendFixture {
  caseId: string
  gasLimit: string
  /** A legacy transaction's price, or a type 2 transaction's maximum. */
  gasPrice: string
  /** The amount and the fee together, or a token's amount alone. */
  nativeAmount: string
  /**
   * The fee that the app shows, with any OP-stack L1 fee. A token send has it
   * as its parent fee.
   */
  networkFee: string
  /** Type 2 only. */
  priorityFee?: string
}

interface TokenFixture {
  contractAddress: string
  receive?: string
  resync?: string
  send?: SendFixture
}

interface EvmFixture {
  /** Where the chain's derivation path gives another one. */
  address?: string
  chainId: number
  /** Where the default fees differ from `FEES`, as in the chain's info file. */
  fees?: Partial<EthereumFees['default']>
  /** True on an OP-stack chain, where a transaction also pays an L1 fee. */
  hasL1Fee?: boolean
  /** False if the engine has no source of transactions. */
  hasTransactions?: boolean
  pluginId: keyof typeof edgeCorePlugins
  /**
   * Filfox lists the fee that the sender paid, and the engine gives it as the
   * fee of a receive too. The amount does not include it.
   */
  reportsSenderFee?: boolean
  /** A new transaction counts confirmations first. The others need one. */
  slowConfirmations?: boolean
  token?: TokenFixture

  // TestRail case ids:
  history?: string
  receive?: string
  resync?: string
  send?: SendFixture
}

/**
 * The wallet's fees before its first fee update. Every engine gets its own
 * copy, because the plugin shares one object between all of its engines and
 * live fees that another test fetched are written into it.
 */
const FEES: EthereumFees['default'] = {
  baseFee: undefined,
  baseFeeMultiplier: {
    lowFee: '1',
    standardFeeLow: '1.25',
    standardFeeHigh: '1.5',
    highFee: '1.75'
  },
  gasLimit: {
    regularTransaction: '21000',
    tokenTransaction: '300000',
    minGasLimit: '21000'
  },
  gasPrice: {
    lowFee: '1000000001',
    standardFeeLow: '40000000001',
    standardFeeHigh: '300000000001',
    standardFeeLowAmount: '100000000000000000',
    standardFeeHighAmount: '10000000000000000000',
    highFee: '40000000001',
    minGasPrice: '1000000000'
  },
  minPriorityFee: '2000000000'
}

/** The server's gas price of 1 gwei, plus 6%. */
const LEGACY_SEND: Omit<SendFixture, 'caseId'> = {
  gasLimit: '21000',
  gasPrice: '1060000000',
  nativeAmount: '-50022260000000000',
  networkFee: '22260000000000'
}

/** 1.25 times the 1 gwei base fee, plus the 2 gwei least priority fee. */
const TYPE_2_SEND: Omit<SendFixture, 'caseId'> = {
  gasLimit: '21000',
  gasPrice: '3250000000',
  nativeAmount: '-50068250000000000',
  networkFee: '68250000000000',
  priorityFee: '2250000000'
}
/** As for `TYPE_2_SEND`, with an L1 fee of 10150000081. */
const OP_STACK_SEND: Omit<SendFixture, 'caseId'> = {
  ...TYPE_2_SEND,
  nativeAmount: '-50068260150000081',
  networkFee: '68260150000081'
}
/** As for `TYPE_2_SEND`, where the least priority fee is 1 gwei. */
const LOW_TIP_SEND: Omit<SendFixture, 'caseId'> = {
  gasLimit: '21000',
  gasPrice: '2250000000',
  nativeAmount: '-50047250000000000',
  networkFee: '47250000000000',
  priorityFee: '1250000000'
}

const evmFixtures: EvmFixture[] = [
  {
    pluginId: 'abstract',
    chainId: 2741,
    fees: { gasLimit: undefined },
    history: '780983',
    receive: '780982',
    resync: '780912',
    send: { caseId: '780981', ...LEGACY_SEND }
  },
  {
    pluginId: 'arbitrum',
    chainId: 42161,
    fees: { minPriorityFee: '100000000' },
    history: '781021',
    receive: '780234',
    resync: '780913',
    send: {
      caseId: '780168',
      // Arbitrum adds 700 gas for the L1 data:
      gasLimit: '21700',
      gasPrice: '1350000000',
      // Wrong, as for the token: the fee leaves out those 700 gas. See the
      // skipped test below.
      nativeAmount: '-50028350000000000',
      networkFee: '28350000000000',
      priorityFee: '350000000'
    },
    token: {
      contractAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      receive: '780235',
      send: {
        caseId: '780169',
        gasLimit: '100700',
        gasPrice: '1350000000',
        nativeAmount: '-2500000',
        networkFee: '135000000000000',
        priorityFee: '350000000'
      }
    }
  },
  {
    pluginId: 'avalanche',
    chainId: 43114,
    history: '781025',
    receive: '781024',
    resync: '780914'
  },
  {
    pluginId: 'base',
    chainId: 8453,
    hasL1Fee: true,
    history: '781028',
    resync: '780915'
  },
  {
    pluginId: 'binancesmartchain',
    chainId: 56,
    receive: '781031',
    resync: '780155',
    send: { caseId: '781030', ...LEGACY_SEND }
  },
  {
    pluginId: 'bobevm',
    chainId: 60808,
    hasL1Fee: true,
    history: '781035',
    receive: '781034',
    resync: '780916',
    send: {
      ...TYPE_2_SEND,
      caseId: '781033',
      // The L1 fee of 10150000081, and BOB's reserve of 16000000000000:
      nativeAmount: '-50084260150000081',
      networkFee: '84260150000081'
    }
  },
  {
    pluginId: 'celo',
    address: '0xa0c993b3AC8D60900b344077CAb3F5EBb2aD540b',
    chainId: 42220,
    history: '781042',
    receive: '781041',
    resync: '779541',
    send: { caseId: '781040', ...LEGACY_SEND }
  },
  {
    pluginId: 'ethereum',
    chainId: 1,
    history: '781052',
    receive: '781051',
    resync: '780154'
  },
  {
    pluginId: 'ethereumclassic',
    address: '0xD713220E6c7DC78036819Bd3dF341Dd720941ac1',
    chainId: 61,
    history: '781055',
    receive: '781054',
    resync: '780917'
  },
  {
    pluginId: 'ethereumpow',
    chainId: 10001,
    hasTransactions: false,
    receive: '780870',
    resync: '780918',
    send: { caseId: '780101', ...TYPE_2_SEND }
  },
  {
    pluginId: 'filecoinfevm',
    address: '0xc4D1B93717e5cDAF764a28ec1f2469C7a036162c',
    chainId: 314,
    fees: {
      baseFeeMultiplier: undefined,
      gasLimit: {
        regularTransaction: '7569963',
        tokenTransaction: '7569963',
        minGasLimit: '7569963'
      },
      gasPrice: {
        lowFee: '1000000001',
        standardFeeLow: '3000000001',
        standardFeeHigh: '15000000001',
        standardFeeLowAmount: '100000000000000000',
        standardFeeHighAmount: '10000000000000000000',
        highFee: '30000000001',
        minGasPrice: '1000000000'
      },
      minPriorityFee: undefined
    },
    history: '781060',
    receive: '781059',
    resync: '780935',
    send: {
      caseId: '780177',
      gasLimit: '7569963',
      gasPrice: '3000000001',
      nativeAmount: '-72709889007569963',
      networkFee: '22709889007569963',
      priorityFee: '2000000001'
    },
    reportsSenderFee: true,
    slowConfirmations: true
  },
  {
    pluginId: 'hyperevm',
    chainId: 999,
    history: '780131',
    receive: '780239',
    resync: '780919',
    send: { caseId: '780181', ...TYPE_2_SEND }
  },
  {
    pluginId: 'monad',
    chainId: 143,
    fees: { minPriorityFee: '1000000000' },
    history: '780987',
    receive: '780986',
    resync: '780920',
    send: { caseId: '780985', ...LOW_TIP_SEND }
  },
  {
    pluginId: 'opbnb',
    chainId: 204,
    hasL1Fee: true,
    history: '780991',
    receive: '780990',
    resync: '780921',
    send: { caseId: '780989', ...OP_STACK_SEND }
  },
  {
    pluginId: 'optimism',
    chainId: 10,
    hasL1Fee: true,
    history: '781080',
    receive: '781079',
    resync: '780922',
    send: { caseId: '781078', ...OP_STACK_SEND }
  },
  {
    pluginId: 'polygon',
    chainId: 137,
    fees: {
      baseFeeMultiplier: undefined,
      gasPrice: {
        lowFee: '30000000001',
        standardFeeLow: '36000000000',
        standardFeeHigh: '100000000000',
        standardFeeLowAmount: '100000000000000000',
        standardFeeHighAmount: '10000000000000000000',
        highFee: '216000000000',
        minGasPrice: '30000000000'
      },
      minPriorityFee: undefined
    },
    history: '781085',
    receive: '781084',
    resync: '780923',
    send: {
      caseId: '780095',
      gasLimit: '21000',
      gasPrice: '36000000000',
      nativeAmount: '-50756000000000000',
      networkFee: '756000000000000',
      priorityFee: '35000000000'
    }
  },
  {
    pluginId: 'pulsechain',
    chainId: 369,
    history: '781089',
    receive: '781088',
    resync: '780924',
    send: { caseId: '781087', ...TYPE_2_SEND }
  },
  {
    pluginId: 'rsk',
    address: '0x2B6156b42a59718D182c76977456bd7b22796961',
    chainId: 30,
    history: '780995',
    receive: '780994',
    resync: '780925',
    send: { caseId: '780993', ...LEGACY_SEND }
  },
  {
    pluginId: 'sonic',
    chainId: 146,
    fees: { minPriorityFee: '1000000000' },
    history: '781093',
    receive: '780238',
    resync: '779610',
    send: { caseId: '780180', ...LOW_TIP_SEND }
  },
  {
    pluginId: 'zksync',
    chainId: 324,
    fees: { gasLimit: undefined },
    history: '779977',
    receive: '780865',
    resync: '780866',
    send: { caseId: '780175', ...LEGACY_SEND },
    token: {
      contractAddress: '0x1d17CBcF0D6D143135aE902365D2E5e2A16538D4',
      receive: '780867',
      resync: '780868',
      send: {
        caseId: '780176',
        gasLimit: '100000',
        gasPrice: '1060000000',
        nativeAmount: '-2500000',
        networkFee: '106000000000000'
      }
    }
  }
]

/** The chains of case 780153, with their USDC contracts. */
const USDC_RESYNC_FIXTURES: Array<{ pluginId: string; token: TokenFixture }> = [
  {
    pluginId: 'ethereum',
    token: { contractAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' }
  },
  {
    pluginId: 'polygon',
    token: { contractAddress: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359' }
  }
]

/** What most chains derive from the fixed key in `makeFixtureEngine`. */
const WALLET_ADDRESS = '0x382Ec050225E00c45CB3531cd649F9E14c694dF8'
/** Another wallet. */
const OTHER_ADDRESS = '0xCc17229B3f6D1D361a53551a76714922C6323113'

const TXID_IN = `0x${'1'.repeat(64)}`
const TXID_OUT = `0x${'2'.repeat(64)}`
const TXID_GAIN = `0x${'3'.repeat(64)}`
const TXID_TOKEN_IN = `0x${'4'.repeat(64)}`

/** An engine with its server, which the push test changes itself. */
interface EvmSession extends ChainSession {
  engine: EthereumEngine
  server: FakeEvmServer
}

/**
 * A wallet that has received 3 coins. It has also sent 1 coin or, if the
 * fixture is for a token, received 25 tokens and sent 10. `gain` adds 0.25 coins
 * or 1.5 tokens.
 */
function makeEvmDriver(
  fixture: EvmFixture,
  token?: TokenFixture
): ChainDriver<EvmSession> {
  const {
    address = WALLET_ADDRESS,
    chainId,
    fees,
    hasL1Fee = false,
    hasTransactions = true,
    pluginId,
    reportsSenderFee = false,
    slowConfirmations = false
  } = fixture
  const receiveFee = reportsSenderFee ? '21000000000000' : '0'
  const tokenId = token == null ? null : getTokenId(token)

  // What the server has:
  const transfers: FakeEvmTransfer[] = [
    {
      blockNumber: 19000000,
      from: OTHER_ADDRESS,
      hash: TXID_IN,
      timeStamp: 1719000000,
      to: address,
      value: '3000000000000000000'
    },
    {
      blockNumber: 19000010,
      from: address,
      hash: TXID_OUT,
      timeStamp: 1719000010,
      to: token?.contractAddress ?? OTHER_ADDRESS,
      value: token == null ? '1000000000000000000' : '0'
    }
  ]
  if (token != null) {
    const { contractAddress } = token
    transfers.push(
      {
        blockNumber: 19000005,
        contractAddress,
        from: OTHER_ADDRESS,
        hash: TXID_TOKEN_IN,
        timeStamp: 1719000005,
        to: address,
        value: '25000000'
      },
      {
        blockNumber: 19000010,
        contractAddress,
        from: address,
        hash: TXID_OUT,
        timeStamp: 1719000010,
        to: OTHER_ADDRESS,
        value: '10000000'
      }
    )
  }
  const gain: FakeEvmTransfer = {
    blockNumber: 20000005,
    contractAddress: token?.contractAddress,
    from: OTHER_ADDRESS,
    hash: TXID_GAIN,
    timeStamp: 1720000005,
    to: address,
    value: token == null ? '250000000000000000' : '1500000'
  }

  // What the engine makes of it. The fee is 21000 gas at 1 gwei, and 100 more
  // for L1 on an OP-stack chain:
  const incoming: ExpectedTransaction = {
    blockHeight: 19000000,
    confirmations: 'confirmed',
    date: 1719000000,
    isSend: false,
    nativeAmount: '3000000000000000000',
    networkFee: receiveFee,
    ourReceiveAddresses: [address],
    txid: TXID_IN
  }
  const outgoing: ExpectedTransaction = {
    blockHeight: 19000010,
    confirmations: 'confirmed',
    date: 1719000010,
    isSend: true,
    nativeAmount: hasL1Fee ? '-1000021000000000100' : '-1000021000000000000',
    networkFee: hasL1Fee ? '21000000000100' : '21000000000000',
    ourReceiveAddresses: [],
    txid: TXID_OUT
  }
  const tokenGas: ExpectedTransaction = {
    ...outgoing,
    nativeAmount: '-21000000000000'
  }
  const tokenIncoming: ExpectedTransaction = {
    ...incoming,
    blockHeight: 19000005,
    date: 1719000005,
    nativeAmount: '25000000',
    txid: TXID_TOKEN_IN
  }
  const tokenOutgoing: ExpectedTransaction = {
    ...outgoing,
    nativeAmount: '-10000000',
    networkFee: '0',
    parentNetworkFee: '21000000000000'
  }

  const expected: ExpectedAsset[] = [
    {
      balance: '5000000000000000000',
      tokenId: null,
      transactions: !hasTransactions
        ? []
        : [token == null ? outgoing : tokenGas, incoming]
    }
  ]
  if (token != null) {
    expected.push({
      balance: '15000000',
      tokenId,
      transactions: [tokenOutgoing, tokenIncoming]
    })
  }

  return {
    expected,
    expectedGain: {
      balance: token == null ? '5250000000000000000' : '16500000',
      tokenId,
      transaction: !hasTransactions
        ? undefined
        : {
            blockHeight: 20000005,
            confirmations: slowConfirmations ? 1 : 'confirmed',
            date: 1720000005,
            isSend: false,
            nativeAmount: token == null ? '250000000000000000' : '1500000',
            networkFee: receiveFee,
            ourReceiveAddresses: [address],
            txid: TXID_GAIN
          }
    },

    async make(callbacks) {
      const server = makeFakeEvmServer(chainId)
      server.address = address
      server.balances = { [ZERO_ADDRESS]: '5000000000000000000' }
      if (token != null) {
        server.balances[token.contractAddress.toLowerCase()] = '15000000'
      }
      server.blockHeight = 20000000
      server.transfers = transfers

      const fixtureEngine = await makeFixtureEngine(pluginId, {
        callbacks,
        enabledTokenIds: tokenId == null ? [] : [tokenId],
        fetch: server.fetch,
        initOptions: { etherscanApiKey: 'fakeKey' }
      })
      const engine = fixtureEngine.engine as EthereumEngine
      engine.networkInfo = {
        ...engine.networkInfo,
        networkFees: { default: { ...FEES, ...fees } }
      }
      const { ethNetwork } = engine
      const restoreEthers = server.interceptEthers()

      return {
        engine,
        privateKeys: fixtureEngine.privateKeys,
        server,
        unexpectedRequests: server.unexpectedRequests,

        async close() {
          try {
            await engine.killEngine()
          } finally {
            restoreEthers()
          }
        },

        gain() {
          const asset = token?.contractAddress.toLowerCase() ?? ZERO_ADDRESS
          server.balances[asset] =
            token == null ? '5250000000000000000' : '16500000'
          server.blockHeight = 20000005
          server.transfers = [...transfers, gain]
        },

        async push() {
          // With a higher checkpoint, such as the one the change server sends,
          // the push would not resolve. See the skipped test below.
          const { highestTxBlockHeight } = engine.walletLocalData
          await engine.syncNetwork({
            subscribeParam: {
              address,
              checkpoint: highestTxBlockHeight.toString()
            }
          })
        },

        async sync() {
          await engine.syncNetwork({})
          // The engine's timers fetch the rest:
          for (const method of ['fetchBlockheight', 'fetchNonce'] as const) {
            const update = await ethNetwork.check(method)
            ethNetwork.processEthereumNetworkUpdate(update)
          }
          await engine.updateNetworkFees()
          await engine.updateOptimismRollupParams()
        }
      }
    }
  }
}

function getTokenId({ contractAddress }: TokenFixture): string {
  return contractAddress.toLowerCase().replace('0x', '')
}

const erc20Interface = new ethers.utils.Interface([
  'function transfer(address to, uint256 value)'
])

/** A send of 0.05 coins or 2.5 tokens. */
function makeSendCase(
  fixture: EvmFixture,
  send: SendFixture,
  token?: TokenFixture
): SendCase {
  const { address = WALLET_ADDRESS, chainId } = fixture
  const { gasLimit, gasPrice, nativeAmount, networkFee, priorityFee } = send
  const amount = token == null ? '50000000000000000' : '2500000'

  return {
    decode({ signedTx, txid }) {
      const tx = ethers.utils.parseTransaction(signedTx)
      const transfer =
        token == null
          ? { to: tx.to, value: tx.value }
          : erc20Interface.decodeFunctionData('transfer', tx.data)
      return {
        amount: transfer.value.toString(),
        chainId: tx.chainId,
        coinValue: tx.value.toString(),
        // `ethers` gives a legacy transaction no type:
        type: tx.type ?? 0,
        gasLimit: tx.gasLimit.toString(),
        gasPrice: (tx.maxFeePerGas ?? tx.gasPrice)?.toString(),
        hasRightTxid: tx.hash === txid,
        nonce: tx.nonce,
        priorityFee: tx.maxPriorityFeePerGas?.toString(),
        recipient: transfer.to,
        signer: tx.from,
        to: tx.to
      }
    },
    expected: {
      nativeAmount,
      networkFee: token == null ? networkFee : '0',
      parentNetworkFee: token == null ? undefined : networkFee,
      signed: {
        amount,
        chainId,
        coinValue: token == null ? amount : '0',
        type: priorityFee == null ? 0 : 2,
        gasLimit,
        gasPrice,
        hasRightTxid: true,
        // The wallet has sent one transaction, whose nonce was 0:
        nonce: 1,
        priorityFee,
        recipient: OTHER_ADDRESS,
        signer: address,
        to:
          token == null
            ? OTHER_ADDRESS
            : ethers.utils.getAddress(token.contractAddress)
      }
    },
    spendInfo: {
      spendTargets: [{ nativeAmount: amount, publicAddress: OTHER_ADDRESS }],
      tokenId: token == null ? null : getTokenId(token)
    }
  }
}

function findFixture(pluginId: string): EvmFixture {
  const fixture = evmFixtures.find(fixture => fixture.pluginId === pluginId)
  if (fixture == null) throw new Error(`No EVM fixture for ${pluginId}`)
  return fixture
}

describe('EVM engines', function () {
  this.timeout(30000)
  afterEach(closeSessions)

  for (const fixture of evmFixtures) {
    const { history, pluginId, receive, resync, send, token } = fixture
    const driver = makeEvmDriver(fixture)

    if (history != null) {
      it(`#${history} ${pluginId} lists its history`, async function () {
        await checkHistory(driver)
      })
    }

    if (receive != null) {
      const title =
        fixture.hasTransactions === false
          ? 'shows the balance of a receive'
          : 'reports a receive once'
      it(`#${receive} ${pluginId} ${title}`, async function () {
        await checkReceive(driver)
      })
    }

    if (resync != null) {
      const title =
        fixture.hasTransactions === false
          ? 'rebuilds its balance on a resync'
          : 'rebuilds its history and balance on a resync'
      it(`#${resync} ${pluginId} ${title}`, async function () {
        await checkResync(driver)
      })
    }

    if (send != null) {
      const type = send.priorityFee == null ? 'legacy' : 'type 2'
      it(`#${send.caseId} ${pluginId} signs a ${type} send`, async function () {
        await checkSend(driver, makeSendCase(fixture, send))
      })
    }

    if (token == null) continue
    const tokenDriver = makeEvmDriver(fixture, token)

    if (token.receive != null) {
      it(`#${token.receive} ${pluginId} reports a token receive once`, async function () {
        await checkReceive(tokenDriver)
      })
    }

    if (token.resync != null) {
      it(`#${token.resync} ${pluginId} rebuilds a token's history and balance on a resync`, async function () {
        await checkResync(tokenDriver)
      })
    }

    const tokenSend = token.send
    if (tokenSend != null) {
      it(`#${tokenSend.caseId} ${pluginId} signs a token send`, async function () {
        await checkSend(tokenDriver, makeSendCase(fixture, tokenSend, token))
      })
    }
  }

  it('#780153 ethereum and polygon rebuild USDC on a resync', async function () {
    for (const { pluginId, token } of USDC_RESYNC_FIXTURES) {
      const driver = makeEvmDriver(findFixture(pluginId), token)
      await checkResync(driver)

      const { session } = await openSession(driver)
      const { currencyCode, denominations } =
        session.engine.allTokensMap[getTokenId(token)]
      assert.equal(currencyCode, 'USDC')
      assert.equal(denominations[0].multiplier, '1000000')
      await closeSessions()
    }
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1184
  it.skip('#781057 ethereumpow lists its history', async function () {
    const fixture = findFixture('ethereumpow')
    await checkHistory(makeEvmDriver({ ...fixture, hasTransactions: true }))
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1185
  it.skip('ethereum ends a push once its transaction has arrived', async function () {
    const { session } = await openSession(
      makeEvmDriver(findFixture('ethereum'))
    )
    const { engine, gain, server, sync } = session
    await engine.startEngine()
    await sync()

    gain()
    const checkpoint = server.blockHeight
    let isDone = false
    const push = engine
      .syncNetwork({
        subscribeParam: {
          address: server.address,
          checkpoint: checkpoint.toString()
        }
      })
      .then(() => {
        isDone = true
      })
    try {
      await new Promise(resolve => setTimeout(resolve, 500))
      const transactions = await engine.getTransactions({ tokenId: null })
      assert.equal(transactions[0].txid, TXID_GAIN)
      assert.isTrue(isDone)
    } finally {
      // A push that is still running stops at its next try:
      engine.walletLocalData.highestTxBlockHeight = checkpoint
      await push
    }
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1193
  it.skip('arbitrum counts the L1 gas in the fee of a send', async function () {
    const fixture = findFixture('arbitrum')
    const { send } = fixture
    if (send == null) throw new Error('No send fixture for arbitrum')
    await checkSend(
      makeEvmDriver(fixture),
      makeSendCase(fixture, {
        ...send,
        // All of the gas limit of 21700, at 1350000000:
        nativeAmount: '-50029295000000000',
        networkFee: '29295000000000'
      })
    )
  })
})
