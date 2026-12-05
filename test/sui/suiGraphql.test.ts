import type { SuiMoveNormalizedType } from '@mysten/sui/client'
import { normalizedTypeToMoveTypeSignature } from '@mysten/sui/transactions'
import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  cleanGraphqlBalanceChanges,
  cleanGraphqlBalances,
  cleanGraphqlCoins,
  cleanGraphqlExecution,
  cleanGraphqlGasPrice,
  cleanGraphqlHistoryPage,
  cleanGraphqlMoveFunction,
  cleanGraphqlObjects,
  cleanGraphqlSimulation,
  cleanGraphqlTransactions,
  SuiCursorError,
  SuiGraphqlError,
  toNormalizedMoveType,
  toRpcBalanceChanges,
  toSuiHistoryTx
} from '../../src/sui/suiGraphql'
import type { SuiHistoryTx } from '../../src/sui/suiTypes'

// One mainnet transaction with two signatures, as each service returned it on
// 2026-10-07.
const DIGEST = '2WbsXjQJuKV2xc3du8GXwhCzch9gppCe89rb65c3nqZm'
const OWNER =
  '0x7ba661f0e68dcfa31c8c20f21d42bc0b973920ee79904bd5683c9259a9925fdf'

const graphqlTransaction = {
  digest: DIGEST,
  transactionBcs:
    'AAAAANJlZycwsFQP/TVpUwaCoPAu+YS3A0V3kFVOsOGTKWY6AQsfM9gXuTa1csBEkRAW6dMrVBnLPTPrVnZrjYObIiyALpXxPQAAAAAgz7sjRgMLXme5So+RfP6R0WAOGzYkwmjwk5TZMLAuWLR7pmHw5o3PoxyMIPIdQrwLlzkg7nmQS9VoPJJZqZJf32QAAAAAAAAAQA0DAAAAAAAA',
  signatures: [
    {
      signatureBytes:
        'AD3v1Gd/koG1bIcGcXEGoY5vKSBh8kogDtYmbMIc+1dUFHcS+uRLz/EimfXYV5y/z24Y2PbsHU40RRBDV4KU/gvdnFBZGfI80NAYBqcGroo/JjP29TZmx58X705TZ5g5nA=='
    },
    {
      signatureBytes:
        'AEQ6TJLFqxBgKkS02K9BAQ8bgWpnqbbSicZ9AbDfyWteJZqEE7LPHDBltXEx625etRTAqIXRz0oB6WdWCAuGTwpE7P2WNqhgK7qaGFEMIbzdcssd5oPz/qtRP8Qq30f2Yw=='
    }
  ],
  effects: {
    timestamp: '2026-10-07T22:02:23.883Z',
    checkpoint: { sequenceNumber: 331457430 },
    gasEffects: {
      gasSummary: {
        computationCost: 100000,
        storageCost: 988000,
        storageRebate: 978120,
        nonRefundableStorageFee: 9880
      }
    },
    balanceChanges: {
      pageInfo: { hasNextPage: false, endCursor: 'MA==' },
      nodes: [
        {
          amount: '-109880',
          coinType: {
            repr: '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'
          },
          owner: { address: OWNER }
        }
      ]
    }
  }
}

const jsonRpcTransaction: SuiHistoryTx = {
  digest: DIGEST,
  checkpoint: '331457430',
  timestampMs: '1791410543883',
  rawTransaction:
    'AQAAAAAAAADSZWcnMLBUD/01aVMGgqDwLvmEtwNFd5BVTrDhkylmOgELHzPYF7k2tXLARJEQFunTK1QZyz0z61Z2a42DmyIsgC6V8T0AAAAAIM+7I0YDC15nuUqPkXz+kdFgDhs2JMJo8JOU2TCwLli0e6Zh8OaNz6McjCDyHUK8C5c5IO55kEvVaDySWamSX99kAAAAAAAAAEANAwAAAAAAAAJhAD3v1Gd/koG1bIcGcXEGoY5vKSBh8kogDtYmbMIc+1dUFHcS+uRLz/EimfXYV5y/z24Y2PbsHU40RRBDV4KU/gvdnFBZGfI80NAYBqcGroo/JjP29TZmx58X705TZ5g5nGEARDpMksWrEGAqRLTYr0EBDxuBamepttKJxn0BsN/Ja14lmoQTss8cMGW1cTHrbl61FMCohdHPSgHpZ1YIC4ZPCkTs/ZY2qGArupoYUQwhvN1yyx3mg/P+q1E/xCrfR/Zj',
  effects: {
    gasUsed: {
      computationCost: '100000',
      storageCost: '988000',
      storageRebate: '978120',
      nonRefundableStorageFee: '9880'
    }
  },
  balanceChanges: [
    {
      owner: { AddressOwner: OWNER },
      coinType: '0x2::sui::SUI',
      amount: '-109880'
    }
  ]
}

const makeResponse = (rows: unknown[]): unknown => ({
  data: { multiGetTransactions: rows }
})

describe('toSuiHistoryTx', function () {
  it('rebuilds the transaction JSON-RPC returns', function () {
    const [tx] = cleanGraphqlTransactions(makeResponse([graphqlTransaction]), [
      DIGEST
    ])
    assert.deepEqual(
      toSuiHistoryTx(tx, tx.effects.balanceChanges.nodes),
      jsonRpcTransaction
    )
  })

  it('uses the balance changes it is handed', function () {
    const [tx] = cleanGraphqlTransactions(makeResponse([graphqlTransaction]), [
      DIGEST
    ])
    const { nodes } = tx.effects.balanceChanges
    const out = toSuiHistoryTx(tx, [...nodes, ...nodes])
    assert.equal(out.balanceChanges?.length, 2)
  })
})

describe('toRpcBalanceChanges', function () {
  const usdc =
    '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'

  it('leaves token coin types as they are', function () {
    const [change] = toRpcBalanceChanges([
      { amount: '5', coinType: { repr: usdc }, owner: { address: OWNER } }
    ])
    assert.equal(change.coinType, usdc)
  })

  it('leaves out a change with no owner', function () {
    const changes = toRpcBalanceChanges([
      { amount: '5', coinType: { repr: usdc }, owner: null }
    ])
    assert.deepEqual(changes, [])
  })
})

describe('cleanGraphqlTransactions', function () {
  const other = { ...graphqlTransaction, digest: 'other' }

  it('returns transactions in the order asked', function () {
    const txs = cleanGraphqlTransactions(
      makeResponse([graphqlTransaction, other]),
      ['other', DIGEST]
    )
    assert.deepEqual(
      txs.map(tx => tx.digest),
      ['other', DIGEST]
    )
  })

  it('throws when the service does not hold a digest', function () {
    assert.throws(
      () =>
        cleanGraphqlTransactions(makeResponse([graphqlTransaction, null]), [
          DIGEST,
          'other'
        ]),
      /no transaction other/
    )
  })

  it('throws when a transaction is missing what history sync reads', function () {
    for (const effects of [
      null,
      { ...graphqlTransaction.effects, checkpoint: null },
      { ...graphqlTransaction.effects, timestamp: null },
      { ...graphqlTransaction.effects, gasEffects: null }
    ]) {
      assert.throws(
        () =>
          cleanGraphqlTransactions(
            makeResponse([{ ...graphqlTransaction, effects }]),
            [DIGEST]
          ),
        /is incomplete/
      )
    }
  })

  it('throws on a GraphQL error', function () {
    assert.throws(
      () =>
        cleanGraphqlTransactions(
          { data: null, errors: [{ message: 'Request timed out' }] },
          [DIGEST]
        ),
      /Request timed out/
    )
  })
})

describe('cleanGraphqlBalanceChanges', function () {
  it('returns one page of balance changes', function () {
    const { balanceChanges } = graphqlTransaction.effects
    const page = cleanGraphqlBalanceChanges(
      { data: { transaction: { effects: { balanceChanges } } } },
      DIGEST
    )
    assert.equal(page.nodes[0].amount, '-109880')
    assert.equal(page.pageInfo.hasNextPage, false)
  })

  it('throws when the service does not hold the transaction', function () {
    assert.throws(
      () => cleanGraphqlBalanceChanges({ data: { transaction: null } }, DIGEST),
      /no transaction/
    )
  })
})

const FRAMEWORK =
  '0x0000000000000000000000000000000000000000000000000000000000000002'
const USDC_TYPE =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'

const badInput = {
  data: null,
  errors: [
    {
      message: 'Invalid argument: Gas budget: 1000 is lower than min: 100000',
      path: ['simulateTransaction'],
      extensions: { code: 'BAD_USER_INPUT' }
    }
  ]
}

/** Calls `fn` and returns what it threw. */
const catchError = (fn: () => unknown): unknown => {
  try {
    fn()
  } catch (error: unknown) {
    return error
  }
  assert.fail('Expected a throw')
}

describe('cleanGraphqlHistoryPage', function () {
  const page = (nodes: unknown[], hasNextPage = false): unknown => ({
    data: {
      address: {
        transactions: {
          pageInfo: { hasNextPage, endCursor: 'cursor-1' },
          nodes
        }
      }
    }
  })

  it('returns the transactions and page info', function () {
    const out = cleanGraphqlHistoryPage(page([graphqlTransaction], true))
    assert.equal(out.transactions.length, 1)
    assert.equal(out.transactions[0].digest, DIGEST)
    assert.deepEqual(out.pageInfo, {
      hasNextPage: true,
      endCursor: 'cursor-1'
    })
  })

  it('returns an empty page', function () {
    const out = cleanGraphqlHistoryPage(page([]))
    assert.deepEqual(out.transactions, [])
    assert.equal(out.pageInfo.endCursor, 'cursor-1')
  })

  it('throws a cursor error for a rejected cursor', function () {
    const error = catchError(() =>
      cleanGraphqlHistoryPage({
        data: { address: null },
        errors: [
          {
            message: 'Failed to parse "String": Invalid cursor',
            path: ['address', 'transactions']
          }
        ]
      })
    )
    assert.instanceOf(error, SuiCursorError)
  })

  it('throws a plain error for an error with a code', function () {
    const error = catchError(() =>
      cleanGraphqlHistoryPage({
        data: { address: null },
        errors: [
          {
            message: 'Request timed out',
            path: ['address', 'transactions'],
            extensions: { code: 'REQUEST_TIMEOUT' }
          }
        ]
      })
    )
    assert.notInstanceOf(error, SuiCursorError)
    assert.instanceOf(error, SuiGraphqlError)
    assert.equal(error.code, 'REQUEST_TIMEOUT')
  })

  it('throws a plain error for an error elsewhere', function () {
    const error = catchError(() =>
      cleanGraphqlHistoryPage({
        data: null,
        errors: [{ message: 'Unknown field' }]
      })
    )
    assert.notInstanceOf(error, SuiCursorError)
    assert.match(String(error), /Unknown field/)
  })

  it('throws when the address is missing', function () {
    assert.throws(
      () => cleanGraphqlHistoryPage({ data: { address: null } }),
      /no address/
    )
  })

  it('throws for an incomplete transaction', function () {
    assert.throws(
      () =>
        cleanGraphqlHistoryPage(
          page([{ ...graphqlTransaction, effects: null }])
        ),
      new RegExp(`transaction ${DIGEST} is incomplete`)
    )
  })
})

describe('cleanGraphqlBalances', function () {
  it('returns balances with the native coin type shortened', function () {
    const out = cleanGraphqlBalances({
      data: {
        address: {
          balances: {
            pageInfo: { hasNextPage: false, endCursor: 'b' },
            nodes: [
              {
                coinType: { repr: `${FRAMEWORK}::sui::SUI` },
                totalBalance: '1500',
                coinBalance: '1000'
              },
              {
                coinType: { repr: USDC_TYPE },
                totalBalance: '20',
                coinBalance: '20'
              }
            ]
          }
        }
      }
    })
    assert.deepEqual(out.balances, [
      { coinType: '0x2::sui::SUI', totalBalance: '1500', coinBalance: '1000' },
      { coinType: USDC_TYPE, totalBalance: '20', coinBalance: '20' }
    ])
    assert.equal(out.pageInfo.hasNextPage, false)
  })

  it('throws on errors, keeping the code', function () {
    const error = catchError(() => cleanGraphqlBalances(badInput))
    assert.instanceOf(error, SuiGraphqlError)
    assert.equal(error.code, 'BAD_USER_INPUT')
    assert.match(String(error), /lower than min/)
  })

  it('throws on errors without a code', function () {
    const error = catchError(() =>
      cleanGraphqlBalances({ data: null, errors: [{ message: 'Oops' }] })
    )
    assert.instanceOf(error, SuiGraphqlError)
    assert.isUndefined(error.code)
  })

  it('throws on null data', function () {
    assert.throws(() => cleanGraphqlBalances({ data: null }), /no data/)
  })
})

describe('cleanGraphqlCoins', function () {
  it('returns coins in the JSON-RPC getCoins shape', function () {
    const out = cleanGraphqlCoins(
      {
        data: {
          address: {
            objects: {
              pageInfo: { hasNextPage: true, endCursor: 'c' },
              nodes: [
                {
                  address: '0xc01',
                  version: 712345678,
                  digest: 'D1gest',
                  contents: { json: { id: '0xc01', balance: '250' } }
                }
              ]
            }
          }
        }
      },
      '0x2::sui::SUI'
    )
    assert.deepEqual(out, {
      data: [
        {
          balance: '250',
          coinObjectId: '0xc01',
          coinType: '0x2::sui::SUI',
          digest: 'D1gest',
          version: '712345678'
        }
      ],
      hasNextPage: true,
      nextCursor: 'c'
    })
  })

  it('throws on errors', function () {
    assert.throws(() => cleanGraphqlCoins(badInput, USDC_TYPE), /lower than/)
  })
})

describe('cleanGraphqlObjects', function () {
  it('returns one answer per id in order, with owners in snake case', function () {
    const out = cleanGraphqlObjects(
      {
        data: {
          multiGetObjects: [
            {
              address: '0x6',
              version: 9,
              digest: 'a',
              owner: { __typename: 'Shared', initialSharedVersion: 1 }
            },
            null,
            {
              address: '0xb',
              version: 3,
              digest: 'b',
              owner: {
                __typename: 'ConsensusAddressOwner',
                startVersion: 2,
                address: { address: OWNER }
              }
            },
            {
              address: '0xc',
              version: 4,
              digest: 'c',
              owner: { __typename: 'AddressOwner', address: { address: OWNER } }
            },
            {
              address: '0xd',
              version: 5,
              digest: 'd',
              owner: { __typename: 'Immutable' }
            }
          ]
        }
      },
      ['0x6', '0xa', '0xb', '0xc', '0xd']
    )
    assert.deepEqual(out, [
      {
        data: {
          objectId: '0x6',
          version: '9',
          digest: 'a',
          owner: { Shared: { initial_shared_version: '1' } }
        }
      },
      { error: { code: 'notExists', object_id: '0xa' } },
      {
        data: {
          objectId: '0xb',
          version: '3',
          digest: 'b',
          owner: { ConsensusAddressOwner: { owner: OWNER, start_version: '2' } }
        }
      },
      {
        data: {
          objectId: '0xc',
          version: '4',
          digest: 'c',
          owner: { AddressOwner: OWNER }
        }
      },
      {
        data: { objectId: '0xd', version: '5', digest: 'd', owner: 'Immutable' }
      }
    ])
  })

  it('matches ids written in a different length', function () {
    const out = cleanGraphqlObjects(
      {
        data: {
          multiGetObjects: [
            {
              address: `0x${'0'.repeat(63)}6`,
              version: 9,
              digest: 'a',
              owner: { __typename: 'Shared', initialSharedVersion: 1 }
            }
          ]
        }
      },
      ['0x6']
    )
    assert.equal(out[0].data?.version, '9')
  })

  it('throws on an unknown owner', function () {
    assert.throws(
      () =>
        cleanGraphqlObjects(
          {
            data: {
              multiGetObjects: [
                {
                  address: '0x6',
                  version: 9,
                  digest: 'a',
                  owner: { __typename: 'Party' }
                }
              ]
            }
          },
          ['0x6']
        ),
      /Unknown Sui object owner/
    )
  })
})

describe('toNormalizedMoveType', function () {
  it('converts references', function () {
    assert.deepEqual(toNormalizedMoveType({ ref: '&', body: 'u64' }), {
      Reference: 'U64'
    })
    assert.deepEqual(toNormalizedMoveType({ ref: '&mut', body: 'bool' }), {
      MutableReference: 'Bool'
    })
  })

  it('converts a by-value parameter with no ref key', function () {
    assert.equal(toNormalizedMoveType({ body: 'address' }), 'Address')
  })

  it('converts primitives', function () {
    const cases: Array<[string, SuiMoveNormalizedType]> = [
      ['address', 'Address'],
      ['bool', 'Bool'],
      ['u8', 'U8'],
      ['u16', 'U16'],
      ['u32', 'U32'],
      ['u64', 'U64'],
      ['u128', 'U128'],
      ['u256', 'U256']
    ]
    for (const [body, type] of cases) {
      assert.equal(toNormalizedMoveType({ body }), type)
    }
  })

  it('converts vectors', function () {
    assert.deepEqual(toNormalizedMoveType({ body: { vector: 'u8' } }), {
      Vector: 'U8'
    })
  })

  it('converts a bare type parameter', function () {
    assert.deepEqual(toNormalizedMoveType({ body: { typeParameter: 0 } }), {
      TypeParameter: 0
    })
  })

  it('converts structs with type parameters, shortening the framework', function () {
    // The live `0x2::transfer::public_receive` second parameter:
    const signature = {
      body: {
        datatype: {
          package: FRAMEWORK,
          module: 'transfer',
          type: 'Receiving',
          typeParameters: [{ typeParameter: 0 }]
        }
      }
    }
    assert.deepEqual(toNormalizedMoveType(signature), {
      Struct: {
        address: '0x2',
        module: 'transfer',
        name: 'Receiving',
        typeArguments: [{ TypeParameter: 0 }]
      }
    })
  })

  it('keeps other packages as they are', function () {
    const pkg = USDC_TYPE.split('::')[0]
    assert.deepEqual(
      toNormalizedMoveType({
        body: {
          vector: {
            datatype: {
              package: pkg,
              module: 'usdc',
              type: 'USDC',
              typeParameters: []
            }
          }
        }
      }),
      {
        Vector: {
          Struct: {
            address: pkg,
            module: 'usdc',
            name: 'USDC',
            typeArguments: []
          }
        }
      }
    )
  })

  it('round-trips a full-length TxContext so the SDK still strips it', function () {
    const signature = {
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
    assert.deepEqual(
      normalizedTypeToMoveTypeSignature(toNormalizedMoveType(signature)),
      {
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
    )
  })

  it('throws on an unknown type', function () {
    assert.throws(() => toNormalizedMoveType({ body: 'u512' }), /Unknown Move/)
    assert.throws(() => toNormalizedMoveType({ body: {} }), /Unknown Move/)
  })
})

describe('cleanGraphqlMoveFunction', function () {
  it('returns the normalized parameters', function () {
    const out = cleanGraphqlMoveFunction(
      {
        data: {
          package: {
            module: {
              function: {
                parameters: [
                  { signature: { ref: '&mut', body: { typeParameter: 0 } } },
                  { signature: { body: 'u64' } }
                ]
              }
            }
          }
        }
      },
      '0x2::coin::split'
    )
    assert.deepEqual(out.parameters, [
      { MutableReference: { TypeParameter: 0 } },
      'U64'
    ])
  })

  it('throws when the function does not exist', function () {
    assert.throws(
      () =>
        cleanGraphqlMoveFunction(
          { data: { package: { module: null } } },
          '0x2::coin::nope'
        ),
      /no Move function 0x2::coin::nope/
    )
  })
})

describe('cleanGraphqlGasPrice', function () {
  it('returns the reference gas price', function () {
    assert.equal(
      cleanGraphqlGasPrice({ data: { epoch: { referenceGasPrice: '100' } } }),
      '100'
    )
  })
})

describe('cleanGraphqlSimulation', function () {
  const gasSummary = {
    computationCost: 1000000,
    storageCost: 1976000,
    storageRebate: 978120,
    nonRefundableStorageFee: 9880
  }

  it('returns a success in the dry-run shape', function () {
    const out = cleanGraphqlSimulation({
      data: {
        simulateTransaction: {
          effects: {
            status: 'SUCCESS',
            executionError: null,
            gasEffects: { gasSummary }
          }
        }
      }
    })
    assert.deepEqual(out, {
      effects: {
        status: { status: 'success' },
        gasUsed: {
          computationCost: '1000000',
          storageCost: '1976000',
          storageRebate: '978120',
          nonRefundableStorageFee: '9880'
        }
      }
    })
  })

  it('returns a failure with the execution error', function () {
    const out = cleanGraphqlSimulation({
      data: {
        simulateTransaction: {
          effects: {
            status: 'FAILURE',
            executionError: { message: 'InsufficientCoinBalance' },
            gasEffects: { gasSummary }
          }
        }
      }
    })
    assert.deepEqual(out.effects.status, {
      status: 'failure',
      error: 'InsufficientCoinBalance'
    })
  })

  it('throws the error text for a transaction it will not run', function () {
    assert.throws(() => cleanGraphqlSimulation(badInput), /lower than min/)
  })

  it('throws when effects are null without errors', function () {
    assert.throws(
      () =>
        cleanGraphqlSimulation({
          data: { simulateTransaction: { effects: null } }
        }),
      /no effects/
    )
  })
})

describe('cleanGraphqlExecution', function () {
  it('returns the digest and status', function () {
    assert.deepEqual(
      cleanGraphqlExecution({
        data: {
          executeTransaction: {
            effects: { digest: DIGEST, status: 'SUCCESS', executionError: null }
          }
        }
      }),
      { digest: DIGEST, status: { status: 'success' } }
    )
  })

  it('returns a failure without throwing', function () {
    const out = cleanGraphqlExecution({
      data: {
        executeTransaction: {
          effects: {
            digest: DIGEST,
            status: 'FAILURE',
            executionError: { message: 'MoveAbort' }
          }
        }
      }
    })
    assert.deepEqual(out.status, { status: 'failure', error: 'MoveAbort' })
  })

  it('throws a BAD_USER_INPUT error', function () {
    const error = catchError(() =>
      cleanGraphqlExecution({
        data: null,
        errors: [
          {
            message: 'Invalid user signature',
            path: ['executeTransaction'],
            extensions: { code: 'BAD_USER_INPUT' }
          }
        ]
      })
    )
    assert.equal((error as SuiGraphqlError).code, 'BAD_USER_INPUT')
  })

  it('throws when effects are null without errors', function () {
    assert.throws(
      () =>
        cleanGraphqlExecution({
          data: { executeTransaction: { effects: null } }
        }),
      /no effects/
    )
  })
})
