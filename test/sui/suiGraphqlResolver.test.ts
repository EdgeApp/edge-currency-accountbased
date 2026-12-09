import type { ClientWithCoreApi } from '@mysten/sui/experimental'
import { Transaction } from '@mysten/sui/transactions'
import { normalizeSuiAddress } from '@mysten/sui/utils'
import { assert } from 'chai'
import type { JsonObject } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { OBJECTS_QUERY } from '../../src/sui/suiGraphql'
import {
  makeGraphqlResolverClient,
  SuiGraphqlQuery
} from '../../src/sui/suiGraphqlResolver'

const SENDER = '0x' + 'a'.repeat(64)
const RECIPIENT = '0x' + 'b'.repeat(64)
const FRAMEWORK = normalizeSuiAddress('0x2')

/** A base58 digest that decodes to 32 zero bytes. */
const DIGEST = '11111111111111111111111111111111'

const objectId = (n: number): string => '0x' + n.toString(16).padStart(64, '0')

type Kind = 'gasPrice' | 'simulate' | 'coins' | 'objects' | 'moveFunction'

const kindOf = (query: string): Kind => {
  if (query.includes('referenceGasPrice')) return 'gasPrice'
  if (query.includes('simulateTransaction')) return 'simulate'
  if (query.includes('multiGetObjects')) return 'objects'
  if (query.includes('objects(first')) return 'coins'
  if (query.includes('function(name')) return 'moveFunction'
  throw new Error(`Unexpected query ${query}`)
}

interface ObjectRow {
  address: string
  version: number
  digest: string
  owner: { __typename: string; [field: string]: unknown } | null
}

const ownedRow = (id: string): ObjectRow => ({
  address: id,
  version: 9,
  digest: DIGEST,
  owner: { __typename: 'AddressOwner' }
})

interface FakeService {
  query: SuiGraphqlQuery
  calls: Array<{ kind: Kind; variables: JsonObject }>
}

/**
 * A GraphQL service with one gas coin, a reference gas price of 1000 and a
 * successful dry run. `objects` answers object lookups by id, and
 * `signatures` answers Move function lookups by function name.
 */
const makeService = (
  opts: {
    objects?: { [id: string]: ObjectRow | null }
    signatures?: { [fn: string]: unknown[] }
  } = {}
): FakeService => {
  const { objects = {}, signatures = {} } = opts
  const calls: FakeService['calls'] = []
  const query: SuiGraphqlQuery = async (text, variables) => {
    const kind = kindOf(text)
    calls.push({ kind, variables })
    switch (kind) {
      case 'gasPrice':
        return { data: { epoch: { referenceGasPrice: 1000 } } }
      case 'simulate':
        return {
          data: {
            simulateTransaction: {
              effects: {
                status: 'SUCCESS',
                executionError: null,
                gasEffects: {
                  gasSummary: {
                    computationCost: 1000000,
                    storageCost: 2000000,
                    storageRebate: 500000,
                    nonRefundableStorageFee: 5000
                  }
                }
              }
            }
          }
        }
      case 'coins':
        return {
          data: {
            address: {
              objects: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [
                  {
                    address: objectId(500),
                    version: 3,
                    digest: DIGEST,
                    contents: { json: { balance: '5000000000' } }
                  }
                ]
              }
            }
          }
        }
      case 'objects': {
        const keys = variables.keys as Array<{ address: string }>
        return {
          data: {
            multiGetObjects: keys.map(key => objects[key.address] ?? null)
          }
        }
      }
      case 'moveFunction': {
        const parameters = signatures[String(variables.function)]
        return {
          data: {
            package: {
              module: {
                function:
                  parameters == null
                    ? null
                    : {
                        parameters: parameters.map(signature => ({ signature }))
                      }
              }
            }
          }
        }
      }
    }
  }
  return { query, calls }
}

const build = async (
  tx: Transaction,
  service: FakeService
): Promise<ReturnType<Transaction['getData']>> => {
  const client = makeGraphqlResolverClient(
    service.query
  ) as unknown as ClientWithCoreApi
  const bytes = await tx.build({ client })
  return Transaction.from(bytes).getData()
}

const rejection = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error: unknown) {
    return error
  }
  throw new Error('Expected a rejection')
}

describe('makeGraphqlResolverClient', function () {
  it('fills in the gas price, budget and payment of a native send', async function () {
    const service = makeService()
    const tx = new Transaction()
    tx.setSender(SENDER)
    const [coin] = tx.splitCoins(tx.gas, [1000])
    tx.transferObjects([coin], RECIPIENT)

    const data = await build(tx, service)
    assert.equal(data.gasData.price, '1000')
    // Computation plus the SDK's overhead of 1000 x price, plus net storage:
    assert.equal(
      data.gasData.budget,
      String(1000000 + 1000000 + 2000000 - 500000)
    )
    assert.deepEqual(data.gasData.payment, [
      { objectId: objectId(500), version: '3', digest: DIGEST }
    ])
    assert.deepEqual(
      service.calls.map(call => call.kind),
      ['gasPrice', 'simulate', 'coins']
    )
    assert.equal(
      service.calls[2].variables.type,
      '0x2::coin::Coin<0x2::sui::SUI>'
    )
  })

  it('looks up no objects for a send built from coin references', async function () {
    const service = makeService()
    const tx = new Transaction()
    tx.setSender(SENDER)
    tx.setGasBudget(3000000)
    const token = tx.objectRef({
      objectId: objectId(7),
      version: '4',
      digest: DIGEST
    })
    const [part] = tx.splitCoins(token, [100])
    tx.transferObjects([part], RECIPIENT)

    const data = await build(tx, service)
    assert.equal(data.gasData.budget, '3000000')
    assert.deepEqual(
      service.calls.map(call => call.kind),
      ['gasPrice', 'coins']
    )
  })

  it('resolves a shared object passed by mutable reference', async function () {
    const pool = objectId(0x44)
    const service = makeService({
      objects: {
        [pool]: {
          ...ownedRow(pool),
          owner: { __typename: 'Shared', initialSharedVersion: 12 }
        }
      },
      signatures: {
        deposit: [
          {
            ref: '&mut',
            body: {
              datatype: {
                package: objectId(0x55),
                module: 'pool',
                type: 'Pool',
                typeParameters: []
              }
            }
          },
          { ref: null, body: 'u64' }
        ]
      }
    })
    const tx = new Transaction()
    tx.setSender(SENDER)
    tx.setGasBudget(3000000)
    tx.moveCall({
      target: `${objectId(0x55)}::pool::deposit`,
      arguments: [tx.object(pool), tx.pure.u64(5)]
    })

    const data = await build(tx, service)
    assert.deepEqual(data.inputs[0].Object?.SharedObject, {
      objectId: pool,
      initialSharedVersion: '12',
      mutable: true
    })
  })

  it('resolves a consensus-owned object as shared', async function () {
    const id = objectId(0x45)
    const service = makeService({
      objects: {
        [id]: {
          ...ownedRow(id),
          owner: { __typename: 'ConsensusAddressOwner', startVersion: 30 }
        }
      },
      signatures: {
        touch: [
          {
            ref: '&',
            body: {
              datatype: {
                package: objectId(0x55),
                module: 'pool',
                type: 'Pool',
                typeParameters: []
              }
            }
          }
        ]
      }
    })
    const tx = new Transaction()
    tx.setSender(SENDER)
    tx.setGasBudget(3000000)
    tx.moveCall({
      target: `${objectId(0x55)}::pool::touch`,
      arguments: [tx.object(id)]
    })

    const data = await build(tx, service)
    assert.deepEqual(data.inputs[0].Object?.SharedObject, {
      objectId: id,
      initialSharedVersion: '30',
      mutable: false
    })
  })

  it('passes an object to public_receive as a receiving reference', async function () {
    const parent = objectId(0x61)
    const child = objectId(0x62)
    const service = makeService({
      objects: { [parent]: ownedRow(parent), [child]: ownedRow(child) },
      signatures: {
        public_receive: [
          {
            ref: '&mut',
            body: {
              datatype: {
                package: FRAMEWORK,
                module: 'object',
                type: 'UID',
                typeParameters: []
              }
            }
          },
          {
            ref: null,
            body: {
              datatype: {
                package: FRAMEWORK,
                module: 'transfer',
                type: 'Receiving',
                typeParameters: [{ typeParameter: 0 }]
              }
            }
          }
        ]
      }
    })
    const tx = new Transaction()
    tx.setSender(SENDER)
    tx.setGasBudget(3000000)
    tx.moveCall({
      target: '0x2::transfer::public_receive',
      typeArguments: [`${objectId(0x55)}::pool::Pool`],
      arguments: [tx.object(parent), tx.object(child)]
    })

    const data = await build(tx, service)
    assert.deepEqual(data.inputs[0].Object?.ImmOrOwnedObject, {
      objectId: parent,
      version: '9',
      digest: DIGEST
    })
    assert.deepEqual(data.inputs[1].Object?.Receiving, {
      objectId: child,
      version: '9',
      digest: DIGEST
    })
  })

  it('fails the build when an input object does not exist', async function () {
    const missing = objectId(0x99)
    const service = makeService({
      signatures: {
        burn: [
          {
            ref: null,
            body: {
              datatype: {
                package: objectId(0x55),
                module: 'pool',
                type: 'Ticket',
                typeParameters: []
              }
            }
          }
        ]
      }
    })
    const tx = new Transaction()
    tx.setSender(SENDER)
    tx.setGasBudget(3000000)
    tx.moveCall({
      target: `${objectId(0x55)}::pool::burn`,
      arguments: [tx.object(missing)]
    })

    const error = await rejection(build(tx, service))
    assert.match(String(error), /notExists/)
    assert.include(String(error), missing)
  })

  it('splits a large object lookup into requests the service accepts', async function () {
    const ids = Array.from({ length: 50 }, (_, i) => objectId(1000 + i))
    const objects: { [id: string]: ObjectRow } = {}
    for (const id of ids) objects[id] = ownedRow(id)
    const service = makeService({ objects })

    const client = makeGraphqlResolverClient(service.query)
    const rows = await client.multiGetObjects({ ids })

    assert.deepEqual(
      rows.map(row => row.data?.objectId),
      ids
    )
    assert.deepEqual(
      service.calls.map(call => (call.variables.keys as unknown[]).length),
      [20, 20, 10]
    )
    for (const call of service.calls) {
      const body = JSON.stringify({
        query: OBJECTS_QUERY,
        variables: call.variables
      })
      assert.isBelow(body.length, 5000)
    }
  })

  it('rejects a reply with the wrong number of objects', async function () {
    const client = makeGraphqlResolverClient(async () => ({
      data: { multiGetObjects: [ownedRow(objectId(1))] }
    }))
    const error = await rejection(
      client.multiGetObjects({ ids: [objectId(1), objectId(2)] })
    )
    assert.match(String(error), /returned 1 objects for 2 ids/)
  })

  it('converts Move signatures to the JSON-RPC form', async function () {
    const service = makeService({
      signatures: {
        everything: [
          { ref: null, body: 'address' },
          { ref: '&', body: { vector: 'u8' } },
          { ref: null, body: { typeParameter: 1 } },
          {
            ref: '&mut',
            body: {
              datatype: {
                package: FRAMEWORK,
                module: 'coin',
                type: 'Coin',
                typeParameters: [
                  {
                    datatype: {
                      package: objectId(0x55),
                      module: 'usdc',
                      type: 'USDC',
                      typeParameters: []
                    }
                  }
                ]
              }
            }
          }
        ]
      }
    })
    const client = makeGraphqlResolverClient(service.query)
    const fn = await client.getNormalizedMoveFunction({
      package: objectId(0x55),
      module: 'm',
      function: 'everything'
    })
    assert.deepEqual(fn.parameters, [
      'Address',
      { Reference: { Vector: 'U8' } },
      { TypeParameter: 1 },
      {
        MutableReference: {
          Struct: {
            address: '0x2',
            module: 'coin',
            name: 'Coin',
            typeArguments: [
              {
                Struct: {
                  address: objectId(0x55),
                  module: 'usdc',
                  name: 'USDC',
                  typeArguments: []
                }
              }
            ]
          }
        }
      }
    ])
  })

  it('refuses a Move type it cannot convert', async function () {
    const service = makeService({
      signatures: { odd: [{ ref: null, body: 'signer' }] }
    })
    const client = makeGraphqlResolverClient(service.query)
    const error = await rejection(
      client.getNormalizedMoveFunction({
        package: objectId(0x55),
        module: 'm',
        function: 'odd'
      })
    )
    assert.match(String(error), /unsupported by the Sui GraphQL resolver/)
  })

  it('reports a dry run failure with its reason', async function () {
    const client = makeGraphqlResolverClient(async () => ({
      data: {
        simulateTransaction: {
          effects: {
            status: 'FAILURE',
            executionError: { message: 'MoveAbort in 1st command' },
            gasEffects: {
              gasSummary: {
                computationCost: 1,
                storageCost: 2,
                storageRebate: 3,
                nonRefundableStorageFee: 4
              }
            }
          }
        }
      }
    }))
    const result = await client.dryRunTransactionBlock({
      transactionBlock: new Uint8Array([1, 2, 3])
    })
    assert.deepEqual(result.effects.status, {
      status: 'failure',
      error: 'MoveAbort in 1st command'
    })
    assert.equal(result.effects.gasUsed.storageRebate, '3')
  })
})
