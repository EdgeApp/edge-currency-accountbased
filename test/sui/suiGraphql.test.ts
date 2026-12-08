import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  cleanGraphqlBalanceChanges,
  cleanGraphqlBalances,
  cleanGraphqlCoinsPage,
  cleanGraphqlExecution,
  cleanGraphqlGasPrice,
  cleanGraphqlMoveFunction,
  cleanGraphqlObjects,
  cleanGraphqlSimulation,
  cleanGraphqlTransactionPage,
  cleanGraphqlTransactions,
  SuiCursorRejectedError,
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

const pageReply = (nodes: unknown[]): unknown => ({
  data: {
    address: {
      transactions: {
        pageInfo: { hasNextPage: true, endCursor: 'Y3Vyc29y' },
        nodes
      }
    }
  }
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

const LONG_SUI =
  '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'
const USDC =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'

describe('cleanGraphqlBalances', function () {
  const balance = (
    repr: string,
    amounts: {
      totalBalance?: string | null
      coinBalance?: string | null
      addressBalance?: string | null
    }
  ): unknown => ({ coinType: { repr }, ...amounts })
  const reply = (nodes: unknown[]): unknown => ({
    data: {
      address: {
        balances: { pageInfo: { hasNextPage: false, endCursor: 'MQ==' }, nodes }
      }
    }
  })

  it('writes the native coin type the JSON-RPC way', function () {
    const page = cleanGraphqlBalances(
      reply([
        balance(LONG_SUI, {
          totalBalance: '1500',
          coinBalance: '500',
          addressBalance: '1000'
        }),
        balance(USDC, {
          totalBalance: '7',
          coinBalance: '7',
          addressBalance: '0'
        })
      ])
    )
    assert.deepEqual(page.nodes, [
      { coinType: '0x2::sui::SUI', totalBalance: '1500', coinBalance: '500' },
      { coinType: USDC, totalBalance: '7', coinBalance: '7' }
    ])
    assert.equal(page.endCursor, 'MQ==')
  })

  it('rebuilds amounts the service leaves null', function () {
    const page = cleanGraphqlBalances(
      reply([
        balance(LONG_SUI, {
          totalBalance: null,
          coinBalance: '500',
          addressBalance: '1000'
        }),
        balance(USDC, { totalBalance: '7', coinBalance: null })
      ])
    )
    assert.deepEqual(
      page.nodes.map(node => [node.totalBalance, node.coinBalance]),
      [
        ['1500', '500'],
        ['7', '7']
      ]
    )
  })

  it('returns no balances for an empty account', function () {
    assert.deepEqual(cleanGraphqlBalances(reply([])).nodes, [])
  })

  it('throws on an errors-only reply', function () {
    assert.throws(
      () =>
        cleanGraphqlBalances({
          data: null,
          errors: [{ message: 'Request timed out' }]
        }),
      /Request timed out/
    )
  })
})

describe('cleanGraphqlTransactionPage', function () {
  it('returns each transaction with its sender', function () {
    const page = cleanGraphqlTransactionPage(
      pageReply([
        { ...graphqlTransaction, sender: { address: OWNER } },
        { ...graphqlTransaction, digest: 'system', sender: null }
      ]),
      undefined
    )
    assert.deepEqual(
      page.nodes.map(tx => [tx.digest, tx.sender]),
      [
        [DIGEST, OWNER],
        ['system', null]
      ]
    )
    assert.equal(page.hasNextPage, true)
    assert.equal(page.endCursor, 'Y3Vyc29y')
  })

  it('names the transaction it cannot read', function () {
    assert.throws(
      () =>
        cleanGraphqlTransactionPage(
          pageReply([{ ...graphqlTransaction, effects: null, sender: null }]),
          undefined
        ),
      new RegExp(`transaction ${DIGEST} is incomplete`)
    )
  })

  // As the service answered a bad cursor on 2026-12-07:
  const rejection = (message: string): unknown => ({
    data: { address: null },
    errors: [{ message, path: ['address', 'transactions'] }]
  })

  it('reports a rejected cursor', function () {
    for (const message of [
      'Failed to parse "String": Invalid Base64',
      'Invalid cursor: unexpected end of input'
    ]) {
      assert.throws(
        () => cleanGraphqlTransactionPage(rejection(message), 'AAAA'),
        SuiCursorRejectedError
      )
    }
  })

  it('treats other errors as ordinary failures', function () {
    const timeout = {
      data: { address: null },
      errors: [
        { message: 'Request timed out', path: ['address', 'transactions'] }
      ]
    }
    assert.throws(
      () => cleanGraphqlTransactionPage(timeout, 'AAAA'),
      /Request timed out/
    )
    try {
      cleanGraphqlTransactionPage(timeout, 'AAAA')
    } catch (error: unknown) {
      assert.notInstanceOf(error, SuiCursorRejectedError)
    }
  })

  it('does not blame a cursor the request did not carry', function () {
    try {
      cleanGraphqlTransactionPage(rejection('Invalid cursor'), undefined)
      assert.fail('expected a throw')
    } catch (error: unknown) {
      assert.notInstanceOf(error, SuiCursorRejectedError)
    }
  })
})

describe('cleanGraphqlCoinsPage', function () {
  it('reads coin objects', function () {
    const page = cleanGraphqlCoinsPage({
      data: {
        address: {
          objects: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                address: '0xc01',
                version: 1058679237,
                digest: 'coinDigest',
                contents: { json: { id: '0xc01', balance: '1552966' } },
                previousTransaction: { digest: DIGEST }
              }
            ]
          }
        }
      }
    })
    assert.deepEqual(page, {
      hasNextPage: false,
      endCursor: null,
      nodes: [
        {
          coinObjectId: '0xc01',
          version: '1058679237',
          digest: 'coinDigest',
          balance: '1552966',
          previousTransaction: DIGEST
        }
      ]
    })
  })
})

describe('cleanGraphqlObjects', function () {
  const shortId = '0x2'
  const longId =
    '0x0000000000000000000000000000000000000000000000000000000000000002'

  it('returns one entry per id, in the order asked', function () {
    const objects = cleanGraphqlObjects(
      {
        data: {
          multiGetObjects: [
            {
              address: OWNER,
              version: 9,
              digest: 'd1',
              owner: { __typename: 'Shared', initialSharedVersion: 1 }
            },
            null,
            {
              address: longId,
              version: 62,
              digest: 'd2',
              owner: { __typename: 'Immutable' }
            }
          ]
        }
      },
      [shortId, '0xdead', OWNER]
    )
    assert.deepEqual(objects, [
      {
        address: longId,
        version: '62',
        digest: 'd2',
        owner: { kind: 'Immutable' }
      },
      null,
      {
        address: OWNER,
        version: '9',
        digest: 'd1',
        owner: { kind: 'Shared', initialSharedVersion: '1' }
      }
    ])
  })

  it('reads every owner kind', function () {
    const owners = [
      { __typename: 'AddressOwner', address: { address: OWNER } },
      { __typename: 'ObjectOwner', address: { address: OWNER } },
      {
        __typename: 'ConsensusAddressOwner',
        startVersion: '5',
        address: { address: OWNER }
      }
    ]
    const ids = owners.map((_, i) => `0x${i + 1}`)
    const objects = cleanGraphqlObjects(
      {
        data: {
          multiGetObjects: owners.map((owner, i) => ({
            address: ids[i],
            version: '1',
            digest: 'd',
            owner
          }))
        }
      },
      ids
    )
    assert.deepEqual(
      objects.map(object => object?.owner),
      [
        { kind: 'AddressOwner', address: OWNER },
        { kind: 'ObjectOwner', address: OWNER },
        { kind: 'ConsensusAddressOwner', startVersion: '5', address: OWNER }
      ]
    )
  })

  it('throws on an owner kind it does not know', function () {
    assert.throws(
      () =>
        cleanGraphqlObjects(
          {
            data: {
              multiGetObjects: [
                {
                  address: '0x1',
                  version: '1',
                  digest: 'd',
                  owner: { __typename: 'Party' }
                }
              ]
            }
          },
          ['0x1']
        ),
      /Unknown Sui object owner: Party/
    )
  })
})

describe('cleanGraphqlMoveFunction', function () {
  const target = '0x2::pay::split'

  // `0x2::pay::split`, as the service returned it on 2026-12-07.
  const paySplit = {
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
  const reply = (fn: unknown): unknown => ({
    data: { object: { asMovePackage: { module: { function: fn } } } }
  })

  it('reads parameter signatures', function () {
    const fn = cleanGraphqlMoveFunction(reply(paySplit), target)
    assert.equal(fn.isEntry, true)
    assert.deepEqual(fn.parameters[0], {
      ref: '&mut',
      body: {
        datatype: {
          package: '0x2',
          module: 'coin',
          type: 'Coin',
          typeParameters: [{ typeParameter: 0 }]
        }
      }
    })
    assert.deepEqual(fn.parameters[1], { body: 'u64' })
  })

  it('reads nested vectors', function () {
    const fn = cleanGraphqlMoveFunction(
      reply({
        ...paySplit,
        parameters: [{ signature: { body: { vector: { vector: 'u8' } } } }]
      }),
      target
    )
    assert.deepEqual(fn.parameters, [{ body: { vector: { vector: 'u8' } } }])
  })

  it('throws when the function does not exist', function () {
    for (const raw of [
      reply(null),
      { data: { object: { asMovePackage: { module: null } } } },
      { data: { object: { asMovePackage: null } } },
      { data: { object: null } }
    ]) {
      assert.throws(
        () => cleanGraphqlMoveFunction(raw, target),
        /has no Move function 0x2::pay::split/
      )
    }
  })
})

describe('cleanGraphqlGasPrice', function () {
  it('reads the reference gas price', function () {
    assert.equal(
      cleanGraphqlGasPrice({ data: { epoch: { referenceGasPrice: '750' } } }),
      '750'
    )
  })
})

describe('cleanGraphqlSimulation', function () {
  const gasSummary = {
    computationCost: 1000000,
    storageCost: 1976000,
    storageRebate: 0,
    nonRefundableStorageFee: 0
  }

  it('reads a successful simulation', function () {
    const simulation = cleanGraphqlSimulation({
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
    assert.deepEqual(simulation, {
      status: 'SUCCESS',
      error: undefined,
      gasSummary: {
        computationCost: '1000000',
        storageCost: '1976000',
        storageRebate: '0',
        nonRefundableStorageFee: '0'
      }
    })
  })

  it('reads a failed simulation', function () {
    const simulation = cleanGraphqlSimulation({
      data: {
        simulateTransaction: {
          effects: {
            status: 'FAILURE',
            executionError: {
              message:
                'Error in 1st command, Insufficient coin balance for operation.'
            },
            gasEffects: { gasSummary }
          }
        }
      }
    })
    assert.equal(simulation.status, 'FAILURE')
    assert.match(simulation.error ?? '', /Insufficient coin balance/)
  })

  it('throws on transaction bytes the service rejects', function () {
    assert.throws(
      () =>
        cleanGraphqlSimulation({
          data: null,
          errors: [
            {
              message: 'Invalid argument: invalid transaction: bad bytes',
              path: ['simulateTransaction'],
              extensions: { code: 'BAD_USER_INPUT' }
            }
          ]
        }),
      /invalid transaction/
    )
  })
})

describe('cleanGraphqlExecution', function () {
  const effects = {
    digest: DIGEST,
    status: 'SUCCESS',
    executionError: null
  }

  it('reads executed effects', function () {
    assert.deepEqual(
      cleanGraphqlExecution({ data: { executeTransaction: { effects } } }),
      { digest: DIGEST, status: 'SUCCESS', error: undefined, errors: [] }
    )
  })

  it('trusts effects over errors in the same reply', function () {
    const execution = cleanGraphqlExecution({
      data: { executeTransaction: { effects } },
      errors: [{ message: 'Request timed out' }]
    })
    assert.equal(execution.digest, DIGEST)
    assert.deepEqual(execution.errors, ['Request timed out'])
  })

  it('throws on errors without effects', function () {
    assert.throws(
      () =>
        cleanGraphqlExecution({
          data: null,
          errors: [
            {
              message:
                'Invalid BCS-encoded TransactionData: unexpected end of input',
              path: ['executeTransaction']
            }
          ]
        }),
      /Invalid BCS-encoded TransactionData/
    )
  })

  it('throws on a reply with neither', function () {
    assert.throws(() => cleanGraphqlExecution({ data: null }), /has no effects/)
  })
})
