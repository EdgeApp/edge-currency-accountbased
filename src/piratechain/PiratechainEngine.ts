import { abs, add, eq, gt, lte, mul, sub } from 'biggystring'
import createHmac from 'create-hmac'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineOptions,
  EdgeEnginePrivateKeyOptions,
  EdgeFreshAddress,
  EdgeMemo,
  EdgeSpendInfo,
  EdgeTransaction,
  EdgeWalletInfo,
  InsufficientFundsError,
  NoAmountSpecifiedError,
  PendingFundsError
} from 'edge-core-js/types'
import type { TransactionInfo } from 'react-native-pirate-wallet'
import { base16, base64 } from 'rfc4648'

import { CurrencyEngine } from '../common/CurrencyEngine'
import { PluginEnvironment } from '../common/innerPlugin'
import { timeout } from '../common/promiseUtils'
import { DATA_STORE_FILE, TRANSACTION_STORE_FILE } from '../common/types'
import { cleanTxLogs } from '../common/utils'
import type {
  PiratechainIo,
  PiratechainSpendability,
  PiratechainSynchronizer
} from './piratechainIo'
import {
  makePiratechainSyncTracker,
  PiratechainSyncTracker
} from './PiratechainSyncTracker'
import { PiratechainTools } from './PiratechainTools'
import {
  asPiratechainPrivateKeys,
  asPiratechainWalletOtherData,
  asSafePiratechainWalletInfo,
  PiratechainNetworkInfo,
  PiratechainWalletOtherData,
  SafePiratechainWalletInfo
} from './piratechainTypes'

const RESCAN_ANSWER_MILLISECONDS = 10000

export class PiratechainEngine extends CurrencyEngine<
  PiratechainTools,
  SafePiratechainWalletInfo,
  PiratechainSyncTracker
> {
  pluginId: string
  networkInfo: PiratechainNetworkInfo
  otherData!: PiratechainWalletOtherData
  synchronizerStatus!: 'STOPPED' | 'SYNCING' | 'SYNCED'
  availableZatoshi!: string
  birthdayHeight: number
  queryMutex: boolean
  /** Heights at which each txid was last processed, to skip stable
   * transactions when reprocessing the SDK's full history list: */
  processedTxHeights: Map<string, number>
  /** Set once this engine start has refreshed the cached address: */
  addressRefreshed: boolean
  makeSynchronizer: PiratechainIo['makeSynchronizer']

  /** The longest a resync waits for the SDK to accept or refuse a rescan. */
  protected rescanTimeout = RESCAN_ANSWER_MILLISECONDS

  // Synchronizer management
  started: boolean
  stopSyncing?: (value: number | PromiseLike<number>) => void
  synchronizer?: PiratechainSynchronizer
  synchronizerPromise: Promise<PiratechainSynchronizer>
  synchronizerResolver!: (synchronizer: PiratechainSynchronizer) => void

  constructor(
    env: PluginEnvironment<PiratechainNetworkInfo>,
    tools: PiratechainTools,
    walletInfo: SafePiratechainWalletInfo,
    opts: EdgeCurrencyEngineOptions,
    makeSynchronizer: PiratechainIo['makeSynchronizer']
  ) {
    super(env, tools, walletInfo, opts, makePiratechainSyncTracker)
    // Earlier builds wrote the viewing key into both files, as each incoming
    // transaction's receive address and as the wallet's public key. Once they
    // are rows, they go:
    this.deleteAfterImport = [DATA_STORE_FILE, TRANSACTION_STORE_FILE]
    const { networkInfo } = env
    this.pluginId = this.currencyInfo.pluginId
    this.networkInfo = networkInfo
    this.birthdayHeight = 0
    this.makeSynchronizer = makeSynchronizer
    this.synchronizerPromise = new Promise<PiratechainSynchronizer>(resolve => {
      this.synchronizerResolver = resolve
    })
    this.queryMutex = false
    this.processedTxHeights = new Map()
    this.addressRefreshed = false

    this.started = false
  }

  setOtherData(raw: any): void {
    this.otherData = asPiratechainWalletOtherData(raw)
  }

  initData(): void {
    // Engine variables
    this.synchronizerStatus = 'STOPPED'
    this.availableZatoshi = '0'
    this.processedTxHeights.clear()
  }

  initSubscriptions(): void {
    if (this.synchronizer == null) return
    const { synchronizer } = this
    synchronizer.on('update', async payload => {
      const { lastDownloadedHeight, networkBlockHeight } = payload
      this.updateBlockHeight(networkBlockHeight)
      this.syncTracker.updateBlockProgress({
        birthdayHeight: this.birthdayHeight,
        lastDownloadedHeight,
        networkBlockHeight
      })
      await this.queryAll()
    })
    synchronizer.on('statusChanged', async payload => {
      this.synchronizerStatus = payload.name
      await this.queryAll()
    })
    synchronizer.on('error', payload => {
      // The polling synchronizer retries transient errors on its own:
      this.log.warn(`Synchronizer error: ${payload.message}`)
    })
  }

  async queryAll(): Promise<void> {
    if (this.queryMutex) return
    this.queryMutex = true
    try {
      await this.queryBalance()
      await this.queryTransactions()
      this.sendTransactionEvents()
    } catch (e: any) {}
    this.queryMutex = false
  }

  /**
   * Earlier builds stored the wallet's viewing key as the receive address
   * of every incoming transaction. The engine never records receive
   * addresses, so any entry in the old file is the leaked key, and leaving
   * them out here keeps it from ever reaching a row.
   */
  protected prepareImportedTransaction(
    transaction: EdgeTransaction
  ): EdgeTransaction {
    return { ...transaction, ourReceiveAddresses: [] }
  }

  async startEngine(): Promise<void> {
    this.started = true
    await super.startEngine()
  }

  isSynced(): boolean {
    // Synchronizer status is updated regularly and should be checked before accessing the db to avoid errors
    return this.synchronizerStatus === 'SYNCED'
  }

  async queryBalance(): Promise<void> {
    if (!this.isSynced() || this.synchronizer == null) return
    try {
      const balance = await this.synchronizer.getBalance()
      // `total` includes pending; `spendable` is the confirmed balance:
      this.availableZatoshi = String(balance.spendable)
      this.updateBalance(null, String(balance.total))
      this.syncTracker.updateBalanceRatio(1)
    } catch (e: any) {
      this.warn('Failed to update balances', e)
      this.updateBalance(null, '0')
    }
  }

  async queryTransactions(): Promise<void> {
    if (this.synchronizer == null) return
    try {
      const transactions = await this.synchronizer.getTransactions()
      for (const tx of transactions) {
        // The SDK returns the full history each time, so only process
        // transactions that are new or whose height moved:
        const height = tx.height ?? 0
        const seenHeight = this.processedTxHeights.get(tx.txid)
        if (seenHeight === height) continue

        if (seenHeight != null && height < seenHeight) {
          // A height that moved BACKWARDS means a reorg unmined the
          // transaction or re-mined it lower. `addTransaction` only writes a
          // height that moved forward, so this update cannot land; say so
          // rather than letting it vanish downstream. The stale height is
          // wrong by the reorg depth until the transaction confirms above it.
          this.warn(
            `Reorged height for ${tx.txid} not applied: ${seenHeight} -> ${height}`
          )
          this.processedTxHeights.set(tx.txid, height)
          continue
        }
        // Record the height only once the transaction is in, so one that
        // throws here is retried on the next poll instead of skipped forever:
        this.processTransaction(tx)
        this.processedTxHeights.set(tx.txid, height)
      }
      if (this.isSynced()) {
        this.syncTracker.updateTransactionRatio(1)
      }
    } catch (e: any) {
      this.error(
        `Error querying ${this.currencyInfo.currencyCode} transactions `,
        e
      )
    }
  }

  processTransaction(tx: TransactionInfo): void {
    // A negative amount is a send and already includes the network fee:
    const netNativeAmount = String(tx.amount)

    const edgeMemos: EdgeMemo[] =
      tx.memo != null && tx.memo !== ''
        ? [
            {
              memoName: 'memo',
              type: 'text',
              value: tx.memo
            }
          ]
        : []

    const edgeTransaction: EdgeTransaction = {
      blockHeight: tx.height ?? 0,
      currencyCode: this.currencyInfo.currencyCode,
      date: tx.timestamp,
      isSend: netNativeAmount.startsWith('-'),
      memos: edgeMemos,
      nativeAmount: netNativeAmount,
      networkFee: String(tx.fee),
      networkFees: [],
      otherParams: {},
      // The SDK does not report which of our diversified addresses received
      // the funds, and the wallet's public key is its viewing key, which must
      // never leave the engine:
      ourReceiveAddresses: [],
      signedTx: '',
      tokenId: null,
      txid: tx.txid,
      walletId: this.walletId
    }
    this.addTransaction(null, edgeTransaction)
  }

  async syncNetwork(opts: EdgeEnginePrivateKeyOptions): Promise<number> {
    if (!this.started) return 1000

    const piratechainPrivateKeys = asPiratechainPrivateKeys(
      this.currencyInfo.pluginId
    )(opts?.privateKeys)

    this.birthdayHeight = piratechainPrivateKeys.birthdayHeight

    try {
      // Replace this.synchronizerPromise with a fresh promise. The old promise might have already been resolved
      this.synchronizerPromise = this.makeSynchronizer({
        name: base16.stringify(base64.parse(this.walletId)),
        mnemonic: piratechainPrivateKeys.mnemonic,
        birthdayHeight: piratechainPrivateKeys.birthdayHeight,
        lightwalletdUrl: this.networkInfo.lightwalletdUrl,
        lightwalletdFailoverUrls: this.networkInfo.lightwalletdFailoverUrls,
        signingCredential: deriveSigningCredential(
          piratechainPrivateKeys.mnemonic
        )
      })
      this.synchronizer = await this.synchronizerPromise
      // People might be waiting on the old promise, so resolve that
      this.synchronizerResolver(this.synchronizer)
      this.logEndpointDiagnostics(this.synchronizer)
    } catch (e) {
      // The synchronizer cannot start if the native module isn't present:
      if (String(e).includes('native module is not linked')) {
        this.log.warn('SDK not present')
      } else throw e
    }
    this.initData()
    this.initSubscriptions()
    // Start the poller only now that the listeners exist: its first status
    // change fires synchronously inside `start`, and one emitted before the
    // subscriptions would leave the engine stranded at STOPPED.
    await this.synchronizer?.start()

    return await new Promise(resolve => {
      this.stopSyncing = resolve
    })
  }

  /**
   * Records which lightwalletd the SDK selected from the configured pool and
   * why it rejected the others. A wallet that never syncs otherwise looks the
   * same whether every node is down or the pool was misconfigured, and this
   * is the only surface that tells the two apart. The probe makes a round
   * trip per endpoint, so it runs off the sync path and never blocks it.
   */
  logEndpointDiagnostics(synchronizer: PiratechainSynchronizer): void {
    synchronizer
      .getEndpointDiagnostics()
      .then(diagnostics => {
        // Warn level, so it reaches the app's persisted logs at the default
        // log level and ships with a user's log export:
        this.log.warn(`Lightwalletd pool: ${JSON.stringify(diagnostics)}`)
      })
      .catch((error: unknown) => {
        this.log.warn(
          `Failed to read the lightwalletd pool diagnostics: ${String(error)}`
        )
      })
  }

  async killEngine(): Promise<void> {
    this.synchronizerPromise = new Promise<PiratechainSynchronizer>(resolve => {
      this.synchronizerResolver = resolve
    })
    this.started = false
    this.addressRefreshed = false
    if (this.stopSyncing != null) {
      await this.stopSyncing(1000)
      this.stopSyncing = undefined
    }
    const { synchronizer } = this
    // The next start makes a new one, and nothing may use this one until then:
    this.synchronizer = undefined
    await synchronizer?.stop()
    await super.killEngine()
  }

  /** The public key is the viewing key, which must not leave the device. */
  protected getDumpPublicKey(): string {
    return '***'
  }

  async clearBlockchainCache(): Promise<void> {
    await super.clearBlockchainCache()
  }

  async resyncBlockchain(): Promise<void> {
    await this.runRestartQueued(async () => {
      let rescanning: Promise<void> | undefined
      try {
        // Don't bother stopping and restarting the synchronizer for a resync
        await this.restartAround(
          async () => await this.clearBlockchainCache(),
          async () => await super.killEngine()
        )
      } finally {
        // A clear that fails has emptied the memory by then, so the history
        // has to be read again either way:
        rescanning = this.startRescan()
        rescanning.catch((error: unknown) =>
          this.log.error('resyncBlockchain failed:', error)
        )
        this.initData()
        this.syncTracker.resetSync()
        this.synchronizerStatus = 'SYNCING'
      }
      await rescanning
    })
  }

  /**
   * Has the SDK read the chain again from the birthday height. Rejects when
   * the SDK refuses. With no synchronizer yet, the rescan waits for the next
   * one without holding up the caller, since it may never start.
   */
  private async startRescan(): Promise<void> {
    const { synchronizer } = this
    if (synchronizer == null) {
      this.synchronizerPromise
        .then(async started => await started.rescan(this.birthdayHeight))
        .catch((error: unknown) =>
          this.log.error('resyncBlockchain failed:', error)
        )
      return
    }

    // The limit only stops the wait. The rescan itself goes on:
    const noAnswer = new Error('The SDK has not answered the rescan')
    try {
      await timeout(
        synchronizer.rescan(this.birthdayHeight),
        this.rescanTimeout,
        noAnswer
      )
    } catch (error: unknown) {
      if (error !== noAnswer) throw error
    }
  }

  async getMaxSpendable(): Promise<string> {
    // Before the wallet is synced `availableZatoshi` is still '0', which would
    // read as no funds; refuse for the same reason `makeSpend` would instead:
    await this.checkSpendable()
    const spendableBalance = sub(
      this.availableZatoshi,
      this.networkInfo.defaultNetworkFee
    )
    if (lte(spendableBalance, '0'))
      throw new InsufficientFundsError({ tokenId: null })

    return spendableBalance
  }

  /**
   * The SDK reports `SYNCED` before its spend anchor is usable, and a send in
   * that window fails inside the SDK with `ERR_SYNC_FINALIZING` only once the
   * user has already confirmed it. `get_spendability_status` reports the
   * window directly, so refuse the spend here instead: a `makeSpend` that
   * throws leaves the send scene with no transaction, which is what keeps its
   * confirm slider disabled until the wallet can actually spend.
   */
  async checkSpendable(): Promise<void> {
    // Before sync the wallet has no spend anchor at all, which is the same
    // wait the SDK reports after `SYNCED`, so it gets the same error type and
    // text: the app renders `PendingFundsError` with its message on both the
    // amount modal and the send scene's error card.
    if (!this.isSynced()) {
      throw new PendingFundsError(
        'Cannot spend until the wallet finishes syncing'
      )
    }

    let spendability: PiratechainSpendability
    try {
      const synchronizer = await this.synchronizerPromise
      spendability = await synchronizer.getSpendability()
    } catch (error: unknown) {
      // Reaching `SYNCED` was the entire gate before this RPC existed, so a
      // status the plugin cannot read must not be what stops a spend. Bridge
      // errors arrive serialized rather than as `Error` instances:
      this.warn(
        'Failed to read the spendability status',
        error instanceof Error ? error : new Error(String(error))
      )
      return
    }
    if (spendability.spendable) return

    this.warn(`Spend refused: ${JSON.stringify(spendability)}`)
    throw new PendingFundsError(spendabilityMessage(spendability))
  }

  async makeSpend(edgeSpendInfoIn: EdgeSpendInfo): Promise<EdgeTransaction> {
    await this.checkSpendable()
    const { edgeSpendInfo, currencyCode } = this.makeSpendCheck(edgeSpendInfoIn)
    const { memos = [], tokenId } = edgeSpendInfo
    const spendTarget = edgeSpendInfo.spendTargets[0]
    const { publicAddress, nativeAmount } = spendTarget

    if (publicAddress == null)
      throw new Error('makeSpend Missing publicAddress')
    if (nativeAmount == null) throw new NoAmountSpecifiedError()

    if (eq(nativeAmount, '0')) throw new NoAmountSpecifiedError()

    const totalTxAmount = add(nativeAmount, this.networkInfo.defaultNetworkFee)

    if (gt(totalTxAmount, this.getBalance({ tokenId: null }))) {
      throw new InsufficientFundsError({ tokenId })
    }

    if (gt(totalTxAmount, this.availableZatoshi)) {
      throw new InsufficientFundsError({ tokenId })
    }

    // **********************************
    // Create the unsigned EdgeTransaction

    const txNativeAmount = mul(totalTxAmount, '-1')

    const edgeTransaction: EdgeTransaction = {
      blockHeight: 0,
      currencyCode,
      date: 0,
      isSend: true,
      memos,
      nativeAmount: txNativeAmount,
      networkFee: this.networkInfo.defaultNetworkFee,
      networkFees: [],
      ourReceiveAddresses: [],
      signedTx: '',
      tokenId,
      txid: '',
      walletId: this.walletId
    }

    return edgeTransaction
  }

  async signTx(edgeTransaction: EdgeTransaction): Promise<EdgeTransaction> {
    // Transaction is signed and broadcast at the same time, but the prover
    // download can fail, and failing here leaves the send retryable:
    const synchronizer = await this.synchronizerPromise
    await synchronizer.prepareSpend()
    return edgeTransaction
  }

  async broadcastTx(
    edgeTransaction: EdgeTransaction
  ): Promise<EdgeTransaction> {
    const { memos } = edgeTransaction
    if (
      edgeTransaction.spendTargets == null ||
      edgeTransaction.spendTargets.length !== 1
    )
      throw new Error('Invalid spend targets')

    const spendTarget = edgeTransaction.spendTargets[0]
    if (spendTarget.publicAddress == null)
      throw new Error('Missing publicAddress')

    // The registry wallet holds the spending keys, so the send call
    // only needs the outputs. Edge's nativeAmount includes the fee:
    const memo = memos[0]?.type === 'text' ? memos[0].value : undefined
    const spendAmount = sub(
      abs(edgeTransaction.nativeAmount),
      edgeTransaction.networkFee
    )

    try {
      const synchronizer = await this.synchronizerPromise
      const txid = await synchronizer.send(
        [
          {
            addr: spendTarget.publicAddress,
            amount: spendAmount,
            memo
          }
        ],
        edgeTransaction.networkFee
      )
      edgeTransaction.txid = txid
      edgeTransaction.date = Date.now() / 1000
      this.warn(`SUCCESS broadcastTx\n${cleanTxLogs(edgeTransaction)}`)
    } catch (e: any) {
      this.warn('FAILURE broadcastTx failed: ', e)
      throw asRetryableSpendError(e) ?? e
    }
    return edgeTransaction
  }

  async getFreshAddress(): Promise<EdgeFreshAddress> {
    const getSynchronizerAddresses = async (): Promise<EdgeFreshAddress> => {
      const synchronizer = await this.synchronizerPromise
      const publicAddress = await synchronizer.getCurrentAddress()
      this.otherData.cachedAddress = publicAddress
      this.walletLocalDataDirty = true
      return {
        publicAddress
      }
    }

    if (this.otherData.cachedAddress == null) {
      const address = await getSynchronizerAddresses()
      this.addressRefreshed = true
      return address
    }

    // The SDK hands out Sapling until it sees this wallet past Ironwood
    // activation: for a new wallet once its sync resolves the activation
    // height, and for a wallet restored with an older birthday once its sync
    // passes that height, long after the engine starts. Re-read while the
    // cache holds Sapling, and fall back to it on failure, since the caller is
    // waiting on this one:
    if (this.otherData.cachedAddress.startsWith('zs')) {
      this.addressRefreshed = true
      const cachedAddress = this.otherData.cachedAddress
      return await getSynchronizerAddresses().catch((error: unknown) => {
        this.warn(`getFreshAddress refresh failed: ${String(error)}`)
        return { publicAddress: cachedAddress }
      })
    }

    // Each Ironwood read unlocks and relocks signing, and an Ironwood address
    // does not change, so one refresh per engine start keeps the cache honest.
    // Rethrowing here would reject with nobody waiting, which surfaces as an
    // app-wide error alert over whatever scene the user is on:
    if (!this.addressRefreshed) {
      this.addressRefreshed = true
      getSynchronizerAddresses().catch((error: unknown) => {
        this.warn(`getFreshAddress refresh failed: ${String(error)}`)
      })
    }
    return {
      publicAddress: this.otherData.cachedAddress
    }
  }
}

/**
 * SDK error codes that mean "this spend is not ready yet, retry shortly"
 * rather than "this spend is wrong". `get_spendability_status` is checked
 * before the transaction is built and, since SDK 0.3.4, keeps reporting a
 * queued repair until the node will accept the wallet's anchor, so a build
 * that passed the gate should not fail with either of these. The backstop
 * stays because the status read `spendable: true, reasonCode: OK` through
 * four such rejections on 0.3.2, and a wrong status costs the user a
 * misleading network error where a mapped one costs nothing.
 */
const RETRYABLE_SPEND_ERROR_CODES = [
  'ERR_SYNC_FINALIZING',
  'ERR_WITNESS_REPAIR_QUEUED'
]

/**
 * Restates a retryable spend failure as `PendingFundsError`, so the app can
 * tell the user to wait instead of blaming their network connection. Anything
 * else is left alone: an error the plugin cannot classify must keep its own
 * text rather than be softened into a wait.
 */
function asRetryableSpendError(error: unknown): PendingFundsError | undefined {
  const message = error instanceof Error ? error.message : String(error)
  const code = RETRYABLE_SPEND_ERROR_CODES.find(code => message.includes(code))
  if (code == null) return

  return new PendingFundsError(
    code === 'ERR_WITNESS_REPAIR_QUEUED'
      ? 'Cannot spend until the wallet finishes repairing its transaction history'
      : 'Cannot spend until the wallet finishes syncing'
  )
}

/**
 * The credential the SDK wraps a wallet's signing keys with. Edge has no
 * account-session secret to hand a currency plugin, but the mnemonic is
 * account-encrypted material the engine holds exactly while the account is
 * unlocked, so a key derived from it locks and unlocks on Edge's schedule.
 * The derivation is one-way and domain-separated, so the credential the SDK
 * sees cannot recover the seed it protects, and it is never written anywhere.
 */
function deriveSigningCredential(mnemonic: string): string {
  return base16.stringify(
    createHmac('sha256', SIGNING_CREDENTIAL_DOMAIN).update(mnemonic).digest()
  )
}
const SIGNING_CREDENTIAL_DOMAIN =
  'edge-currency-accountbased/piratechain/signing-session/v1'

/**
 * Why the wallet cannot spend yet. Every case resolves itself by waiting, so
 * the wording says which wait it is rather than asking the user to act. The
 * `reasonCode` is authoritative; the booleans cover a status that arrives
 * without one.
 */
function spendabilityMessage(spendability: PiratechainSpendability): string {
  const { reasonCode, rescanRequired, repairQueued } = spendability
  if (reasonCode === 'ERR_RESCAN_REQUIRED' || rescanRequired) {
    return 'Cannot spend until the wallet finishes rescanning'
  }
  if (reasonCode === 'ERR_WITNESS_REPAIR_QUEUED' || repairQueued) {
    return 'Cannot spend until the wallet finishes repairing its transaction history'
  }
  return 'Cannot spend until the wallet finishes syncing'
}

export async function makeCurrencyEngine(
  env: PluginEnvironment<PiratechainNetworkInfo>,
  tools: PiratechainTools,
  walletInfo: EdgeWalletInfo,
  opts: EdgeCurrencyEngineOptions
): Promise<EdgeCurrencyEngine> {
  const safeWalletInfo = asSafePiratechainWalletInfo(walletInfo)
  const piratechainIo =
    (env.nativeIo.piratechain as PiratechainIo) ??
    env.nativeIo['edge-currency-accountbased']?.piratechain
  if (piratechainIo == null) {
    throw new Error('Need piratechain native IO')
  }

  const engine = new PiratechainEngine(
    env,
    tools,
    safeWalletInfo,
    opts,
    piratechainIo.makeSynchronizer
  )

  // Do any async initialization necessary for the engine
  await engine.loadEngine()

  return engine
}
