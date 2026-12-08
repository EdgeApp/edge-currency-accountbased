import { bcs } from '@mysten/sui/bcs'
import type { SuiClient } from '@mysten/sui/client'
import { Transaction } from '@mysten/sui/transactions'
import { normalizeSuiAddress } from '@mysten/sui/utils'
import { assert } from 'chai'
import { describe, it } from 'mocha'
import { base64 } from 'rfc4648'

import {
  ADDRESS_TRANSACTIONS_QUERY,
  BALANCE_CHANGES_QUERY,
  BALANCES_QUERY,
  cleanGasPrice,
  COINS_QUERY,
  EXECUTE_MUTATION,
  GAS_PRICE_QUERY,
  getOperationName,
  MOVE_FUNCTION_QUERY,
  OBJECTS_QUERY,
  SIMULATE_QUERY
} from '../../src/sui/suiGraphql'
import { SuiGraphqlResolver } from '../../src/sui/SuiGraphqlResolver'
import {
  FAKE_GRAPHQL_URL,
  FAKE_GRAPHQL_URL_2,
  FakeGraphqlRoute,
  httpStatus,
  makeFakeSuiGraphql,
  makeFakeSuiTools
} from './fakeSuiGraphql'

const SENDER = normalizeSuiAddress('0x5e')
const RECIPIENT = normalizeSuiAddress('0xbeef')
const GAS_COIN_1 = normalizeSuiAddress('0xc1')
const GAS_COIN_2 = normalizeSuiAddress('0xc2')
const TOKEN_COIN = normalizeSuiAddress('0xa0')
const SHARED_OBJECT = normalizeSuiAddress('0x6')
const CONSENSUS_OBJECT = normalizeSuiAddress('0xca')
const DIGEST = 'BfJdAweE35XiFaP7jfSNNfQMMoadtuwpumYSAKh3YFoo'
const DIGEST_2 = '5vnoVJuGfJHu241VjL57mDxrXfRhHfEP6zmZ6n8BYeiL'
const COIN_PACKAGE = normalizeSuiAddress('0x2')

const coinNode = (address: string, balance: string): unknown => ({
  address,
  version: 11,
  digest: DIGEST,
  contents: { json: { id: address, balance } }
})

const objectRow = (address: string): unknown => {
  if (address === SHARED_OBJECT) {
    return {
      address,
      version: 50,
      digest: DIGEST,
      owner: { __typename: 'Shared', initialSharedVersion: 1 }
    }
  }
  if (address === CONSENSUS_OBJECT) {
    return {
      address,
      version: 60,
      digest: DIGEST,
      owner: {
        __typename: 'ConsensusAddressOwner',
        startVersion: 42,
        address: { address: SENDER }
      }
    }
  }
  if (address === normalizeSuiAddress('0xdead')) return null
  return {
    address,
    version: 77,
    digest: DIGEST_2,
    owner: { __typename: 'AddressOwner', address: { address: SENDER } }
  }
}

const GAS_SUMMARY = {
  computationCost: 1000000,
  storageCost: '2000000',
  storageRebate: '500000',
  nonRefundableStorageFee: '5000'
}

/** A service that answers every resolver operation. */
const resolverRoutes: { [name: string]: FakeGraphqlRoute } = {
  suiGasPrice: () => ({ data: { epoch: { referenceGasPrice: '1000' } } }),
  suiCoins: variables => ({
    data: {
      address: {
        objects:
          variables.after == null
            ? {
                pageInfo: { hasNextPage: true, endCursor: 'page2' },
                nodes: [coinNode(GAS_COIN_1, '600')]
              }
            : {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [coinNode(GAS_COIN_2, '700')]
              }
      }
    }
  }),
  suiObjects: variables => ({
    data: {
      multiGetObjects: (variables.keys as Array<{ address: string }>).map(key =>
        objectRow(normalizeSuiAddress(key.address))
      )
    }
  }),
  suiMoveFunction: () => ({
    data: {
      package: {
        module: {
          function: {
            parameters: [
              {
                signature: {
                  ref: '&mut',
                  body: {
                    datatype: {
                      package: COIN_PACKAGE,
                      module: 'coin',
                      type: 'Coin',
                      typeParameters: [{ typeParameter: 0 }]
                    }
                  }
                }
              },
              { signature: { body: 'u64' } },
              {
                signature: {
                  ref: '&mut',
                  body: {
                    datatype: {
                      package: COIN_PACKAGE,
                      module: 'tx_context',
                      type: 'TxContext',
                      typeParameters: []
                    }
                  }
                }
              }
            ]
          }
        }
      }
    }
  }),
  suiSimulate: () => ({
    data: {
      simulateTransaction: {
        effects: {
          status: 'SUCCESS',
          executionError: null,
          gasEffects: { gasSummary: GAS_SUMMARY }
        }
      }
    }
  })
}

const makeResolver = (
  routes: { [name: string]: FakeGraphqlRoute } = resolverRoutes
): {
  resolver: SuiGraphqlResolver
  requests: string[]
} => {
  const fake = makeFakeSuiGraphql(routes)
  const tools = makeFakeSuiTools(fake)
  return {
    resolver: tools.makeResolverClient(FAKE_GRAPHQL_URL),
    requests: fake.requests
  }
}

/** The SDK's own type for the client it builds with. */
const asClient = (resolver: SuiGraphqlResolver): SuiClient =>
  resolver as unknown as SuiClient

describe('SuiGraphqlResolver', function () {
  it('answers getReferenceGasPrice as a bigint', async function () {
    const { resolver, requests } = makeResolver()
    assert.equal(await resolver.getReferenceGasPrice(), BigInt(1000))
    assert.deepEqual(requests, ['suiGasPrice'])
  })

  it('answers getCoins one page at a time, with nextCursor', async function () {
    const { resolver, requests } = makeResolver()
    const first = await resolver.getCoins({ owner: SENDER })
    assert.deepEqual(first.data, [
      {
        coinObjectId: GAS_COIN_1,
        version: '11',
        digest: DIGEST,
        balance: '600',
        coinType: '0x2::sui::SUI',
        previousTransaction: ''
      }
    ])
    assert.equal(first.hasNextPage, true)
    assert.equal(first.nextCursor, 'page2')

    const second = await resolver.jsonRpc.getCoins({
      owner: SENDER,
      coinType: '0xabc::usdc::USDC',
      cursor: 'page2'
    })
    assert.equal(second.data[0].coinType, '0xabc::usdc::USDC')
    assert.equal(second.hasNextPage, false)
    assert.equal(second.nextCursor, null)
    assert.deepEqual(requests, [
      `suiCoins ${SENDER} 0x2::coin::Coin<0x2::sui::SUI>`,
      `suiCoins ${SENDER} 0x2::coin::Coin<0xabc::usdc::USDC> page2`
    ])
  })

  it('answers multiGetObjects with owners and a missing-object error', async function () {
    const { resolver } = makeResolver()
    const objects = await resolver.multiGetObjects({
      ids: [SHARED_OBJECT, CONSENSUS_OBJECT, TOKEN_COIN, '0xdead']
    })
    assert.deepEqual(objects, [
      {
        data: {
          objectId: SHARED_OBJECT,
          version: '50',
          digest: DIGEST,
          owner: { Shared: { initial_shared_version: '1' } }
        }
      },
      {
        data: {
          objectId: CONSENSUS_OBJECT,
          version: '60',
          digest: DIGEST,
          owner: {
            ConsensusAddressOwner: { owner: SENDER, start_version: '42' }
          }
        }
      },
      {
        data: {
          objectId: TOKEN_COIN,
          version: '77',
          digest: DIGEST_2,
          owner: 'Immutable'
        }
      },
      { error: { code: 'notExists', object_id: '0xdead' } }
    ])
  })

  it('answers getNormalizedMoveFunction with normalized parameters', async function () {
    const { resolver, requests } = makeResolver()
    const { parameters } = await resolver.getNormalizedMoveFunction({
      package: '0x2',
      module: 'coin',
      function: 'split'
    })
    assert.deepEqual(parameters[1], 'U64')
    // JSON-RPC wrote the package without leading zeros:
    assert.deepEqual(parameters[0], {
      MutableReference: {
        Struct: {
          address: '0x2',
          module: 'coin',
          name: 'Coin',
          typeArguments: [{ TypeParameter: 0 }]
        }
      }
    })
    assert.deepEqual(requests, ['suiMoveFunction 0x2 coin split'])
  })

  it('answers dryRunTransactionBlock with success or failure', async function () {
    const { resolver, requests } = makeResolver()
    const ok = await resolver.dryRunTransactionBlock({
      transactionBlock: new Uint8Array([1, 2, 3])
    })
    assert.deepEqual(ok.effects.status, { status: 'success' })
    assert.equal(ok.effects.gasUsed.computationCost, '1000000')
    assert.deepEqual(requests, ['suiSimulate AQID'])

    const failing = makeResolver({
      suiSimulate: () => ({
        data: {
          simulateTransaction: {
            effects: {
              status: 'FAILURE',
              executionError: { message: 'MoveAbort' },
              gasEffects: null
            }
          }
        }
      })
    })
    const bad = await failing.resolver.dryRunTransactionBlock({
      transactionBlock: 'AQID'
    })
    assert.deepEqual(bad.effects.status, {
      status: 'failure',
      error: 'MoveAbort'
    })
    assert.equal(bad.effects.gasUsed.computationCost, '0')
    assert.deepEqual(failing.requests, ['suiSimulate AQID'])

    const silent = makeResolver({
      suiSimulate: () => ({
        data: {
          simulateTransaction: {
            effects: { status: 'FAILURE', gasEffects: null }
          }
        }
      })
    })
    const unexplained = await silent.resolver.dryRunTransactionBlock({
      transactionBlock: 'AQID'
    })
    assert.equal(unexplained.effects.status.status, 'failure')
  })
})

describe('Transaction.build through SuiGraphqlResolver', function () {
  it('fills gas price, budget and payment for a SUI transfer', async function () {
    const { resolver, requests } = makeResolver()
    const tx = new Transaction()
    tx.setSender(SENDER)
    const [coin] = tx.splitCoins(tx.gas, [1000])
    tx.transferObjects([coin], RECIPIENT)

    const bytes = await tx.build({ client: asClient(resolver) })
    const { gasData } = Transaction.from(bytes).getData()
    assert.equal(gasData.price, '1000')
    // computation + 1000 * price + storage - rebate, as the SDK sums it.
    assert.equal(
      gasData.budget,
      String(1000000 + 1000 * 1000 + 2000000 - 500000)
    )
    assert.deepEqual(gasData.payment, [
      { objectId: GAS_COIN_1, version: '11', digest: DIGEST }
    ])
    assert.deepEqual(
      requests.map(request => request.split(' ')[0]),
      ['suiGasPrice', 'suiSimulate', 'suiCoins']
    )
  })

  it('resolves an unresolved coin object from suiObjects', async function () {
    const { resolver, requests } = makeResolver()
    const tx = new Transaction()
    tx.setSender(SENDER)
    tx.setGasPrice(1000)
    tx.setGasBudget(5000000)
    tx.setGasPayment([{ objectId: GAS_COIN_1, version: '11', digest: DIGEST }])
    tx.transferObjects([tx.object(TOKEN_COIN)], RECIPIENT)

    const bytes = await tx.build({ client: asClient(resolver) })
    const [input] = Transaction.from(bytes).getData().inputs
    assert.deepEqual(input.Object?.ImmOrOwnedObject, {
      objectId: TOKEN_COIN,
      version: '77',
      digest: DIGEST_2
    })
    assert.deepEqual(requests, [`suiObjects [{"address":"${TOKEN_COIN}"}]`])
  })

  it('turns a ConsensusAddressOwner object into a shared ref at its start version', async function () {
    const { resolver } = makeResolver()
    const tx = new Transaction()
    tx.setSender(SENDER)
    tx.setGasPrice(1000)
    tx.setGasBudget(5000000)
    tx.setGasPayment([{ objectId: GAS_COIN_1, version: '11', digest: DIGEST }])
    tx.transferObjects(
      [tx.object(CONSENSUS_OBJECT), tx.object(SHARED_OBJECT)],
      RECIPIENT
    )

    const bytes = await tx.build({ client: asClient(resolver) })
    const [consensus, shared] = Transaction.from(bytes).getData().inputs
    assert.deepEqual(consensus.Object?.SharedObject, {
      objectId: CONSENSUS_OBJECT,
      initialSharedVersion: '42',
      mutable: true
    })
    assert.deepEqual(shared.Object?.SharedObject, {
      objectId: SHARED_OBJECT,
      initialSharedVersion: '1',
      mutable: true
    })
  })

  it('resolves a pure u64 Move call argument through suiMoveFunction', async function () {
    const { resolver, requests } = makeResolver()
    const tx = new Transaction()
    tx.setSender(SENDER)
    tx.setGasPrice(1000)
    tx.setGasBudget(5000000)
    tx.setGasPayment([{ objectId: GAS_COIN_1, version: '11', digest: DIGEST }])
    const [part] = tx.moveCall({
      target: '0x2::coin::split',
      typeArguments: ['0x2::sui::SUI'],
      arguments: [tx.object(TOKEN_COIN), tx.pure.u64(0)]
    })
    tx.transferObjects([part], RECIPIENT)

    // The builder only makes typed pure inputs, so the amount is swapped for
    // an untyped one, which stays unresolved until the function's signature
    // says it is a u64. A dapp's serialized transaction can carry one.
    const json = JSON.parse(await tx.toJSON())
    json.inputs[1] = { UnresolvedPure: { value: 5 } }
    const unresolved = Transaction.from(JSON.stringify(json))

    const bytes = await unresolved.build({ client: asClient(resolver) })
    const { inputs } = Transaction.from(bytes).getData()
    assert.equal(
      inputs[1].Pure?.bytes,
      base64.stringify(bcs.U64.serialize(5).toBytes())
    )
    assert.equal(inputs[0].Object?.ImmOrOwnedObject?.version, '77')
    assert.deepEqual(
      requests.map(request => request.split(' ')[0]),
      ['suiMoveFunction', 'suiObjects']
    )
  })

  it('resolves a Receiving argument as a receiving ref', async function () {
    const datatype = (
      module: string,
      type: string,
      typeParameters: unknown[] = []
    ): unknown => ({
      datatype: { package: COIN_PACKAGE, module, type, typeParameters }
    })
    const { resolver } = makeResolver({
      ...resolverRoutes,
      // `0x2::transfer::public_receive`, as the service writes it:
      suiMoveFunction: () => ({
        data: {
          package: {
            module: {
              function: {
                parameters: [
                  {
                    signature: { ref: '&mut', body: datatype('object', 'UID') }
                  },
                  {
                    signature: {
                      body: datatype('transfer', 'Receiving', [
                        { typeParameter: 0 }
                      ])
                    }
                  }
                ]
              }
            }
          }
        }
      })
    })
    const tx = new Transaction()
    tx.setSender(SENDER)
    tx.setGasPrice(1000)
    tx.setGasBudget(5000000)
    tx.setGasPayment([{ objectId: GAS_COIN_1, version: '11', digest: DIGEST }])
    tx.moveCall({
      target: '0x2::transfer::public_receive',
      typeArguments: ['0x2::coin::Coin<0x2::sui::SUI>'],
      arguments: [tx.object(SHARED_OBJECT), tx.object(TOKEN_COIN)]
    })

    const bytes = await tx.build({ client: asClient(resolver) })
    const { inputs } = Transaction.from(bytes).getData()
    assert.deepEqual(inputs[1].Object?.Receiving, {
      objectId: TOKEN_COIN,
      version: '77',
      digest: DIGEST_2
    })
  })
})

describe('SuiTools GraphQL transport', function () {
  const gasPrice: FakeGraphqlRoute = () => ({
    data: { epoch: { referenceGasPrice: '1000' } }
  })

  it('throttles each node separately', async function () {
    const times: { [url: string]: number[] } = {}
    const fake = makeFakeSuiGraphql({
      suiGasPrice: (variables, call) => {
        ;(times[call.url] ??= []).push(Date.now())
        return gasPrice(variables, call)
      }
    })
    const tools = makeFakeSuiTools(fake, { maxRequestsPerSecond: 10 })
    const start = Date.now()
    await Promise.all([
      ...[1, 2, 3].map(
        async () =>
          await tools.queryGraphql(
            FAKE_GRAPHQL_URL,
            GAS_PRICE_QUERY,
            {},
            cleanGasPrice
          )
      ),
      tools.queryGraphql(FAKE_GRAPHQL_URL_2, GAS_PRICE_QUERY, {}, cleanGasPrice)
    ])
    const first = times[FAKE_GRAPHQL_URL]
    assert.equal(first.length, 3)
    assert.isAtLeast(first[2] - first[0], 190)
    assert.isBelow(times[FAKE_GRAPHQL_URL_2][0] - start, 90)
  })

  it('times out a request that never answers', async function () {
    const fake = makeFakeSuiGraphql({
      suiGasPrice: async () => await new Promise(() => {})
    })
    const tools = makeFakeSuiTools(fake)
    tools.requestTimeoutMs = 20
    await assertRejects(
      tools.queryGraphql(FAKE_GRAPHQL_URL, GAS_PRICE_QUERY, {}, cleanGasPrice),
      /suiGasPrice timed out/
    )
  })

  it('throws on a non-2xx status', async function () {
    const fake = makeFakeSuiGraphql({ suiGasPrice: () => httpStatus(503) })
    const tools = makeFakeSuiTools(fake)
    await assertRejects(
      tools.queryGraphql(FAKE_GRAPHQL_URL, GAS_PRICE_QUERY, {}, cleanGasPrice),
      /suiGasPrice returned 503/
    )
  })

  it("passes the cleaner's throw through", async function () {
    const fake = makeFakeSuiGraphql({
      suiGasPrice: () => ({ data: { epoch: null } })
    })
    const tools = makeFakeSuiTools(fake)
    await assertRejects(
      tools.queryGraphql(FAKE_GRAPHQL_URL, GAS_PRICE_QUERY, {}, cleanGasPrice),
      /no epoch/
    )
  })

  it('sends every query document with the operation name it declares', async function () {
    const documents: { [name: string]: string } = {
      suiAddressTransactions: ADDRESS_TRANSACTIONS_QUERY,
      suiBalanceChanges: BALANCE_CHANGES_QUERY,
      suiBalances: BALANCES_QUERY,
      suiCoins: COINS_QUERY,
      suiExecute: EXECUTE_MUTATION,
      suiGasPrice: GAS_PRICE_QUERY,
      suiMoveFunction: MOVE_FUNCTION_QUERY,
      suiObjects: OBJECTS_QUERY,
      suiSimulate: SIMULATE_QUERY
    }
    const routes: { [name: string]: FakeGraphqlRoute } = {}
    for (const name of Object.keys(documents)) {
      routes[name] = () => ({ data: { answered: name } })
    }
    const fake = makeFakeSuiGraphql(routes)
    const tools = makeFakeSuiTools(fake)
    for (const [name, query] of Object.entries(documents)) {
      assert.equal(getOperationName(query), name)
      const out = await tools.queryGraphql(
        FAKE_GRAPHQL_URL,
        query,
        {},
        raw => raw
      )
      assert.deepEqual(out, { data: { answered: name } })
    }
    assert.deepEqual(
      fake.calls.map(call => call.operationName),
      Object.keys(documents)
    )
  })

  it('refuses a document that declares no operation name', async function () {
    const tools = makeFakeSuiTools(makeFakeSuiGraphql({}))
    assert.throws(
      () => getOperationName('query ($a: String) { a }'),
      /no operation name/
    )
    await assertRejects(
      tools.queryGraphql(FAKE_GRAPHQL_URL, '{ epoch { id } }', {}, raw => raw),
      /no operation name/
    )
  })

  it('fake rejects an operation name the query does not declare', async function () {
    const fake = makeFakeSuiGraphql({ suiGasPrice: gasPrice })
    const response = await fake.io.fetch(FAKE_GRAPHQL_URL, {
      method: 'POST',
      body: JSON.stringify({
        query: 'query { epoch { referenceGasPrice } }',
        operationName: 'suiGasPrice',
        variables: {}
      })
    })
    assert.deepEqual(await response.json(), {
      data: null,
      errors: [{ message: 'Unknown operation named "suiGasPrice".' }]
    })
  })

  it('raceGraphql moves to the second node when the first fails', async function () {
    const fake = makeFakeSuiGraphql(
      { suiGasPrice: gasPrice },
      {
        [FAKE_GRAPHQL_URL]: {
          suiGasPrice: () => {
            throw new Error('connection refused')
          }
        }
      }
    )
    const tools = makeFakeSuiTools(fake, {
      graphqlNodes: [FAKE_GRAPHQL_URL, FAKE_GRAPHQL_URL_2]
    })
    const out = await withoutShuffle(
      async () =>
        await tools.raceGraphql(
          async url =>
            await tools.queryGraphql(url, GAS_PRICE_QUERY, {}, cleanGasPrice)
        )
    )
    assert.equal(out, '1000')
    assert.deepEqual(
      fake.calls.map(call => call.url),
      [FAKE_GRAPHQL_URL, FAKE_GRAPHQL_URL_2]
    )
  })

  it('blastGraphql resolves on the first success', async function () {
    const fake = makeFakeSuiGraphql(
      { suiGasPrice: gasPrice },
      { [FAKE_GRAPHQL_URL]: { suiGasPrice: () => httpStatus(500) } }
    )
    const tools = makeFakeSuiTools(fake, {
      graphqlNodes: [FAKE_GRAPHQL_URL, FAKE_GRAPHQL_URL_2]
    })
    const out = await tools.blastGraphql(
      async url =>
        await tools.queryGraphql(url, GAS_PRICE_QUERY, {}, cleanGasPrice)
    )
    assert.equal(out, '1000')
    assert.equal(fake.calls.length, 2)
  })

  it('blastGraphql rejects with every error when all nodes fail', async function () {
    const fake = makeFakeSuiGraphql({ suiGasPrice: () => httpStatus(500) })
    const tools = makeFakeSuiTools(fake, {
      graphqlNodes: [FAKE_GRAPHQL_URL, FAKE_GRAPHQL_URL_2]
    })
    const error = await rejection(
      tools.blastGraphql(
        async url =>
          await tools.queryGraphql(url, GAS_PRICE_QUERY, {}, cleanGasPrice)
      )
    )
    // `promiseAny` rejects with an `AggregateError`, as `Promise.any` does.
    const { errors } = error as { errors: unknown[] }
    assert.deepEqual(
      errors.map(String).sort((a, b) => a.localeCompare(b)),
      [
        `Error: Sui GraphQL suiGasPrice returned 500: ${FAKE_GRAPHQL_URL}`,
        `Error: Sui GraphQL suiGasPrice returned 500: ${FAKE_GRAPHQL_URL_2}`
      ]
    )
  })

  it('throws the misconfiguration error with no GraphQL nodes', async function () {
    const tools = makeFakeSuiTools(makeFakeSuiGraphql({}), { graphqlNodes: [] })
    const fn = async (): Promise<string> => 'unused'
    await assertRejects(
      tools.raceGraphql(fn),
      /No Sui GraphQL nodes configured/
    )
    await assertRejects(
      tools.blastGraphql(fn),
      /No Sui GraphQL nodes configured/
    )
  })

  it('loads balance changes past the first page', async function () {
    const node = (amount: string): unknown => ({
      amount,
      coinType: { repr: '0x2::sui::SUI' },
      owner: { address: SENDER }
    })
    const fake = makeFakeSuiGraphql({
      suiBalanceChanges: variables => ({
        data: {
          transaction: {
            effects: {
              balanceChanges:
                variables.after === 'p2'
                  ? {
                      pageInfo: { hasNextPage: true, endCursor: 'p3' },
                      nodes: [node('2')]
                    }
                  : {
                      pageInfo: { hasNextPage: false, endCursor: 'p4' },
                      nodes: [node('3')]
                    }
            }
          }
        }
      })
    })
    const tools = makeFakeSuiTools(fake)
    const tx = {
      digest: DIGEST,
      transactionBcs: '',
      signatures: [],
      effects: {
        timestamp: '2026-01-01T00:00:00Z',
        checkpoint: { sequenceNumber: '1' },
        gasEffects: {
          gasSummary: {
            computationCost: '0',
            storageCost: '0',
            storageRebate: '0',
            nonRefundableStorageFee: '0'
          }
        },
        balanceChanges: {
          pageInfo: { hasNextPage: true, endCursor: 'p2' },
          nodes: [
            {
              amount: '1',
              coinType: { repr: '0x2::sui::SUI' },
              owner: { address: SENDER }
            }
          ]
        }
      }
    }
    const changes = await tools.loadBalanceChanges(FAKE_GRAPHQL_URL, tx)
    assert.deepEqual(
      changes.map(change => change.amount),
      ['1', '2', '3']
    )
    assert.deepEqual(fake.requests, [
      `suiBalanceChanges ${DIGEST} p2`,
      `suiBalanceChanges ${DIGEST} p3`
    ])

    const noCursor = {
      ...tx,
      effects: {
        ...tx.effects,
        balanceChanges: {
          ...tx.effects.balanceChanges,
          pageInfo: { hasNextPage: true, endCursor: null }
        }
      }
    }
    await assertRejects(
      tools.loadBalanceChanges(FAKE_GRAPHQL_URL, noCursor),
      /gave no cursor/
    )
  })
})

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (error: unknown) {
    return error
  }
  throw new Error('Expected a rejection')
}

async function assertRejects(
  promise: Promise<unknown>,
  pattern: RegExp
): Promise<void> {
  assert.match(String(await rejection(promise)), pattern)
}

/** Runs `fn` with `shuffleArray` keeping its input order. */
async function withoutShuffle<T>(fn: () => Promise<T>): Promise<T> {
  const random = Math.random
  // `shuffleArray` swaps each element with itself when this is just under 1.
  Math.random = () => 0.999
  try {
    return await fn()
  } finally {
    Math.random = random
  }
}
