import type { SuiClient } from '@mysten/sui/client'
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
  makeSuiResolverClient,
  SuiResolverClient
} from '../../src/sui/suiGraphqlClient'

const SENDER =
  '0x7ba661f0e68dcfa31c8c20f21d42bc0b973920ee79904bd5683c9259a9925fdf'
const RECIPIENT =
  '0x2e4706e435195185d69597fdb69bcab9e57a0fa297a14bbfbe70196017de12be'
const FRAMEWORK = normalizeSuiAddress('0x2')
const PACKAGE = normalizeSuiAddress('0xabc')
const USDC_TYPE =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'

// Digests are 32 bytes in base58.
const DIGEST_A = '2WbsXjQJuKV2xc3du8GXwhCzch9gppCe89rb65c3nqZm'
const DIGEST_B = 'BhsPkKd9MCvDNpq2Rko5kCnU5A9ckfAq2V4LKtPdQCio'

interface FakeObject {
  version: number
  digest: string
  owner: JsonObject
}

interface Fake {
  calls: Array<{ query: string; variables: JsonObject }>
  client: SuiResolverClient
}

/**
 * A GraphQL node that answers the resolver's queries, shaped like the live
 * mainnet replies.
 */
const makeFake = (
  opts: {
    objects?: Record<string, FakeObject>
    coins?: Record<string, string[]>
    parameters?: JsonObject[]
  } = {}
): Fake => {
  const { objects = {}, coins = {}, parameters = [] } = opts
  const calls: Fake['calls'] = []
  const client = makeSuiResolverClient(async (query, variables) => {
    calls.push({ query, variables })
    switch (query) {
      case GAS_PRICE_QUERY:
        return { data: { epoch: { referenceGasPrice: '100' } } }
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
        const ids = coins[String(variables.type)] ?? []
        return {
          data: {
            address: {
              objects: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: ids.map(address => ({
                  address,
                  version: 7,
                  digest: DIGEST_A,
                  contents: { json: { id: address, balance: '1000000000' } }
                }))
              }
            }
          }
        }
      }
      case OBJECTS_QUERY: {
        const keys = variables.keys as Array<{ address: string }>
        return {
          data: {
            multiGetObjects: keys.map(({ address }) => {
              const object = objects[normalizeSuiAddress(address)]
              return object == null ? null : { address, ...object }
            })
          }
        }
      }
      case MOVE_FUNCTION_QUERY:
        return {
          data: {
            package: {
              module: {
                function: {
                  parameters: parameters.map(signature => ({ signature }))
                }
              }
            }
          }
        }
    }
    throw new Error(`Unexpected query: ${query}`)
  })
  return { calls, client }
}

const build = async (
  tx: Transaction,
  client: SuiResolverClient
): Promise<void> => {
  // The resolver only calls the JSON-RPC methods `SuiResolverClient` has:
  await tx.build({ client: client as unknown as SuiClient })
}

const ownedObject = (version: number): FakeObject => ({
  version,
  digest: DIGEST_B,
  owner: { __typename: 'AddressOwner', address: { address: SENDER } }
})

describe('makeSuiResolverClient', function () {
  it('reads the reference gas price as a bigint', async function () {
    const { client } = makeFake()
    assert.equal(await client.getReferenceGasPrice(), BigInt(100))
  })

  it('reads coins of a type in the getCoins shape', async function () {
    const { client, calls } = makeFake({
      coins: { [`0x2::coin::Coin<${USDC_TYPE}>`]: ['0xc01'] }
    })
    const out = await client.getCoins({ owner: SENDER, coinType: USDC_TYPE })
    assert.deepEqual(out.data, [
      {
        balance: '1000000000',
        coinObjectId: '0xc01',
        coinType: USDC_TYPE,
        digest: DIGEST_A,
        version: '7'
      }
    ])
    assert.deepEqual(calls[0].variables, {
      address: SENDER,
      type: `0x2::coin::Coin<${USDC_TYPE}>`,
      after: null
    })
  })

  it('reads SUI coins when no type is given', async function () {
    const { client, calls } = makeFake()
    await client.getCoins({ owner: SENDER })
    assert.equal(calls[0].variables.type, '0x2::coin::Coin<0x2::sui::SUI>')
  })

  it('answers every id in order, with an error for a missing object', async function () {
    const { client } = makeFake({
      objects: {
        [normalizeSuiAddress('0x6')]: {
          version: 9,
          digest: DIGEST_A,
          owner: { __typename: 'Shared', initialSharedVersion: 1 }
        },
        [normalizeSuiAddress('0xb')]: {
          version: 3,
          digest: DIGEST_B,
          owner: {
            __typename: 'ConsensusAddressOwner',
            startVersion: 2,
            address: { address: SENDER }
          }
        }
      }
    })
    const out = await client.multiGetObjects({ ids: ['0x6', '0xa', '0xb'] })
    assert.deepEqual(
      out.map(row => row.data?.owner ?? row.error),
      [
        { Shared: { initial_shared_version: '1' } },
        { code: 'notExists', object_id: '0xa' },
        { ConsensusAddressOwner: { owner: SENDER, start_version: '2' } }
      ]
    )
  })

  it('splits 50 ids into requests under the 5000-byte limit', async function () {
    const ids: string[] = []
    const objects: Record<string, FakeObject> = {}
    for (let i = 0; i < 50; ++i) {
      const id = normalizeSuiAddress(`0x${(0xf000 + i).toString(16)}`)
      ids.push(id)
      objects[id] = ownedObject(i + 1)
    }
    const { client, calls } = makeFake({ objects })
    const out = await client.multiGetObjects({ ids })

    assert.deepEqual(
      out.map(row => row.data?.version),
      ids.map((_, i) => String(i + 1))
    )
    assert.isAbove(calls.length, 1)
    for (const call of calls) {
      const bytes = new TextEncoder().encode(JSON.stringify(call)).length
      assert.isBelow(bytes, 5000)
    }
  })

  it('reads a Move function into normalized parameters', async function () {
    const { client, calls } = makeFake({
      parameters: [{ ref: '&mut', body: { typeParameter: 0 } }, { body: 'u64' }]
    })
    const out = await client.getNormalizedMoveFunction({
      package: '0x2',
      module: 'coin',
      function: 'split'
    })
    assert.deepEqual(out.parameters, [
      { MutableReference: { TypeParameter: 0 } },
      'U64'
    ])
    assert.deepEqual(calls[0].variables, {
      package: '0x2',
      module: 'coin',
      function: 'split'
    })
  })

  it('simulates transaction bytes as base64', async function () {
    const { client, calls } = makeFake()
    const out = await client.dryRunTransactionBlock({
      transactionBlock: new Uint8Array([1, 2, 3])
    })
    assert.equal(out.effects.status.status, 'success')
    assert.equal(out.effects.gasUsed.computationCost, '1000000')
    assert.deepEqual(calls[0].variables, {
      transaction: { bcs: { value: 'AQID' } }
    })
  })
})

describe('Transaction.build on the GraphQL resolver client', function () {
  it('builds a native send with gas price, budget and payment', async function () {
    const gasCoin = normalizeSuiAddress('0xc01')
    const { client } = makeFake({
      coins: { '0x2::coin::Coin<0x2::sui::SUI>': [gasCoin] }
    })
    const tx = new Transaction()
    tx.setSender(SENDER)
    const [coin] = tx.splitCoins(tx.gas, [1000])
    tx.transferObjects([coin], RECIPIENT)
    await build(tx, client)

    const { gasData } = tx.getData()
    assert.equal(gasData.price, '100')
    // computation + 1000 * price overhead + storage - rebate:
    assert.equal(gasData.budget, String(1000000 + 100000 + 1976000 - 978120))
    assert.deepEqual(gasData.payment, [
      { objectId: gasCoin, version: '7', digest: DIGEST_A }
    ])
  })

  it('builds a token send with its coins resolved as owned objects', async function () {
    const tokenCoin = normalizeSuiAddress('0xd01')
    const gasCoin = normalizeSuiAddress('0xc01')
    const { client } = makeFake({
      coins: { '0x2::coin::Coin<0x2::sui::SUI>': [gasCoin] },
      objects: { [tokenCoin]: ownedObject(12) }
    })
    const tx = new Transaction()
    tx.setSender(SENDER)
    const [coin] = tx.splitCoins(tx.object(tokenCoin), [5])
    tx.transferObjects([coin], RECIPIENT)
    await build(tx, client)

    const { inputs, gasData } = tx.getData()
    assert.deepEqual(inputs[0].Object?.ImmOrOwnedObject, {
      objectId: tokenCoin,
      version: '12',
      digest: DIGEST_B
    })
    assert.equal(gasData.payment?.[0].objectId, gasCoin)
  })

  it('resolves Shared and ConsensusAddressOwner objects as shared', async function () {
    const clock = normalizeSuiAddress('0x6')
    const consensus = normalizeSuiAddress('0xb')
    const { client } = makeFake({
      coins: {
        '0x2::coin::Coin<0x2::sui::SUI>': [normalizeSuiAddress('0xc01')]
      },
      objects: {
        [clock]: {
          version: 9,
          digest: DIGEST_A,
          owner: { __typename: 'Shared', initialSharedVersion: 1 }
        },
        [consensus]: {
          version: 3,
          digest: DIGEST_B,
          owner: {
            __typename: 'ConsensusAddressOwner',
            startVersion: 2,
            address: { address: SENDER }
          }
        }
      },
      parameters: [
        {
          ref: '&',
          body: {
            datatype: {
              package: FRAMEWORK,
              module: 'clock',
              type: 'Clock',
              typeParameters: []
            }
          }
        },
        {
          ref: '&mut',
          body: {
            datatype: {
              package: PACKAGE,
              module: 'm',
              type: 'Thing',
              typeParameters: []
            }
          }
        },
        {
          ref: '&mut',
          body: {
            datatype: {
              package: FRAMEWORK,
              module: 'tx_context',
              type: 'TxContext',
              typeParameters: []
            }
          }
        }
      ]
    })
    const tx = new Transaction()
    tx.setSender(SENDER)
    tx.moveCall({
      target: `${PACKAGE}::m::f`,
      arguments: [tx.object(clock), tx.object(consensus)]
    })
    await build(tx, client)

    const { inputs } = tx.getData()
    assert.deepEqual(inputs[0].Object?.SharedObject, {
      objectId: clock,
      initialSharedVersion: '1',
      mutable: false
    })
    assert.deepEqual(inputs[1].Object?.SharedObject, {
      objectId: consensus,
      initialSharedVersion: '2',
      mutable: true
    })
  })

  it('resolves a Receiving<T> argument to a receiving reference', async function () {
    const parent = normalizeSuiAddress('0xe01')
    const received = normalizeSuiAddress('0xe02')
    const { client } = makeFake({
      coins: {
        '0x2::coin::Coin<0x2::sui::SUI>': [normalizeSuiAddress('0xc01')]
      },
      objects: {
        [parent]: ownedObject(4),
        [received]: {
          version: 5,
          digest: DIGEST_A,
          owner: { __typename: 'ObjectOwner', address: { address: parent } }
        }
      },
      // The live `0x2::transfer::public_receive` parameters:
      parameters: [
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
    })
    const tx = new Transaction()
    tx.setSender(SENDER)
    tx.moveCall({
      target: `${PACKAGE}::m::receive`,
      arguments: [tx.object(parent), tx.object(received)]
    })
    await build(tx, client)

    const { inputs } = tx.getData()
    assert.deepEqual(inputs[0].Object?.ImmOrOwnedObject, {
      objectId: parent,
      version: '4',
      digest: DIGEST_B
    })
    assert.deepEqual(inputs[1].Object?.Receiving, {
      objectId: received,
      version: '5',
      digest: DIGEST_A
    })
  })
})
