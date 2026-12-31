import { expect } from 'chai'
import {
  EdgeTokenId,
  EdgeTransaction,
  EdgeTx,
  EdgeTxDatabase,
  makeMemoryTxDatabase
} from 'edge-core-js'
import { describe, it } from 'mocha'

import {
  readChainIndex,
  splitTransaction,
  TxDetail
} from '../../src/common/txStore'
import { fakeLog, makeRecordingLog } from '../fake/fakeLog'
import {
  db,
  Fixture,
  makeStoreFixture,
  makeTx,
  overrideDatabase,
  TestEngine,
  TOKEN_ID,
  WALLET_ID
} from './txStoreFixture'

/**
 * The engine's transactions, in the database rather than in three JSON files.
 *
 * What these check is the part the type system cannot: that a transaction
 * survives the round trip through `EdgeTx` with the pieces the core's model
 * has no room for still attached, and that a wallet which already has a file
 * on disk keeps its history.
 */

describe('engine transaction store', function () {
  it('writes a transaction through and reads it back', async function () {
    const fixture = await makeStoreFixture()
    fixture.engine.addTransaction(null, makeTx({ tokenId: null }))
    await fixture.engine.save()

    const engine = await fixture.restart()
    const [tx] = engine.transactionList['']
    expect(tx.txid).equals('0xdeadbeef')
    expect(tx.nativeAmount).equals('-1000000000000000')
    expect(tx.currencyCode).equals('ETH')

    // The flat fee, which most engines still report instead of the array:
    expect(tx.networkFee).equals('21000000000000')
  })

  it('keeps stored fields a later report leaves out', async function () {
    const fixture = await makeStoreFixture()
    fixture.engine.addTransaction(
      null,
      makeTx({
        tokenId: null,
        blockHeight: 0,
        memos: [{ type: 'text', value: 'hello' }],
        otherParams: { nonce: 7, gas: '1' },
        ourReceiveAddresses: ['0xabc'],
        signedTx: '0xsigned'
      })
    )
    await fixture.engine.save()

    const later = await fixture.restart()
    later.addTransaction(null, makeTx({ tokenId: null }))
    later.addTransaction(
      null,
      makeTx({
        tokenId: null,
        blockHeight: 19000001,
        otherParams: { gas: '2' }
      })
    )
    await later.save()

    const [tx] = (await fixture.restart()).transactionList['']
    expect(tx.blockHeight).equals(19000001)
    expect(tx.memos.map(memo => memo.value)).deep.equals(['hello'])
    expect(tx.otherParams).includes({ nonce: 7, gas: '2' })
    expect(tx.ourReceiveAddresses).deep.equals(['0xabc'])
    expect(tx.signedTx).equals('0xsigned')
  })

  it('forgets when a transaction was last pending once it confirms', async function () {
    const fixture = await makeStoreFixture()
    const { engine } = fixture
    const report = (blockHeight: number): EdgeTransaction =>
      makeTx({ tokenId: null, blockHeight, otherParams: { nonce: 7 } })
    engine.addTransaction(null, report(0))
    await engine.save()
    engine.addTransaction(null, report(19000001))
    await engine.save()

    const later = await fixture.restart()
    const [tx] = later.transactionList['']
    expect(tx.otherParams).deep.equals({ nonce: 7 })
    // So the same report changes nothing:
    later.addTransaction(null, report(19000001))
    expect(later.dirtyTxids.size).equals(0)
  })

  it('keeps the two assets of one transaction apart', async function () {
    const fixture = await makeStoreFixture()
    // A token transfer is two `EdgeTransaction`s sharing a txid, and one
    // `EdgeTx`. The merge is the part that could silently lose one of them.
    fixture.engine.addTransaction(null, makeTx({ tokenId: null }))
    fixture.engine.addTransaction(
      TOKEN_ID,
      makeTx({
        tokenId: TOKEN_ID,
        nativeAmount: '-5000000',
        networkFee: '0',
        parentNetworkFee: '21000000000000'
      })
    )
    await fixture.engine.save()

    // One document, two assets:
    expect((await db(fixture).getTxs()).length).equals(1)

    const engine = await fixture.restart()
    expect(engine.transactionList[''].length).equals(1)
    expect(engine.transactionList[TOKEN_ID].length).equals(1)
    expect(engine.transactionList[''][0].nativeAmount).equals(
      '-1000000000000000'
    )

    const token = engine.transactionList[TOKEN_ID][0]
    expect(token.nativeAmount).equals('-5000000')
    expect(token.currencyCode).equals('USDC')
    expect(token.networkFee).equals('0')
    expect(token.parentNetworkFee).equals('21000000000000')
  })

  it('keeps what EdgeTx has no room for', async function () {
    const fixture = await makeStoreFixture()
    fixture.engine.addTransaction(
      null,
      makeTx({
        tokenId: null,
        confirmations: 'failed',
        otherParams: { idInternal: 'stellar-op-42' }
      })
    )
    await fixture.engine.save()

    const engine = await fixture.restart()
    const [tx] = engine.transactionList['']

    // A verdict, not a height: nothing stored implies it, so losing it would
    // resurrect a failed transaction as merely unconfirmed.
    expect(tx.confirmations).equals('failed')
    expect(tx.otherParams?.idInternal).equals('stellar-op-42')
  })

  it('keeps what the two assets do not share', async function () {
    const fixture = await makeStoreFixture()
    // Paying the fee to receive a token is a send and a receive at once:
    fixture.engine.addTransaction(
      null,
      makeTx({
        tokenId: null,
        isSend: true,
        signedTx: '0xsigned',
        memos: [{ type: 'text', value: 'fee' }]
      })
    )
    fixture.engine.addTransaction(
      TOKEN_ID,
      makeTx({
        tokenId: TOKEN_ID,
        isSend: false,
        nativeAmount: '5000000',
        ourReceiveAddresses: ['0xabc']
      })
    )
    await fixture.engine.save()

    const engine = await fixture.restart()
    const [parent] = engine.transactionList['']
    const [token] = engine.transactionList[TOKEN_ID]
    expect([parent.isSend, token.isSend]).deep.equals([true, false])
    expect([parent.signedTx, token.signedTx]).deep.equals(['0xsigned', ''])
    expect([parent.memos.length, token.memos.length]).deep.equals([1, 0])
    expect(parent.ourReceiveAddresses).deep.equals([])
    expect(token.ourReceiveAddresses).deep.equals(['0xabc'])
  })

  it('names a token by its row once the wallet has removed it', async function () {
    const goneId = 'c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
    const fixture = await makeStoreFixture()
    fixture.engine.addTransaction(
      goneId,
      makeTx({ tokenId: goneId, currencyCode: 'WETH' })
    )
    await fixture.engine.save()

    const engine = await fixture.restart()
    expect(engine.transactionList[goneId][0].currencyCode).equals('WETH')

    // With no row to name it, and no token either, it is left out:
    await db(fixture).removeRows([{ table: 'txDetail', keys: ['0xdeadbeef'] }])
    const nameless = await fixture.restart()
    expect(nameless.transactionList[goneId]).equals(undefined)
  })

  it('rebuilds the newest checkpoint from the rows', async function () {
    const fixture = await makeStoreFixture()
    for (const blockHeight of [19000001, 19000005, 19000003]) {
      fixture.engine.addTransaction(
        null,
        makeTx({ tokenId: null, txid: `0x${blockHeight}`, blockHeight })
      )
    }
    await fixture.engine.save()
    const engine = await fixture.restart()
    expect(engine.highestSeenCheckpoint).equals('19000005')
  })

  it('saves more transactions than one batch holds', async function () {
    // Saving this many transactions takes about two seconds on a small server:
    this.timeout(15000)
    const fixture = await makeStoreFixture()
    const count = 601
    for (let i = 0; i < count; ++i) {
      fixture.engine.addTransaction(
        null,
        makeTx({ tokenId: null, txid: `0x${i}`, date: 1717243200 + i })
      )
    }
    const { batchWrite } = db(fixture)
    const sizes: number[] = []
    db(fixture).batchWrite = async batch => {
      sizes.push(batch.saveTxs?.length ?? 0)
      await batchWrite(batch)
    }
    await fixture.engine.save()
    expect(sizes).deep.equals([250, 250, 101])
    expect((await db(fixture).getTxs()).length).equals(count)
    expect((await db(fixture).findRows('txDetail', {})).length).equals(count)
  })

  it('writes only what changed', async function () {
    const fixture = await makeStoreFixture()
    for (let i = 0; i < 5; ++i) {
      fixture.engine.addTransaction(
        null,
        makeTx({ tokenId: null, txid: `0xtx${i}`, date: 1717243200 + i })
      )
    }
    await fixture.engine.save()

    // The whole reason for the database: one new transaction is one write,
    // not a rewrite of the entire list.
    fixture.engine.addTransaction(
      null,
      makeTx({ tokenId: null, txid: '0xnew', date: 1717250000 })
    )
    // The engine's own normalized form, which is how it keys `txIdMap`. The
    // rows themselves are keyed by the txid the transaction spells.
    expect([...fixture.engine.dirtyTxids]).deep.equals(['new'])
    await fixture.engine.save()
    expect(fixture.engine.dirtyTxids.size).equals(0)

    const engine = await fixture.restart()
    expect(engine.transactionList[''].length).equals(6)
  })

  it('does not save a transaction whose count alone moved', async function () {
    const height = 19000000
    const fixture = await makeStoreFixture()
    const { engine } = fixture
    engine.currencyInfo = { ...engine.currencyInfo, requiredConfirmations: 3 }
    engine.walletLocalData.blockHeight = height
    engine.addTransaction(null, makeTx({ tokenId: null, blockHeight: height }))
    await engine.save()

    const reported: Array<EdgeTransaction['confirmations']> = []
    engine.currencyEngineCallbacks = {
      ...engine.currencyEngineCallbacks,
      onTransactions(events) {
        for (const { transaction } of events) {
          reported.push(transaction.confirmations)
        }
      }
    }
    engine.sendTransactionEvents()
    reported.length = 0

    engine.updateBlockHeight(height + 1)
    expect(reported).deep.equals([2])
    expect(engine.dirtyTxids.size).equals(0)

    engine.updateBlockHeight(height + 2)
    expect(reported).deep.equals([2, 'confirmed'])
    expect(engine.dirtyTxids.size).equals(1)
    await engine.save()
    const later = await fixture.restart()
    expect(later.transactionList[''][0].confirmations).equals('confirmed')
  })

  it('imports a wallet that already has files on disk', async function () {
    const fixture = await makeStoreFixture({
      legacyTxs: [
        makeTx({ tokenId: null, txid: '0xold' }),
        makeTx({ tokenId: null, txid: '0xolder', date: 1717000000 })
      ]
    })

    // Imported as the engine loaded, before any save:
    expect(fixture.engine.transactionList[''].length).equals(2)
    expect((await db(fixture).getTxs()).length).equals(2)

    // And a restart reads the database, not the files:
    const engine = await fixture.restart()
    expect(engine.transactionList[''].map(tx => tx.txid)).deep.equals([
      '0xold',
      '0xolder'
    ])
  })

  it('reads a transaction that has no detail row', async function () {
    const fixture = await makeStoreFixture()

    // The core writes an engine's transactions through its own adapter too,
    // and it knows nothing about this table. Those still have to load.
    await db(fixture).saveTxs([
      {
        walletId: WALLET_ID,
        txid: '0xfromthecore',
        pluginId: 'ethereum',
        date: '2024-06-01T12:00:00.000Z',
        blockHeight: 19000000,
        isSend: false,
        nativeAmounts: new Map([[null, '500']]),
        networkFees: new Map(),
        ourReceiveAddresses: [],
        memos: [],
        tokenData: new Map()
      }
    ])

    const engine = await fixture.restart()
    const [tx] = engine.transactionList['']
    expect(tx.txid).equals('0xfromthecore')
    expect(tx.currencyCode).equals('ETH')
  })

  it('logs a damaged detail row, and takes the next report instead', async function () {
    const { log, errors } = makeRecordingLog()
    const fixture = await makeStoreFixture({ log })
    const report = (): EdgeTransaction =>
      makeTx({ tokenId: null, otherParams: { nonce: 7 } })
    fixture.engine.addTransaction(null, report())
    await fixture.engine.save()
    await db(fixture).putRows([
      {
        table: 'txDetail',
        rows: [
          {
            txid: '0xdeadbeef',
            assets: { '': { currencyCode: 'ETH', memos: 'hello' } }
          }
        ]
      }
    ])

    const engine = await fixture.restart()
    expect(errors.length).equals(1)
    expect(errors[0]).includes('0xdeadbeef')
    expect(engine.transactionList[''][0].memos).deep.equals([])

    // A save replaces the row, with nothing kept from it:
    engine.addTransaction(null, report())
    await engine.save()
    const [tx] = (await fixture.restart()).transactionList['']
    expect(tx.memos).deep.equals([])
    expect(tx.otherParams).deep.equals({ nonce: 7 })
  })

  describe('loading beside the network', function () {
    // A wallet the core gave a checkpoint loads its history late, after the
    // network has already reported some of it:
    const makeWarmEngine = async (
      txs: EdgeTransaction[]
    ): Promise<{ fixture: Fixture; engine: TestEngine }> => {
      const fixture = await makeStoreFixture({ legacyTxs: txs })
      const engine = await fixture.restart({ seenTxCheckpoint: '0' })
      expect(engine.transactionsLoaded).equals(false)
      return { fixture, engine }
    }
    const list = (engine: TestEngine): Array<[string, number]> =>
      (engine.transactionList[''] ?? []).map(tx => [tx.txid, tx.blockHeight])

    const pending = makeTx({
      tokenId: null,
      txid: '0xa',
      blockHeight: 0,
      date: 1717000002
    })
    const older = makeTx({ tokenId: null, txid: '0xb', date: 1717000001 })

    it('keeps one copy of a transaction the network already refreshed', async function () {
      const { fixture, engine } = await makeWarmEngine([pending, older])
      engine.addTransaction(null, { ...pending, blockHeight: 19000001 })
      await engine.getTransactions({ tokenId: null })

      expect(list(engine)).deep.equals([
        ['0xa', 19000001],
        ['0xb', 19000000]
      ])
      expect(engine.getNumTransactions({ tokenId: null })).equals(2)

      await engine.save()
      const [saved] = await db(fixture).getTxs({ txids: ['0xa'] })
      expect(saved.blockHeight).equals(19000001)
    })

    it('keeps the block a stored transaction is in', async function () {
      const mined = { ...pending, blockHeight: 19000001 }
      const { engine } = await makeWarmEngine([mined, older])
      engine.addTransaction(null, { ...pending })
      await engine.getTransactions({ tokenId: null })
      expect(list(engine)[0]).deep.equals(['0xa', 19000001])
    })

    it('merges a report that lands during the load', async function () {
      const { fixture, engine } = await makeWarmEngine([pending, older])
      const txDatabase = db(fixture)
      const { getRows } = txDatabase
      txDatabase.getRows = async queries => {
        const out = await getRows(queries)
        engine.addTransaction(null, { ...pending, blockHeight: 19000001 })
        return out
      }
      const [first, second] = await Promise.all([
        engine.getTransactions({ tokenId: null }),
        engine.getTransactions({ tokenId: null })
      ])
      txDatabase.getRows = getRows
      expect(list(engine)).deep.equals([
        ['0xa', 19000001],
        ['0xb', 19000000]
      ])
      // Both callers waited for the whole history:
      expect([first.length, second.length]).deep.equals([2, 2])
    })

    it('knows its unsettled transactions before the rest', async function () {
      const height = 19000000
      const recent = { ...older, txid: '0xc', blockHeight: height }
      const settled = { ...older, blockHeight: height - 1000 }
      const fixture = await makeStoreFixture({
        legacyTxs: [pending, recent, settled],
        legacyState: { blockHeight: height, numTransactions: { '': 3 } }
      })
      const engine = await fixture.restart({ seenTxCheckpoint: '0' })
      expect(list(engine)).deep.equals([
        ['0xa', 0],
        ['0xc', height]
      ])
      // The count covers what is stored, not what is loaded:
      expect(engine.getNumTransactions({ tokenId: null })).equals(3)

      await engine.load()
      expect(list(engine).length).equals(3)
    })

    it('keeps the stored copy when a report changes nothing', async function () {
      const stored = {
        ...older,
        otherParams: { from: ['0x1'] },
        signedTx: '0xsigned'
      }
      const { engine } = await makeWarmEngine([stored])
      // The same transaction, as a server with less to say reports it:
      engine.addTransaction(null, { ...older, otherParams: {} })
      await engine.load()
      const [tx] = engine.transactionList['']
      expect(tx.otherParams).deep.equals({ from: ['0x1'] })
      expect(tx.signedTx).equals('0xsigned')
    })

    it('saves one report without loading the history', async function () {
      const stored = { ...older, networkFee: '7', signedTx: '0xsigned' }
      const { fixture, engine } = await makeWarmEngine([pending, stored])
      const txDatabase = db(fixture)
      const { getRows } = txDatabase
      const read: unknown[] = []
      txDatabase.getRows = async queries => {
        for (const { table, keys } of queries) {
          if (table === 'txDetail') read.push(...(keys ?? []))
        }
        return await getRows(queries)
      }
      engine.addTransaction(null, { ...stored, signedTx: '' })
      await engine.save()
      expect(engine.transactionsLoaded).equals(false)
      expect(read).not.includes('0xa')
      expect(read).includes('0xb')

      const restarted = await fixture.restart()
      const txs = await restarted.getTransactions({ tokenId: null })
      const saved = txs.find(tx => tx.txid === '0xb')
      expect(saved?.signedTx).equals('0xsigned')
      expect(saved?.networkFee).equals('7')
    })

    it('does not sort the list again for batches that change nothing', async function () {
      this.timeout(20000)
      const { fixture, engine } = await makeWarmEngine([])
      // A large report, which the core has stored before the engine saves:
      const report = Array.from({ length: 300 }, (_, i) =>
        makeTx({ tokenId: null, txid: `0x${i}`, date: 1717000000 - i })
      )
      const { txs } = splitTransaction(
        report.map(tx => ['', tx]),
        'ethereum'
      )
      await db(fixture).saveTxs(txs)
      for (const tx of report) engine.addTransaction(null, tx)

      const raw = engine as any
      let sorts = 0
      const sortTransactions = raw.sortTransactions.bind(engine)
      raw.sortTransactions = (tokenId: EdgeTokenId) => {
        ++sorts
        sortTransactions(tokenId)
      }
      await engine.save()
      expect(sorts).equals(0)
      expect(raw.uncomparedTxids.size).equals(0)
      expect(engine.transactionList['']).deep.equals(report)
    })

    it('sorts the list when a stored copy has another date', async function () {
      const stored = { ...pending, blockHeight: 19000001 }
      const { engine } = await makeWarmEngine([stored, older])
      // A server that lags has the first one in an earlier block:
      engine.addTransaction(null, {
        ...stored,
        blockHeight: 18999999,
        date: older.date - 1
      })
      engine.addTransaction(null, { ...older })
      expect(list(engine)).deep.equals([
        ['0xb', 19000000],
        ['0xa', 18999999]
      ])

      await engine.save()
      expect(list(engine)).deep.equals([
        ['0xa', 19000001],
        ['0xb', 19000000]
      ])
      expect(engine.txIdMap['']).deep.equals({ a: 0, b: 1 })
    })

    it('takes a report that changes the stored copy', async function () {
      const { engine } = await makeWarmEngine([older])
      engine.addTransaction(null, { ...older, networkFee: '5' })
      await engine.load()
      expect(engine.transactionList[''][0].networkFee).equals('5')
    })

    it('keeps the detail of a report the core stored first', async function () {
      const { fixture, engine } = await makeWarmEngine([])
      // One token send, whose two assets do not share these fields:
      const chain = makeTx({
        tokenId: null,
        isSend: true,
        memos: [{ type: 'text', value: 'rent' }],
        otherParams: { nonce: 7 }
      })
      const token = makeTx({
        tokenId: TOKEN_ID,
        isSend: false,
        nativeAmount: '5000000',
        ourReceiveAddresses: ['0xabc']
      })
      engine.addTransaction(null, chain)
      engine.addTransaction(TOKEN_ID, token)
      const { txs } = splitTransaction(
        [
          ['', chain],
          [TOKEN_ID, token]
        ],
        'ethereum'
      )
      await db(fixture).saveTxs(txs)
      await engine.save()

      const [detail] = await db(fixture).getRows([
        { table: 'txDetail', keys: [chain.txid] }
      ])
      const { assets } = detail.rows[0] as TxDetail
      expect(assets[''].isSend).equals(true)
      expect(assets[''].memos).deep.equals(chain.memos)
      expect(assets[''].otherParams).deep.equals({ nonce: 7 })
      expect(assets[TOKEN_ID].isSend).equals(false)
    })

    const changes: Array<[string, Partial<EdgeTransaction>]> = [
      [
        'direction',
        {
          isSend: false,
          nativeAmount: '5000000',
          ourReceiveAddresses: ['0xabc']
        }
      ],
      ['failed verdict', { confirmations: 'failed' }],
      ['dropped verdict', { confirmations: 'dropped' }],
      ['memos', { memos: [{ type: 'text', value: 'new' }] }],
      ['otherParams', { otherParams: { nonce: 7, gas: '2' } }]
    ]
    for (const [name, change] of changes) {
      it(`keeps a report with a new ${name} the core stored first`, async function () {
        const stored: EdgeTransaction = {
          ...older,
          confirmations: 'confirmed',
          otherParams: { nonce: 7, gas: '1' }
        }
        const { fixture, engine } = await makeWarmEngine([stored])
        const report = { ...stored, ...change }
        engine.addTransaction(null, { ...report })
        const { txs } = splitTransaction([['', report]], 'ethereum')
        await db(fixture).saveTxs(txs)
        await engine.save()

        expect(engine.transactionList['']).deep.equals([report])
        const [saved] = (await fixture.restart()).transactionList['']
        const { nativeAmount } = report
        // The row has no place for a field that is undefined:
        expect(JSON.parse(JSON.stringify(saved))).deep.include({
          nativeAmount,
          ...change
        })
      })
    }

    it('takes the detail from the next report after a stop before the save', async function () {
      const fixture = await makeStoreFixture()
      const report = (blockHeight = 19000000): EdgeTransaction =>
        makeTx({ tokenId: null, blockHeight, otherParams: { nonce: 7 } })
      const { txs } = splitTransaction([['', report()]], 'ethereum')
      await db(fixture).saveTxs(txs)

      const engine = await fixture.restart()
      expect(engine.transactionList[''][0].otherParams).not.deep.equals({
        nonce: 7
      })
      // One that is behind the stored copy still changes nothing:
      engine.addTransaction(null, report(0))
      expect(engine.dirtyTxids.size).equals(0)

      engine.addTransaction(null, report())
      await engine.save()
      const [saved] = (await fixture.restart()).transactionList['']
      expect(saved.otherParams).deep.equals({ nonce: 7 })

      // Once is enough:
      engine.addTransaction(null, report())
      expect(engine.dirtyTxids.size).equals(0)
    })

    it('reads the saved copies of what memory does not hold', async function () {
      const memos = [{ type: 'text' as const, value: 'hello' }]
      const { fixture, engine } = await makeWarmEngine([
        pending,
        { ...older, memos }
      ])
      // The core's own row is not a copy this engine saved:
      const { txs } = splitTransaction(
        [['', makeTx({ tokenId: null, txid: '0xd' })]],
        'ethereum'
      )
      await db(fixture).saveTxs(txs)
      const saved = await (engine as any).readSavedTransactions([
        '0xb',
        '0xd',
        '0xnone'
      ])
      expect(saved.length).equals(1)
      expect(saved[0]).includes({ txid: '0xb', tokenId: null })
      expect(saved[0].memos[0]).includes(memos[0])
      expect(list(engine)).deep.equals([['0xa', 0]])
    })

    it('loads again after a load that failed', async function () {
      const { fixture, engine } = await makeWarmEngine([pending, older])
      const txDatabase = db(fixture)
      const { runSql } = txDatabase
      txDatabase.runSql = async () => {
        throw new Error('SQLITE_BUSY')
      }
      let error: unknown
      await engine.getTransactions({ tokenId: null }).catch((e: unknown) => {
        error = e
      })
      expect(String(error)).includes('SQLITE_BUSY')

      txDatabase.runSql = runSql
      const txs = await engine.getTransactions({ tokenId: null })
      expect(txs.length).equals(2)
    })
  })

  it('limits each asset on its own, and keeps what the limit left out', async function () {
    this.timeout(20000)
    const fixture = await makeStoreFixture()
    const txid = (i: number): string => `0x${i.toString(16)}`

    // More token transfers than memory holds, all newer than the one ETH
    // transaction. The oldest transfer shares that transaction:
    const count = 2600
    for (let start = 0; start < count; start += 500) {
      const indexes = Array.from(
        { length: Math.min(500, count - start) },
        (_, i) => start + i
      )
      const split = indexes.map(i =>
        splitTransaction(
          [
            [
              TOKEN_ID,
              makeTx({
                tokenId: TOKEN_ID,
                txid: txid(i),
                date: 1717000000 + i,
                otherParams: { nonce: i }
              })
            ],
            ...(i === 0
              ? [
                  [
                    '',
                    makeTx({ tokenId: null, txid: txid(0), date: 1717000000 })
                  ] as [string, EdgeTransaction]
                ]
              : [])
          ],
          'ethereum'
        )
      )
      await db(fixture).batchWrite({
        saveTxs: split.flatMap(item => item.txs),
        putRows: [{ table: 'txDetail', rows: split.map(item => item.detail) }]
      })
    }

    const engine = await fixture.restart()
    expect(engine.getNumTransactions({ tokenId: TOKEN_ID })).equals(2500)
    expect(engine.getNumTransactions({ tokenId: null })).equals(1)

    // Saving the half that is in memory leaves the other half's detail alone:
    engine.addTransaction(
      null,
      makeTx({
        tokenId: null,
        txid: txid(0),
        date: 1717000000,
        blockHeight: 19000001
      })
    )
    await engine.save()
    const [detail] = await db(fixture).getRows([
      { table: 'txDetail', keys: [txid(0)] }
    ])
    const { assets } = detail.rows[0] as TxDetail
    expect(assets[TOKEN_ID].otherParams).deep.equals({ nonce: 0 })
    expect(assets[''].currencyCode).equals('ETH')
  })

  it('lists a long history once, newest first', async function () {
    this.timeout(20000)
    const fixture = await makeStoreFixture()
    // Three pages, with txids in another order than the dates:
    const count = 1200
    const split = Array.from({ length: count }, (_, i) =>
      splitTransaction(
        [
          [
            '',
            makeTx({
              tokenId: null,
              txid: `0x${(i * 7) % count}`,
              // In pairs, so the txid has to settle some:
              date: 1717000000 + Math.floor(i / 2)
            })
          ]
        ],
        'ethereum'
      )
    )
    await db(fixture).saveTxs(split.flatMap(item => item.txs))

    const { runSql } = db(fixture)
    const statements: string[] = []
    Object.assign(db(fixture), {
      runSql: async (...args: Parameters<typeof runSql>) => {
        statements.push(args[0].join('?'))
        return await runSql(...args)
      }
    })
    const index = await readChainIndex(db(fixture))
    const stored = split.map(item => item.txs[0])
    stored.sort((a, b) => (a.txid < b.txid ? 1 : -1))
    stored.sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
    expect(index.map(entry => entry.txid)).deep.equals(
      stored.map(tx => tx.txid)
    )
    // Each page goes on from the key, which has an index. A date has none:
    expect(statements.length).equals(3)
    for (const sql of statements) expect(sql).match(/ORDER BY txid\s+LIMIT/)
  })

  it('forgets everything a resync clears', async function () {
    const fixture = await makeStoreFixture({
      legacyTxs: [makeTx({ tokenId: null, txid: '0xold' })],
      legacyState: { blockHeight: 18000000 }
    })
    fixture.engine.addTransaction(null, makeTx({ tokenId: null }))
    await fixture.engine.save()
    expect((await db(fixture).getTxs()).length).equals(2)

    await fixture.engine.resync()
    expect((await db(fixture).getTxs()).length).equals(0)
    expect(await db(fixture).findRows('txDetail', {})).deep.equals([])

    // Including the files, so they cannot be imported back:
    expect(await fixture.disklet.list('txEngineFolder')).deep.equals({})
    const engine = await fixture.restart()
    expect(engine.transactionList['']?.length ?? 0).equals(0)
  })

  it('saves the reset cursors before it deletes anything', async function () {
    const fixture = await makeStoreFixture({
      legacyTxs: [makeTx({ tokenId: null })],
      legacyState: { blockHeight: 18000000 }
    })
    const { runSql } = db(fixture)
    db(fixture).runSql = async () => {
      throw new Error('killed')
    }
    let error: unknown
    await fixture.engine.resync().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('killed')
    db(fixture).runSql = runSql

    const engine = await fixture.restart()
    expect(engine.walletLocalData.blockHeight).equals(0)
  })

  it('does not let a running save survive a resync', async function () {
    const fixture = await makeStoreFixture()
    const { batchWrite } = db(fixture)
    let release = (): void => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let started = (): void => {}
    const running = new Promise<void>(resolve => {
      started = resolve
    })
    db(fixture).batchWrite = async batch => {
      started()
      await gate
      await batchWrite(batch)
    }
    fixture.engine.addTransaction(null, makeTx({ tokenId: null }))
    const save = fixture.engine.save()
    await running
    const resync = fixture.engine.resync()
    // Long enough for a resync that does not wait for the save to finish:
    await new Promise(resolve => setTimeout(resolve, 20))
    release()
    await Promise.all([save, resync])

    expect(await db(fixture).getTxs()).deep.equals([])
    expect(await db(fixture).findRows('txDetail', {})).deep.equals([])
    expect(fixture.engine.transactionList).deep.equals({})
  })

  it('does not let a running load survive a resync', async function () {
    const fixture = await makeStoreFixture({
      legacyTxs: [makeTx({ tokenId: null })]
    })
    const engine = await fixture.restart({ seenTxCheckpoint: '0' })
    const load = engine.load()
    await Promise.all([load, engine.resync()])
    expect(engine.transactionList).deep.equals({})
    expect(await engine.getTransactions({ tokenId: null })).deep.equals([])
  })

  describe('when a write fails', function () {
    /** A database that refuses one transaction, or everything. */
    const makeFailing = async (): Promise<{
      txDatabase: EdgeTxDatabase
      failure: { all?: string; txid?: string }
    }> => {
      const txDatabase = await makeMemoryTxDatabase({
        walletId: WALLET_ID,
        pluginId: 'ethereum'
      })
      const failure: { all?: string; txid?: string } = {}
      return {
        failure,
        txDatabase: overrideDatabase(txDatabase, {
          batchWrite: async batch => {
            if (failure.all != null) throw new Error(failure.all)
            if (batch.saveTxs?.some(tx => tx.txid === failure.txid) === true) {
              throw new TypeError('Expected a string')
            }
            await txDatabase.batchWrite(batch)
          },
          putRows: async rows => {
            if (failure.all != null) throw new Error(failure.all)
            await txDatabase.putRows(rows)
          }
        })
      }
    }
    const refusals = (errors: string[]): string[] =>
      errors.filter(line => line.startsWith('The database refused'))

    it('sets aside the one transaction it refuses', async function () {
      const { txDatabase, failure } = await makeFailing()
      const { log, errors } = makeRecordingLog()
      const fixture = await makeStoreFixture({ txDatabase, log })
      const { engine } = fixture
      const bad = makeTx({ tokenId: null, txid: '0xbad' })
      failure.txid = '0xbad'

      engine.addTransaction(null, bad)
      engine.addTransaction(null, makeTx({ tokenId: null, txid: '0xgood' }))
      engine.walletLocalData.blockHeight = 19000123
      engine.walletLocalDataDirty = true
      await engine.save()

      const saved = await txDatabase.getTxs()
      expect(saved.map(tx => tx.txid)).deep.equals(['0xgood'])
      expect(engine.walletLocalDataDirty).equals(false)
      expect(engine.dirtyTxids.size).equals(0)

      // It is tried again when it changes, and named only once:
      engine.addTransaction(null, { ...bad, networkFee: '5' })
      await engine.save()
      expect(refusals(errors)).deep.equals([
        'The database refused transaction 0xbad: TypeError: Expected a string'
      ])
      failure.txid = undefined
      engine.addTransaction(null, { ...bad, networkFee: '6' })
      await engine.save()
      expect((await txDatabase.getTxs()).length).equals(2)
    })

    it('says why a batch had to be written one at a time', async function () {
      const { log, errors, warnings } = makeRecordingLog()
      const fixture = await makeStoreFixture({ log })
      const { engine } = fixture
      const { batchWrite } = db(fixture)
      Object.assign(db(fixture), {
        batchWrite: async (batch: Parameters<typeof batchWrite>[0]) => {
          if ((batch.saveTxs?.length ?? 0) > 1) throw new Error('too big')
          await batchWrite(batch)
        }
      })
      engine.addTransaction(null, makeTx({ tokenId: null, txid: '0xa' }))
      engine.addTransaction(null, makeTx({ tokenId: null, txid: '0xb' }))
      await engine.save()
      expect((await db(fixture).getTxs()).length).equals(2)
      expect(errors).deep.equals([])
      expect(warnings.filter(line => line.includes('too big'))).deep.equals([
        'Could not write 2 transactions together, so wrote each alone: Error: too big'
      ])
    })

    it('keeps the cursors behind transactions that did not save', async function () {
      const { txDatabase, failure } = await makeFailing()
      const fixture = await makeStoreFixture({ txDatabase })
      const { engine } = fixture
      // The probe fails too, so this is the database and not a transaction:
      const { putRows } = txDatabase
      txDatabase.putRows = async rows => {
        if (JSON.stringify(rows).includes('"probe"')) {
          throw new Error('disk full')
        }
        await putRows(rows)
      }
      failure.txid = '0xdeadbeef'
      engine.addTransaction(null, makeTx({ tokenId: null }))
      engine.walletLocalData.blockHeight = 19000123
      engine.walletLocalDataDirty = true
      await engine.save()

      expect(engine.dirtyTxids.size).equals(1)
      const restarted = await fixture.restart()
      expect(restarted.walletLocalData.blockHeight).equals(0)
    })

    it('logs a lasting failure once for each cause', async function () {
      const { txDatabase, failure } = await makeFailing()
      const { log, errors } = makeRecordingLog()
      const { engine } = await makeStoreFixture({ txDatabase, log })
      const saveErrors = (): string[] =>
        errors.filter(line => line.startsWith('Could not save the wallet'))

      engine.walletLocalDataDirty = true
      failure.all = 'disk full'
      await engine.save()
      await engine.save()
      expect(saveErrors()).deep.equals([
        'Could not save the wallet, will retry: Error: disk full'
      ])
      failure.all = 'locked'
      await engine.save()
      expect(saveErrors().length).equals(2)

      // A save that works starts the count over:
      failure.all = undefined
      await engine.save()
      engine.walletLocalDataDirty = true
      failure.all = 'locked'
      await engine.save()
      expect(saveErrors().length).equals(3)
    })

    it('saves a change that lands during a save', async function () {
      const fixture = await makeStoreFixture()
      const { engine } = fixture
      const { batchWrite } = db(fixture)
      db(fixture).batchWrite = async batch => {
        db(fixture).batchWrite = batchWrite
        engine.addTransaction(null, makeTx({ tokenId: null, txid: '0xlate' }))
        engine.walletLocalData.blockHeight = 19000123
        engine.walletLocalDataDirty = true
        await batchWrite(batch)
      }
      engine.addTransaction(null, makeTx({ tokenId: null, txid: '0xfirst' }))
      engine.walletLocalData.blockHeight = 19000001
      await engine.save()
      expect(engine.walletLocalDataDirty).equals(true)
      expect(engine.dirtyTxids.size).equals(1)

      // The state on disk is the one the saved transactions belong to:
      const between = await fixture.restart()
      expect(between.walletLocalData.blockHeight).equals(19000001)

      await engine.save()
      expect((await db(fixture).getTxs()).length).equals(2)
      const after = await fixture.restart()
      expect(after.walletLocalData.blockHeight).equals(19000123)
    })
  })

  it('saves again after a write that failed', async function () {
    const txDatabase = await makeMemoryTxDatabase({
      walletId: WALLET_ID,
      pluginId: 'ethereum'
    })
    let broken = false
    const fixture = await makeStoreFixture({
      txDatabase: overrideDatabase(txDatabase, {
        batchWrite: async batch => {
          if (broken) throw new Error('disk full')
          await txDatabase.batchWrite(batch)
        },
        putRows: async rows => {
          if (broken) throw new Error('disk full')
          await txDatabase.putRows(rows)
        }
      })
    })

    broken = true
    fixture.engine.addTransaction(null, makeTx({ tokenId: null }))
    fixture.engine.walletLocalData.blockHeight = 19000123
    fixture.engine.walletLocalDataDirty = true
    await fixture.engine.save()
    expect((await txDatabase.getTxs()).length).equals(0)
    expect(fixture.engine.walletLocalDataDirty).equals(true)

    broken = false
    await fixture.engine.save()
    expect((await txDatabase.getTxs()).length).equals(1)
    expect(fixture.engine.walletLocalDataDirty).equals(false)
    const engine = await fixture.restart()
    expect(engine.walletLocalData.blockHeight).equals(19000123)
  })

  it('refuses to start when its first state cannot be saved', async function () {
    const txDatabase = await makeMemoryTxDatabase({
      walletId: WALLET_ID,
      pluginId: 'ethereum'
    })
    let error: unknown
    await makeStoreFixture({
      txDatabase: overrideDatabase(txDatabase, {
        putRows: async () => {
          throw new Error('disk full')
        }
      })
    }).catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('disk full')
  })

  it('refuses to start without a database, naming it', async function () {
    let error: unknown
    await makeStoreFixture({ txDatabase: undefined }).catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('transaction database')
  })
})

describe('engine state', function () {
  it('round-trips through its row', async function () {
    const fixture = await makeStoreFixture()
    fixture.engine.walletLocalData.blockHeight = 19000123
    fixture.engine.walletLocalData.totalBalances[''] = '4200000000000000000'
    fixture.engine.walletLocalData.lastTransactionQueryHeight[TOKEN_ID] = 777
    fixture.engine.walletLocalDataDirty = true
    await fixture.engine.save()

    const engine = await fixture.restart()
    expect(engine.walletLocalData.blockHeight).equals(19000123)
    expect(engine.walletLocalData.totalBalances['']).equals(
      '4200000000000000000'
    )
    expect(engine.walletLocalData.lastTransactionQueryHeight[TOKEN_ID]).equals(
      777
    )
  })

  it('imports state that is already on disk', async function () {
    const fixture = await makeStoreFixture({
      legacyState: {
        blockHeight: 18000000,
        lastAddressQueryHeight: 17999000,
        otherData: { lastQueryCursor: 'abc' }
      }
    })

    expect(fixture.engine.walletLocalData.blockHeight).equals(18000000)
    await fixture.engine.save()

    // And a restart reads the row, not the file:
    const [result] = await db(fixture).getRows([
      { table: 'meta', keys: ['wallet'] }
    ])
    expect(result.rows.length).equals(1)

    const engine = await fixture.restart()
    expect(engine.walletLocalData.lastAddressQueryHeight).equals(17999000)
    expect(engine.walletLocalData.otherData).deep.equals({
      lastQueryCursor: 'abc'
    })
  })
})

describe('chain documents', function () {
  /** What core puts on top of a transaction the user has edited. */
  const makeOverlaid = async (): Promise<EdgeTxDatabase> => {
    const txDatabase = await makeMemoryTxDatabase({
      walletId: WALLET_ID,
      pluginId: 'ethereum'
    })
    const overlay = (txs: EdgeTx[]): EdgeTx[] =>
      txs.map(tx => ({
        ...tx,
        date: '2020-01-01T00:00:00.000Z',
        tokenData: new Map([[null, { metadata: { name: 'My shop' } }]])
      }))
    return overrideDatabase(txDatabase, {
      getTxs: async opts => overlay(await txDatabase.getTxs(opts)),
      getTxPage: async opts => {
        const page = await txDatabase.getTxPage(opts)
        return { ...page, transactions: overlay(page.transactions) }
      }
    })
  }

  for (const seenTxCheckpoint of [undefined, '0']) {
    const when = seenTxCheckpoint == null ? 'full' : 'warm'

    it(`loads what the chain reported, without the user's edits, on a ${when} start`, async function () {
      const fixture = await makeStoreFixture({
        txDatabase: await makeOverlaid()
      })
      const unsettled = makeTx({ tokenId: null, blockHeight: 0 })
      fixture.engine.addTransaction(null, unsettled)
      await fixture.engine.save()

      const engine = await fixture.restart({ seenTxCheckpoint })
      const [tx] = engine.transactionList['']
      expect(tx.date).equals(unsettled.date)
      expect(tx.metadata).equals(undefined)

      // So the same report from the network is no change:
      engine.addTransaction(null, unsettled)
      expect(engine.dirtyTxids.size).equals(0)
    })
  }

  for (const [field, value] of [
    ['blockHeight', '"high"'],
    ['date', '"yesterday"'],
    ['isSend', '"yes"'],
    ['memos', '"hello"'],
    ['ourReceiveAddresses', 'null']
  ]) {
    it(`logs and skips one with a damaged ${field}`, async function () {
      const { log, errors } = makeRecordingLog()
      const fixture = await makeStoreFixture({ log })
      fixture.engine.addTransaction(null, makeTx({ tokenId: null }))
      fixture.engine.addTransaction(
        null,
        makeTx({ tokenId: null, txid: '0xa' })
      )
      await fixture.engine.save()

      // The core refuses to store one like this, so change it on the way out:
      const { runSql } = db(fixture)
      Object.assign(db(fixture), {
        runSql: async (...args: Parameters<typeof runSql>) => {
          const rows = await runSql<{ txid: string; doc?: string }>(...args)
          return rows.map(row =>
            row.doc == null || row.txid !== '0xdeadbeef'
              ? row
              : {
                  ...row,
                  doc: JSON.stringify({
                    ...JSON.parse(row.doc),
                    [field]: JSON.parse(value)
                  })
                }
          )
        }
      })
      const engine = await fixture.restart()
      expect(engine.transactionList[''].map(tx => tx.txid)).deep.equals(['0xa'])
      expect(errors.length).equals(1)
      expect(errors[0]).includes('0xdeadbeef')
    })
  }

  it('stores nothing the user chose for a transaction they sent', async function () {
    const fixture = await makeStoreFixture()
    await fixture.engine.saveTx(
      makeTx({
        tokenId: null,
        metadata: { name: 'My shop' },
        savedAction: {
          actionType: 'fiat',
          orderId: 'order-1',
          isEstimate: false
        } as any, // Only its presence matters
        swapData: { orderId: 'swap-1' } as any // Likewise
      })
    )
    await fixture.engine.save()

    const [row] = await db(fixture).runSql<{ doc: string }>`
      SELECT json(doc) AS doc FROM ${db(fixture).tx_chain}`
    expect(row.doc).includes('0xdeadbeef')
    expect(row.doc).not.includes('My shop')
    expect(row.doc).not.includes('order-1')
    expect(row.doc).not.includes('swap-1')
  })
})

describe('a full transaction list', function () {
  const LIMIT = 2500
  const START = 1717000000
  const txid = (i: number): string => `0x${i.toString(16)}`

  /**
   * A wallet with one more settled transaction than memory holds, with the
   * engine's own detail of them or without.
   */
  async function makeFull(
    hasDetail = true
  ): Promise<{ engine: TestEngine; fixture: Fixture }> {
    const fixture = await makeStoreFixture()
    const split = Array.from({ length: LIMIT + 1 }, (_, i) =>
      splitTransaction(
        [['', makeTx({ tokenId: null, txid: txid(i), date: START + i })]],
        'ethereum'
      )
    )
    await db(fixture).batchWrite({
      saveTxs: split.flatMap(item => item.txs),
      putRows: hasDetail
        ? [{ table: 'txDetail', rows: split.map(item => item.detail) }]
        : []
    })
    return { engine: await fixture.restart(), fixture }
  }

  it('takes a new transaction, and drops the oldest from memory alone', async function () {
    this.timeout(20000)
    const { engine, fixture } = await makeFull()
    const added = makeTx({ tokenId: null, txid: '0xnew', date: START + 9999 })
    engine.addTransaction(null, added)
    await engine.save()

    const list = engine.transactionList['']
    expect(list.length).equals(LIMIT)
    expect(list[0].txid).equals('0xnew')
    expect(list[LIMIT - 1].txid).equals(txid(2))
    expect(engine.txIdMap[''].new).equals(0)
    expect(engine.txIdMap['']).not.has.property('1')
    expect((await db(fixture).getTxs()).length).equals(LIMIT + 2)
  })

  it('does not trim for each new transaction', async function () {
    this.timeout(20000)
    const { engine } = await makeFull()
    const raw = engine as any
    let trims = 0
    const trimTransactions = raw.trimTransactions.bind(engine)
    raw.trimTransactions = (safeTokenId: string) => {
      ++trims
      trimTransactions(safeTokenId)
    }
    for (let i = 0; i < 1000; ++i) {
      engine.addTransaction(
        null,
        makeTx({ tokenId: null, txid: `0xnew${i}`, date: START + 9999 + i })
      )
    }
    expect(trims).most(5)
    await engine.save()
    expect(engine.transactionList[''].length).equals(LIMIT)
    expect(engine.transactionList[''][0].txid).equals('0xnew999')
  })

  it('ignores a repeat of a transaction it holds on disk only', async function () {
    this.timeout(20000)
    const { engine } = await makeFull()
    engine.addTransaction(
      null,
      makeTx({ tokenId: null, txid: txid(0), date: START })
    )
    expect(engine.dirtyTxids.size).equals(0)
    expect(engine.transactionList[''].length).equals(LIMIT)
  })

  it('takes a repeat of one the core stored without its detail', async function () {
    this.timeout(20000)
    const { engine, fixture } = await makeFull(false)
    const repeat = makeTx({
      tokenId: null,
      txid: txid(0),
      date: START,
      otherParams: { nonce: 7 }
    })
    engine.addTransaction(null, repeat)
    await engine.save()
    const [detail] = await db(fixture).getRows([
      { table: 'txDetail', keys: [txid(0)] }
    ])
    const { assets } = detail.rows[0] as TxDetail
    expect(assets[''].otherParams).deep.equals({ nonce: 7 })

    // Now that it is saved, another repeat is ignored:
    engine.addTransaction(null, repeat)
    expect(engine.dirtyTxids.size).equals(0)
  })
})

describe('a first sync past the limit', function () {
  const LIMIT = 2500
  const COUNT = 20000

  for (const order of ['newest', 'oldest']) {
    it(`stays linear, and stores everything, ${order} first`, async function () {
      this.timeout(120000)
      const fixture = await makeStoreFixture()
      const { engine } = fixture
      const raw = engine as any
      let sorts = 0
      const sortTransactions = raw.sortTransactions.bind(engine)
      raw.sortTransactions = (tokenId: string) => {
        if (engine.transactionList[tokenId].length > LIMIT) ++sorts
        sortTransactions(tokenId)
      }

      for (let i = 0; i < COUNT; ++i) {
        const date = 1717000000 + (order === 'newest' ? COUNT - i : i)
        engine.addTransaction(
          null,
          makeTx({ tokenId: null, txid: `0x${date.toString(16)}`, date })
        )
      }
      // One each time the list grows by another limit:
      expect(sorts).most(COUNT / LIMIT)
      const list = engine.transactionList['']
      expect(list.length).equals(COUNT)
      const isIndexed = (tx: EdgeTransaction, i: number): boolean =>
        engine.txIdMap[''][tx.txid.replace('0x', '')] === i
      expect(list.every(isIndexed)).equals(true)

      await engine.save()
      expect((await db(fixture).getTxs()).length).equals(COUNT)
      const kept = engine.transactionList['']
      expect(kept.map(tx => tx.date)).deep.equals(
        Array.from({ length: LIMIT }, (_, i) => kept[0].date - i)
      )
      expect(kept[0].date).equals(
        1717000000 + (order === 'newest' ? COUNT : COUNT - 1)
      )
      expect(kept.every(isIndexed)).equals(true)
      expect(engine.walletLocalData.numTransactions['']).equals(LIMIT)
    })
  }

  it('stores what a running save has yet to write', async function () {
    this.timeout(120000)
    const fixture = await makeStoreFixture()
    const { engine } = fixture
    const total = 9000
    const add = (from: number, to: number): void => {
      for (let i = from; i < to; ++i) {
        engine.addTransaction(
          null,
          makeTx({
            tokenId: null,
            txid: `0x${i.toString(16)}`,
            date: 1717000000 + i
          })
        )
      }
    }
    add(0, LIMIT)

    // The rest arrives while the save writes its first batch:
    const { batchWrite } = db(fixture)
    db(fixture).batchWrite = async batch => {
      db(fixture).batchWrite = batchWrite
      add(LIMIT, total)
      await batchWrite(batch)
    }
    await engine.save()
    await engine.save()
    expect((await db(fixture).getTxs()).length).equals(total)
    expect(engine.transactionList[''].length).equals(LIMIT)
  })

  it('keeps what the database refused', async function () {
    this.timeout(60000)
    const fixture = await makeStoreFixture()
    const { engine } = fixture
    const { batchWrite } = db(fixture)
    const oldest = '0x1'
    Object.assign(db(fixture), {
      batchWrite: async (batch: Parameters<typeof batchWrite>[0]) => {
        if (batch.saveTxs?.some(tx => tx.txid === oldest) === true) {
          throw new Error('refused')
        }
        await batchWrite(batch)
      }
    })
    for (let i = 1; i <= LIMIT + 5; ++i) {
      engine.addTransaction(
        null,
        makeTx({ tokenId: null, txid: `0x${i.toString(16)}`, date: i })
      )
    }
    await engine.save()
    const txids = engine.transactionList[''].map(tx => tx.txid)
    expect(txids.length).equals(LIMIT)
    expect(txids).includes(oldest)
  })
})

describe('store logs', function () {
  it('says when saves work again, and how many failed', async function () {
    const lines: string[] = []
    const log = Object.assign((...args: unknown[]) => {
      lines.push(args.map(String).join(' '))
    }, fakeLog)
    const fixture = await makeStoreFixture({ log })
    const { engine } = fixture
    const { batchWrite, putRows } = db(fixture)
    const fail = async (): Promise<void> => {
      throw new Error('disk full')
    }
    Object.assign(db(fixture), { batchWrite: fail, putRows: fail })
    engine.walletLocalDataDirty = true
    await engine.save()
    await engine.save()

    Object.assign(db(fixture), { batchWrite, putRows })
    await engine.save()
    engine.walletLocalDataDirty = true
    await engine.save()
    expect(
      lines.filter(line => line.startsWith('Saved the wallet'))
    ).deep.equals(['Saved the wallet after 2 failed saves'])
  })

  it('counts the stored transactions of a token nothing names', async function () {
    const { log, warnings } = makeRecordingLog()
    const fixture = await makeStoreFixture({ log })
    const gone = 'f'.repeat(40)
    const split = ['0x1', '0x2'].map(txid =>
      splitTransaction(
        [[gone, makeTx({ tokenId: gone, txid, currencyCode: 'GONE' })]],
        'ethereum'
      )
    )
    await db(fixture).batchWrite({ saveTxs: split.flatMap(item => item.txs) })

    await fixture.restart()
    expect(warnings.filter(line => line.startsWith('Left out'))).deep.equals([
      `Left out 2 stored transactions of ${gone}, which is not a token here`
    ])
  })
})
