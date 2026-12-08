import type { SuiMoveNormalizedType } from '@mysten/sui/client'
import { normalizedTypeToMoveTypeSignature } from '@mysten/sui/transactions'
import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  cleanAddressTransactions,
  cleanBalances,
  cleanCoins,
  cleanExecute,
  cleanGraphqlBalanceChanges,
  cleanObjects,
  cleanSimulate,
  SuiMoveSignature,
  toNormalizedMoveType,
  toRpcBalanceChanges,
  toRpcOwner,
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
  sender: { address: OWNER },
  gasInput: { gasSponsor: { address: OWNER } },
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
  gasOwner: OWNER,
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
  data: {
    transactions: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: rows
    }
  }
})

describe('toSuiHistoryTx', function () {
  it('rebuilds the transaction JSON-RPC returns', function () {
    const [tx] = cleanAddressTransactions(
      makeResponse([graphqlTransaction])
    ).transactions
    assert.deepEqual(
      toSuiHistoryTx(tx, tx.effects.balanceChanges.nodes),
      jsonRpcTransaction
    )
  })

  it('keeps a null sender', function () {
    const [tx] = cleanAddressTransactions(
      makeResponse([{ ...graphqlTransaction, sender: null }])
    ).transactions
    const out = toSuiHistoryTx(tx, tx.effects.balanceChanges.nodes)
    assert.isNull(out.sender)
  })

  it('uses the balance changes it is handed', function () {
    const [tx] = cleanAddressTransactions(
      makeResponse([graphqlTransaction])
    ).transactions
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

const SUI_REPR =
  '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'
const USDC =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'
const PAGE_INFO = { hasNextPage: true, endCursor: 'next' }
const GRAPHQL_ERROR = { data: null, errors: [{ message: 'Request timed out' }] }

describe('cleanBalances', function () {
  it('reads SUI as 0x2::sui::SUI and leaves tokens as they are', function () {
    const page = cleanBalances({
      data: {
        address: {
          balances: {
            pageInfo: PAGE_INFO,
            nodes: [
              { coinType: { repr: SUI_REPR }, totalBalance: '1000' },
              { coinType: { repr: USDC }, totalBalance: 25 }
            ]
          }
        }
      }
    })
    assert.deepEqual(page, {
      balances: [
        { coinType: '0x2::sui::SUI', totalBalance: '1000' },
        { coinType: USDC, totalBalance: '25' }
      ],
      hasNextPage: true,
      endCursor: 'next'
    })
  })

  it('throws on a GraphQL error', function () {
    assert.throws(() => cleanBalances(GRAPHQL_ERROR), /Request timed out/)
  })

  it('throws on a null address', function () {
    assert.throws(
      () => cleanBalances({ data: { address: null } }),
      /no address/
    )
  })

  it('throws on a response with no data', function () {
    assert.throws(() => cleanBalances({}), /no data/)
  })
})

describe('cleanCoins', function () {
  const coin = {
    address: '0xc0',
    version: 1127443355,
    digest: 'BfJd',
    contents: { json: { id: '0xc0', balance: '2305151871' } }
  }

  it('reads the balance from contents.json and the version as a string', function () {
    const page = cleanCoins({
      data: {
        address: {
          objects: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [coin]
          }
        }
      }
    })
    assert.deepEqual(page, {
      coins: [
        {
          coinObjectId: '0xc0',
          version: '1127443355',
          digest: 'BfJd',
          balance: '2305151871'
        }
      ],
      hasNextPage: false,
      endCursor: null
    })
  })

  it('throws on a coin without contents.json.balance', function () {
    for (const contents of [null, { json: null }, { json: { id: '0xc0' } }]) {
      assert.throws(() =>
        cleanCoins({
          data: {
            address: {
              objects: { pageInfo: PAGE_INFO, nodes: [{ ...coin, contents }] }
            }
          }
        })
      )
    }
  })

  it('throws on a null address', function () {
    assert.throws(() => cleanCoins({ data: { address: null } }), /no address/)
  })
})

describe('cleanObjects', function () {
  const row = (address: string, owner: unknown): unknown => ({
    address,
    version: 7,
    digest: `digest${address}`,
    owner
  })

  it('reads each owner kind and maps a null row to a missing object', function () {
    const objects = cleanObjects(
      {
        data: {
          multiGetObjects: [
            row('0x6', { __typename: 'Shared', initialSharedVersion: 1 }),
            row('0xa', {
              __typename: 'ConsensusAddressOwner',
              startVersion: 9,
              address: { address: OWNER }
            }),
            row('0xb', {
              __typename: 'AddressOwner',
              address: { address: OWNER }
            }),
            row('0xc', { __typename: 'Immutable' }),
            null
          ]
        }
      },
      ['0x6', '0xa', '0xb', '0xc', '0xd']
    )
    assert.deepEqual(
      objects.map(object => object?.owner ?? null),
      [
        { kind: 'Shared', initialSharedVersion: '1' },
        { kind: 'ConsensusAddressOwner', startVersion: '9', address: OWNER },
        { kind: 'AddressOwner' },
        { kind: 'Immutable' },
        null
      ]
    )
    assert.equal(objects[0]?.version, '7')
    assert.equal(
      objects[0]?.objectId,
      '0x0000000000000000000000000000000000000000000000000000000000000006'
    )
  })

  it('throws on a shared owner without its version', function () {
    for (const owner of [
      { __typename: 'Shared' },
      { __typename: 'ConsensusAddressOwner', startVersion: 9 }
    ]) {
      assert.throws(() =>
        cleanObjects({ data: { multiGetObjects: [row('0x6', owner)] } }, [
          '0x6'
        ])
      )
    }
  })
})

describe('toRpcOwner', function () {
  it('gives the shapes the SDK resolver reads', function () {
    assert.deepEqual(
      toRpcOwner({ kind: 'Shared', initialSharedVersion: '1' }),
      {
        Shared: { initial_shared_version: '1' }
      }
    )
    assert.deepEqual(
      toRpcOwner({
        kind: 'ConsensusAddressOwner',
        startVersion: '9',
        address: OWNER
      }),
      { ConsensusAddressOwner: { owner: OWNER, start_version: '9' } }
    )
    for (const kind of ['AddressOwner', 'Immutable', 'ObjectOwner']) {
      assert.equal(toRpcOwner({ kind }), 'Immutable')
    }
  })
})

describe('toNormalizedMoveType', function () {
  const coinOf = (typeParameter: unknown): unknown => ({
    datatype: {
      package:
        '0x0000000000000000000000000000000000000000000000000000000000000002',
      module: 'coin',
      type: 'Coin',
      typeParameters: [typeParameter]
    }
  })
  const txContext = {
    datatype: {
      package:
        '0x0000000000000000000000000000000000000000000000000000000000000002',
      module: 'tx_context',
      type: 'TxContext',
      typeParameters: []
    }
  }

  it('converts every primitive', function () {
    const pairs: Array<[string, SuiMoveNormalizedType]> = [
      ['address', 'Address'],
      ['bool', 'Bool'],
      ['signer', 'Signer'],
      ['u8', 'U8'],
      ['u16', 'U16'],
      ['u32', 'U32'],
      ['u64', 'U64'],
      ['u128', 'U128'],
      ['u256', 'U256']
    ]
    for (const [body, out] of pairs) {
      assert.equal(toNormalizedMoveType({ body }), out)
    }
    assert.throws(() => toNormalizedMoveType({ body: 'u7' }), /Unknown/)
  })

  it('converts vectors, datatypes, type parameters and references', function () {
    assert.deepEqual(toNormalizedMoveType({ body: { vector: 'u8' } }), {
      Vector: 'U8'
    })
    assert.deepEqual(
      toNormalizedMoveType({
        ref: '&mut',
        body: coinOf({ typeParameter: 0 }) as SuiMoveSignature['body']
      }),
      {
        MutableReference: {
          Struct: {
            // Without leading zeros, as JSON-RPC wrote it:
            address: '0x2',
            module: 'coin',
            name: 'Coin',
            typeArguments: [{ TypeParameter: 0 }]
          }
        }
      }
    )
    assert.deepEqual(toNormalizedMoveType({ ref: '&', body: 'u64' }), {
      Reference: 'U64'
    })
  })

  it('round-trips through the SDK to the GraphQL signature, less leading zeros', function () {
    const signatures = [
      { body: 'u64' },
      { body: 'address' },
      { body: { vector: 'u8' } },
      { body: { typeParameter: 1 } },
      { ref: '&mut', body: coinOf({ typeParameter: 0 }) },
      { ref: '&', body: coinOf('u64') },
      { ref: '&mut', body: txContext }
    ] as SuiMoveSignature[]
    for (const signature of signatures) {
      const body = JSON.parse(
        JSON.stringify(signature.body).replace(/"0x0+2"/g, '"0x2"')
      )
      assert.deepEqual(
        normalizedTypeToMoveTypeSignature(toNormalizedMoveType(signature)),
        { ref: signature.ref ?? null, body }
      )
    }
  })
})

describe('cleanSimulate', function () {
  const gasSummary = {
    computationCost: 100000,
    storageCost: '1976000',
    storageRebate: '978120',
    nonRefundableStorageFee: 9880
  }
  const simulation = (effects: unknown): unknown => ({
    data: { simulateTransaction: { effects } }
  })

  it('returns SUCCESS with the gas used', function () {
    assert.deepEqual(
      cleanSimulate(
        simulation({
          status: 'SUCCESS',
          executionError: null,
          gasEffects: { gasSummary }
        })
      ),
      {
        status: 'SUCCESS',
        error: null,
        gasUsed: {
          computationCost: '100000',
          storageCost: '1976000',
          storageRebate: '978120',
          nonRefundableStorageFee: '9880'
        }
      }
    )
  })

  it('returns FAILURE with its message, and zero gas when none is given', function () {
    const out = cleanSimulate(
      simulation({
        status: 'FAILURE',
        executionError: { message: 'Insufficient coin balance for operation' },
        gasEffects: null
      })
    )
    assert.equal(out.status, 'FAILURE')
    assert.equal(out.error, 'Insufficient coin balance for operation')
    assert.deepEqual(out.gasUsed, {
      computationCost: '0',
      storageCost: '0',
      storageRebate: '0',
      nonRefundableStorageFee: '0'
    })
  })

  it('throws on a SUCCESS with no gas', function () {
    assert.throws(
      () => cleanSimulate(simulation({ status: 'SUCCESS', gasEffects: null })),
      /no gas/
    )
  })

  it('throws on a top-level error', function () {
    assert.throws(
      () =>
        cleanSimulate({
          data: null,
          errors: [{ message: 'Gas budget: 5 is lower than min: 1000000' }]
        }),
      /Gas budget: 5 is lower than min/
    )
  })
})

describe('cleanExecute', function () {
  it('returns the digest and status', function () {
    assert.deepEqual(
      cleanExecute({
        data: {
          executeTransaction: {
            effects: { digest: DIGEST, status: 'SUCCESS', executionError: null }
          }
        }
      }),
      { digest: DIGEST, status: 'SUCCESS', error: null }
    )
  })

  it('throws on a GraphQL error', function () {
    assert.throws(() => cleanExecute(GRAPHQL_ERROR), /Request timed out/)
  })
})

describe('cleanAddressTransactions', function () {
  const page = (nodes: unknown[]): unknown => ({
    data: { transactions: { pageInfo: PAGE_INFO, nodes } }
  })
  const system = {
    ...graphqlTransaction,
    digest: 'system',
    sender: null,
    gasInput: { gasSponsor: null }
  }
  const sent = { ...graphqlTransaction, sender: { address: OWNER } }
  const SPONSOR = `0x${'5'.repeat(64)}`
  const sponsored = {
    ...sent,
    digest: 'sponsored',
    gasInput: { gasSponsor: { address: SPONSOR } }
  }

  it('reads the sender and gas owner, keeps nulls, and keeps page order', function () {
    const out = cleanAddressTransactions(page([sent, system, sponsored]))
    assert.deepEqual(
      out.transactions.map(tx => [tx.digest, tx.sender, tx.gasOwner]),
      [
        [DIGEST, OWNER, OWNER],
        ['system', null, null],
        ['sponsored', OWNER, SPONSOR]
      ]
    )
    assert.equal(
      out.transactions[0].effects.checkpoint.sequenceNumber,
      '331457430'
    )
    assert.equal(out.hasNextPage, true)
    assert.equal(out.endCursor, 'next')
  })

  it('throws when a row lacks a field history reads', function () {
    const { sender, ...noSender } = sent
    const { gasInput, ...noGasInput } = sent
    for (const row of [
      noSender,
      noGasInput,
      { ...sent, transactionBcs: null },
      { ...sent, effects: { ...sent.effects, checkpoint: null } },
      { ...sent, effects: { ...sent.effects, gasEffects: null } },
      { ...sent, effects: { ...sent.effects, balanceChanges: null } }
    ]) {
      assert.throws(
        () => cleanAddressTransactions(page([system, row])),
        new RegExp(`${DIGEST} is incomplete`)
      )
    }
    assert.throws(
      () => cleanAddressTransactions(page([{ sender: null }])),
      /#0 is incomplete/
    )
  })

  it('throws on a GraphQL error', function () {
    assert.throws(
      () => cleanAddressTransactions(GRAPHQL_ERROR),
      /Request timed out/
    )
  })
})
