import { assert } from 'chai'
import { ethers } from 'ethers'
import { afterEach, before, describe, it } from 'mocha'

import { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import { EthereumFees } from '../../src/ethereum/ethereumTypes'
import {
  FakeEvmServer,
  FakeEvmTransfer,
  makeFakeEvmServer,
  ZERO_ADDRESS
} from '../fake/fakeEvmServer'
import { makeFixtureEngine } from '../fake/makeFixtureEngine'
import {
  EvmFixture,
  evmFixtures,
  SendFixture,
  TokenFixture,
  USDC_RESYNC_FIXTURES
} from '../fixtures/evmCaseFixtures'
import { ethereumAddress, ethereumRecipient } from '../plugin/fixtures'
import {
  ChainDriver,
  ChainSession,
  checkHistory,
  checkReceive,
  checkResync,
  checkSend,
  closeSessions,
  closeSessionsAfterTest,
  ExpectedAsset,
  ExpectedTransaction,
  killAndWait,
  openSession,
  runPass,
  SendCase
} from './engineCases'

const TXID_IN = `0x${'1'.repeat(64)}`
const TXID_OUT = `0x${'2'.repeat(64)}`
const TXID_GAIN = `0x${'3'.repeat(64)}`
const TXID_TOKEN_IN = `0x${'4'.repeat(64)}`

/**
 * Each chain's default fees, as its info file gives them. Every engine gets its
 * own copy, because the plugin shares one object between all of its engines and
 * writes the live fees that they fetch into it.
 */
const shippedFees = new Map<string, EthereumFees>()
const shippedFeeErrors = new Map<string, unknown>()

// Mocha runs a hook outside of `describe` before the tests of all files, so
// that no engine has written live fees yet. It must not throw, since that would
// end the whole run, so `make` throws the error of its own chain:
before(async function () {
  this.timeout(30000)
  for (const { pluginId } of evmFixtures) {
    try {
      const { engine } = await makeFixtureEngine(pluginId)
      const { networkFees } = (engine as EthereumEngine).networkInfo
      shippedFees.set(pluginId, structuredClone(networkFees))
    } catch (error) {
      shippedFeeErrors.set(pluginId, error)
    }
  }
})

/** An engine with its server, which the push test changes itself. */
interface EvmSession extends ChainSession {
  engine: EthereumEngine
  server: FakeEvmServer
}

/**
 * A wallet that has received 3 coins. It has also sent 1 coin or, if the
 * fixture is for a token, received 25 tokens and sent 10. `gain` adds 0.25 coins
 * or 1.5 tokens. Its balance of 5 coins is not the sum of these transfers: the
 * server gives the balance on its own, and the engine does not compare them.
 */
function makeEvmDriver(
  fixture: EvmFixture,
  token?: TokenFixture
): ChainDriver<EvmSession> {
  const {
    address = ethereumAddress,
    chainId,
    hasL1Fee = false,
    hasTransactions = true,
    pluginId,
    reportsOldAsNew,
    reportsSenderFee = false,
    slowConfirmations = false
  } = fixture
  const receiveFee = reportsSenderFee ? '21000000000000' : '0'
  const tokenId = token == null ? null : getTokenId(token)
  const receive = token == null ? fixture.receive : token.receive

  // What the server has:
  const transfers: FakeEvmTransfer[] = [
    {
      blockNumber: 19000000,
      from: ethereumRecipient,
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
      to: token?.contractAddress ?? ethereumRecipient,
      value: token == null ? '1000000000000000000' : '0'
    }
  ]
  if (token != null) {
    const { contractAddress } = token
    transfers.push(
      {
        blockNumber: 19000005,
        contractAddress,
        from: ethereumRecipient,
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
        to: ethereumRecipient,
        value: '10000000'
      }
    )
  }
  const gain: FakeEvmTransfer = {
    blockNumber: 20000005,
    contractAddress: token?.contractAddress,
    from: ethereumRecipient,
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
    expectedGain:
      receive == null
        ? undefined
        : {
            balance: token == null ? '5250000000000000000' : '16500000',
            tokenId,
            transaction: !hasTransactions
              ? undefined
              : {
                  blockHeight: 20000005,
                  confirmations: slowConfirmations ? 1 : 'confirmed',
                  date: 1720000005,
                  isSend: false,
                  nativeAmount:
                    token == null ? '250000000000000000' : '1500000',
                  networkFee: receiveFee,
                  ourReceiveAddresses: [address],
                  txid: TXID_GAIN
                }
          },
    reportsOldAsNew,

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
      const networkFees = shippedFees.get(pluginId)
      if (networkFees == null) {
        const reason = String(shippedFeeErrors.get(pluginId))
        throw new Error(`No default fees for ${pluginId}: ${reason}`)
      }
      engine.networkInfo = {
        ...engine.networkInfo,
        networkFees: structuredClone(networkFees)
      }
      const { ethNetwork } = engine
      const restoreEthers = server.interceptEthers()

      return {
        engine,
        privateKeys: fixtureEngine.privateKeys,
        requests: server.requests,
        server,

        async close() {
          try {
            await killAndWait(engine, server.requests)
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
          // the push would retry for about five minutes, also after
          // `killEngine`. See the skipped test below.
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
  const { address = ethereumAddress, chainId } = fixture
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
        recipient: ethereumRecipient,
        signer: address,
        to:
          token == null
            ? ethereumRecipient
            : ethers.utils.getAddress(token.contractAddress)
      }
    },
    spendInfo: {
      spendTargets: [
        { nativeAmount: amount, publicAddress: ethereumRecipient }
      ],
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
  afterEach(closeSessionsAfterTest)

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

    const resyncTitle =
      fixture.hasTransactions === false
        ? 'rebuilds its balance on a resync'
        : 'rebuilds its history and balance on a resync'
    it(`#${resync} ${pluginId} ${resyncTitle}`, async function () {
      await checkResync(driver)
    })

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
    const { engine, gain, server } = session
    await engine.startEngine()
    await runPass(session)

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

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1194
  it.skip('filecoinfevm does not report its old transactions as new', async function () {
    const fixture = findFixture('filecoinfevm')
    await checkHistory(makeEvmDriver({ ...fixture, reportsOldAsNew: false }))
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
