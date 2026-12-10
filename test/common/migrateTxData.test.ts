import { expect } from 'chai'
import { EdgeTokenMap, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import {
  indexTransactions,
  migrateCurrencyCodeToTokenId,
  migrateTransactionStore
} from '../../src/common/migrateTxData'

const NEW_POL = '455e53cbb86018ac2b8092fdcd39d8444affc3f6'
const OLD_MATIC = '7d1afa7b718fb893db30a3abc0cfc608aacfebb0'

const tokenMap: EdgeTokenMap = {
  [OLD_MATIC]: {
    currencyCode: 'MATIC',
    displayName: 'Polygon (old)',
    denominations: [{ name: 'MATIC', multiplier: '1000000000000000000' }],
    networkLocation: { contractAddress: `0x${OLD_MATIC}` }
  },
  [NEW_POL]: {
    currencyCode: 'MATIC',
    displayName: 'Polygon',
    denominations: [{ name: 'MATIC', multiplier: '1000000000000000000' }],
    networkLocation: { contractAddress: `0x${NEW_POL}` }
  }
}

describe('migrateCurrencyCodeToTokenId', () => {
  it('leaves already migrated data alone', () => {
    const data = { '': [1], [NEW_POL]: [2] }
    expect(migrateCurrencyCodeToTokenId(data, 'ETH', tokenMap)).to.equal(data)
  })

  it('maps the native code to "" and token codes to tokenIds', () => {
    const data = { ETH: [1], MATIC: [2], NOPE: [3] }
    expect(migrateCurrencyCodeToTokenId(data, 'ETH', tokenMap)).to.deep.equal({
      '': [1],
      [OLD_MATIC]: [2]
    })
  })

  it('keeps native data saved under a renamed code', () => {
    const data = { POL: [1] }
    expect(
      migrateCurrencyCodeToTokenId(data, 'MATIC', {}, { POL: '' })
    ).to.deep.equal({ '': [1] })
  })

  it('keeps token data saved under a renamed code', () => {
    const data = { ETH: [1], POL: [2], MATIC: [3] }
    expect(
      migrateCurrencyCodeToTokenId(data, 'ETH', tokenMap, { POL: NEW_POL })
    ).to.deep.equal({ '': [1], [NEW_POL]: [2], [OLD_MATIC]: [3] })
  })

  it('pins a shared code to the token that saved the data', () => {
    // A custom token that later became builtin keeps its earlier key slot,
    // so the newer MATIC token can come first in the map.
    const reordered: EdgeTokenMap = {
      [NEW_POL]: tokenMap[NEW_POL],
      [OLD_MATIC]: tokenMap[OLD_MATIC]
    }
    const data = { MATIC: [1], POL: [2] }
    expect(
      migrateCurrencyCodeToTokenId(data, 'ETH', reordered, {
        MATIC: OLD_MATIC,
        POL: NEW_POL
      })
    ).to.deep.equal({ [OLD_MATIC]: [1], [NEW_POL]: [2] })
  })

  it('merges history saved under both an old and a renamed code', () => {
    const data = { MATIC: [1, 2], POL: [3] }
    expect(
      migrateCurrencyCodeToTokenId(
        data,
        'MATIC',
        {},
        { POL: '' },
        (existing, incoming) => [...existing, ...incoming]
      )
    ).to.deep.equal({ '': [1, 2, 3] })
  })
})

describe('indexTransactions', () => {
  const makeTx = (
    txid: string,
    date: number,
    blockHeight: number
  ): EdgeTransaction =>
    // Only the fields indexTransactions reads matter here:
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
    ({ txid, date, blockHeight } as unknown as EdgeTransaction)

  it('drops repeated txids, keeps the confirmed copy and sorts newest first', () => {
    const pending = makeTx('0xAA', 200, 0)
    const confirmed = makeTx('0xaa', 200, 50)
    const older = makeTx('0xbb', 100, 40)
    const newer = makeTx('0xcc', 300, 60)

    const index = indexTransactions([older, pending, newer, confirmed])
    expect(index.transactions).to.deep.equal([newer, confirmed, older])
    expect(index.txIdList).to.deep.equal(['cc', 'aa', 'bb'])
    expect(index.txIdMap).to.deep.equal({ cc: 0, aa: 1, bb: 2 })
  })

  it('keeps the later copy of a txid saved at the same height', () => {
    const stale = makeTx('0xaa', 100, 50)
    const updated = makeTx('0xAA', 100, 50)

    const index = indexTransactions([stale, updated])
    expect(index.transactions).to.have.length(1)
    expect(index.transactions[0]).to.equal(updated)
  })
})

describe('migrateTransactionStore', () => {
  const makeTx = (txid: string, date: number): EdgeTransaction =>
    // Only the fields the migration reads matter here:
    // eslint-disable-next-line @typescript-eslint/consistent-type-assertions
    ({ txid, date, blockHeight: 1 } as unknown as EdgeTransaction)

  it('merges native history saved under both codes and rebuilds its indexes', () => {
    const old = makeTx('0x01', 100)
    const renamed = makeTx('0x02', 200)
    const migrated = migrateTransactionStore(
      {
        txIdList: { MATIC: ['01'], POL: ['02'] },
        txIdMap: { MATIC: { '01': 0 }, POL: { '02': 0 } },
        transactionList: { MATIC: [old], POL: [renamed] }
      },
      'MATIC',
      {},
      { POL: '' }
    )
    expect(migrated.transactionList).to.deep.equal({ '': [renamed, old] })
    expect(migrated.txIdList).to.deep.equal({ '': ['02', '01'] })
    expect(migrated.txIdMap).to.deep.equal({ '': { '02': 0, '01': 1 } })
  })

  it('rebuilds colliding indexes from the one list that was saved', () => {
    const renamed = makeTx('0x02', 200)
    const migrated = migrateTransactionStore(
      {
        txIdList: { MATIC: ['01'], POL: ['02', '03'] },
        txIdMap: { MATIC: { '01': 0 }, POL: { '02': 0, '03': 1 } },
        transactionList: { POL: [renamed] }
      },
      'MATIC',
      {},
      { POL: '' }
    )
    expect(migrated.transactionList).to.deep.equal({ '': [renamed] })
    expect(migrated.txIdList).to.deep.equal({ '': ['02'] })
    expect(migrated.txIdMap).to.deep.equal({ '': { '02': 0 } })
  })

  it('drops colliding indexes for a token with no saved list', () => {
    const migrated = migrateTransactionStore(
      {
        txIdList: { MATIC: ['01'], POL: ['02'] },
        txIdMap: { MATIC: { '01': 0 }, POL: { '02': 0 } },
        transactionList: { ETH: [] }
      },
      'MATIC',
      {},
      { POL: '' }
    )
    expect(migrated.txIdList).to.deep.equal({})
    expect(migrated.txIdMap).to.deep.equal({})
  })
})
