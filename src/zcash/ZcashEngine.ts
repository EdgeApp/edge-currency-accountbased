import { add, eq, gt, gte, max, mul, sub } from 'biggystring'
import { asMaybe } from 'cleaners'
import {
  asMaybePendingFundsError,
  EdgeAddress,
  EdgeCurrencyEngine,
  EdgeCurrencyEngineOptions,
  EdgeEnginePrivateKeyOptions,
  EdgeMemo,
  EdgeMetadata,
  EdgeSpendInfo,
  EdgeSyncStatus,
  EdgeTransaction,
  EdgeWalletInfo,
  InsufficientFundsError,
  JsonObject,
  NoAmountSpecifiedError,
  PendingFundsError
} from 'edge-core-js/types'
import { base16, base64 } from 'rfc4648'
import type {
  CreateTransferOpts,
  SpendFailure,
  SpendSuccess,
  StatusEvent,
  Transaction
} from 'zcash-native'

import { CurrencyEngine } from '../common/CurrencyEngine'
import { PluginEnvironment } from '../common/innerPlugin'
import { getOtherParams, matchJson } from '../common/utils'
import type { ZcashIo, ZcashSynchronizer } from './zcashIo'
import { isIronwoodMigrationSpend, mapMigrationStatus } from './zcashMigration'
import { makeZcashSyncTracker, ZcashSyncTracker } from './ZcashSyncTracker'
import { ZcashTools } from './ZcashTools'
import {
  asSafeZcashWalletInfo,
  asZcashPrivateKeys,
  asZcashUserSettings,
  asZcashWalletOtherData,
  SafeZcashWalletInfo,
  ZcashBalances,
  ZcashMigrationStatus,
  ZcashNetworkInfo,
  ZcashUserSettings,
  ZcashWalletOtherData
} from './zcashTypes'
import {
  asZcashPendingMigrationError,
  asZcashPendingSpendError,
  computeAvailableZatoshi,
  describeLightwalletdPick,
  describeLightwalletdServer,
  pickLightwalletdServer,
  synchronizerRetryDelay
} from './zcashUtils'

export class ZcashEngine extends CurrencyEngine<
  ZcashTools,
  SafeZcashWalletInfo,
  ZcashSyncTracker
> {
  pluginId: string
  networkInfo: ZcashNetworkInfo
  currentSettings: ZcashUserSettings
  otherData!: ZcashWalletOtherData
  synchronizerStatus!: StatusEvent['name']
  availableZatoshi!: string
  balances: ZcashBalances

  makeSynchronizer: ZcashIo['makeSynchronizer']

  // Synchronizer management
  stopSyncing?: (value: number | PromiseLike<number>) => void
  synchronizer?: ZcashSynchronizer
  /**
   * What callers await for the synchronizer. Pending until syncNetwork
   * builds one; a rejected promise while the chosen server is invalid or
   * failed to start, so callers fail with that error instead of waiting.
   */
  synchronizerPromise!: Promise<ZcashSynchronizer>
  /**
   * Settles the pending promise callers took before the synchronizer was
   * built: with the synchronizer, or with the error of an invalid entry or a
   * failed start. killEngine forwards it to the next pending promise, so
   * callers still waiting get the synchronizer built after the restart.
   */
  synchronizerResolver!: (
    synchronizer: ZcashSynchronizer | PromiseLike<ZcashSynchronizer>
  ) => void

  /**
   * Whether `synchronizerPromise` holds an invalid entry's or a failed
   * start's error rather than a pending promise.
   */
  private synchronizerFailed = false

  /** The last spend refusal logged, until a spend is allowed again. */
  private loggedSpendRefusal?: string

  /**
   * Bumped by every killEngine, and by a resync that lands during a start.
   * A syncNetwork call that awaited across either sees a different value and
   * backs out, so it never keeps a synchronizer built for the old server or
   * wallet file, or parks where nothing releases it.
   */
  private synchronizerGeneration = 0
  /**
   * Settles once the synchronizer start in flight is installed, has failed,
   * or is discarded and stopped. zcash-native keys clients by wallet alias,
   * and a discard's stop removes whatever client holds the alias, so a start
   * must not overlap one that a restart will discard.
   */
  private synchronizerStarting?: Promise<void>
  /**
   * Consecutive backoff steps (failed starts and invalid-entry checks) since
   * the last killEngine.
   */
  private synchronizerStartFailures = 0
  /**
   * Runs settings changes and resyncs one at a time. A resync stops the
   * engine without stopping the synchronizer, so a settings change landing
   * in that window would read the engine as off and skip the restart onto
   * the new server.
   */
  private restartQueue: Promise<void> = Promise.resolve()
  /**
   * True for the span of `resyncBlockchain`, from before it tears the engine
   * down until the rewind has happened. While set, progress reports describe
   * the wallet the resync is discarding and must not reach the sync tracker,
   * whose don't-go-backwards ratchet would otherwise hold that pre-rewind
   * ratio - 1 for a wallet that was synced, or its last position for one that
   * was still syncing - for the whole rescan.
   */
  rescanSettling = false
  autoshielding: {
    createAutoshieldTx: boolean
    threshold: string
    txid?: string
  }

  /**
   * The NU6.3 activation height, fetched once per engine life from the
   * native side. undefined = not yet fetched; null = unknown/unsupported
   * (pre-Ironwood native build, or the Android stubs) — migration detection
   * stays dormant then.
   */
  ironwoodActivationHeight?: number | null

  otherMethods: Object

  constructor(
    env: PluginEnvironment<ZcashNetworkInfo>,
    tools: ZcashTools,
    walletInfo: SafeZcashWalletInfo,
    opts: EdgeCurrencyEngineOptions,
    makeSynchronizer: ZcashIo['makeSynchronizer']
  ) {
    super(env, tools, walletInfo, opts, makeZcashSyncTracker)
    const { networkInfo } = env
    this.currentSettings = asZcashUserSettings(opts.userSettings ?? {})
    this.pluginId = this.currencyInfo.pluginId
    this.networkInfo = networkInfo
    this.makeSynchronizer = makeSynchronizer
    this.pendSynchronizerCallers()
    this.balances = {
      transparentAvailableZatoshi: '0',
      transparentTotalZatoshi: '0',
      saplingAvailableZatoshi: '0',
      saplingTotalZatoshi: '0',
      orchardAvailableZatoshi: '0',
      orchardTotalZatoshi: '0',
      ironwoodAvailableZatoshi: '0',
      ironwoodTotalZatoshi: '0'
    }
    this.autoshielding = {
      createAutoshieldTx: false,
      threshold: mul(this.networkInfo.defaultNetworkFee, '2') // Only autoshield if received shielded balance is greater than the default fee
    }

    this.otherMethods = {
      /**
       * Pull-based Orchard -> Ironwood migration status for the GUI (poll on
       * scene focus). Safe to call any time; reports notNeeded until the
       * wallet syncs and NU6.3 activates.
       *
       * `remainingOrchardZatoshi` is the Orchard-pool balance the GUI must
       * show at the migration entry point (ZIP 318). The sweep it offers on
       * 'required' runs through the regular send scene, but as an
       * Orchard-ONLY proposal (see makeSpend) so no other pool is dragged
       * across the turnstile.
       */
      getMigrationStatus: async (): Promise<ZcashMigrationStatus> => {
        const dormant: ZcashMigrationStatus = {
          state: 'notNeeded',
          completedTransfers: 0,
          totalTransfers: 0,
          remainingOrchardZatoshi: this.balances.orchardAvailableZatoshi,
          hasOverdueTransfers: false,
          isSynced: this.isSynced(),
          nextTransferReadyAtHeight: undefined
        }
        const synchronizer = this.synchronizer
        if (synchronizer == null || !this.isSynced()) return dormant

        if (this.ironwoodActivationHeight === undefined) {
          try {
            this.ironwoodActivationHeight =
              await this.tools.nativeTools.getIronwoodActivationHeight(
                this.networkInfo.rpcNode.networkName
              )
          } catch (e) {
            // Pre-Ironwood native builds and the Android stubs reject; treat
            // as unknown so detection stays dormant instead of failing polls:
            this.ironwoodActivationHeight = null
          }
        }
        return mapMigrationStatus({
          isSynced: true,
          orchardAvailableZatoshi: this.balances.orchardAvailableZatoshi,
          networkBlockHeight: this.walletLocalData.blockHeight,
          activationHeight: this.ironwoodActivationHeight ?? null
        })
      }
    }
  }

  setOtherData(raw: any): void {
    this.otherData = asZcashWalletOtherData(raw)
  }

  initData(): void {
    // walletLocalData
    this.otherData.isSdkInitializedOnDisk = true
    this.walletLocalDataDirty = true

    // Engine variables
    this.synchronizerStatus = 'DISCONNECTED'
    this.availableZatoshi = '0'
  }

  initSubscriptions(): void {
    const { synchronizer } = this
    if (synchronizer == null) return
    synchronizer.on('update', async payload => {
      const { scanProgress, networkBlockHeight } = payload
      this.updateBlockHeight(networkBlockHeight)

      // The synchronizer is left running across a resync, so progress sampled
      // before the rewind can be delivered after it. Every such report
      // describes the wallet the rewind is about to discard, and the tracker
      // both trusts a first-seen 100 and never goes backwards, so letting one
      // through pins the ratio for the rest of the rescan - at 1 for a stale
      // 100, or at whatever the wallet had reached if it was still syncing
      // when the resync was requested. Ignore all of them; the flag is cleared
      // once the rewind has actually happened (see resyncBlockchain).
      if (this.rescanSettling) return

      // A synchronizer still stopping describes the scan before the restart,
      // and its 100 would open the spend gate for the next one:
      if (!this.engineOn) return

      this.syncTracker.updateProgress(scanProgress)
      await this.checkAutoshielding()
    })
    synchronizer.on('statusChanged', async payload => {
      this.synchronizerStatus = payload.name
    })
    synchronizer.on('balanceChanged', async payload => {
      const {
        transparentAvailableZatoshi,
        transparentTotalZatoshi,
        saplingAvailableZatoshi,
        saplingTotalZatoshi,
        orchardAvailableZatoshi,
        orchardTotalZatoshi,
        ironwoodAvailableZatoshi,
        ironwoodTotalZatoshi
      } = payload

      this.balances = {
        transparentAvailableZatoshi,
        transparentTotalZatoshi,
        saplingAvailableZatoshi,
        saplingTotalZatoshi,
        orchardAvailableZatoshi,
        orchardTotalZatoshi,
        ironwoodAvailableZatoshi,
        ironwoodTotalZatoshi
      }
      // Transparent funds will be autoshielded so the available balance should only reflect the shielded balances
      this.availableZatoshi = computeAvailableZatoshi(this.balances)

      const total = add(
        add(
          add(transparentTotalZatoshi, saplingTotalZatoshi),
          orchardTotalZatoshi
        ),
        ironwoodTotalZatoshi
      )

      this.updateBalance(null, total)
      await this.checkAutoshielding()
    })
    synchronizer.on('transactionsChanged', async payload => {
      const { transactions } = payload
      transactions.forEach(tx => {
        // Check if the autoshielding transaction has confirmed
        if (
          tx.rawTransactionId === this.autoshielding.txid &&
          tx.minedHeight > 0
        ) {
          this.autoshielding.txid = undefined
          this.autoshielding.createAutoshieldTx = false
        }

        this.processTransaction(tx)
      })
      this.sendTransactionEvents()
    })
    synchronizer.on('error', async payload => {
      this.log.warn(`Synchronizer error: ${payload.message}`)
      if (payload.level !== 'critical') return
      await this.runRestartQueued(async () => {
        // A restart, pause or logout while this waited has already dropped
        // the synchronizer that failed:
        if (!this.engineOn || this.synchronizer !== synchronizer) return
        await this.restartEngine('the restart after a synchronizer error')
      })
    })
  }

  // This is a partial fix for handling unconfirmed txs in the seenTxCheckpoint API. It solves the problem for a single device, but multi-devices syncing the same account may still see incorrect notifications.
  isTransactionNew(edgeTransaction: EdgeTransaction): boolean {
    if (
      edgeTransaction.blockHeight === 0 &&
      edgeTransaction.confirmations === 'unconfirmed' &&
      this.seenTxCheckpoint != null &&
      !edgeTransaction.isSend
    ) {
      return true
    }
    return super.isTransactionNew(edgeTransaction)
  }

  isSynced(): boolean {
    // Synchronizer status is updated regularly and should be checked before accessing the db to avoid errors
    return this.synchronizerStatus === 'SYNCED'
  }

  processTransaction(tx: Transaction): void {
    const {
      rawTransactionId,
      raw,
      blockTimeInSeconds,
      minedHeight,
      value,
      fee,
      toAddress,
      isShielding,
      isExpired,
      memos
    } = tx
    let netNativeAmount = value
    const networkFee = fee ?? this.networkInfo.defaultNetworkFee
    if (toAddress != null) {
      // check if tx is a spend
      netNativeAmount = `-${add(netNativeAmount, networkFee)}`
    }

    const edgeMemos: EdgeMemo[] = memos
      .filter(text => text !== '')
      .map(text => ({
        memoName: 'memo',
        type: 'text',
        value: text
      }))

    // Special case for shielding txs
    let metadata: EdgeMetadata | undefined
    if (isShielding) {
      metadata = { notes: 'Shielding' }
      netNativeAmount = `-${networkFee}`
    }

    let confirmations: EdgeTransaction['confirmations'] | undefined
    if (isExpired) {
      confirmations = 'failed'
    }

    // The only pending transactions emitted from the sdk are the ones we create and it's possible
    // to see them through the 'transactionsChanged' listener before the synchronizer's sendToAddress
    // or shieldFunds resolves. In this case, we'll add the current time as the transaction date.
    const date =
      minedHeight === 0
        ? Math.max(blockTimeInSeconds, Date.now() / 1000)
        : blockTimeInSeconds

    // For outgoing transactions, carry the recipient address onto
    // `spendTargets` so the GUI can drive reverse address lookups (e.g. ZNS).
    // Shielded receives leave `toAddress` null, so no spendTargets there.
    const spendTargets =
      toAddress != null
        ? [
            {
              currencyCode: this.currencyInfo.currencyCode,
              nativeAmount: value,
              publicAddress: toAddress,
              memo: undefined,
              uniqueIdentifier: undefined
            }
          ]
        : undefined

    const edgeTransaction: EdgeTransaction = {
      blockHeight: minedHeight,
      confirmations,
      currencyCode: this.currencyInfo.currencyCode,
      date,
      isSend: netNativeAmount.startsWith('-'),
      memos: edgeMemos,
      metadata,
      nativeAmount: netNativeAmount,
      networkFee,
      networkFees: [],
      otherParams: {},
      ourReceiveAddresses: [], // Not accessible from SDK and unified addresses are deterministic
      signedTx: raw ?? '',
      spendTargets,
      tokenId: null,
      txid: rawTransactionId,
      walletId: this.walletId
    }
    this.addTransaction(null, edgeTransaction)
  }

  async checkAutoshielding(): Promise<void> {
    if (
      this.isSynced() &&
      !this.autoshielding.createAutoshieldTx &&
      gt(
        this.balances.transparentAvailableZatoshi,
        this.autoshielding.threshold
      )
    ) {
      this.autoshielding.createAutoshieldTx = true
      await this.restartSyncNetwork()
    }
  }

  async syncNetwork(opts: EdgeEnginePrivateKeyOptions): Promise<number> {
    if (!this.engineOn) return 1000

    const zcashPrivateKeys = asZcashPrivateKeys(this.currencyInfo.pluginId)(
      opts?.privateKeys
    )

    if (this.synchronizer == null) {
      // A sync task left behind by a pause can still be starting one; core
      // gives the resumed wallet a new task that calls in at once:
      if (this.synchronizerStarting != null) {
        this.log.warn('Waiting for the synchronizer start already running')
        await this.synchronizerStarting
        return 0
      }

      const { server } = pickLightwalletdServer(
        this.networkInfo.rpcNode,
        this.currentSettings
      )
      // A custom server the user chose never falls back to the default, so
      // an invalid entry waits for a settings change (killEngine ends the
      // wait), logging once per backoff step. The entry stays out of the
      // message because it can hold credentials:
      if (server == null) {
        const message =
          'The first custom lightwalletd server is not a valid URL'
        this.failSynchronizerCallers(new Error(message))
        const delay = synchronizerRetryDelay(++this.synchronizerStartFailures)
        this.log.error(
          `${message}; not syncing until it is fixed; retrying in ${
            delay / 1000
          } s`
        )
        return await this.waitBeforeRetry(delay)
      }
      const serverUrl = describeLightwalletdServer(server)
      this.log.warn(`Synchronizer server: ${serverUrl}`)

      // Callers arriving while this start runs wait for it, not for the
      // last attempt's error:
      if (this.synchronizerFailed) this.pendSynchronizerCallers()

      // Taken before the start awaits, so a restart during them shows up:
      const generation = this.synchronizerGeneration
      // Kept local: callers get the synchronizer only once the generation
      // check below passes, never one that check then discards:
      const starting = this.makeSynchronizer({
        mnemonicSeed: zcashPrivateKeys.mnemonic,
        birthdayHeight: zcashPrivateKeys.birthdayHeight,
        alias: base16.stringify(base64.parse(this.walletId)),
        newWallet: !this.otherData.isSdkInitializedOnDisk,
        ...server
      })
      let endStart = (): void => {}
      this.synchronizerStarting = new Promise<void>(resolve => {
        endStart = resolve
      })
      const finishStart = (): void => {
        this.synchronizerStarting = undefined
        endStart()
      }
      let synchronizer: ZcashSynchronizer
      try {
        synchronizer = await starting
      } catch (error: unknown) {
        finishStart()
        const message = `Synchronizer start failed on ${serverUrl}: ${String(
          error
        )}`
        // A restart already chose the server for the next attempt:
        if (generation !== this.synchronizerGeneration) {
          this.log.warn(message)
          return 1000
        }

        this.failSynchronizerCallers(error)
        // An unreachable server fails every start, so wait longer each time
        // rather than retrying at the sync task's pace:
        const delay = synchronizerRetryDelay(++this.synchronizerStartFailures)
        this.log.warn(`${message}; retrying in ${delay / 1000} s`)
        return await this.waitBeforeRetry(delay)
      }

      // A restart while the synchronizer was starting means it may use a
      // server the settings no longer choose. Drop it and let the sync task
      // call back in to build one for the current settings:
      if (generation !== this.synchronizerGeneration) {
        this.log.warn(
          `Discarding synchronizer for ${serverUrl}; the engine restarted while it started`
        )
        await synchronizer.stop().catch((error: unknown) => {
          this.log.error(`Synchronizer stop failed: ${String(error)}`)
        })
        finishStart()
        return 1000
      }

      this.synchronizer = synchronizer
      finishStart()
      // This start installed a pending promise if the last one failed, so
      // every caller is waiting on the one this resolves:
      this.synchronizerResolver(synchronizer)
      this.initData()
      this.initSubscriptions()
      await synchronizer.subscribe()

      // killEngine stops (or is stopping) this synchronizer, but could not
      // release this call because it had not parked yet:
      if (generation !== this.synchronizerGeneration) {
        this.log.warn(
          'Synchronizer restarted during subscribe; returning to the sync task'
        )
        return 1000
      }
    }

    if (this.synchronizer != null && this.autoshielding.createAutoshieldTx) {
      const generation = this.synchronizerGeneration
      return await new Promise(resolve => {
        this.log.warn('Autoshield transaction broadcasting...')
        this.synchronizer
          ?.shieldFunds({
            seed: zcashPrivateKeys.mnemonic,
            memo: '',
            threshold: this.autoshielding.threshold
          })
          .then(txid => {
            this.log.warn('Autoshield success', txid)
            this.autoshielding.txid = txid
          })
          .catch(e => {
            this.autoshielding.createAutoshieldTx = false
            this.log.error('Autoshield failed: ', e)
          })
          .finally(() => {
            // A restart while shielding found nothing to release, so return
            // to the sync task rather than park with no synchronizer:
            if (generation !== this.synchronizerGeneration) resolve(1000)
            else this.stopSyncing = resolve
          })
      })
    }

    return await new Promise(resolve => {
      this.stopSyncing = resolve
    })
  }

  /**
   * Fails every caller awaiting the synchronizer with `error`: those already
   * waiting on the pending promise, and later ones until a synchronizer
   * starts or the engine restarts.
   */
  private failSynchronizerCallers(error: unknown): void {
    const failed = Promise.reject(error)
    // Callers that await it see the error; nobody else needs to:
    failed.catch(() => {})
    // A later resolve, from a start that succeeds, is a no-op:
    this.synchronizerResolver(failed)
    this.synchronizerPromise = failed
    this.synchronizerFailed = true
  }

  /**
   * Installs a fresh pending `synchronizerPromise` for callers to wait on,
   * returning the resolver of the one it replaces.
   */
  private pendSynchronizerCallers(): (
    synchronizer: ZcashSynchronizer | PromiseLike<ZcashSynchronizer>
  ) => void {
    const previousResolver = this.synchronizerResolver
    this.synchronizerPromise = new Promise<ZcashSynchronizer>(resolve => {
      this.synchronizerResolver = resolve
    })
    // It rejects when an invalid entry or a failed start settles it, often
    // with nobody waiting. Callers that await it still see the error:
    this.synchronizerPromise.catch(() => {})
    this.synchronizerFailed = false
    return previousResolver
  }

  /**
   * Runs `task` after every earlier settings change or resync has finished,
   * surfacing its error to this caller only.
   */
  private async runRestartQueued(task: () => Promise<void>): Promise<void> {
    const run = this.restartQueue.then(task)
    this.restartQueue = run.catch(() => {})
    await run
  }

  /**
   * Parks the sync task for `delay` ms, or until a restart releases it, so a
   * restart onto another server tries that server at once. The timer
   * resolves with 0 so the sync task retries right away, where a restart
   * releases with the usual 1000.
   */
  private async waitBeforeRetry(delay: number): Promise<number> {
    return await new Promise(resolve => {
      const release = (value: number | PromiseLike<number>): void => {
        clearTimeout(timer)
        if (this.stopSyncing === release) this.stopSyncing = undefined
        resolve(value)
      }
      const timer = setTimeout(() => release(0), delay)
      this.stopSyncing = release
    })
  }

  /**
   * Has a syncNetwork call still awaiting a start discard what it builds.
   * Callers still waiting from before get the next synchronizer rather than
   * a promise nothing will settle.
   */
  private bumpSynchronizerGeneration(): void {
    this.synchronizerGeneration++
    const forwardWaiters = this.pendSynchronizerCallers()
    forwardWaiters(this.synchronizerPromise)
  }

  async killEngine(): Promise<void> {
    this.bumpSynchronizerGeneration()
    // The next synchronizer has to catch up on the blocks it missed, so
    // spends wait for its scan as they do after a login:
    this.restartSyncStatus()
    this.synchronizerStartFailures = 0
    await super.killEngine()
    await this.restartSyncNetwork()
    // A failed stop still drops the synchronizer, so a server change can go
    // on to start the next one instead of leaving the engine stopped:
    await this.synchronizer?.stop().catch((error: unknown) => {
      this.log.error(`Synchronizer stop failed: ${String(error)}`)
    })
    this.synchronizer = undefined
    // The stopped synchronizer's last status no longer describes the wallet:
    this.synchronizerStatus = 'DISCONNECTED'
  }

  /**
   * Closes the spend gate until the next scan completes, and tells the app.
   *
   * The app reads a ratio of 1 as ready to spend. The core keeps the last
   * ratio across a restart. For a resync it does reset the ratio, but a 1
   * still waiting in its update queue lands after that reset. Reporting 0
   * covers both, since the queue keeps only the newest report.
   */
  private restartSyncStatus(): void {
    this.syncComplete = false
    this.syncTracker.resetSync()
    this.sendSyncStatus({ totalRatio: 0 })
  }

  async restartSyncNetwork(): Promise<void> {
    if (this.stopSyncing != null) {
      await this.stopSyncing(1000)
      this.stopSyncing = undefined
    }
  }

  /**
   * Stops and starts the engine, unless core stops it in between. `during`
   * names the restart in the log.
   */
  private async restartEngine(during: string): Promise<void> {
    // Read the generation this call's own killEngine sets, so a kill from
    // core (pause, logout) landing during the await is not undone:
    const killing = this.killEngine()
    const generation = this.synchronizerGeneration
    await killing
    if (generation !== this.synchronizerGeneration) {
      this.log.warn(`Engine stopped during ${during}; not restarting`)
      return
    }
    await this.startEngine()
  }

  async changeUserSettings(userSettings: JsonObject): Promise<void> {
    const newSettings = asMaybe(asZcashUserSettings)(userSettings)
    if (newSettings == null) return

    // Compare inside the queue, against the settings the previous change
    // left behind, so quick on/off/on toggles each take effect:
    await this.runRestartQueued(async () => {
      const { rpcNode } = this.networkInfo
      const oldPick = pickLightwalletdServer(rpcNode, this.currentSettings)
      const newPick = pickLightwalletdServer(rpcNode, newSettings)
      this.currentSettings = newSettings
      if (matchJson(oldPick, newPick) || !this.engineOn) return

      this.log.warn(
        `Lightwalletd server changed (${describeLightwalletdPick(
          oldPick
        )} -> ${describeLightwalletdPick(newPick)}); restarting`
      )
      await this.restartEngine('the server change')
    })
  }

  async clearBlockchainCache(): Promise<void> {
    await super.clearBlockchainCache()
  }

  async resyncBlockchain(): Promise<void> {
    // Taken before the wait, so a killEngine while this waits shows up:
    const generation = this.synchronizerGeneration
    // Queued so a settings change waits for the resync to bring the engine
    // back up, then restarts it onto the new server:
    await this.runRestartQueued(async () => {
      if (!this.engineOn) {
        // A pause or logout from core while this waited behind a restart has
        // stopped the engine, and starting it again would undo that:
        if (generation !== this.synchronizerGeneration) {
          this.log.warn(
            'Engine stopped before the resync ran; clearing the cache without starting it'
          )
        }
        // Clearing the cache marks the SDK uninitialized, so the next start
        // rebuilds the wallet from the seed, which is the rewind:
        await this.clearBlockchainCache()
        return
      }

      // Ignore progress reports until the rewind has actually happened. The
      // synchronizer is deliberately left running across a resync and every call
      // below awaits, so anything it reports in the meantime describes the wallet
      // this resync is discarding (see initSubscriptions). The window is bounded
      // by this method rather than by the reports themselves: a stale report is
      // indistinguishable from a fresh one - a wallet that was still syncing when
      // the resync was requested emits sub-100 progress that looks exactly like
      // early rescan progress - and a status transition cannot bound it either,
      // since iOS suppresses the synchronizer's post-rescan SYNCED entirely.
      this.rescanSettling = true
      this.restartSyncStatus()
      let synchronizer: ZcashSynchronizer | undefined
      try {
        // A start still in flight opened the wallet file this resync
        // discards. Have it stopped rather than installed, so the next start
        // reads the cleared cache and rebuilds from the seed:
        if (this.synchronizerStarting != null) this.bumpSynchronizerGeneration()
        // Don't bother stopping and restarting the synchronizer for a resync
        await super.killEngine()
        await this.clearBlockchainCache()
        await this.startEngine()
        synchronizer = this.synchronizer
        try {
          await synchronizer?.rescan()
        } catch (e: any) {
          this.warn('resyncBlockchain failed: ', e)
        }
      } finally {
        // Unconditionally, including the paths that never reach the rewind: a
        // throw from the calls above, or no synchronizer to rescan. Leaving this
        // armed would swallow every report for the rest of the session.
        this.rescanSettling = false
      }
      // With no synchronizer to rescan (an invalid custom entry, a server
      // that failed to start, or a start this resync discarded), the cleared
      // cache leaves the SDK marked uninitialized, so the next synchronizer
      // syncNetwork builds starts the wallet over from the seed. Marking it
      // initialized here would have that synchronizer open the old wallet
      // file without a rewind:
      if (synchronizer == null) return
      this.initData()
      this.synchronizerStatus = 'SYNCING'
    })
  }

  /**
   * Refuses spends until the scan reaches the chain tip. A resync rescans the
   * whole history, and a proposal built before it finishes fails inside the
   * SDK with an error the app can only show as a generic failure.
   */
  private async checkSpendable(): Promise<void> {
    if (this.syncComplete) return

    // An invalid server entry or a failing server holds the scan back, so
    // waiting does not help. This rejects with that error, once the attempt
    // now running (if any) has failed too:
    if (this.synchronizerStartFailures > 0) await this.synchronizerPromise

    this.logSpendRefusal('scan incomplete')
    // No message: the app shows its own localized not-spendable copy for an
    // empty PendingFundsError.
    throw new PendingFundsError('')
  }

  /**
   * Logs a refusal once, not on every retry or amount edit that hits it.
   */
  private logSpendRefusal(reason: string): void {
    if (reason === this.loggedSpendRefusal) return
    this.loggedSpendRefusal = reason
    this.log(`Spend refused: ${reason}`)
  }

  /** Logs the end of a refusal: the scan finished or the SDK took a spend. */
  private logSpendAllowed(): void {
    if (this.loggedSpendRefusal == null) return
    this.loggedSpendRefusal = undefined
    this.log('Spend allowed again')
  }

  sendSyncStatus(syncStatus: EdgeSyncStatus): void {
    const wasComplete = this.syncComplete
    super.sendSyncStatus(syncStatus)
    // A finished scan ends the refusals logged before it, so the next resync
    // logs its own:
    if (!wasComplete && this.syncComplete) this.logSpendAllowed()
  }

  async getMaxSpendable(edgeSpendInfo: EdgeSpendInfo): Promise<string> {
    await this.checkSpendable()

    // Orchard -> Ironwood sweep: the SDK's Orchard-only send-max defines the
    // amount, not the wallet's whole spendable balance (which would also drag
    // Sapling funds across the turnstile). Deterministic, so the amount quoted
    // here is the amount makeSpend proposes and the user signs.
    if (isIronwoodMigrationSpend(edgeSpendInfo)) {
      const synchronizer = await this.synchronizerPromise
      const { amountZatoshi } = await synchronizer
        .proposeOrchardToIronwoodMigration()
        .catch(this.rethrowPendingMigrationError)
      return amountZatoshi
    }

    const { memos = [], spendTargets } = edgeSpendInfo
    const [spendTarget] = spendTargets
    if (spendTarget?.publicAddress == null) {
      throw new Error('makeSpend Missing publicAddress')
    }
    const synchronizer = await this.synchronizerPromise
    try {
      // We anticipate this to fail and return an error message we cna parse the spendable amount from
      await synchronizer.proposeTransfer({
        toAddress: spendTarget.publicAddress,
        zatoshi: this.availableZatoshi,
        memo: memos[0]?.value ?? ''
      })
    } catch (e: unknown) {
      this.throwIfPending(e, asZcashPendingSpendError)
      const networkFee = extractFeeFromProposeTransferErrorString(String(e))
      if (networkFee == null) throw e
      return max(sub(this.availableZatoshi, networkFee), '0')
    }
    return this.availableZatoshi
  }

  /**
   * Throws the `PendingFundsError` that `asPending` maps `error` to, if any,
   * and logs the SDK's own text, which the mapped error leaves out.
   */
  private throwIfPending(
    error: unknown,
    asPending: (error: unknown) => PendingFundsError | undefined
  ): void {
    const pendingError = asPending(error)
    if (pendingError == null) return
    const reason = error instanceof Error ? error.message : String(error)
    this.logSpendRefusal(`not yet spendable: ${reason}`)
    throw pendingError
  }

  /**
   * Promise `.catch` handler for SDK spend calls: rethrows a not-yet-spendable
   * failure as `PendingFundsError` and any other error unchanged.
   */
  private readonly rethrowPendingSpendError = (error: unknown): never => {
    this.throwIfPending(error, asZcashPendingSpendError)
    throw error
  }

  /** The same handler for the Orchard to Ironwood migration calls. */
  private readonly rethrowPendingMigrationError = (error: unknown): never => {
    this.throwIfPending(error, asZcashPendingMigrationError)
    throw error
  }

  async makeSpend(edgeSpendInfoIn: EdgeSpendInfo): Promise<EdgeTransaction> {
    // Ahead of makeSpendCheck: a resync zeroes the balance, and its
    // insufficient-funds check would otherwise hide the real reason.
    await this.checkSpendable()
    const { edgeSpendInfo, currencyCode } = this.makeSpendCheck(edgeSpendInfoIn)
    const { memos = [], tokenId } = edgeSpendInfo
    const { publicAddress, nativeAmount } = edgeSpendInfo.spendTargets[0] ?? {}

    if (publicAddress == null)
      throw new Error('makeSpend Missing publicAddress')
    if (nativeAmount == null) throw new NoAmountSpecifiedError()

    if (gte(nativeAmount, this.availableZatoshi)) {
      throw new InsufficientFundsError({ tokenId })
    }

    if (eq(nativeAmount, '0')) throw new NoAmountSpecifiedError()

    const synchronizer = await this.synchronizerPromise

    // Orchard -> Ironwood sweep: amount and fee come from the SDK's
    // Orchard-only proposal rather than the caller, so what the user signs is
    // exactly the Orchard-pool balance minus fee. Re-proposing is
    // deterministic, so this matches the getMaxSpendable quote the GUI locked.
    if (isIronwoodMigrationSpend(edgeSpendInfo)) {
      const immediate = await synchronizer
        .proposeOrchardToIronwoodMigration()
        .catch(this.rethrowPendingMigrationError)
      this.logSpendAllowed()
      return {
        blockHeight: 0,
        currencyCode,
        date: 0,
        isSend: true,
        memos,
        // Fee-only, like shielding (see processTransaction): the sweep moves
        // value between pools of this same wallet, so only the fee leaves it.
        // Debiting amount + fee would report the whole Orchard balance as gone.
        // The amount the user consents to is shown from the spend target, not
        // from here, so this does not soften the ZIP 315 disclosure.
        nativeAmount: mul(immediate.feeZatoshi, '-1'),
        networkFee: immediate.feeZatoshi,
        networkFees: [],
        otherParams: {
          proposalBase64: immediate.proposalBase64,
          ironwoodMigration: true
        },
        ourReceiveAddresses: [],
        signedTx: '',
        tokenId,
        txid: '',
        walletId: this.walletId
      }
    }

    // If a ZIP-321 Payment URI is provided, use that flow instead:
    const zip321Uri: string | undefined = (edgeSpendInfo.otherParams as any)
      ?.zip321Uri
    if (zip321Uri != null) {
      this.log('[ZEC propose] Using the payment URI')
    }

    const proposal =
      zip321Uri != null
        ? await synchronizer
            .proposeFulfillingPaymentURI(zip321Uri)
            .catch(this.rethrowPendingSpendError)
        : await synchronizer
            .proposeTransfer({
              toAddress: publicAddress,
              zatoshi: nativeAmount,
              memo: memos[0]?.value ?? ''
            })
            .catch(this.rethrowPendingSpendError)

    this.logSpendAllowed()

    const networkFee = proposal.totalFee
    this.log(`[ZEC propose] Proposal ready, fee ${networkFee}`)

    const totalTxAmount = add(nativeAmount, networkFee)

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
      networkFee,
      networkFees: [],
      otherParams: {
        proposalBase64: proposal.proposalBase64
      },
      ourReceiveAddresses: [],
      signedTx: '',
      tokenId,
      txid: '',
      walletId: this.walletId
    }

    return edgeTransaction
  }

  async signTx(
    edgeTransaction: EdgeTransaction,
    privateKeys: JsonObject
  ): Promise<EdgeTransaction> {
    const { proposalBase64, ironwoodMigration } =
      getOtherParams(edgeTransaction)
    // Ironwood migration stays fused in broadcastTx: zingolib's
    // quick_immediate_migration has no stored-proposal sign/broadcast split.
    if (ironwoodMigration === true) {
      return edgeTransaction
    }
    if (proposalBase64 == null) {
      throw new Error('Missing proposalBase64 from makeSpend')
    }
    const zcashPrivateKeys = asZcashPrivateKeys(this.pluginId)(privateKeys)
    const txParams: CreateTransferOpts = {
      proposalBase64,
      mnemonicSeed: zcashPrivateKeys.mnemonic
    }
    const synchronizer = await this.synchronizerPromise
    // createTransfer re-proposes from the stored proposal, so the SDK can
    // refuse here for the same not-yet-scanned reasons as makeSpend:
    const result = await synchronizer
      .createTransfer(txParams)
      .then(requireSpendSuccess)
      .catch(this.rethrowPendingSpendError)
    edgeTransaction.txid = result.txId
    edgeTransaction.signedTx = result.raw
    return edgeTransaction
  }

  async broadcastTx(
    edgeTransaction: EdgeTransaction,
    opts?: EdgeEnginePrivateKeyOptions
  ): Promise<EdgeTransaction> {
    const { proposalBase64, ironwoodMigration } =
      getOtherParams(edgeTransaction)

    try {
      const synchronizer = await this.synchronizerPromise
      if (ironwoodMigration === true) {
        if (proposalBase64 == null) {
          throw new Error('Missing proposalBase64 from makeSpend')
        }
        const zcashPrivateKeys = asZcashPrivateKeys(this.pluginId)(
          opts?.privateKeys
        )
        const result = await synchronizer
          .createTransfer({
            proposalBase64,
            mnemonicSeed: zcashPrivateKeys.mnemonic
          })
          .then(requireSpendSuccess)
          .catch(this.rethrowPendingMigrationError)
        edgeTransaction.txid = result.txId
      } else {
        if (edgeTransaction.txid === '' || edgeTransaction.signedTx === '') {
          throw new Error(
            'Invalid transaction: missing signed transaction data'
          )
        }
        await synchronizer.broadcastTransfer(edgeTransaction.txid)
      }
      edgeTransaction.date = Date.now() / 1000

      this.log(`SUCCESS broadcastTx ${edgeTransaction.txid}`)
    } catch (e: unknown) {
      // A not-yet-spendable refusal only needs waiting, and is logged already:
      if (asMaybePendingFundsError(e) == null) {
        this.warn(
          `FAILURE broadcastTx ${edgeTransaction.txid} failed: `,
          e instanceof Error ? e : new Error(String(e))
        )
      }
      throw e
    }
    return edgeTransaction
  }

  /**
   * Logs only the txid: a shielded payment's recipient, amount and raw
   * transaction stay out of support logs.
   */
  protected logSavedTx(edgeTransaction: EdgeTransaction): void {
    this.log(`saveTx ${edgeTransaction.txid}`)
  }

  async getAddresses(): Promise<EdgeAddress[]> {
    const getSynchronizerAddresses = async (): Promise<EdgeAddress[]> => {
      const synchronizer = await this.synchronizerPromise
      const { transparentAddress, unifiedAddress } =
        await synchronizer.deriveUnifiedAddress()
      // No Sapling address: from NU8, ZIP 219 lets value into Sapling only
      // from Sapling, so most senders could not pay one.
      const addresses: EdgeAddress[] = [
        {
          addressType: 'unifiedAddress',
          publicAddress: unifiedAddress
        },
        {
          addressType: 'transparentAddress',
          publicAddress: transparentAddress
        }
      ]

      this.otherData.cachedAddresses = addresses
      this.walletLocalDataDirty = true

      return addresses
    }

    if (this.otherData.cachedAddresses == null) {
      return await getSynchronizerAddresses()
    } else {
      getSynchronizerAddresses().catch(e => {
        this.warn('getAddresses: refreshing cached addresses failed: ', e)
      })
      return this.otherData.cachedAddresses
    }
  }
}

export async function makeCurrencyEngine(
  env: PluginEnvironment<ZcashNetworkInfo>,
  tools: ZcashTools,
  walletInfo: EdgeWalletInfo,
  opts: EdgeCurrencyEngineOptions
): Promise<EdgeCurrencyEngine> {
  const safeWalletInfo = asSafeZcashWalletInfo(walletInfo)
  const zcashIo =
    (env.nativeIo.zcash as ZcashIo) ??
    env.nativeIo['edge-currency-accountbased']?.zcash
  if (zcashIo == null) {
    throw new Error('Need zcash native IO')
  }

  const engine = new ZcashEngine(
    env,
    tools,
    safeWalletInfo,
    opts,
    zcashIo.makeSynchronizer
  )

  // Do any async initialization necessary for the engine
  await engine.loadEngine()

  return engine
}

/**
 * Reads the network fee from the insufficient-balance error proposeTransfer
 * throws when asked for the whole balance. Returns undefined for other errors.
 * Example:	"Error while sending funds: Insufficient balance (have 780000, need 790000 including fee)"
 */
const extractFeeFromProposeTransferErrorString = (
  str: string
): string | undefined => {
  const match = /have (\d+), need (\d+)/.exec(str)
  if (match == null) return undefined
  const [, balance, needed] = match
  return sub(needed, balance)
}

function requireSpendSuccess(
  result: SpendSuccess | SpendFailure
): SpendSuccess {
  if ('txId' in result && result.txId !== '') {
    return result
  }
  const message =
    'errorMessage' in result && result.errorMessage != null
      ? result.errorMessage
      : 'createTransfer failed'
  throw new Error(message)
}
