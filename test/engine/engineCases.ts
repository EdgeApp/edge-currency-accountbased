import { assert } from 'chai'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeSpendInfo,
  EdgeTokenId,
  EdgeTransaction,
  JsonObject
} from 'edge-core-js/types'

import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'

// Engine tests that are the same for every chain. Each chain's test file
// supplies a `ChainDriver`, which scripts the chain's servers.

/** The parts of a transaction that the app shows. */
export interface ExpectedTransaction {
  blockHeight: number
  confirmations: EdgeTransaction['confirmations']
  date: number
  isSend: boolean
  nativeAmount: string
  networkFee: string
  ourReceiveAddresses: string[]
  parentNetworkFee?: string
  txid: string
}

export interface ExpectedAsset {
  balance: string
  tokenId: EdgeTokenId
  /** Newest first. */
  transactions: ExpectedTransaction[]
}

/** What `ChainSession.gain` adds to the wallet. */
export interface ExpectedGain {
  /** The asset's balance afterwards. */
  balance: string
  tokenId: EdgeTokenId
  /** Missing on a chain whose engine has no source of transactions. */
  transaction?: ExpectedTransaction
}

export interface SendCase {
  /**
   * Reads a signed transaction without the engine's help. If the chain's SDK
   * signs inside `broadcastTx`, it reads what that would hand to the SDK, or
   * calls it on an engine whose SDK is a fake.
   */
  decode: (
    transaction: EdgeTransaction,
    engine: CurrencyEngine<any, any, any>
  ) => unknown
  expected: {
    /** What `decode` returns. */
    signed: unknown
    nativeAmount: string
    networkFee: string
    parentNetworkFee?: string
    /** The `sdkCalls` of `makeSpend`, `signTx` and `decode`. */
    sdkCalls?: string[]
  }
  spendInfo: EdgeSpendInfo
}

/** One engine and its scripted server, which a single test uses. */
export interface ChainSession {
  /** Kills the engine, and restores whatever `make` replaced. */
  close: () => Promise<void>
  engine: CurrencyEngine<any, any, any>
  /** Adds an incoming transaction to the server and raises the balance. */
  gain: () => void
  privateKeys: JsonObject
  /** The pass that finds a gain, if that is not `sync`. */
  push?: () => Promise<void>
  /**
   * The calls to the chain's native SDK that act on its wallet, oldest first.
   * Missing on a chain with no SDK.
   */
  sdkCalls?: string[]
  /** Runs one full pass, and ends when the engine has all of its results. */
  sync: () => Promise<void>
  /** Every request that the script has no answer for. */
  unexpectedRequests: string[]
}

export interface ChainDriver<Session extends ChainSession = ChainSession> {
  /** What the engine holds after its first sync. */
  expected: ExpectedAsset[]
  expectedGain: ExpectedGain
  /** The `sdkCalls` of a resync and the sync after it. */
  expectedRescan?: string[]
  /**
   * Builds an engine that is not started, and a server that already has the
   * expected transactions and balances.
   */
  make: (callbacks: EdgeCurrencyEngineCallbacks) => Promise<Session>
}

/** What an engine reported to the core. */
interface EngineReports {
  balances: Array<{ balance: string; tokenId: EdgeTokenId }>
  syncRatios: number[]
  transactions: Array<{
    isNew: boolean
    tokenId: EdgeTokenId
    transaction: ExpectedTransaction
  }>
}

const FALSE_BALANCE = '1'
const FALSE_TXID = `0x${'f'.repeat(64)}`

const openSessions: ChainSession[] = []

/**
 * Closes every session a test opened, newest first, so that each one restores
 * what it replaced. Call it from `afterEach`.
 */
export async function closeSessions(): Promise<void> {
  for (const session of openSessions.splice(0).reverse()) await session.close()
}

/** The first sync lists the expected transactions and balances. */
export async function checkHistory(driver: ChainDriver): Promise<void> {
  const { reports, session } = await openSession(driver)
  await syncAndCheck(session, driver, reports)
  assertNoUnexpectedRequests(session)
}

/** A new transaction is reported once, and nothing else is reported again. */
export async function checkReceive(driver: ChainDriver): Promise<void> {
  const { balance, tokenId, transaction } = driver.expectedGain
  const { reports, session } = await openSession(driver)
  await syncAndCheck(session, driver, reports)

  clearReports(reports)
  session.gain()
  await (session.push ?? session.sync)()

  assert.deepEqual(
    reports.transactions,
    transaction == null ? [] : [{ isNew: true, tokenId, transaction }]
  )
  const balances = reports.balances.filter(row => row.tokenId === tokenId)
  assert.deepEqual(balances.pop(), { balance, tokenId })
  assert.equal(session.engine.getBalance({ tokenId }), balance)
  assertNoUnexpectedRequests(session)
}

/** A resync drops what the server does not have and brings back the rest. */
export async function checkResync(driver: ChainDriver): Promise<void> {
  const { reports, session } = await openSession(driver)
  const { engine } = session
  await syncAndCheck(session, driver, reports)

  for (const { tokenId } of driver.expected) {
    engine.addTransaction(tokenId, makeFalseTransaction(engine, tokenId))
    engine.updateBalance(tokenId, FALSE_BALANCE)
  }
  // Without these in place, the resync would have nothing to wipe:
  for (const asset of await readAssets(session, driver)) {
    assert.include(
      asset.transactions.map(({ txid }) => txid),
      FALSE_TXID
    )
    assert.equal(asset.balance, FALSE_BALANCE)
  }

  clearReports(reports)
  session.sdkCalls?.splice(0)
  await engine.resyncBlockchain()
  await session.sync()
  assert.deepEqual(session.sdkCalls, driver.expectedRescan)
  assert.deepEqual(await readAssets(session, driver), driver.expected)
  assert.equal(reports.syncRatios.pop(), 1)
  assertNoUnexpectedRequests(session)
}

/** A spend is built and signed with the right contents. It is not broadcast. */
export async function checkSend(
  driver: ChainDriver,
  sendCase: SendCase
): Promise<void> {
  const { decode, expected, spendInfo } = sendCase
  const { reports, session } = await openSession(driver)
  const { engine, privateKeys } = session
  await syncAndCheck(session, driver, reports)

  session.sdkCalls?.splice(0)
  const unsigned = await engine.makeSpend(spendInfo)
  // The core adds the targets, and some engines read them in `broadcastTx`:
  unsigned.spendTargets = spendInfo.spendTargets.map(target => ({
    currencyCode: unsigned.currencyCode,
    memo: undefined,
    nativeAmount: target.nativeAmount ?? '0',
    publicAddress: target.publicAddress ?? '',
    uniqueIdentifier: undefined
  }))
  const signed = await engine.signTx(unsigned, privateKeys)
  assert.equal(signed.nativeAmount, expected.nativeAmount)
  assert.equal(signed.networkFee, expected.networkFee)
  assert.equal(signed.parentNetworkFee, expected.parentNetworkFee)
  assert.deepEqual(await decode(signed, engine), expected.signed)
  assert.deepEqual(session.sdkCalls, expected.sdkCalls)
  assertNoUnexpectedRequests(session)
}

/** Opens a session that `closeSessions` closes. */
export async function openSession<Session extends ChainSession>(
  driver: ChainDriver<Session>
): Promise<{ reports: EngineReports; session: Session }> {
  const reports: EngineReports = {
    balances: [],
    syncRatios: [],
    transactions: []
  }
  const session = await driver.make({
    ...fakeEngineCallbacks,
    onSyncStatusChanged({ totalRatio }) {
      reports.syncRatios.push(totalRatio)
    },
    onTokenBalanceChanged(tokenId, balance) {
      reports.balances.push({ balance, tokenId })
    },
    onTransactions(events) {
      for (const { isNew, transaction } of events) {
        reports.transactions.push({
          isNew,
          tokenId: transaction.tokenId,
          transaction: describeTransaction(transaction)
        })
      }
    }
  })
  openSessions.push(session)
  return { reports, session }
}

/** Starts the engine, runs its first sync and checks the result. */
async function syncAndCheck(
  session: ChainSession,
  driver: ChainDriver,
  reports: EngineReports
): Promise<void> {
  await session.engine.startEngine()
  await session.sync()
  assert.deepEqual(await readAssets(session, driver), driver.expected)
  assert.equal(reports.syncRatios[reports.syncRatios.length - 1], 1)
}

async function readAssets(
  session: ChainSession,
  driver: ChainDriver
): Promise<ExpectedAsset[]> {
  const { engine } = session
  const out: ExpectedAsset[] = []
  for (const { tokenId } of driver.expected) {
    const transactions = await engine.getTransactions({ tokenId })
    out.push({
      balance: engine.getBalance({ tokenId }),
      tokenId,
      transactions: transactions.map(describeTransaction)
    })
  }
  return out
}

/** Copies the parts to compare, since engines change transactions in place. */
function describeTransaction(
  transaction: EdgeTransaction
): ExpectedTransaction {
  const {
    blockHeight,
    confirmations,
    date,
    isSend,
    nativeAmount,
    networkFee,
    ourReceiveAddresses,
    parentNetworkFee,
    txid
  } = transaction
  return {
    blockHeight,
    confirmations,
    date,
    isSend,
    nativeAmount,
    networkFee,
    ourReceiveAddresses: [...ourReceiveAddresses],
    ...(parentNetworkFee == null ? {} : { parentNetworkFee }),
    txid
  }
}

function makeFalseTransaction(
  engine: CurrencyEngine<any, any, any>,
  tokenId: EdgeTokenId
): EdgeTransaction {
  return {
    blockHeight: 1,
    currencyCode: engine.getCurrencyCode(tokenId) ?? '',
    date: 1,
    isSend: false,
    memos: [],
    nativeAmount: '1',
    networkFee: '0',
    networkFees: [],
    ourReceiveAddresses: [],
    signedTx: '',
    tokenId,
    txid: FALSE_TXID,
    walletId: engine.walletId
  }
}

function clearReports(reports: EngineReports): void {
  reports.balances = []
  reports.syncRatios = []
  reports.transactions = []
}

/** An engine can swallow a failed request, so the script's record decides. */
function assertNoUnexpectedRequests(session: ChainSession): void {
  assert.deepEqual(session.unexpectedRequests, [])
}
