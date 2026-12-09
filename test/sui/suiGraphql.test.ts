import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  cleanGraphqlBalanceChanges,
  cleanGraphqlBalances,
  cleanGraphqlCoins,
  cleanGraphqlExecution,
  cleanGraphqlSimulation,
  cleanGraphqlTransactionPage,
  isInsufficientCoinBalance,
  isLowGasBalanceError,
  SuiCursorError,
  SuiGraphqlError,
  toRpcBalanceChanges,
  toSuiHistoryTx
} from '../../src/sui/suiGraphql'
import type { SuiHistoryTx } from '../../src/sui/suiTypes'

// One mainnet transaction with two signatures, as each service returned it on
// 2026-10-07. The sender and sponsor are stand-ins.
const DIGEST = '2WbsXjQJuKV2xc3du8GXwhCzch9gppCe89rb65c3nqZm'
const OWNER =
  '0x7ba661f0e68dcfa31c8c20f21d42bc0b973920ee79904bd5683c9259a9925fdf'
const SPONSOR = '0x' + '5'.repeat(64)

const graphqlTransaction = {
  digest: DIGEST,
  sender: { address: OWNER },
  gasInput: { gasSponsor: { address: SPONSOR } },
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
  sender: OWNER,
  gasOwner: SPONSOR,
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

const makePage = (
  nodes: unknown[],
  pageInfo = { hasNextPage: false, endCursor: 'c1' }
): unknown => ({
  data: { address: { transactions: { pageInfo, nodes } } }
})

const cleanOne = (
  node: unknown
): ReturnType<typeof cleanGraphqlTransactionPage>['nodes'][number] =>
  cleanGraphqlTransactionPage(makePage([node])).nodes[0]

describe('toSuiHistoryTx', function () {
  it('rebuilds the transaction JSON-RPC returns', function () {
    const tx = cleanOne(graphqlTransaction)
    assert.deepEqual(
      toSuiHistoryTx(tx, tx.effects.balanceChanges.nodes),
      jsonRpcTransaction
    )
  })

  it('uses the balance changes it is handed', function () {
    const tx = cleanOne(graphqlTransaction)
    const { nodes } = tx.effects.balanceChanges
    const out = toSuiHistoryTx(tx, [...nodes, ...nodes])
    assert.equal(out.balanceChanges?.length, 2)
  })

  it('charges the gas to the sender when nobody sponsors it', function () {
    const tx = cleanOne({ ...graphqlTransaction, gasInput: null })
    const out = toSuiHistoryTx(tx, tx.effects.balanceChanges.nodes)
    assert.equal(out.gasOwner, OWNER)
  })

  it('reads a genesis transaction with no sender, sponsor or bytes', function () {
    const tx = cleanOne({
      ...graphqlTransaction,
      sender: null,
      gasInput: { gasSponsor: null },
      transactionBcs: null,
      signatures: null
    })
    const out = toSuiHistoryTx(tx, tx.effects.balanceChanges.nodes)
    assert.equal(out.sender, null)
    assert.equal(out.gasOwner, null)
    assert.equal(out.rawTransaction, '')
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

describe('cleanGraphqlTransactionPage', function () {
  it('returns the page and its cursor', function () {
    const page = cleanGraphqlTransactionPage(
      makePage([graphqlTransaction], { hasNextPage: true, endCursor: 'c2' })
    )
    assert.deepEqual(page.pageInfo, { hasNextPage: true, endCursor: 'c2' })
    assert.deepEqual(
      page.nodes.map(tx => tx.digest),
      [DIGEST]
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
          cleanGraphqlTransactionPage(
            makePage([{ ...graphqlTransaction, effects }])
          ),
        /is incomplete/
      )
    }
  })

  it('reports a cursor the service cannot read', function () {
    assert.throws(
      () =>
        cleanGraphqlTransactionPage({
          data: { address: null },
          errors: [
            {
              message:
                'Failed to parse "String": Invalid encoding: Invalid cursor',
              path: ['address', 'transactions']
            }
          ]
        }),
      SuiCursorError
    )
  })

  it('reports a cursor another provider words differently', function () {
    assert.throws(
      () =>
        cleanGraphqlTransactionPage({
          data: { address: null },
          errors: [
            { message: 'Invalid cursor', path: ['address', 'transactions'] }
          ]
        }),
      SuiCursorError
    )
  })

  it('does not blame the cursor for another error on the same path', function () {
    let caught: unknown
    try {
      cleanGraphqlTransactionPage({
        data: { address: null },
        errors: [
          { message: 'Request timed out', path: ['address', 'transactions'] }
        ]
      })
    } catch (error: unknown) {
      caught = error
    }
    assert.instanceOf(caught, SuiGraphqlError)
    assert.notInstanceOf(caught, SuiCursorError)
  })

  it('does not blame the cursor for an error that only mentions it', function () {
    let caught: unknown
    try {
      cleanGraphqlTransactionPage({
        data: { address: null },
        errors: [
          {
            message: 'Cursor lookup timed out',
            path: ['address', 'transactions']
          }
        ]
      })
    } catch (error: unknown) {
      caught = error
    }
    assert.instanceOf(caught, SuiGraphqlError)
    assert.notInstanceOf(caught, SuiCursorError)
  })

  it('does not blame the cursor for an error deeper in the page', function () {
    let caught: unknown
    try {
      cleanGraphqlTransactionPage({
        data: { address: null },
        errors: [
          {
            message: 'Request timed out',
            path: ['address', 'transactions', 'nodes', 3, 'effects']
          }
        ]
      })
    } catch (error: unknown) {
      caught = error
    }
    assert.instanceOf(caught, SuiGraphqlError)
    assert.notInstanceOf(caught, SuiCursorError)
  })

  it('does not blame the cursor while the address still came back', function () {
    assert.throws(
      () =>
        cleanGraphqlTransactionPage({
          data: {
            address: {
              transactions: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: []
              }
            }
          },
          errors: [{ message: 'odd', path: ['address', 'transactions'] }]
        }),
      /odd/
    )
  })

  it('throws when the address is missing without an error', function () {
    assert.throws(
      () => cleanGraphqlTransactionPage({ data: { address: null } }),
      /no address/
    )
  })
})

describe('cleanGraphqlBalances', function () {
  it('spells native SUI the JSON-RPC way', function () {
    const { balances } = cleanGraphqlBalances({
      data: {
        address: {
          balances: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                coinType: {
                  repr: '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'
                },
                totalBalance: '123'
              }
            ]
          }
        }
      }
    })
    assert.deepEqual(balances, [
      { coinType: '0x2::sui::SUI', totalBalance: '123' }
    ])
  })

  it('throws when the address is missing without an error', function () {
    assert.throws(
      () => cleanGraphqlBalances({ data: { address: null } }),
      /no address for balances/
    )
  })
})

describe('cleanGraphqlCoins', function () {
  it('throws when the address is missing without an error', function () {
    assert.throws(
      () => cleanGraphqlCoins({ data: { address: null } }),
      /no address for coins/
    )
  })

  it('reads coin references and balances', function () {
    const { coins } = cleanGraphqlCoins({
      data: {
        address: {
          objects: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                address: '0xc0',
                version: 7,
                digest: 'D1',
                contents: { json: { id: '0xc0', balance: '50' } }
              }
            ]
          }
        }
      }
    })
    assert.deepEqual(coins, [
      { coinObjectId: '0xc0', version: '7', digest: 'D1', balance: '50' }
    ])
  })
})

describe('cleanGraphqlSimulation', function () {
  const gasSummary = {
    computationCost: 1000,
    storageCost: 2000,
    storageRebate: 500,
    nonRefundableStorageFee: 5
  }

  it('returns the abort reason and gas of a failing transaction', function () {
    const simulation = cleanGraphqlSimulation({
      data: {
        simulateTransaction: {
          effects: {
            status: 'FAILURE',
            executionError: { message: 'Insufficient coin balance' },
            gasEffects: { gasSummary }
          }
        }
      }
    })
    assert.equal(simulation.executionError, 'Insufficient coin balance')
    assert.equal(simulation.gasSummary.computationCost, '1000')
    assert.isTrue(isInsufficientCoinBalance(simulation.executionError ?? ''))
  })

  it('reports a gas coin too small for the budget as a low gas balance', function () {
    let caught: unknown
    try {
      cleanGraphqlSimulation({
        data: null,
        errors: [
          {
            message:
              'Balance of gas object 10 is lower than the needed amount: 2000000'
          }
        ]
      })
    } catch (error: unknown) {
      caught = error
    }
    assert.isTrue(isLowGasBalanceError(caught))
    assert.isFalse(isLowGasBalanceError(new Error('Balance of gas object')))
  })
})

describe('cleanGraphqlExecution', function () {
  it('returns the digest and status', function () {
    assert.deepEqual(
      cleanGraphqlExecution({
        data: {
          executeTransaction: { effects: { digest: 'D', status: 'FAILURE' } }
        }
      }),
      { digest: 'D', status: 'FAILURE' }
    )
  })

  it('surfaces the service message for a rejected transaction', function () {
    assert.throws(
      () =>
        cleanGraphqlExecution({
          data: null,
          errors: [{ message: 'Invalid user signature' }]
        }),
      /Invalid user signature/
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
