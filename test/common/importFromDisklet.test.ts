import { expect } from 'chai'
import { Disklet, makeMemoryDisklet } from 'disklet'
import { EdgeLog, EdgeTxDatabase, makeMemoryTxDatabase } from 'edge-core-js'
import { describe, it } from 'mocha'

import {
  IMPORT_KEY,
  importFromDisklet,
  ImportFromDiskletOptions
} from '../../src/common/importFromDisklet'
import {
  DATA_STORE_FILE,
  TRANSACTION_STORE_FILE,
  TXID_LIST_FILE,
  TXID_MAP_FILE
} from '../../src/common/types'
import { makeStoreFixture, makeTx, TOKEN_ID, WALLET_ID } from './txStoreFixture'

/**
 * A wallet's JSON files, moved into its rows once, before the engine loads.
 */

interface Line {
  level: 'info' | 'warn' | 'error'
  text: string
}

function makeRecordingLog(): { log: EdgeLog; lines: Line[] } {
  const lines: Line[] = []
  const record =
    (level: Line['level']) =>
    (...args: unknown[]): void => {
      lines.push({ level, text: args.map(String).join(' ') })
    }
  const log = Object.assign(record('info'), {
    breadcrumb: () => {},
    crash: () => {},
    warn: record('warn'),
    error: record('error')
  })
  return { log, lines }
}

/** Only the lines this import writes. */
const importLines = (lines: Line[]): Line[] =>
  lines.filter(
    line =>
      line.text.startsWith('Imported ') ||
      line.text.startsWith('Could not import ')
  )

/** A disklet that throws on any read, to prove nothing reads it. */
const noReads = (disklet: Disklet): Disklet => ({
  ...disklet,
  getText: async path => {
    throw new Error(`Read ${path}`)
  },
  getData: async path => {
    throw new Error(`Read ${path}`)
  },
  list: async path => {
    throw new Error(`Listed ${path ?? ''}`)
  }
})

async function hasMarker(txDatabase: EdgeTxDatabase): Promise<boolean> {
  const [result] = await txDatabase.getRows([
    { table: 'meta', keys: [IMPORT_KEY] }
  ])
  return result.rows[0] != null
}

async function freshDatabase(): Promise<EdgeTxDatabase> {
  return await makeMemoryTxDatabase({
    walletId: WALLET_ID,
    pluginId: 'ethereum'
  })
}

/** The four files, as an engine before the database left them. */
async function writeLegacyFiles(
  disklet: Disklet,
  lists: { [key: string]: unknown[] },
  state?: object
): Promise<void> {
  const ids = Object.fromEntries(
    Object.entries(lists).map(([key, txs]) => [
      key,
      txs.map(tx => (tx as { txid: string }).txid)
    ])
  )
  await disklet.setText(TRANSACTION_STORE_FILE, JSON.stringify(lists))
  await disklet.setText(TXID_LIST_FILE, JSON.stringify(ids))
  await disklet.setText(
    TXID_MAP_FILE,
    JSON.stringify(
      Object.fromEntries(
        Object.entries(ids).map(([key, list]) => [
          key,
          Object.fromEntries(list.map((txid, i) => [txid, i]))
        ])
      )
    )
  )
  if (state != null) {
    await disklet.setText(DATA_STORE_FILE, JSON.stringify(state))
  }
}

const legacyTxs = [
  makeTx({ tokenId: null, txid: '0xa', date: 1717000003 }),
  makeTx({ tokenId: null, txid: '0xb', date: 1717000002 }),
  makeTx({ tokenId: null, txid: '0xc', date: 1717000001 })
]

const legacyState = {
  blockHeight: 18000000,
  lastAddressQueryHeight: 17999000,
  otherData: { lastQueryCursor: 'abc' }
}

/** The import on its own, with no engine to run it. */
async function runImport(
  disklet: Disklet,
  txDatabase: EdgeTxDatabase,
  overrides: Partial<ImportFromDiskletOptions> = {}
): Promise<void> {
  await importFromDisklet({
    txDatabase,
    legacyDisklet: disklet,
    log: makeRecordingLog().log,
    pluginId: 'ethereum',
    tokenKeyFor: () => undefined,
    isTokenId: () => false,
    ...overrides
  })
}

/** Imports one transaction, then dies: nothing after it reaches the disk. */
async function runKilledImport(
  disklet: Disklet,
  txDatabase: EdgeTxDatabase,
  overrides: Partial<ImportFromDiskletOptions> = {}
): Promise<void> {
  let writes = 0
  const kill = (): void => {
    if (writes > 0) throw new Error('killed')
  }
  let error: unknown
  await runImport(
    disklet,
    {
      ...txDatabase,
      batchWrite: async batch => {
        kill()
        await txDatabase.batchWrite(batch)
        writes++
      },
      putRows: async rows => {
        kill()
        await txDatabase.putRows(rows)
      }
    },
    { ...overrides, chunkSize: 1 }
  ).catch((e: unknown) => {
    error = e
  })
  expect(String(error)).includes('killed')
}

describe('importFromDisklet', function () {
  it('imports every transaction, the state and its otherData', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
    const txDatabase = await freshDatabase()
    const { log, lines } = makeRecordingLog()

    const { engine } = await makeStoreFixture({ disklet, txDatabase, log })

    // As many as the file held:
    expect(engine.getNumTransactions({ tokenId: null })).equals(3)
    expect(engine.walletLocalData.blockHeight).equals(18000000)
    expect(engine.otherData).deep.equals({ lastQueryCursor: 'abc' })
    expect(await hasMarker(txDatabase)).equals(true)
    expect(importLines(lines)).deep.equals([
      { level: 'info', text: 'Imported 3 transactions from disk' }
    ])
  })

  it('reads no file once the marker is there', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
    const txDatabase = await freshDatabase()
    await makeStoreFixture({ disklet, txDatabase })

    const { log, lines } = makeRecordingLog()
    const { engine } = await makeStoreFixture({
      disklet,
      txDatabase,
      log,
      wrapDisklet: noReads
    })
    expect(engine.getNumTransactions({ tokenId: null })).equals(3)
    expect(engine.walletLocalData.blockHeight).equals(18000000)
    expect(importLines(lines)).deep.equals([])
  })

  it('marks a wallet with no files, so it never looks again', async function () {
    const txDatabase = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    await makeStoreFixture({ txDatabase, log })
    expect(await hasMarker(txDatabase)).equals(true)
    expect(importLines(lines)).deep.equals([])

    const { engine } = await makeStoreFixture({
      txDatabase,
      wrapDisklet: noReads
    })
    expect(engine.getNumTransactions({ tokenId: null })).equals(0)
  })

  it('finishes on the next start after a kill mid-import', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
    const txDatabase = await freshDatabase()

    await runKilledImport(disklet, txDatabase)
    expect(await hasMarker(txDatabase)).equals(false)
    expect((await txDatabase.getTxs()).length).equals(1)

    const { engine } = await makeStoreFixture({ disklet, txDatabase })
    expect(await hasMarker(txDatabase)).equals(true)
    expect((await txDatabase.getTxs()).length).equals(3)
    expect(engine.getNumTransactions({ tokenId: null })).equals(3)
    expect(engine.walletLocalData.blockHeight).equals(18000000)
  })

  it('leaves the state the engine wrote after a partial import', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
    const txDatabase = await freshDatabase()

    await runKilledImport(disklet, txDatabase)

    // What the killed session's engine wrote, newer than any file:
    await txDatabase.putRows([
      {
        table: 'meta',
        rows: [
          { id: 'wallet', wallet: { ...legacyState, blockHeight: 19000000 } }
        ]
      }
    ])
    const { engine } = await makeStoreFixture({ disklet, txDatabase })
    expect(engine.walletLocalData.blockHeight).equals(19000000)
  })

  it('imports nothing after a resync, even with the marker lost', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
    const txDatabase = await freshDatabase()
    const fixture = await makeStoreFixture({ disklet, txDatabase })

    // The fixture's disklet is read-only, so this writes no file:
    await fixture.engine.resync()
    expect((await txDatabase.getTxs()).length).equals(0)
    expect(await txDatabase.findRows('txDetail', {})).deep.equals([])
    // And all four are gone:
    expect(await disklet.list('txEngineFolder')).deep.equals({})

    const engine = await fixture.restart()
    expect(engine.getNumTransactions({ tokenId: null })).equals(0)

    // What a table version bump does to the marker and the state:
    await txDatabase.removeRows([
      { table: 'meta', keys: [IMPORT_KEY, 'wallet'] }
    ])
    const bumped = await fixture.restart()
    expect(bumped.getNumTransactions({ tokenId: null })).equals(0)
    expect(bumped.otherData).deep.equals({})
    expect(bumped.walletLocalData.blockHeight).equals(0)
  })

  it('starts through a torn transaction file, and reads it no more', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
    await disklet.setText(TRANSACTION_STORE_FILE, '{"": [{"txid": "0xa", "nat')
    const txDatabase = await freshDatabase()
    const { log, lines } = makeRecordingLog()

    const { engine } = await makeStoreFixture({ disklet, txDatabase, log })

    // The cursors in the other file say that history is stored, which it is
    // not, so the wallet starts over and the network fills it in:
    expect(engine.walletLocalData.blockHeight).equals(0)
    expect(engine.otherData).deep.equals({})
    expect(engine.getNumTransactions({ tokenId: null })).equals(0)
    expect(await hasMarker(txDatabase)).equals(true)

    const logged = importLines(lines)
    expect(logged.map(line => line.level)).deep.equals(['error'])
    expect(logged[0].text).includes(
      `Could not import 1 legacy entries, so the wallet syncs from the start: ${TRANSACTION_STORE_FILE}: SyntaxError`
    )

    // And the next start reads no file:
    await makeStoreFixture({ disklet, txDatabase, wrapDisklet: noReads })
  })

  it('stops when the disk fails, and imports on the next start', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
    const diskError = new Error('EIO')

    const failOn = (broken: string): Disklet => ({
      ...disklet,
      getText: async path => {
        if (path === broken) throw diskError
        return await disklet.getText(path)
      }
    })
    const broken: Disklet[] = [
      { ...disklet, list: async () => await Promise.reject(diskError) },
      failOn(DATA_STORE_FILE),
      failOn(TRANSACTION_STORE_FILE)
    ]
    for (const legacyDisklet of broken) {
      const txDatabase = await freshDatabase()
      const { log, lines } = makeRecordingLog()
      let caught: unknown
      await makeStoreFixture({
        disklet,
        txDatabase,
        log,
        wrapDisklet: () => legacyDisklet
      }).catch((error: unknown) => {
        caught = error
      })
      expect(caught).equals(diskError)
      expect(await hasMarker(txDatabase)).equals(false)
      expect(await txDatabase.getTxs()).deep.equals([])
      expect(
        lines.filter(line => line.text.startsWith('Could not read '))
      ).satisfies(
        (found: Line[]) =>
          found.length === 1 &&
          found[0].level === 'error' &&
          found[0].text.endsWith('on attempt 1 of 3: Error: EIO')
      )

      const { engine } = await makeStoreFixture({ disklet, txDatabase })
      expect(engine.getNumTransactions({ tokenId: null })).equals(3)
      expect(engine.walletLocalData.blockHeight).equals(18000000)
      expect(await hasMarker(txDatabase)).equals(true)
    }
  })

  it('names the file it could not read when the database fails too', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
    const txDatabase = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    let caught: unknown
    await runImport(
      {
        ...disklet,
        getText: async () => {
          throw new Error('EIO')
        }
      },
      {
        ...txDatabase,
        putRows: async () => {
          throw new Error('disk full')
        }
      },
      { log }
    ).catch((error: unknown) => {
      caught = error
    })
    expect(String(caught)).includes('disk full')
    expect(lines.map(line => line.text)).deep.equals([
      `Could not read ${DATA_STORE_FILE} on attempt 1 of 3: Error: EIO`
    ])
  })

  it('starts without a file that never becomes readable', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
    const txDatabase = await freshDatabase()
    const wrapDisklet = (inner: Disklet): Disklet => ({
      ...inner,
      getText: async path => {
        if (path === TRANSACTION_STORE_FILE) throw new Error('EIO')
        return await inner.getText(path)
      }
    })

    // The count is a row, so it lasts from one start to the next:
    for (let attempt = 1; attempt < 3; ++attempt) {
      let error: unknown
      await makeStoreFixture({ disklet, txDatabase, wrapDisklet }).catch(
        (e: unknown) => {
          error = e
        }
      )
      expect(String(error)).includes('EIO')
      expect(await hasMarker(txDatabase)).equals(false)
    }

    const { log, lines } = makeRecordingLog()
    const { engine } = await makeStoreFixture({
      disklet,
      txDatabase,
      log,
      wrapDisklet
    })
    expect(await hasMarker(txDatabase)).equals(true)
    expect(engine.walletLocalData.blockHeight).equals(0)
    expect(importLines(lines).map(line => line.text)).deep.equals([
      `Could not import 1 legacy entries, so the wallet syncs from the start: ${TRANSACTION_STORE_FILE}: Error: EIO`
    ])
    expect(await txDatabase.findRows('meta', {})).satisfies((rows: unknown[]) =>
      rows.every(row => (row as { id: string }).id !== 'importAttempts')
    )
  })

  it('leaves out a transaction the core refuses, and keeps the rest', async function () {
    const disklet = makeMemoryDisklet()
    const refused = { ...legacyTxs[1], blockHeight: 'high' }
    await writeLegacyFiles(
      disklet,
      { '': [legacyTxs[0], refused, legacyTxs[2]] },
      legacyState
    )
    const txDatabase = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    const { engine } = await makeStoreFixture({ disklet, txDatabase, log })

    expect(engine.transactionList[''].map(tx => tx.txid)).deep.equals([
      '0xa',
      '0xc'
    ])
    expect(await hasMarker(txDatabase)).equals(true)
    // The network has to bring it back, so the cursors start over:
    expect(engine.walletLocalData.blockHeight).equals(0)

    const logged = importLines(lines)
    expect(logged[0]).deep.equals({
      level: 'info',
      text: 'Imported 2 transactions from disk'
    })
    expect(logged[1].level).equals('error')
    expect(logged[1].text).includes(
      'Could not import 1 legacy entries, so the wallet syncs from the start: 0xb: '
    )
  })

  it('stops when the database fails, and marks nothing', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
    const txDatabase = await freshDatabase()
    const broken = async (): Promise<void> => {
      throw new Error('disk full')
    }
    let error: unknown
    await runImport(disklet, {
      ...txDatabase,
      batchWrite: broken,
      putRows: broken
    }).catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('disk full')
    expect(await hasMarker(txDatabase)).equals(false)
  })

  it('changes each transaction before it is stored', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, {
      '': [makeTx({ tokenId: null, ourReceiveAddresses: ['secret'] })]
    })
    const txDatabase = await freshDatabase()
    await runImport(disklet, txDatabase, {
      prepareTransaction: tx => ({ ...tx, ourReceiveAddresses: [] })
    })
    expect((await txDatabase.getTxs()).length).equals(1)
    expect(JSON.stringify(await txDatabase.getTxs())).not.includes('secret')
    expect(
      JSON.stringify(await txDatabase.findRows('txDetail', {}))
    ).not.includes('secret')
  })

  it('maps a file keyed by currency code onto token ids', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, {
      ETH: [makeTx({ tokenId: null, txid: '0xeth' })],
      USDC: [makeTx({ tokenId: TOKEN_ID, txid: '0xusdc' })],
      GONE: [makeTx({ tokenId: null, txid: '0xgone' })]
    })
    await disklet.setText(DATA_STORE_FILE, JSON.stringify(legacyState))
    const txDatabase = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    const { engine } = await makeStoreFixture({ disklet, txDatabase, log })

    expect(engine.transactionList[''].map(tx => tx.txid)).deep.equals(['0xeth'])
    expect(engine.transactionList[TOKEN_ID].map(tx => tx.txid)).deep.equals([
      '0xusdc'
    ])
    // No sync can bring back a token this wallet does not know, so the
    // cursors stay, but the log says what was left behind:
    expect(engine.walletLocalData.blockHeight).equals(18000000)
    expect(importLines(lines)).deep.equals([
      { level: 'info', text: 'Imported 2 transactions from disk' },
      {
        level: 'error',
        text: 'Could not import 1 transactions of GONE, which is not a token here'
      }
    ])
  })

  it('files a token under its id when the file has its address', async function () {
    const disklet = makeMemoryDisklet()
    const address = 'f410f5ndggqwe2re3zh2tvbs5ls4qlbxuauqvm3mdcbi'
    await writeLegacyFiles(disklet, {
      '': [makeTx({ tokenId: null, txid: '0x1' })],
      [address]: [makeTx({ tokenId: TOKEN_ID, txid: '0x1' })]
    })
    const txDatabase = await freshDatabase()
    const { engine } = await makeStoreFixture({ disklet, txDatabase })

    expect(engine.transactionList).to.have.all.keys('', TOKEN_ID)
    const [tx] = await txDatabase.getTxs()
    expect([...tx.nativeAmounts.keys()]).has.members([null, TOKEN_ID])
  })

  it('imports a file that holds token transactions alone', async function () {
    const disklet = makeMemoryDisklet()
    const unknownId = 'c02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
    await writeLegacyFiles(disklet, {
      // One id the wallet knows, on a transaction that does not name it, and
      // one that only the transaction names:
      [TOKEN_ID]: [makeTx({ tokenId: null, txid: '0x1' })],
      [unknownId]: [makeTx({ tokenId: unknownId, txid: '0x2' })]
    })
    const txDatabase = await freshDatabase()
    await makeStoreFixture({ disklet, txDatabase })

    const txs = await txDatabase.getTxs()
    expect(
      txs
        .map(tx => [tx.txid, ...tx.nativeAmounts.keys()])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])))
    ).deep.equals([
      ['0x1', TOKEN_ID],
      ['0x2', unknownId]
    ])
  })

  it('reports a transaction list that is not the expected shape', async function () {
    const disklet = makeMemoryDisklet()
    await disklet.setText(
      TRANSACTION_STORE_FILE,
      JSON.stringify({ '': 'nope', [TOKEN_ID]: [{ nativeAmount: '1' }] })
    )
    await disklet.setText(DATA_STORE_FILE, JSON.stringify({ blockHeight: 'x' }))
    const txDatabase = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    await makeStoreFixture({ disklet, txDatabase, log })

    expect(await hasMarker(txDatabase)).equals(true)
    const [logged, ...others] = importLines(lines)
    expect(others).deep.equals([])
    expect(logged.text).includes('Could not import 2 legacy entries')
    expect(logged.text).includes(`${TRANSACTION_STORE_FILE}: "": not a list`)
    expect(logged.text).includes(
      `${TRANSACTION_STORE_FILE}: "${TOKEN_ID}": a transaction has no txid`
    )

    await disklet.setText(TRANSACTION_STORE_FILE, '7')
    await txDatabase.removeRows([{ table: 'meta', keys: [IMPORT_KEY] }])
    const { log: again, lines: more } = makeRecordingLog()
    await makeStoreFixture({ disklet, txDatabase, log: again })
    expect(importLines(more).map(line => line.text)).deep.equals([
      `Could not import 1 legacy entries, so the wallet syncs from the start: ${TRANSACTION_STORE_FILE}: not an object`
    ])
  })

  it('starts through a state file that is not an object', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(disklet, { '': [makeTx({ tokenId: null })] })
    await disklet.setText(DATA_STORE_FILE, '7')
    const txDatabase = await freshDatabase()
    const { log, lines } = makeRecordingLog()
    const { engine } = await makeStoreFixture({ disklet, txDatabase, log })

    expect(engine.transactionList[''].length).equals(1)
    expect(engine.walletLocalData.blockHeight).equals(0)
    expect(await hasMarker(txDatabase)).equals(true)
    expect(importLines(lines).map(line => line.text)[1]).includes(
      `Could not import 1 legacy entries, so the wallet syncs from the start: ${DATA_STORE_FILE}`
    )
  })

  it('imports transactions an older engine saved, and skips one that will not convert', async function () {
    const disklet = makeMemoryDisklet()
    // Written before `networkFees`, `memos`, `ourReceiveAddresses`, `isSend`
    // and `tokenId` existed:
    const old = {
      txid: '0xold',
      currencyCode: 'ETH',
      date: 1600000000,
      blockHeight: 10000000,
      nativeAmount: '-5000',
      networkFee: '21',
      signedTx: '',
      walletId: WALLET_ID
    }
    const broken = { ...old, txid: '0xbroken', networkFees: [null] }
    await writeLegacyFiles(disklet, { '': [old, broken] })
    const txDatabase = await freshDatabase()
    const { log, lines } = makeRecordingLog()

    const { engine } = await makeStoreFixture({ disklet, txDatabase, log })

    const [tx] = engine.transactionList['']
    expect(engine.transactionList[''].length).equals(1)
    expect(tx.txid).equals('0xold')
    expect(tx.isSend).equals(true)
    expect(tx.networkFee).equals('21')
    expect(await hasMarker(txDatabase)).equals(true)
    expect(importLines(lines).map(line => line.text)).deep.equals([
      'Imported 1 transactions from disk',
      `Could not import 1 legacy entries, so the wallet syncs from the start: 0xbroken: TypeError: Cannot read properties of null (reading 'tokenId')`
    ])
  })

  it('drops the part of a unit an older engine recorded', async function () {
    const disklet = makeMemoryDisklet()
    await writeLegacyFiles(
      disklet,
      {
        '': [
          makeTx({ tokenId: null, txid: '0xa', nativeAmount: '-1000.75' }),
          makeTx({ tokenId: null, txid: '0xb', networkFee: '0.5' })
        ]
      },
      legacyState
    )
    const { engine } = await makeStoreFixture({ disklet })
    const amounts = engine.transactionList[''].map(tx => tx.nativeAmount)
    expect(amounts).includes('-1000')
    expect(engine.transactionList[''].length).equals(2)
    // Nothing was lost, so the state comes along:
    expect(engine.walletLocalData.blockHeight).equals(18000000)
  })

  describe('deleteAfterImport', function () {
    const files = async (disklet: Disklet): Promise<string[]> =>
      Object.keys(await disklet.list('txEngineFolder')).sort((a, b) =>
        a.localeCompare(b)
      )

    it('deletes only the files named, once the marker is down', async function () {
      const disklet = makeMemoryDisklet()
      await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
      const txDatabase = await freshDatabase()

      await runImport(disklet, txDatabase, {
        deleteAfterImport: [TRANSACTION_STORE_FILE]
      })
      expect(await hasMarker(txDatabase)).equals(true)
      expect((await txDatabase.getTxs()).length).equals(3)
      expect(await files(disklet)).deep.equals(
        [DATA_STORE_FILE, TXID_LIST_FILE, TXID_MAP_FILE].sort((a, b) =>
          a.localeCompare(b)
        )
      )
    })

    it('keeps every file when no deletion is asked for', async function () {
      const disklet = makeMemoryDisklet()
      await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
      await runImport(disklet, await freshDatabase())
      expect(await files(disklet)).includes(TRANSACTION_STORE_FILE)
    })

    it('keeps the file through a kill mid-import, and deletes it after', async function () {
      const disklet = makeMemoryDisklet()
      await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
      const txDatabase = await freshDatabase()

      await runKilledImport(disklet, txDatabase, {
        deleteAfterImport: [TRANSACTION_STORE_FILE]
      })
      expect(await files(disklet)).includes(TRANSACTION_STORE_FILE)

      await runImport(disklet, txDatabase, {
        deleteAfterImport: [TRANSACTION_STORE_FILE]
      })
      expect((await txDatabase.getTxs()).length).equals(3)
      expect(await files(disklet)).not.includes(TRANSACTION_STORE_FILE)
    })

    it('still starts when the delete fails, and deletes on a later load', async function () {
      const disklet = makeMemoryDisklet()
      await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
      const txDatabase = await freshDatabase()
      await runImport(
        {
          ...disklet,
          delete: async () => {
            throw new Error('EIO')
          }
        },
        txDatabase,
        { deleteAfterImport: [TRANSACTION_STORE_FILE] }
      )
      expect(await hasMarker(txDatabase)).equals(true)
      expect(await files(disklet)).includes(TRANSACTION_STORE_FILE)

      await runImport(disklet, txDatabase, {
        deleteAfterImport: [TRANSACTION_STORE_FILE]
      })
      expect(await files(disklet)).not.includes(TRANSACTION_STORE_FILE)
    })

    it('deletes on a later load when the marker landed but the delete did not', async function () {
      const disklet = makeMemoryDisklet()
      await writeLegacyFiles(disklet, { '': legacyTxs }, legacyState)
      const txDatabase = await freshDatabase()
      await runImport(disklet, txDatabase)
      expect(await files(disklet)).includes(TRANSACTION_STORE_FILE)

      await runImport(disklet, txDatabase, {
        deleteAfterImport: [TRANSACTION_STORE_FILE]
      })
      expect(await files(disklet)).not.includes(TRANSACTION_STORE_FILE)
      expect((await txDatabase.getTxs()).length).equals(3)
    })
  })

  it('fails to start without a database, naming it', async function () {
    let error: unknown
    await makeStoreFixture({ txDatabase: undefined }).catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('transaction database')
  })
})
