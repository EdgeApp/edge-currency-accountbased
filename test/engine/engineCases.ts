import { assert } from 'chai'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeSpendInfo,
  EdgeTokenId,
  EdgeTransaction,
  JsonObject
} from 'edge-core-js/types'
import { ethers } from 'ethers'
import { Context } from 'mocha'

import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { FakeRequests } from '../fake/fakeRequests'
import { getFetchCaseAddresses } from '../fixtures/fetchCaseServers'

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
  /**
   * Tells the server that a resync comes next, if the engine then sends a
   * request that is unexpected at any other time.
   */
  beforeResync?: () => void
  /** Kills the engine, and restores whatever `make` replaced. */
  close: () => Promise<void>
  engine: CurrencyEngine<any, any, any>
  /** Adds an incoming transaction to the server and raises the balance. */
  gain: () => void
  privateKeys: JsonObject
  /** The pass that finds a gain, if that is not `sync`. */
  push?: () => Promise<void>
  requests: FakeRequests
  /**
   * The calls to the chain's native SDK that act on its wallet, oldest first.
   * Missing on a chain with no SDK.
   */
  sdkCalls?: string[]
  /** Runs one full pass, and ends when the engine has all of its results. */
  sync: () => Promise<void>
}

export interface ChainDriver<Session extends ChainSession = ChainSession> {
  /** What the engine holds after its first sync. */
  expected: ExpectedAsset[]
  /** Missing on a chain that has no receive case. */
  expectedGain?: ExpectedGain
  /** The `sdkCalls` of a resync and the sync after it. */
  expectedRescan?: string[]
  /**
   * Builds an engine that is not started, and a server that already has the
   * expected transactions and balances.
   */
  make: (callbacks: EdgeCurrencyEngineCallbacks) => Promise<Session>
  /** True if a first sync wrongly reports old transactions as new. */
  reportsOldAsNew?: boolean
}

/** What an engine reported to the core. */
interface EngineReports {
  balances: Array<{ balance: string; tokenId: EdgeTokenId }>
  /** Every `seenTxCheckpoint`, also from before `clearReports`. */
  checkpoints: string[]
  syncRatios: number[]
  transactions: Array<{
    isNew: boolean
    tokenId: EdgeTokenId
    transaction: ExpectedTransaction
  }>
}

const FALSE_BALANCE = '1'
const FALSE_TXID = `0x${'f'.repeat(64)}`

/**
 * How long an engine may take between a reply and its next request, in turns of
 * the event loop and in milliseconds. `ethers` waits for a timer before some of
 * its requests, so the turns alone can pass too soon.
 */
const IDLE_TURNS = 10
const IDLE_MS = 5

const openSessions: Array<Pick<ChainSession, 'close'>> = []

/**
 * Closes every session a test opened, newest first, so that each one restores
 * what it replaced.
 */
export async function closeSessions(): Promise<void> {
  const errors: unknown[] = []
  for (const session of openSessions.splice(0).reverse()) {
    // One that fails must not keep the others open:
    await session.close().catch(error => errors.push(error))
  }
  if (errors.length > 0) throw errors[0]
}

/**
 * The `afterEach` hook of every engine test. Mocha skips the rest of a
 * `describe` block if its hook throws, so this does not add an error to a test
 * that has already failed.
 */
export async function closeSessionsAfterTest(this: Context): Promise<void> {
  try {
    await closeSessions()
  } catch (error) {
    if (this.currentTest?.state !== 'failed') throw error
  }
}

/**
 * Kills an engine, then waits until it sends no more requests, because
 * `killEngine` does not end a pass that is running. Use it in a `close` that
 * restores something global, so that the pass cannot reach a live server.
 */
export async function killAndWait(
  engine: EdgeCurrencyEngine,
  requests: FakeRequests
): Promise<void> {
  try {
    await engine.killEngine()
  } finally {
    await waitForRequests({ requests })
  }
}

/** Waits for work that an engine does without a promise to await. */
export async function waitUntil(
  isDone: () => boolean,
  description: string
): Promise<void> {
  const end = Date.now() + 5000
  while (!isDone()) {
    if (Date.now() > end) {
      throw new Error(`Gave up waiting until ${description}`)
    }
    await new Promise(resolve => setImmediate(resolve))
  }
}

/**
 * Runs `sync` or another pass. Starting an engine or a resync also begins
 * passes of the engine's own, which this waits for, so that none of them is
 * still running when the test changes something. The fakes of the native SDKs
 * do not count their calls, so there `pass` itself has to wait for everything.
 */
export async function runPass(
  session: ChainSession,
  pass: () => Promise<void> = session.sync
): Promise<void> {
  await checkRequests(session, async () => {
    await waitForRequests(session)
    await pass()
    await waitForRequests(session)
  })
}

/** The first sync lists the expected transactions and balances. */
export async function checkHistory(driver: ChainDriver): Promise<void> {
  const { reports, session } = await openSession(driver)
  await syncAndCheck(session, driver, reports)
}

/** A new transaction is reported once, and nothing else is reported again. */
export async function checkReceive(driver: ChainDriver): Promise<void> {
  if (driver.expectedGain == null) throw new Error('No expected gain')
  const { balance, tokenId, transaction } = driver.expectedGain
  const { reports, session } = await openSession(driver)
  await syncAndCheck(session, driver, reports)

  clearReports(reports)
  session.gain()
  await runPass(session, session.push)

  const expectedReports =
    transaction == null ? [] : [{ isNew: true, tokenId, transaction }]
  assert.deepEqual(reports.transactions, expectedReports)
  const balances = reports.balances.filter(row => row.tokenId === tokenId)
  assert.deepEqual(balances.pop(), { balance, tokenId })
  assert.equal(session.engine.getBalance({ tokenId }), balance)
  checkCheckpoint(reports, session)

  // The next pass finds the same transactions:
  await runPass(session, session.push)
  assert.deepEqual(reports.transactions, expectedReports)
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
  session.beforeResync?.()
  await engine.resyncBlockchain()
  assert.isTrue(engine.engineOn)
  await runPass(session)
  assert.deepEqual(session.sdkCalls, driver.expectedRescan)
  assert.deepEqual(await readAssets(session, driver), driver.expected)
  assert.equal(reports.syncRatios.pop(), 1)
  checkReported(reports, driver)
  checkNothingNew(reports)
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
  const signed = await checkRequests(
    session,
    async () => await signSpend(engine, spendInfo, privateKeys)
  )
  assert.equal(signed.nativeAmount, expected.nativeAmount)
  assert.equal(signed.networkFee, expected.networkFee)
  assert.equal(signed.parentNetworkFee, expected.parentNetworkFee)
  const decoded = await checkRequests(session, async () =>
    decode(signed, engine)
  )
  assert.deepEqual(decoded, expected.signed)
  assert.deepEqual(session.sdkCalls, expected.sdkCalls)
}

/** Reads the fee rate of a signed EVM transaction, in gwei. */
function readEvmFeeRate(signedTx: string): JsonObject {
  const { gasLimit, gasPrice, maxFeePerGas, maxPriorityFeePerGas } =
    ethers.utils.parseTransaction(signedTx)
  const toGwei = (wei: ethers.BigNumberish = 0): string =>
    ethers.utils.formatUnits(wei, 'gwei').replace(/\.0$/, '')
  return {
    gasLimit: gasLimit.toString(),
    gasPrice: toGwei(maxFeePerGas ?? gasPrice),
    ...(maxPriorityFeePerGas == null
      ? {}
      : { minerTip: toGwei(maxPriorityFeePerGas) })
  }
}

/**
 * Checks what the core and the app take from any signed spend. It does not check
 * `nativeAmount`, `networkFee`, or the `parentNetworkFee` of a token, so a test
 * that depends on one of them must.
 */
function checkSigned(
  engine: CurrencyEngine<any, any, any>,
  spendInfo: EdgeSpendInfo,
  signed: EdgeTransaction
): void {
  const { pluginId } = engine.currencyInfo
  const { memos = [], tokenId } = spendInfo
  assert.deepInclude(signed, {
    blockHeight: 0,
    isSend: true,
    memos,
    // Sui's change comes back to the wallet's only address:
    ourReceiveAddresses:
      pluginId === 'sui' ? [getFetchCaseAddresses('sui').walletAddress] : [],
    tokenId
  })

  // The app shows this one instead of `networkFee`, so a coin must not have it:
  const { networkFee, networkFees, parentNetworkFee } = signed
  if (tokenId == null) assert.isUndefined(parentNetworkFee)
  // The core fills in an empty list from the two older fields:
  if (networkFees.length > 0) {
    assert.deepEqual(networkFees, [
      { nativeAmount: parentNetworkFee ?? networkFee, tokenId: null }
    ])
  }

  // The other engines set the date when they broadcast:
  const isEvm = engine instanceof EthereumEngine
  const isDated = isEvm || ['filecoin', 'hedera', 'ripple'].includes(pluginId)
  assert.approximately(signed.date, isDated ? Date.now() / 1000 : 0, 10)

  if (isEvm) {
    assert.deepEqual(signed.feeRateUsed, readEvmFeeRate(signed.signedTx))
  }
}

/**
 * Builds and signs a spend, as the core and the app do together, and runs
 * `checkSigned` on the result.
 */
export async function signSpend(
  engine: CurrencyEngine<any, any, any>,
  spendInfo: EdgeSpendInfo,
  privateKeys: JsonObject
): Promise<EdgeTransaction> {
  const unsigned = await engine.makeSpend(spendInfo)
  // The core adds the targets, and some engines read them later:
  unsigned.spendTargets = spendInfo.spendTargets.map(target => ({
    currencyCode: unsigned.currencyCode,
    memo: undefined,
    nativeAmount: target.nativeAmount ?? '0',
    publicAddress: target.publicAddress ?? '',
    uniqueIdentifier: undefined
  }))
  const signed = await engine.signTx(unsigned, privateKeys)
  checkSigned(engine, spendInfo, signed)
  return signed
}

/** Leaves it to `closeSessions` to undo what a test did without a session. */
export function closeAfterTest(close: () => void): void {
  openSessions.push({ close: async () => close() })
}

/** Opens a session that `closeSessions` closes. */
export async function openSession<Session extends ChainSession>(
  driver: ChainDriver<Session>
): Promise<{ reports: EngineReports; session: Session }> {
  const reports: EngineReports = {
    balances: [],
    checkpoints: [],
    syncRatios: [],
    transactions: []
  }
  const session = await driver.make({
    ...fakeEngineCallbacks,
    onSeenTxCheckpoint(checkpoint) {
      reports.checkpoints.push(checkpoint)
    },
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
  await runPass(session)
  assert.deepEqual(await readAssets(session, driver), driver.expected)
  assert.equal(reports.syncRatios[reports.syncRatios.length - 1], 1)
  checkReported(reports, driver)
  checkCheckpoint(reports, session)
  if (driver.reportsOldAsNew !== true) checkNothingNew(reports)
}

/**
 * The core reads an asset's history once, and at most its first balance, and
 * then relies on the reports. So the last report of each balance and of each
 * transaction has to be right.
 */
function checkReported(reports: EngineReports, driver: ChainDriver): void {
  for (const { balance, tokenId, transactions } of driver.expected) {
    const balances = reports.balances.filter(row => row.tokenId === tokenId)
    assert.deepEqual(balances.pop(), { balance, tokenId })

    const lastReports = new Map(
      reports.transactions
        .filter(report => report.tokenId === tokenId)
        .map(({ transaction }) => [transaction.txid, transaction])
    )
    assert.deepEqual(
      transactions.map(({ txid }) => lastReports.get(txid)),
      transactions
    )
  }
}

/**
 * The core saves the last checkpoint and gives it to the engine at the next
 * login. Without it, the engine would not announce what the wallet received in
 * the meantime.
 */
function checkCheckpoint(reports: EngineReports, session: ChainSession): void {
  const { checkpoints } = reports
  assert.isNotEmpty(checkpoints)
  assert.equal(
    checkpoints[checkpoints.length - 1],
    session.engine.seenTxCheckpoint
  )
}

/** The app announces a transaction that is new, so an old one must not be. */
function checkNothingNew(reports: EngineReports): void {
  const announced = reports.transactions.filter(
    ({ isNew, transaction }) => isNew && transaction.txid !== FALSE_TXID
  )
  assert.deepEqual(announced, [])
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
  const currencyCode = engine.getCurrencyCode(tokenId)
  if (currencyCode == null) throw new Error(`Unknown tokenId ${tokenId}`)
  return {
    blockHeight: 1,
    currencyCode,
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

/** Forgets all but the checkpoints, whose last one stays valid. */
function clearReports(reports: EngineReports): void {
  reports.balances = []
  reports.syncRatios = []
  reports.transactions = []
}

/**
 * Runs a part of a test, then fails if the server had no answer for a request.
 * The engine can swallow that error or turn it into another one, so the
 * server's record replaces any other failure.
 */
export async function checkRequests<T>(
  session: Pick<ChainSession, 'requests'>,
  run: () => Promise<T>
): Promise<T> {
  try {
    return await run()
  } finally {
    assert.deepEqual(session.requests.unexpected, [])
  }
}

/** Waits until the engine sends no more requests. */
export async function waitForRequests({
  requests
}: Pick<ChainSession, 'requests'>): Promise<void> {
  let idleTurns = 0
  let idleStart = Date.now()
  await waitUntil(() => {
    if (requests.open > 0) {
      idleTurns = 0
      idleStart = Date.now()
      return false
    }
    ++idleTurns
    return idleTurns > IDLE_TURNS && Date.now() - idleStart > IDLE_MS
  }, 'the engine has a reply to every request')
}
