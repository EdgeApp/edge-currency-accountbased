import { Address } from '@ton/core'
import { assert } from 'chai'
import {
  EdgeMemo,
  EdgeSpendInfo,
  EdgeTokenId,
  JsonObject
} from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { AlgorandEngine } from '../../src/algorand/AlgorandEngine'
import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { FilecoinEngine } from '../../src/filecoin/FilecoinEngine'
import { HederaEngine } from '../../src/hedera/HederaEngine'
import { TonEngine } from '../../src/ton/TonEngine'
import { expectInsufficientFunds } from '../expectInsufficientFunds'
import { expectRejection } from '../expectRejection'
import { makeFixtureEngine } from '../fake/makeFixtureEngine'
import {
  connectClient,
  FakeAlgorandState,
  getClientCaseAddresses,
  makeClientCaseServer
} from '../fixtures/clientCaseServers'
import { hederaSend, toHex, tonSend } from '../fixtures/fetchCaseFixtures'
import {
  answerFilecoinRpc,
  FetchCaseServer,
  getFetchCaseAddresses,
  makeFetchCaseServer
} from '../fixtures/fetchCaseServers'
import {
  ALGORAND_GENESIS_HASH,
  ALGORAND_RECIPIENT_KEY,
  ALGORAND_USDC,
  decodeAlgorand,
  decodeFilecoin,
  decodeTonMessage,
  FILECOIN_ETH_RECIPIENT,
  FILECOIN_F4_RECIPIENT,
  hashTonCell,
  hashTonInitCells,
  readTonBody
} from '../fixtures/spendCaseFixtures'
import {
  checkRequests,
  closeAfterTest,
  closeSessionsAfterTest,
  signSpend
} from './engineCases'

// How sends are built and signed: their contents, their limits and MAX. The
// engines here are not started. Each only asks its server for what a send needs.

interface SpendSession<Engine extends CurrencyEngine<any, any, any>> {
  engine: Engine
  privateKeys: JsonObject
}

/** Makes the spend anew, since `getMaxSpendable` changes the one it gets. */
function makeSpendInfo(
  publicAddress: string,
  nativeAmount?: string,
  opts: { customFee?: string; memo?: string; tokenId?: EdgeTokenId } = {}
): EdgeSpendInfo {
  const { customFee, memo, tokenId = null } = opts
  const memos: EdgeMemo[] = memo == null ? [] : [{ type: 'text', value: memo }]
  return {
    customNetworkFee: customFee == null ? undefined : { fee: customFee },
    memos,
    networkFeeOption: customFee == null ? undefined : 'custom',
    spendTargets: [{ nativeAmount, publicAddress }],
    tokenId
  }
}

/** The error that a spend has to end with. */
async function getError(spend: Promise<unknown>): Promise<Error> {
  return await spend.then(
    () => assert.fail('The spend was not refused'),
    error => error
  )
}

describe('Algorand sends', function () {
  this.timeout(30000)
  afterEach(closeSessionsAfterTest)

  const { otherAddress } = getClientCaseAddresses('algorand')
  const usdc = { 'asset-id': Number(ALGORAND_USDC) }

  /** Runs a test on a wallet that has 5 ALGO, unless told otherwise, and 7 USDC. */
  async function withAlgorand(
    state: FakeAlgorandState & { balance?: string },
    run: (session: SpendSession<AlgorandEngine>) => Promise<void>
  ): Promise<void> {
    const { balance = '5000000', ...algorand } = state
    const server = makeClientCaseServer('algorand', {
      algorand: {
        assets: [{ ...usdc, amount: 7000000 }],
        // The network asks for 100000, and 100000 more for each asset:
        minBalance: 200000,
        recipient: { amount: 1000000, assets: [{ ...usdc, amount: 0 }] },
        ...algorand
      },
      balance,
      blockHeight: 3500000,
      transfers: []
    })
    const { engine, privateKeys, tools } = await makeFixtureEngine('algorand', {
      enabledTokenIds: [ALGORAND_USDC]
    })
    const algorandEngine = engine as AlgorandEngine
    closeAfterTest(connectClient('algorand', server, tools))
    await checkRequests(server, async () => {
      await algorandEngine.queryBalance()
      await algorandEngine.queryTransactionParams()
      await run({ engine: algorandEngine, privateKeys })
    })
  }

  /** What every send has: the network, and the rounds in which it is valid. */
  const expectedNetwork = {
    fv: 3500000,
    gen: 'mainnet-v1.0',
    genesisHash: ALGORAND_GENESIS_HASH,
    lv: 3501000
  }

  it('#781001 signs a coin send with a note', async function () {
    await withAlgorand({}, async ({ engine, privateKeys }) => {
      const signed = await signSpend(
        engine,
        makeSpendInfo(otherAddress, '1500000', { memo: 'héllo' }),
        privateKeys
      )
      assert.equal(signed.nativeAmount, '-1501000')
      assert.equal(signed.networkFee, '1000')
      assert.isUndefined(signed.parentNetworkFee)
      assert.deepEqual(decodeAlgorand(signed), {
        ...expectedNetwork,
        amount: '1500000',
        assetId: undefined,
        fee: 1000,
        isFromWallet: true,
        isSigned: true,
        note: '68c3a96c6c6f', // "é" is c3a9 in UTF-8
        recipient: ALGORAND_RECIPIENT_KEY,
        type: 'pay'
      })
    })
  })

  it('signs an asset send with a note', async function () {
    await withAlgorand({}, async ({ engine, privateKeys }) => {
      const signed = await signSpend(
        engine,
        makeSpendInfo(otherAddress, '2500000', {
          memo: 'hi',
          tokenId: ALGORAND_USDC
        }),
        privateKeys
      )
      assert.equal(signed.nativeAmount, '-2500000')
      assert.equal(signed.networkFee, '0')
      assert.equal(signed.parentNetworkFee, '1000')
      assert.deepEqual(decodeAlgorand(signed), {
        ...expectedNetwork,
        amount: '2500000',
        assetId: 31566704,
        fee: 1000,
        isFromWallet: true,
        isSigned: true,
        note: '6869',
        recipient: ALGORAND_RECIPIENT_KEY,
        type: 'axfer'
      })
    })
  })

  it('pays the fee per byte that the network asks for', async function () {
    await withAlgorand({ feePerByte: 10 }, async ({ engine, privateKeys }) => {
      const signed = await signSpend(
        engine,
        makeSpendInfo(otherAddress, '1500000'),
        privateKeys
      )
      const size = signed.signedTx.length / 2
      assert.approximately(Number(signed.networkFee) / 10, size, 3)
      // The network refuses a fee below its rate:
      assert.isAtLeast(Number(signed.networkFee), 10 * size)
      assert.include(decodeAlgorand(signed), { fee: Number(signed.networkFee) })
    })
  })

  it('pays a custom fee', async function () {
    await withAlgorand({}, async ({ engine, privateKeys }) => {
      const customFee = '5000'
      const coinSend = await signSpend(
        engine,
        makeSpendInfo(otherAddress, '1500000', { customFee }),
        privateKeys
      )
      assert.equal(coinSend.nativeAmount, '-1505000')
      assert.equal(coinSend.networkFee, '5000')
      assert.include(decodeAlgorand(coinSend), { fee: 5000 })

      const assetSend = await signSpend(
        engine,
        makeSpendInfo(otherAddress, '2500000', {
          customFee,
          tokenId: ALGORAND_USDC
        }),
        privateKeys
      )
      assert.equal(assetSend.nativeAmount, '-2500000')
      assert.equal(assetSend.networkFee, '0')
      assert.equal(assetSend.parentNetworkFee, '5000')
      assert.include(decodeAlgorand(assetSend), { fee: 5000 })
    })
  })

  it('refuses a note over 1000 characters', async function () {
    await withAlgorand({}, async ({ engine }) => {
      const spend = async (length: number): Promise<unknown> =>
        await engine.makeSpend(
          makeSpendInfo(otherAddress, '1500000', { memo: 'x'.repeat(length) })
        )
      await spend(1000)
      await expectRejection(
        spend(1001),
        'Error: Algorand note: cannot be longer than 1000 characters'
      )
    })
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1219
  it.skip('refuses a note over 1024 bytes', async function () {
    await withAlgorand({}, async ({ engine }) => {
      // 1000 letters of 2 bytes each:
      const memo = 'é'.repeat(1000)
      const error = await getError(
        engine.makeSpend(makeSpendInfo(otherAddress, '1500000', { memo }))
      )
      assert.include(error.message, 'Algorand note')
    })
  })

  it('keeps the minimum balance in a coin send', async function () {
    await withAlgorand({}, async ({ engine }) => {
      // 5000000 less the 200000 to keep and the fee of 1000:
      const { nativeAmount } = await engine.makeSpend(
        makeSpendInfo(otherAddress, '4799000')
      )
      assert.equal(nativeAmount, '-4800000')
      await expectInsufficientFunds(
        engine.makeSpend(makeSpendInfo(otherAddress, '4799001')),
        null
      )
    })
  })

  it('keeps the minimum balance when an asset send pays its fee', async function () {
    const spendInfo = makeSpendInfo(otherAddress, '1', {
      tokenId: ALGORAND_USDC
    })
    // The 200000 to keep and the fee of 1000:
    await withAlgorand({ balance: '201000' }, async ({ engine }) => {
      const { parentNetworkFee } = await engine.makeSpend(spendInfo)
      assert.equal(parentNetworkFee, '1000')
    })
    await withAlgorand({ balance: '200999' }, async ({ engine }) => {
      await expectInsufficientFunds(engine.makeSpend(spendInfo), null)
    })
  })

  it('refuses to leave a recipient below the minimum balance', async function () {
    const recipient = { amount: 0, assets: [] }
    await withAlgorand({ recipient }, async ({ engine, privateKeys }) => {
      const error = await getError(
        signSpend(engine, makeSpendInfo(otherAddress, '50000'), privateKeys)
      )
      assert.include(error.message, 'Recipient address not activated')

      const signed = await signSpend(
        engine,
        makeSpendInfo(otherAddress, '100000'),
        privateKeys
      )
      assert.include(decodeAlgorand(signed), { amount: '100000' })
    })
  })

  it('sends less than the minimum balance to an open account', async function () {
    await withAlgorand({}, async ({ engine, privateKeys }) => {
      const signed = await signSpend(
        engine,
        makeSpendInfo(otherAddress, '50000'),
        privateKeys
      )
      assert.include(decodeAlgorand(signed), { amount: '50000' })
    })
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1220
  it.skip('names the minimum balance that a recipient needs', async function () {
    const recipient = { amount: 0, assets: [] }
    await withAlgorand({ recipient }, async ({ engine, privateKeys }) => {
      const error = await getError(
        signSpend(engine, makeSpendInfo(otherAddress, '50000'), privateKeys)
      )
      assert.include(error.message, 'A minimum 0.1 ALGO transfer')
    })
  })

  it('refuses an asset that the recipient has not opted in to', async function () {
    // It holds another asset:
    const assets = [{ 'asset-id': 312769, amount: 5 }]
    const recipient = { amount: 1000000, assets }
    await withAlgorand({ recipient }, async ({ engine, privateKeys }) => {
      const error = await getError(
        signSpend(
          engine,
          makeSpendInfo(otherAddress, '1', { tokenId: ALGORAND_USDC }),
          privateKeys
        )
      )
      if (error.name !== 'ErrorAlgoRecipientNotActivated') throw error
    })
  })

  for (const { max, name, tokenId } of [
    // 5000000 less the 200000 to keep and the fee of 1000:
    { max: '4799000', name: 'coin', tokenId: null },
    { max: '7000000', name: 'asset', tokenId: ALGORAND_USDC }
  ]) {
    it(`gives the ${name}'s MAX`, async function () {
      await withAlgorand({}, async ({ engine, privateKeys }) => {
        assert.equal(
          await engine.getMaxSpendable(
            makeSpendInfo(otherAddress, undefined, { tokenId })
          ),
          max
        )
        const signed = await signSpend(
          engine,
          makeSpendInfo(otherAddress, max, { tokenId }),
          privateKeys
        )
        assert.include(decodeAlgorand(signed), { amount: max })
        await expectInsufficientFunds(
          engine.makeSpend(
            makeSpendInfo(otherAddress, String(BigInt(max) + BigInt(1)), {
              tokenId
            })
          ),
          tokenId
        )
      })
    })
  }

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1221
  it.skip('gives a MAX that can be sent when the network asks a fee per byte', async function () {
    await withAlgorand({ feePerByte: 10 }, async ({ engine }) => {
      const max = await engine.getMaxSpendable(makeSpendInfo(otherAddress))
      // All but the 200000 to keep:
      const { nativeAmount } = await engine.makeSpend(
        makeSpendInfo(otherAddress, max)
      )
      assert.equal(nativeAmount, '-4800000')
    })
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1222
  it.skip("does not take a custom fee off an asset's MAX", async function () {
    await withAlgorand({}, async ({ engine }) => {
      const spendInfo = makeSpendInfo(otherAddress, undefined, {
        customFee: '5000',
        tokenId: ALGORAND_USDC
      })
      // The fee is paid in ALGO:
      assert.equal(await engine.getMaxSpendable(spendInfo), '7000000')
    })
  })
})

describe('Filecoin sends', function () {
  this.timeout(30000)

  const { otherAddress } = getFetchCaseAddresses('filecoin')

  interface FilecoinSession extends SpendSession<FilecoinEngine> {
    server: FetchCaseServer
  }

  /** Runs a test on a wallet that has 2 FIL, unless told otherwise. */
  async function withFilecoin(
    state: Partial<Pick<FetchCaseServer, 'balance'>>,
    run: (session: FilecoinSession) => Promise<void>
  ): Promise<void> {
    const server = makeFetchCaseServer('filecoin', {
      balance: '2000000000000000000',
      blockHeight: 3500000,
      tokenBalance: '0',
      transfers: [],
      ...state
    })
    const { engine, privateKeys } = await makeFixtureEngine('filecoin', {
      fetch: server.fetch
    })
    const filecoinEngine = engine as FilecoinEngine
    answerFilecoinRpc(filecoinEngine, server)
    await checkRequests(server, async () => {
      await filecoinEngine.checkBalance()
      await run({ engine: filecoinEngine, privateKeys, server })
    })
  }

  // The server's gas limit is 1000000, and 1000 more for each character of the
  // recipient and the amount. Here the amounts have 19 characters. An f1
  // address has 41, and an f410 address has 44. The fee is 200000 for each unit
  // of gas.
  const f1Gas = { gasLimit: 1060000, networkFee: '212000000000' }
  const f4Gas = { gasLimit: 1063000, networkFee: '212600000000' }

  const f1Recipient = '01' + '07'.repeat(20)
  const f4Recipient = '040a1111111111222222222233333333334444444444'

  for (const { gas, publicAddress, recipient, title } of [
    {
      gas: f1Gas,
      publicAddress: otherAddress,
      recipient: f1Recipient,
      title: '#779972 signs a send to an f1 address'
    },
    {
      gas: f4Gas,
      publicAddress: FILECOIN_F4_RECIPIENT,
      recipient: f4Recipient,
      title: '#779972 signs a send to an f4 address'
    },
    {
      gas: f4Gas,
      publicAddress: FILECOIN_ETH_RECIPIENT,
      recipient: f4Recipient,
      title: '#779971 signs a send to a 0x address'
    }
  ]) {
    it(title, async function () {
      await withFilecoin({}, async ({ engine, privateKeys }) => {
        const signed = await signSpend(
          engine,
          makeSpendInfo(publicAddress, '1500000000000000000'),
          privateKeys
        )
        assert.equal(signed.networkFee, gas.networkFee)
        assert.equal(
          signed.nativeAmount,
          String(BigInt(-1500000000000000000) - BigInt(gas.networkFee))
        )
        assert.deepEqual(decodeFilecoin(signed), {
          GasFeeCap: '200000',
          GasLimit: gas.gasLimit,
          GasPremium: '100000',
          Method: 0,
          Nonce: 7,
          Params: '',
          Value: '1500000000000000000',
          isFromWallet: true,
          isSigned: true,
          recipient,
          signatureType: 1 // Secp256k1
        })
      })
    })
  }

  it('refuses a memo', async function () {
    await withFilecoin({}, async ({ engine }) => {
      await expectRejection(
        engine.makeSpend(makeSpendInfo(otherAddress, '1', { memo: 'hi' })),
        'Error: Filecoin memo: cannot be type text'
      )
    })
  })

  for (const { max, name, publicAddress } of [
    // 2000000000000000000 less the fee:
    { max: '1999999788000000000', name: 'f1', publicAddress: otherAddress },
    {
      max: '1999999787400000000',
      name: 'f4',
      publicAddress: FILECOIN_F4_RECIPIENT
    }
  ]) {
    it(`gives the MAX to an ${name} address`, async function () {
      await withFilecoin({}, async ({ engine, privateKeys }) => {
        assert.equal(
          await engine.getMaxSpendable(makeSpendInfo(publicAddress)),
          max
        )
        const signed = await signSpend(
          engine,
          makeSpendInfo(publicAddress, max),
          privateKeys
        )
        assert.include(decodeFilecoin(signed), { Value: max, isSigned: true })
        // Filecoin has no minimum balance, so nothing is left:
        assert.equal(signed.nativeAmount, '-2000000000000000000')
        await expectInsufficientFunds(
          engine.makeSpend(
            makeSpendInfo(publicAddress, String(BigInt(max) + BigInt(1)))
          ),
          null
        )
      })
    })
  }

  it('sends the MAX with the gas values it was sized with', async function () {
    await withFilecoin({}, async ({ engine, privateKeys, server }) => {
      const max = await engine.getMaxSpendable(makeSpendInfo(otherAddress))
      assert.equal(max, '1999999788000000000')

      // Gas gets dearer, and the MAX leaves nothing to pay for that:
      server.filecoinGas = {
        feeCap: '300000',
        limit: 1500000,
        premium: '150000'
      }
      const signed = await signSpend(
        engine,
        makeSpendInfo(otherAddress, max),
        privateKeys
      )
      assert.equal(signed.nativeAmount, '-2000000000000000000')
      assert.equal(signed.networkFee, f1Gas.networkFee)
      assert.include(decodeFilecoin(signed), {
        GasFeeCap: '200000',
        GasLimit: f1Gas.gasLimit,
        GasPremium: '100000',
        Value: max
      })
    })
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1223
  it.skip('gives the MAX to a 0x address', async function () {
    await withFilecoin({}, async ({ engine }) => {
      // As to the f4 form of the same address:
      assert.equal(
        await engine.getMaxSpendable(makeSpendInfo(FILECOIN_ETH_RECIPIENT)),
        '1999999787400000000'
      )
    })
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1225
  it.skip('gives a MAX of 0 when the balance does not cover the fee', async function () {
    await withFilecoin({ balance: '100000000000' }, async ({ engine }) => {
      assert.equal(
        await engine.getMaxSpendable(makeSpendInfo(otherAddress)),
        '0'
      )
    })
  })
})

describe('TON sends', function () {
  this.timeout(30000)

  const { otherAddress, walletAddress } = getFetchCaseAddresses('ton')
  const wallet = Address.parse(walletAddress)
  const signedSend = tonSend.expected.signed as JsonObject

  interface TonSession extends SpendSession<TonEngine> {
    /** The body of each request for a fee. */
    feeRequests: JsonObject[]
    server: FetchCaseServer
  }

  /**
   * Runs a test on a wallet that has 2 TON and has sent once, unless told
   * otherwise. The fee is always 4400200.
   */
  async function withTon(
    state: Partial<
      Pick<FetchCaseServer, 'balance' | 'contractState' | 'transfers'>
    >,
    run: (session: TonSession) => Promise<void>
  ): Promise<void> {
    const server = makeFetchCaseServer('ton', {
      balance: '2000000000',
      blockHeight: 3500000,
      tokenBalance: '0',
      transfers: [
        {
          amount: '1000000000',
          blockHeight: 3400000,
          date: 1700000000,
          fee: '10000',
          isSend: true,
          txid: ''
        }
      ],
      ...state
    })
    const feeRequests: JsonObject[] = []
    const { engine, privateKeys } = await makeFixtureEngine('ton', {
      async fetch(uri, opts) {
        if (uri.endsWith('/estimateFee')) {
          feeRequests.push(JSON.parse(String(opts?.body)))
        }
        return await server.fetch(uri, opts)
      }
    })
    const tonEngine = engine as TonEngine
    await checkRequests(server, async () => {
      await tonEngine.queryBalance()
      await run({ engine: tonEngine, feeRequests, privateKeys, server })
    })
  }

  it('signs a send with a memo', async function () {
    await withTon({}, async ({ engine, privateKeys }) => {
      // The second one takes 254 bytes, which is more than a cell holds:
      for (const memo of ['héllo', 'é'.repeat(127)]) {
        const signed = await signSpend(
          engine,
          makeSpendInfo(otherAddress, '500000000', { memo }),
          privateKeys
        )
        assert.equal(readTonBody(signed.signedTx).comment, memo)
        assert.deepEqual(tonSend.decode(signed, engine), signedSend)
      }
    })
  })

  it('refuses a memo over 127 characters', async function () {
    await withTon({}, async ({ engine }) => {
      const memo = 'x'.repeat(128)
      await expectRejection(
        engine.makeSpend(makeSpendInfo(otherAddress, '500000000', { memo })),
        'Error: Toncoin memo: cannot be longer than 127 characters'
      )
    })
  })

  it('creates the wallet contract with its first send', async function () {
    const contractState = 'uninitialized'
    await withTon({ contractState, transfers: [] }, async session => {
      const { engine, feeRequests, privateKeys, server } = session
      const signed = await signSpend(
        engine,
        makeSpendInfo(otherAddress, '500000000'),
        privateKeys
      )
      assert.equal(signed.nativeAmount, '-504400200')
      assert.equal(signed.networkFee, '4400200')

      // The network needs the contract to know the fee. A contract's address is
      // the hash of its code and data:
      const stateInitHash = toHex(wallet.hash)
      assert.equal(feeRequests.length, 1)
      const [{ init_code: code, init_data: data }] = feeRequests
      assert.equal(hashTonInitCells(code, data), stateInitHash)

      assert.deepEqual(tonSend.decode(signed, engine), {
        ...signedSend,
        expiresInAMinute: false,
        seqno: 0
      })
      assert.deepEqual(readTonBody(signed.signedTx), {
        comment: undefined,
        expiry: 'ffffffff' // A first message does not expire
      })

      // The server refuses the message, so that the engine does not wait for
      // the contract:
      const error = await getError(engine.broadcastTx(signed))
      assert.include(error.message, 'Refused by the test')
      assert.deepEqual(server.sentMessages.map(decodeTonMessage), [
        {
          body: hashTonCell(signed.signedTx),
          recipient: wallet.toString(),
          stateInitHash,
          type: 'external-in'
        }
      ])
    })
  })

  it('does not create the wallet contract again', async function () {
    await withTon({}, async session => {
      const { engine, feeRequests, privateKeys, server } = session
      const signed = await signSpend(
        engine,
        makeSpendInfo(otherAddress, '500000000'),
        privateKeys
      )
      assert.equal(feeRequests.length, 1)
      assert.include(feeRequests[0], { init_code: '', init_data: '' })

      const { txid } = await engine.broadcastTx(signed)
      assert.deepEqual(server.sentMessages.map(decodeTonMessage), [
        {
          body: hashTonCell(signed.signedTx),
          recipient: wallet.toString(),
          stateInitHash: undefined,
          type: 'external-in'
        }
      ])
      // The history names the send by the whole message, not by its body. With
      // another txid here, the wallet would list the send twice:
      assert.equal(txid, hashTonCell(server.sentMessages[0]))
    })
  })

  // 2000000000 less the 50000000 to keep and the fee of 4400200:
  const max = '1945599800'
  const overMax = String(BigInt(max) + BigInt(1))

  it('keeps the minimum balance', async function () {
    await withTon({}, async ({ engine }) => {
      const { nativeAmount } = await engine.makeSpend(
        makeSpendInfo(otherAddress, max)
      )
      assert.equal(nativeAmount, '-1950000000')
      await expectInsufficientFunds(
        engine.makeSpend(makeSpendInfo(otherAddress, overMax)),
        null
      )
    })
  })

  for (const { memo, name } of [
    { memo: undefined, name: 'without a memo' },
    { memo: 'héllo', name: 'with a memo' }
  ]) {
    it(`gives the MAX ${name}`, async function () {
      await withTon({}, async ({ engine, feeRequests, privateKeys }) => {
        assert.equal(
          await engine.getMaxSpendable(
            makeSpendInfo(otherAddress, undefined, { memo })
          ),
          max
        )
        // The server's fee does not depend on the memo, but the network's does:
        assert.deepEqual(
          feeRequests.map(({ body }) => readTonBody(body).comment),
          [memo]
        )

        const signed = await signSpend(
          engine,
          makeSpendInfo(otherAddress, max, { memo }),
          privateKeys
        )
        assert.include(tonSend.decode(signed, engine), {
          amount: max,
          isSigned: true
        })
        assert.equal(readTonBody(signed.signedTx).comment, memo)
        await expectInsufficientFunds(
          engine.makeSpend(makeSpendInfo(otherAddress, overMax, { memo })),
          null
        )
      })
    })
  }

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1224
  it.skip('gives a MAX of 0 when the balance does not cover the minimum and the fee', async function () {
    await withTon({ balance: '30000000' }, async ({ engine }) => {
      assert.equal(
        await engine.getMaxSpendable(makeSpendInfo(otherAddress)),
        '0'
      )
    })
  })
})

describe('Hedera sends', function () {
  this.timeout(30000)

  const { otherAddress, walletAddress } = getFetchCaseAddresses('hedera')
  const signedSend = hederaSend.expected.signed as JsonObject

  /** Runs a test on a wallet that has 20 HBAR. */
  async function withHedera(
    run: (session: SpendSession<HederaEngine>) => Promise<void>
  ): Promise<void> {
    const server = makeFetchCaseServer('hedera', {
      balance: '2000000000',
      blockHeight: 3500000,
      tokenBalance: '0',
      transfers: []
    })
    const { engine, privateKeys } = await makeFixtureEngine('hedera', {
      fetch: server.fetch
    })
    const hederaEngine = engine as HederaEngine
    await checkRequests(server, async () => {
      await hederaEngine.checkAccountCreationStatus()
      await hederaEngine.queryBalance()
      await run({ engine: hederaEngine, privateKeys })
    })
  }

  it('signs a send with a memo', async function () {
    await withHedera(async ({ engine, privateKeys }) => {
      const memo = '0123456789'.repeat(10)
      const signed = await signSpend(
        engine,
        makeSpendInfo(otherAddress, '500000000', { memo }),
        privateKeys
      )
      assert.deepEqual(hederaSend.decode(signed, engine), {
        ...signedSend,
        memo
      })
    })
  })

  it('refuses a memo over 100 characters', async function () {
    await withHedera(async ({ engine }) => {
      const memo = 'x'.repeat(101)
      await expectRejection(
        engine.makeSpend(makeSpendInfo(otherAddress, '500000000', { memo })),
        'Error: Hedera memo: cannot be longer than 100 characters'
      )
    })
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1219
  it.skip('refuses a memo over 100 bytes', async function () {
    await withHedera(async ({ engine }) => {
      // 100 letters of 2 bytes each:
      const memo = 'é'.repeat(100)
      const error = await getError(
        engine.makeSpend(makeSpendInfo(otherAddress, '500000000', { memo }))
      )
      assert.include(error.message, 'Hedera memo')
    })
  })

  it('signs a send of the whole balance less the fee', async function () {
    await withHedera(async ({ engine, privateKeys }) => {
      // Hedera has no minimum balance. The engine keeps 100000000 for the fee:
      const signed = await signSpend(
        engine,
        makeSpendInfo(otherAddress, '1900000000'),
        privateKeys
      )
      assert.equal(signed.nativeAmount, '-2000000000')
      assert.deepEqual(hederaSend.decode(signed, engine), {
        ...signedSend,
        transfers: [
          [walletAddress, '-1900000000'],
          [otherAddress, '1900000000']
        ]
      })
      await expectInsufficientFunds(
        engine.makeSpend(makeSpendInfo(otherAddress, '1900000001')),
        null
      )
    })
  })
})
