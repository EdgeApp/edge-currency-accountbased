import { SuiClient } from '@mysten/sui/client'
import { Transaction } from '@mysten/sui/transactions'
import { normalizeSuiAddress } from '@mysten/sui/utils'
import { assert } from 'chai'
import type { JsonObject } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  COINS_QUERY,
  GAS_PRICE_QUERY,
  MOVE_FUNCTION_QUERY,
  OBJECTS_QUERY,
  SIMULATE_QUERY
} from '../../src/sui/suiGraphql'
import {
  chunkObjectIds,
  makeGraphqlTransport,
  MAX_OBJECTS_BODY_BYTES,
  SuiGraphqlQuery
} from '../../src/sui/suiGraphqlTransport'

const SENDER =
  '0x1d4465048ebaa6eac8aaa71a0733e6b28ae003e8c35d4bb4f1f68f83106f2208'
const RECIPIENT =
  '0x7ba661f0e68dcfa31c8c20f21d42bc0b973920ee79904bd5683c9259a9925fdf'
const DIGEST = '2WbsXjQJuKV2xc3du8GXwhCzch9gppCe89rb65c3nqZm'
const USDC =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'

const objectId = (n: number): string => normalizeSuiAddress(n.toString(16))

interface Call {
  query: string
  variables: JsonObject
}

interface FakeChain {
  /** Gas coins by page, each page holding coin object ids. */
  gasPages?: number[][]
  /** Objects the chain holds, by id, with the GraphQL owner they report. */
  objects?: Map<string, unknown>
}

/**
 * Answers the queries the transport sends the way the service answered them
 * on 2026-12-07, and records each one.
 */
const makeFakeQuery = (
  chain: FakeChain = {}
): { query: SuiGraphqlQuery; calls: Call[] } => {
  const calls: Call[] = []
  const gasPages = chain.gasPages ?? [[0xc01]]
  const objects = chain.objects ?? new Map<string, unknown>()

  const query: SuiGraphqlQuery = async (text, variables) => {
    calls.push({ query: text, variables })
    switch (text) {
      case GAS_PRICE_QUERY:
        return { data: { epoch: { referenceGasPrice: '750' } } }

      case SIMULATE_QUERY:
        return {
          data: {
            simulateTransaction: {
              effects: {
                status: 'SUCCESS',
                executionError: null,
                gasEffects: {
                  gasSummary: {
                    computationCost: 1000000,
                    storageCost: 1976000,
                    storageRebate: 978120,
                    nonRefundableStorageFee: 9880
                  }
                }
              }
            }
          }
        }

      case COINS_QUERY: {
        const page = typeof variables.after === 'string' ? 1 : 0
        const ids = gasPages[page] ?? []
        const hasNextPage = page + 1 < gasPages.length
        return {
          data: {
            address: {
              objects: {
                pageInfo: {
                  hasNextPage,
                  endCursor: hasNextPage ? 'cGFnZTE=' : null
                },
                nodes: ids.map(id => ({
                  address: objectId(id),
                  version: 7,
                  digest: DIGEST,
                  contents: {
                    json: { id: objectId(id), balance: '1000000000' }
                  },
                  previousTransaction: { digest: DIGEST }
                }))
              }
            }
          }
        }
      }

      case OBJECTS_QUERY: {
        const keys = variables.keys as Array<{ address: string }>
        // The service answers in its own order, at full length:
        const rows = [...keys].reverse().map(({ address }) => {
          const id = normalizeSuiAddress(address)
          const owner = objects.get(id)
          return owner == null
            ? null
            : { address: id, version: 11, digest: DIGEST, owner }
        })
        return { data: { multiGetObjects: rows } }
      }

      case MOVE_FUNCTION_QUERY:
        return {
          data: {
            object: {
              asMovePackage: {
                module: {
                  function: {
                    isEntry: true,
                    visibility: 'PUBLIC',
                    typeParameters: [{ constraints: [] }],
                    parameters: [
                      {
                        signature: {
                          ref: '&mut',
                          body: {
                            datatype: {
                              package: '0x2',
                              module: 'coin',
                              type: 'Coin',
                              typeParameters: [{ typeParameter: 0 }]
                            }
                          }
                        }
                      },
                      { signature: { ref: null, body: 'u64' } },
                      {
                        signature: {
                          ref: '&mut',
                          body: {
                            datatype: {
                              package: '0x2',
                              module: 'tx_context',
                              type: 'TxContext',
                              typeParameters: []
                            }
                          }
                        }
                      }
                    ],
                    return: []
                  }
                }
              }
            }
          }
        }
    }
    throw new Error(`Unexpected query: ${text}`)
  }
  return { query, calls }
}

const addressOwner = (address: string): unknown => ({
  __typename: 'AddressOwner',
  address: { address }
})

describe('makeGraphqlTransport', function () {
  it('builds a native send', async function () {
    const { query, calls } = makeFakeQuery()
    const client = new SuiClient({ transport: makeGraphqlTransport(query) })

    const tx = new Transaction()
    const [coin] = tx.splitCoins(tx.gas, [1000])
    tx.transferObjects([coin], RECIPIENT)
    tx.setSender(SENDER)
    const bytes = await tx.build({ client })

    const data = Transaction.from(bytes).getData()
    assert.equal(data.gasData.price, '750')
    // computation + 1000 * price overhead + storage - rebate:
    assert.equal(
      data.gasData.budget,
      String(1000000 + 750000 + 1976000 - 978120)
    )
    assert.deepEqual(
      data.gasData.payment?.map(ref => ref.objectId),
      [objectId(0xc01)]
    )
    assert.deepEqual(
      calls.map(call => call.query),
      [GAS_PRICE_QUERY, SIMULATE_QUERY, COINS_QUERY]
    )
    assert.equal(calls[2].variables.type, '0x2::coin::Coin<0x2::sui::SUI>')
  })

  it('builds a token send from owned coin objects', async function () {
    const tokenCoins = [objectId(0xa1), objectId(0xa2)]
    const { query, calls } = makeFakeQuery({
      objects: new Map(tokenCoins.map(id => [id, addressOwner(SENDER)]))
    })
    const client = new SuiClient({ transport: makeGraphqlTransport(query) })

    const tx = new Transaction()
    const [part] = tx.splitCoins(tokenCoins[0], [5])
    tx.transferObjects([part, tx.object(tokenCoins[1])], RECIPIENT)
    tx.setSender(SENDER)
    const bytes = await tx.build({ client })

    const { inputs } = Transaction.from(bytes).getData()
    const refs = inputs
      .map(input => input.Object?.ImmOrOwnedObject)
      .filter(ref => ref != null)
    assert.deepEqual(
      refs.map(ref => [ref?.objectId, ref?.version]),
      tokenCoins.map(id => [id, '11'])
    )
    assert.include(
      calls.map(call => call.query),
      OBJECTS_QUERY
    )
  })

  it('resolves a Move call on a shared object', async function () {
    const shared = objectId(0x5ad)
    const { query, calls } = makeFakeQuery({
      objects: new Map([
        [shared, { __typename: 'Shared', initialSharedVersion: 3 }]
      ])
    })
    const client = new SuiClient({ transport: makeGraphqlTransport(query) })

    const tx = new Transaction()
    tx.moveCall({
      target: '0x2::pay::split',
      typeArguments: [USDC],
      arguments: [tx.object(shared), tx.pure.u64(5)]
    })
    tx.setSender(SENDER)
    const bytes = await tx.build({ client })

    const { inputs } = Transaction.from(bytes).getData()
    assert.deepEqual(inputs[0].Object?.SharedObject, {
      objectId: shared,
      initialSharedVersion: '3',
      mutable: true
    })
    const moveCall = calls.find(call => call.query === MOVE_FUNCTION_QUERY)
    assert.deepEqual(moveCall?.variables, {
      package: '0x2',
      module: 'pay',
      function: 'split'
    })
  })

  it('pages through gas coins', async function () {
    const { query, calls } = makeFakeQuery({
      gasPages: [[0xc01], [0xc02]]
    })
    const client = new SuiClient({ transport: makeGraphqlTransport(query) })

    const first = await client.getCoins({ owner: SENDER })
    assert.equal(first.hasNextPage, true)
    assert.equal(first.data[0].coinType, '0x2::sui::SUI')
    const second = await client.getCoins({
      owner: SENDER,
      cursor: first.nextCursor,
      limit: 500
    })
    assert.equal(second.hasNextPage, false)
    assert.equal(second.data[0].coinObjectId, objectId(0xc02))
    assert.deepEqual(calls[1].variables, {
      address: SENDER,
      type: '0x2::coin::Coin<0x2::sui::SUI>',
      first: 50,
      after: 'cGFnZTE='
    })
  })

  it('splits a large object lookup and keeps the order asked', async function () {
    // 50 ids at full length fill one request, so 60 take two:
    const ids = Array.from({ length: 60 }, (_, i) => objectId(0x1000 + i))
    const missing = ids[57]
    const { query, calls } = makeFakeQuery({
      objects: new Map(
        ids.filter(id => id !== missing).map(id => [id, addressOwner(SENDER)])
      )
    })
    const client = new SuiClient({ transport: makeGraphqlTransport(query) })

    const objects = await client.multiGetObjects({
      ids,
      options: { showOwner: true }
    })
    assert.equal(calls.length, 2)
    for (const call of calls) {
      const body = JSON.stringify({
        query: call.query,
        variables: call.variables
      })
      assert.isAtMost(body.length, MAX_OBJECTS_BODY_BYTES)
    }
    assert.deepEqual(
      objects.map(object => object.data?.objectId ?? object.error?.code),
      ids.map(id => (id === missing ? 'notExists' : id))
    )
    assert.deepEqual(objects[0].data?.owner, { AddressOwner: SENDER })
  })

  it('refuses methods it does not answer', async function () {
    const { query } = makeFakeQuery()
    const client = new SuiClient({ transport: makeGraphqlTransport(query) })
    try {
      await client.getBalance({ owner: SENDER })
      assert.fail('expected a throw')
    } catch (error: unknown) {
      assert.match(String(error), /does not support suix_getBalance/)
    }
  })
})

describe('chunkObjectIds', function () {
  it('keeps a small lookup in one request', function () {
    assert.deepEqual(chunkObjectIds([objectId(1), objectId(2)]), [
      [objectId(1), objectId(2)]
    ])
  })

  it('returns nothing for no ids', function () {
    assert.deepEqual(chunkObjectIds([]), [])
  })
})
