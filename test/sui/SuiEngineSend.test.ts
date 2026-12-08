import { bcs } from '@mysten/sui/bcs'
import { Transaction } from '@mysten/sui/transactions'
import { normalizeSuiAddress } from '@mysten/sui/utils'
import { assert } from 'chai'
import {
  EdgeLog,
  EdgeSpendInfo,
  EdgeTokenMap,
  EdgeTransaction,
  InsufficientFundsError
} from 'edge-core-js/types'
import { describe, it } from 'mocha'
import { base64 } from 'rfc4648'

import { snooze } from '../../src/common/utils'
import { SuiDryRunError } from '../../src/sui/SuiDryRunError'
import { SuiEngine } from '../../src/sui/SuiEngine'
import {
  FAKE_ADDRESS,
  FAKE_GRAPHQL_URL,
  FAKE_GRAPHQL_URL_2,
  FakeGraphqlRoute,
  FakeSuiEngineOptions,
  FakeSuiGraphql,
  httpStatus,
  makeFakeSuiEngine,
  makeFakeSuiGraphql
} from './fakeSuiGraphql'

const RECIPIENT = normalizeSuiAddress('0xbeef')
const GAS_COIN = normalizeSuiAddress('0xc1')
const USDC_COIN_1 = normalizeSuiAddress('0xa1')
const USDC_COIN_2 = normalizeSuiAddress('0xa2')
const DIGEST = 'BfJdAweE35XiFaP7jfSNNfQMMoadtuwpumYSAKh3YFoo'
const TX_DIGEST = '5vnoVJuGfJHu241VjL57mDxrXfRhHfEP6zmZ6n8BYeiL'

const USDC_TYPE =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'
const USDC_ID =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7usdcUSDC'
const WAL_TYPE =
  '0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59::wal::WAL'
const WAL_ID =
  '0x356a26eb9e012a68958082340d4c4116e7f55615cf27affcff209cf0ae544f59walWAL'

const builtinTokens: EdgeTokenMap = {
  [USDC_ID]: {
    currencyCode: 'USDC',
    denominations: [{ multiplier: '1000000', name: 'USDC' }],
    displayName: 'USD Coin',
    networkLocation: { contractAddress: USDC_TYPE }
  },
  [WAL_ID]: {
    currencyCode: 'WAL',
    denominations: [{ multiplier: '1000000000', name: 'WAL' }],
    displayName: 'Walrus',
    networkLocation: { contractAddress: WAL_TYPE }
  }
}

/** computation + storage - rebate = 2500000 */
const GAS_SUMMARY = {
  computationCost: '1000000',
  storageCost: '2000000',
  storageRebate: '500000',
  nonRefundableStorageFee: '5000'
}
const FEE = '2500000'

/** A fee above any balance these tests give the wallet. */
const BIG_GAS_SUMMARY = { ...GAS_SUMMARY, computationCost: '900000000000' }
const BIG_FEE = '900001500000'

const simulation = (
  status: 'SUCCESS' | 'FAILURE',
  gasSummary = GAS_SUMMARY,
  message = 'Insufficient coin balance for operation'
): unknown => ({
  data: {
    simulateTransaction: {
      effects: {
        status,
        executionError: status === 'FAILURE' ? { message } : null,
        gasEffects: { gasSummary }
      }
    }
  }
})

/** Whether a simulated transaction names its gas coins. */
const hasGasPayment = (variables: { [name: string]: unknown }): boolean => {
  const data = bcs.TransactionData.parse(base64.parse(String(variables.bcs)))
  return (data.V1?.gasData.payment.length ?? 0) > 0
}

/**
 * Answers the SDK's budget simulation (no gas coins) with success, the way
 * the service runs it on a mock gas coin, and the final one with `final`.
 */
const simulate =
  (final: unknown): FakeGraphqlRoute =>
  variables =>
    hasGasPayment(variables) ? final : simulation('SUCCESS')

const coinNode = (address: string, balance: string): unknown => ({
  address,
  version: 11,
  digest: DIGEST,
  contents: { json: { id: address, balance } }
})

const coinsPage = (
  nodes: unknown[],
  endCursor: string | null = null
): unknown => ({
  data: {
    address: {
      objects: {
        pageInfo: { hasNextPage: endCursor != null, endCursor },
        nodes
      }
    }
  }
})

/** SUI gas coins, and USDC over two pages: 300, then 900. */
const coinsRoute: FakeGraphqlRoute = variables => {
  if (variables.type === `0x2::coin::Coin<${USDC_TYPE}>`) {
    return variables.after == null
      ? coinsPage([coinNode(USDC_COIN_1, '300')], 'usdc2')
      : coinsPage([coinNode(USDC_COIN_2, '900')])
  }
  return coinsPage([coinNode(GAS_COIN, '50000000000')])
}

const sendRoutes = (
  final: unknown = simulation('SUCCESS')
): { [name: string]: FakeGraphqlRoute } => ({
  suiGasPrice: () => ({ data: { epoch: { referenceGasPrice: '1000' } } }),
  suiCoins: coinsRoute,
  suiObjects: variables => ({
    data: {
      multiGetObjects: (variables.keys as Array<{ address: string }>).map(
        ({ address }) => ({
          address,
          version: 11,
          digest: DIGEST,
          owner: {
            __typename: 'AddressOwner',
            address: { address: FAKE_ADDRESS }
          }
        })
      )
    }
  }),
  suiSimulate: simulate(final)
})

interface Wallet {
  engine: SuiEngine
  fake: FakeSuiGraphql
}

const makeWallet = async (
  routes: { [name: string]: FakeGraphqlRoute },
  opts: FakeSuiEngineOptions & {
    byUrl?: { [url: string]: { [name: string]: FakeGraphqlRoute } }
    sui?: string
    usdc?: string
  } = {}
): Promise<Wallet> => {
  const fake = makeFakeSuiGraphql(routes, opts.byUrl)
  const engine = await makeFakeSuiEngine(fake, {
    builtinTokens,
    enabledTokenIds: [USDC_ID],
    ...opts
  })
  if (opts.sui != null) engine.updateBalance(null, opts.sui)
  if (opts.usdc != null) engine.updateBalance(USDC_ID, opts.usdc)
  return { engine, fake }
}

const spendInfo = (
  nativeAmount: string,
  tokenId: string | null = null,
  skipChecks = false
): EdgeSpendInfo => ({
  tokenId,
  skipChecks,
  spendTargets: [{ publicAddress: RECIPIENT, nativeAmount }]
})

const assertRejects = async (
  promise: Promise<unknown>,
  check: (error: unknown) => void
): Promise<void> => {
  let error: unknown
  try {
    await promise
  } catch (e) {
    error = e
  }
  assert.exists(error, 'expected a rejection')
  check(error)
}

const assertInsufficient =
  (tokenId: string | null, networkFee?: string) =>
  (error: unknown): void => {
    // Compared by name: the test and the plugin can load separate copies.
    assert.equal((error as Error).name, 'InsufficientFundsError')
    const funds = error as InsufficientFundsError
    assert.strictEqual(funds.tokenId, tokenId)
    if (networkFee != null) assert.equal(funds.networkFee, networkFee)
  }

const assertDryRunError = (error: unknown): void => {
  assert.instanceOf(error, SuiDryRunError)
  assert.match(
    (error as Error).message,
    /^Sui dry run failed: Insufficient coin balance for operation/
  )
}

/** The `TransactionData` of a spend's unsigned transaction. */
const unsignedData = (
  edgeTx: EdgeTransaction
): NonNullable<ReturnType<typeof bcs.TransactionData.parse>['V1']> => {
  const { unsignedBase64 } = edgeTx.otherParams as { unsignedBase64: string }
  const data = bcs.TransactionData.parse(base64.parse(unsignedBase64)).V1
  if (data == null) throw new Error('No V1 transaction data')
  return data
}

/** A transaction's pure input as an address. */
const pureAddress = (
  data: ReturnType<typeof unsignedData>,
  index: number
): string => {
  const input = data.kind.ProgrammableTransaction?.inputs[index]
  if (input?.Pure == null) throw new Error(`Input ${index} is not pure`)
  return bcs.Address.parse(base64.parse(input.Pure.bytes))
}

describe('SuiEngine balances', function () {
  const balancesPage = (
    nodes: Array<{ repr: string; totalBalance: string }>,
    endCursor: string | null
  ): unknown => ({
    data: {
      address: {
        balances: {
          pageInfo: { hasNextPage: endCursor != null, endCursor },
          nodes: nodes.map(({ repr, totalBalance }) => ({
            coinType: { repr },
            totalBalance
          }))
        }
      }
    }
  })

  it('reads SUI and token balances over pages and reports new tokens', async function () {
    const newTokens: string[][] = []
    const { engine, fake } = await makeWallet(
      {
        suiBalances: variables =>
          variables.after == null
            ? balancesPage(
                [
                  {
                    repr: '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI',
                    totalBalance: '5000'
                  },
                  { repr: USDC_TYPE, totalBalance: '700' }
                ],
                'bal2'
              )
            : balancesPage(
                [
                  { repr: WAL_TYPE, totalBalance: '42' },
                  {
                    repr: '0x0000000000000000000000000000000000000000000000000000000000000abc::junk::JUNK',
                    totalBalance: '9'
                  }
                ],
                null
              )
      },
      { callbacks: { onNewTokens: ids => newTokens.push(ids) } }
    )

    await engine.queryBalance()

    assert.deepEqual(fake.requests, [
      `suiBalances ${FAKE_ADDRESS}`,
      `suiBalances ${FAKE_ADDRESS} bal2`
    ])
    assert.equal(engine.getBalance({ tokenId: null }), '5000')
    assert.equal(engine.getBalance({ tokenId: USDC_ID }), '700')
    assert.equal(engine.getBalance({ tokenId: WAL_ID }), '42')
    assert.deepEqual(newTokens, [[WAL_ID]])
  })

  it('sets the balance ratio to 1', async function () {
    const ratios: number[] = []
    const { engine } = await makeWallet(
      {
        suiBalances: () =>
          balancesPage([{ repr: '0x2::sui::SUI', totalBalance: '1' }], null)
      },
      {
        callbacks: {
          onSyncStatusChanged: status => ratios.push(status.totalRatio)
        }
      }
    )
    await engine.queryBalance()
    // Balance done for SUI and USDC, history not started: half of the total.
    assert.equal(ratios[ratios.length - 1], 0.5)
  })

  it('ignores a SUI total above the supply', async function () {
    const warnings: string[] = []
    const log: EdgeLog = Object.assign(() => undefined, {
      warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      error() {},
      crash() {},
      breadcrumb() {}
    })
    const ratios: number[] = []
    const { engine } = await makeWallet(
      {
        suiBalances: () =>
          balancesPage(
            [
              {
                repr: '0x2::sui::SUI',
                totalBalance: '340282366920938463463374607431768211455'
              },
              { repr: USDC_TYPE, totalBalance: '700' }
            ],
            null
          )
      },
      {
        log,
        callbacks: {
          onSyncStatusChanged: status => ratios.push(status.totalRatio)
        }
      }
    )

    await engine.queryBalance()

    assert.equal(engine.getBalance({ tokenId: null }), '0')
    assert.equal(engine.getBalance({ tokenId: USDC_ID }), '0')
    assert.deepEqual(ratios, [])
    assert.isTrue(
      warnings.some(line =>
        /queryBalance error:.*Invalid Sui balance/.test(line)
      ),
      warnings.join('\n')
    )
  })
})

describe('SuiEngine sends', function () {
  this.timeout(10000)

  it('makes a SUI spend from the simulation', async function () {
    const { engine, fake } = await makeWallet(sendRoutes(), {
      sui: '1000000000'
    })

    const edgeTx = await engine.makeSpend(spendInfo('1000'))

    assert.equal(edgeTx.nativeAmount, `-${1000 + Number(FEE)}`)
    assert.equal(edgeTx.networkFee, FEE)
    assert.deepEqual(edgeTx.networkFees, [{ tokenId: null, nativeAmount: FEE }])
    assert.isUndefined(edgeTx.parentNetworkFee)

    const data = unsignedData(edgeTx)
    assert.equal(data.sender, FAKE_ADDRESS)
    assert.deepEqual(
      data.gasData.payment.map(ref => ref.objectId),
      [GAS_COIN]
    )
    const commands = data.kind.ProgrammableTransaction?.commands ?? []
    assert.deepEqual(
      commands.map(command => command.$kind),
      ['SplitCoins', 'TransferObjects']
    )
    const transfer = commands[1].TransferObjects
    if (transfer?.address.Input == null) throw new Error('No target input')
    assert.equal(pureAddress(data, transfer.address.Input), RECIPIENT)

    // The budget simulation, then the final one, on the one node:
    assert.deepEqual(
      fake.requests.filter(request => request.startsWith('suiSimulate')).length,
      2
    )
    assert.isTrue(fake.calls.every(call => call.url === FAKE_GRAPHQL_URL))
  })

  it('makes a token spend from coins over two pages', async function () {
    const { engine, fake } = await makeWallet(sendRoutes(), {
      sui: '1000000000',
      usdc: '1000'
    })

    const edgeTx = await engine.makeSpend(spendInfo('1000', USDC_ID))

    assert.equal(edgeTx.nativeAmount, '-1000')
    assert.equal(edgeTx.networkFee, '0')
    assert.equal(edgeTx.parentNetworkFee, FEE)
    assert.deepEqual(edgeTx.networkFees, [{ tokenId: null, nativeAmount: FEE }])
    assert.deepEqual(
      fake.requests.filter(request => request.includes(USDC_TYPE)),
      [
        `suiCoins ${FAKE_ADDRESS} 0x2::coin::Coin<${USDC_TYPE}>`,
        `suiCoins ${FAKE_ADDRESS} 0x2::coin::Coin<${USDC_TYPE}> usdc2`
      ]
    )

    // 300 + 900 overshoots 1000, so 700 is split off the second coin and
    // sent with the whole first one:
    const data = unsignedData(edgeTx)
    const ptb = data.kind.ProgrammableTransaction
    if (ptb == null) throw new Error('No programmable transaction')
    const objectIds = ptb.inputs.map(
      input => input.Object?.ImmOrOwnedObject?.objectId
    )
    const split = ptb.commands[0].SplitCoins
    if (split == null) throw new Error('No split')
    if (split.coin.Input == null) throw new Error('No split coin')
    assert.equal(objectIds[split.coin.Input], USDC_COIN_2)
    const amountInput = split.amounts[0].Input
    if (amountInput == null) throw new Error('No split amount')
    const amountBytes = ptb.inputs[amountInput].Pure?.bytes
    if (amountBytes == null) throw new Error('Split amount is not pure')
    assert.equal(bcs.u64().parse(base64.parse(amountBytes)), '700')

    const transfer = ptb.commands[1].TransferObjects
    if (transfer == null) throw new Error('No transfer')
    const sent = transfer.objects.map(arg =>
      arg.Input != null ? objectIds[arg.Input] : arg.$kind
    )
    assert.deepEqual(sent, ['NestedResult', USDC_COIN_1])
  })

  it('throws InsufficientFundsError when every node is short of token coins', async function () {
    const short: FakeGraphqlRoute = (variables, call) =>
      variables.type === `0x2::coin::Coin<${USDC_TYPE}>`
        ? coinsPage([coinNode(USDC_COIN_1, '500')])
        : coinsRoute(variables, call)
    const { engine, fake } = await makeWallet(
      { ...sendRoutes(), suiCoins: short },
      {
        sui: '1000000000',
        usdc: '1000',
        networkInfo: { graphqlNodes: [FAKE_GRAPHQL_URL, FAKE_GRAPHQL_URL_2] }
      }
    )

    await assertRejects(
      engine.makeSpend(spendInfo('1000', USDC_ID)),
      assertInsufficient(USDC_ID)
    )
    assert.deepEqual(
      fake.calls.map(call => call.url).sort((a, b) => a.localeCompare(b)),
      [FAKE_GRAPHQL_URL, FAKE_GRAPHQL_URL_2]
    )
  })

  it('throws SuiDryRunError on a failed simulation', async function () {
    const { engine } = await makeWallet(sendRoutes(simulation('FAILURE')))
    const tx = new Transaction()
    tx.setSender(FAKE_ADDRESS)
    tx.transferObjects([tx.splitCoins(tx.gas, [1000])], RECIPIENT)

    await assertRejects(
      engine.buildAndDryRun(await tx.toJSON()),
      assertDryRunError
    )
  })

  describe('makeTx', function () {
    /** A swap provider's transaction: every input and the gas resolved. */
    const prebuilt = async (): Promise<Uint8Array> => {
      const tx = new Transaction()
      tx.setSender(FAKE_ADDRESS)
      tx.setGasPrice(1000)
      tx.setGasBudget(5000000)
      tx.setGasPayment([{ objectId: GAS_COIN, version: '11', digest: DIGEST }])
      tx.transferObjects([tx.splitCoins(tx.gas, [1000])], RECIPIENT)
      return await tx.build()
    }

    it('returns the fee of a prebuilt transaction', async function () {
      const { engine, fake } = await makeWallet(sendRoutes(), {
        sui: '1000000000'
      })
      const unsignedTx = await prebuilt()

      const edgeTx = await engine.otherMethods.makeTx({
        type: 'MakeTx',
        unsignedTx
      })

      assert.equal(edgeTx.networkFee, FEE)
      assert.equal(edgeTx.nativeAmount, '0')
      assert.deepEqual(
        base64.parse(
          (edgeTx.otherParams as { unsignedBase64: string }).unsignedBase64
        ),
        unsignedTx
      )
      assert.deepEqual(fake.requests, [
        `suiSimulate ${base64.stringify(unsignedTx)}`
      ])
    })

    it('reports a failed simulation whose fee the balance cannot cover', async function () {
      const { engine } = await makeWallet(
        sendRoutes(simulation('FAILURE', BIG_GAS_SUMMARY)),
        { sui: '1000000000' }
      )
      await assertRejects(
        engine.otherMethods.makeTx({
          type: 'MakeTx',
          unsignedTx: await prebuilt()
        }),
        assertInsufficient(null, BIG_FEE)
      )
    })

    it('passes a failed simulation within the balance through', async function () {
      const { engine } = await makeWallet(sendRoutes(simulation('FAILURE')), {
        sui: '1000000000'
      })
      await assertRejects(
        engine.otherMethods.makeTx({
          type: 'MakeTx',
          unsignedTx: await prebuilt()
        }),
        assertDryRunError
      )
    })
  })

  describe('over-balance spends', function () {
    it('reports a SUI spend whose fee the balance cannot cover', async function () {
      const { engine } = await makeWallet(
        sendRoutes(simulation('FAILURE', BIG_GAS_SUMMARY)),
        { sui: '1000000000' }
      )
      await assertRejects(
        engine.makeSpend(spendInfo('1000000000')),
        assertInsufficient(null, BIG_FEE)
      )
    })

    it('reports a token spend above the token balance', async function () {
      const { engine } = await makeWallet(sendRoutes(simulation('FAILURE')), {
        sui: '1000000000',
        usdc: '500'
      })
      // `skipChecks` gets past the generic balance check to the dry run:
      await assertRejects(
        engine.makeSpend(spendInfo('1000', USDC_ID, true)),
        assertInsufficient(USDC_ID)
      )
    })

    it('reports a token spend whose fee the SUI balance cannot cover', async function () {
      const { engine } = await makeWallet(
        sendRoutes(simulation('FAILURE', BIG_GAS_SUMMARY)),
        { sui: '1000000000', usdc: '1000' }
      )
      await assertRejects(
        engine.makeSpend(spendInfo('1000', USDC_ID)),
        assertInsufficient(null, BIG_FEE)
      )
    })

    it('passes a failure within the balance through', async function () {
      const { engine } = await makeWallet(sendRoutes(simulation('FAILURE')), {
        sui: '1000000000'
      })
      await assertRejects(
        engine.makeSpend(spendInfo('1000')),
        assertDryRunError
      )
    })

    it('reports a successful simulation above the balance', async function () {
      const { engine } = await makeWallet(
        sendRoutes(simulation('SUCCESS', BIG_GAS_SUMMARY)),
        { sui: '1000000000' }
      )
      await assertRejects(
        engine.makeSpend(spendInfo('1000')),
        assertInsufficient(null, BIG_FEE)
      )
    })

    describe('with a second node that fails later', function () {
      /** Every request to the second node fails after the first node's. */
      const slowFailure: FakeGraphqlRoute = async () => {
        await snooze(1500)
        return httpStatus(500)
      }
      const byUrl = {
        [FAKE_GRAPHQL_URL_2]: {
          suiGasPrice: slowFailure,
          suiCoins: slowFailure,
          suiObjects: slowFailure,
          suiSimulate: slowFailure
        }
      }
      const twoNodes = {
        graphqlNodes: [FAKE_GRAPHQL_URL, FAKE_GRAPHQL_URL_2]
      }

      it('still rejects with the dry-run failure', async function () {
        const { engine, fake } = await makeWallet(
          sendRoutes(simulation('FAILURE')),
          { byUrl, networkInfo: twoNodes, sui: '1000000000' }
        )
        const tx = new Transaction()
        tx.setSender(FAKE_ADDRESS)
        tx.transferObjects([tx.splitCoins(tx.gas, [1000])], RECIPIENT)

        await assertRejects(
          engine.buildAndDryRun(await tx.toJSON()),
          assertDryRunError
        )
        assert.isTrue(
          fake.calls.some(call => call.url === FAKE_GRAPHQL_URL_2),
          'the second node was tried'
        )
      })

      it('still reports insufficient funds', async function () {
        const { engine } = await makeWallet(
          sendRoutes(simulation('FAILURE', BIG_GAS_SUMMARY)),
          { byUrl, networkInfo: twoNodes, sui: '1000000000' }
        )
        await assertRejects(
          engine.makeSpend(spendInfo('1000000000')),
          assertInsufficient(null, BIG_FEE)
        )
      })
    })

    describe('getMaxSpendable', function () {
      const maxSpendInfo = (): EdgeSpendInfo => ({
        tokenId: null,
        spendTargets: [{ publicAddress: RECIPIENT }]
      })

      it('leaves 0.1 SUI behind', async function () {
        const { engine } = await makeWallet(sendRoutes(), {
          sui: '1000000000'
        })
        assert.equal(await engine.getMaxSpendable(maxSpendInfo()), '900000000')
      })

      it('throws InsufficientFundsError when the simulation fails over balance', async function () {
        const { engine } = await makeWallet(
          sendRoutes(simulation('FAILURE', BIG_GAS_SUMMARY)),
          { sui: '1000000000' }
        )
        await assertRejects(
          engine.getMaxSpendable(maxSpendInfo()),
          assertInsufficient(null)
        )
      })
    })
  })
})

describe('SuiEngine broadcast', function () {
  const signedTx = (): EdgeTransaction => ({
    blockHeight: 0,
    currencyCode: 'SUI',
    date: 0,
    isSend: true,
    memos: [],
    nativeAmount: '-1000',
    networkFee: FEE,
    networkFees: [],
    ourReceiveAddresses: [],
    signedTx: JSON.stringify({ bytes: 'AAEC', signature: 'AwQF' }),
    tokenId: null,
    txid: '',
    walletId: 'wallet-1'
  })

  it('executes the signed bytes and takes the digest as the txid', async function () {
    const { engine, fake } = await makeWallet({
      suiExecute: () => ({
        data: {
          executeTransaction: {
            effects: {
              digest: TX_DIGEST,
              status: 'SUCCESS',
              executionError: null
            }
          }
        }
      })
    })

    const edgeTx = await engine.broadcastTx(signedTx())

    assert.equal(edgeTx.txid, TX_DIGEST)
    assert.deepEqual(
      fake.calls.map(({ operationName, variables }) => ({
        operationName,
        variables
      })),
      [
        {
          operationName: 'suiExecute',
          variables: { bytes: 'AAEC', signatures: ['AwQF'] }
        }
      ]
    )
  })

  it('keeps the txid of a transaction that executed and aborted', async function () {
    // It is on chain and charged gas, so it is broadcast all the same:
    const { engine } = await makeWallet({
      suiExecute: () => ({
        data: {
          executeTransaction: {
            effects: {
              digest: TX_DIGEST,
              status: 'FAILURE',
              executionError: { message: 'MoveAbort' }
            }
          }
        }
      })
    })
    const edgeTx = await engine.broadcastTx(signedTx())
    assert.equal(edgeTx.txid, TX_DIGEST)
  })

  it('rejects on a GraphQL error', async function () {
    const { engine } = await makeWallet({
      suiExecute: () => ({
        data: null,
        errors: [{ message: 'Transaction validator signing failed' }]
      })
    })
    await assertRejects(engine.broadcastTx(signedTx()), error => {
      assert.match(
        String((error as Error).message),
        /^Sui broadcast failed:[^]*Transaction validator signing failed/
      )
    })
  })
})
