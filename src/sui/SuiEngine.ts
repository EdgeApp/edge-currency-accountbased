import type { GasCostSummary } from '@mysten/sui/client'
import { SignatureWithBytes } from '@mysten/sui/cryptography'
import { Ed25519Keypair, Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519'
import { Transaction } from '@mysten/sui/transactions'
import { SUI_TYPE_ARG } from '@mysten/sui/utils'
import { add, gt, lt, sub } from 'biggystring'
import {
  EdgeAddress,
  EdgeCurrencyEngine,
  EdgeCurrencyEngineOptions,
  EdgeSpendInfo,
  EdgeTokenId,
  EdgeTransaction,
  EdgeWalletInfo,
  InsufficientFundsError,
  JsonObject,
  NoAmountSpecifiedError
} from 'edge-core-js/types'
import { base64 } from 'rfc4648'

import { CurrencyEngine } from '../common/CurrencyEngine'
import { PluginEnvironment } from '../common/innerPlugin'
import { getRandomDelayMs } from '../common/network'
import { formatAggregateError } from '../common/promiseUtils'
import { makeTokenSyncTracker, TokenSyncTracker } from '../common/SyncTracker'
import { asMaybeContractLocation } from '../common/tokenHelpers'
import {
  asSafeCommonWalletInfo,
  MakeTxParams,
  SafeCommonWalletInfo
} from '../common/types'
import {
  cleanTxLogs,
  getOtherParams,
  makeMutex,
  shuffleArray,
  snooze
} from '../common/utils'
import {
  BALANCES_QUERY,
  cleanGraphqlBalances,
  cleanGraphqlExecution,
  cleanGraphqlHistoryPage,
  EXECUTE_MUTATION,
  HISTORY_QUERY,
  SuiCursorError,
  SuiGraphqlBalance,
  SuiGraphqlCoin,
  SuiGraphqlError
} from './suiGraphql'
import { SuiTools } from './SuiTools'
import {
  asSuiPrivateKeys,
  asSuiSignedTx,
  asSuiUnsignedTx,
  asSuiWalletOtherData,
  checkSuiBalances,
  SuiHistoryTx,
  SuiNetworkInfo,
  SuiOtherMethods,
  SuiWalletOtherData
} from './suiTypes'

const ADDRESS_POLL_MILLISECONDS = getRandomDelayMs(20000)

/**
 * Sweeps in a row whose first page failed on its saved cursor with an
 * uncoded GraphQL error before that cursor is dropped and history is walked
 * again from the start. `SuiCursorError` is the clear signal of a rejected
 * cursor and clears it at once; this catches a rejection the service phrases
 * some other way, without dropping the cursor on a passing outage.
 */
const MAX_CURSOR_FAILURES = 5

/** Wait before rebuilding a transaction whose input objects were stale. */
const STALE_OBJECT_RETRY_MS = 3000

/** The `Transaction.build` client type, which the GraphQL resolver stands in for. */
type BuildClient = NonNullable<
  NonNullable<Parameters<Transaction['build']>[0]>['client']
>

/**
 * A build or simulation that read an object version the chain has already
 * moved past, as happens right after this wallet's own previous transaction.
 */
const isStaleObjectError = (error: unknown): boolean =>
  /(unavailable|not available) for consumption|object version|version .* (is )?unavailable/i.test(
    String((error as Error | null)?.message ?? error)
  )

/** The SDK resolver found no SUI coin object to pay gas from. */
const isNoGasCoinsError = (error: unknown): boolean =>
  /no valid gas coins/i.test(String((error as Error | null)?.message ?? error))

export class SuiEngine extends CurrencyEngine<
  SuiTools,
  SafeCommonWalletInfo,
  TokenSyncTracker
> {
  networkInfo: SuiNetworkInfo

  otherData!: SuiWalletOtherData
  suiAddress: string
  otherMethods: SuiOtherMethods

  /**
   * The part of each balance held in Coin objects, from the latest balance
   * read. A transaction built here pays and spends only from Coin objects, so
   * funds in the address balance show in the total but cannot be sent. Unset
   * until the first read succeeds.
   */
  private spendableBalances: Map<EdgeTokenId, string> | undefined

  /** Consecutive sweeps counted toward `MAX_CURSOR_FAILURES`. */
  private cursorFailures = 0

  /**
   * Serializes transaction passes, the way Tron, Polkadot, Algorand, and
   * Monero guard `queryTransactions`. Overlapping passes would race the saved
   * cursor, and `killEngine` drains this before a resync clears it.
   */
  private readonly queryTxMutex = makeMutex()

  constructor(
    env: PluginEnvironment<SuiNetworkInfo>,
    tools: SuiTools,
    walletInfo: SafeCommonWalletInfo,
    opts: EdgeCurrencyEngineOptions
  ) {
    super(env, tools, walletInfo, opts, makeTokenSyncTracker)
    this.networkInfo = env.networkInfo
    const publicKey = new Ed25519PublicKey(walletInfo.keys.publicKey)
    this.suiAddress = publicKey.toSuiAddress()

    this.otherMethods = {
      makeTx: async (makeTxParams: MakeTxParams): Promise<EdgeTransaction> => {
        if (makeTxParams.type !== 'MakeTx') {
          throw new Error('Unrecognized makeTx type')
        }
        const { unsignedTx, metadata } = makeTxParams

        const spendableSui = this.getSpendableBalance(null)
        if (!gt(spendableSui, '0')) {
          throw new InsufficientFundsError({ tokenId: null })
        }

        const { serialized, networkFee } = await this.buildAndDryRun(unsignedTx)

        // For pre-built transactions, we can't determine the exact amount being sent
        // from the transaction data alone, so we set nativeAmount to '0'
        const nativeAmount = '0'

        // Check balance for fees
        if (gt(networkFee, spendableSui)) {
          throw new InsufficientFundsError({ tokenId: null, networkFee })
        }

        // Create the EdgeTransaction
        const edgeTx: EdgeTransaction = {
          blockHeight: 0,
          date: 0,
          currencyCode: this.currencyInfo.currencyCode,
          isSend: true,
          memos: metadata?.memos ?? [],
          nativeAmount,
          networkFee,
          networkFees: [{ tokenId: null, nativeAmount: networkFee }],
          ourReceiveAddresses: [this.suiAddress],
          otherParams: {
            unsignedBase64: base64.stringify(serialized)
          },
          tokenId: null,
          txid: '',
          signedTx: '',
          walletId: this.walletId,
          // Add metadata fields if provided
          ...(metadata?.assetAction != null && {
            assetAction: metadata.assetAction
          }),
          ...(metadata?.savedAction != null && {
            savedAction: metadata.savedAction
          }),
          ...(metadata?.metadata != null && { metadata: metadata.metadata }),
          ...(metadata?.swapData != null && { swapData: metadata.swapData })
        }
        return edgeTx
      }
    }
  }

  setOtherData(raw: any): void {
    this.otherData = asSuiWalletOtherData(raw)
  }

  /**
   * What a transaction built here can spend of `tokenId`. Before the first
   * balance read it falls back to the stored total.
   */
  private getSpendableBalance(tokenId: EdgeTokenId): string {
    if (this.spendableBalances == null) return this.getBalance({ tokenId })
    return this.spendableBalances.get(tokenId) ?? '0'
  }

  /**
   * Builds and simulates a transaction. A build right after this wallet's
   * previous transaction can read coin versions the chain has already
   * replaced, so a stale-object failure is retried once after a short wait.
   * A wallet with no SUI coin object to pay gas from fails the build, which
   * is reported as insufficient funds.
   */
  async buildAndDryRun(
    unsignedTx: string | Uint8Array
  ): Promise<{ serialized: Uint8Array; networkFee: string }> {
    try {
      try {
        return await this.buildAndDryRunOnce(unsignedTx)
      } catch (error: unknown) {
        if (!isStaleObjectError(error)) throw error
        this.log.warn('buildAndDryRun stale object, retrying:', error)
      }
      await snooze(STALE_OBJECT_RETRY_MS)
      try {
        return await this.buildAndDryRunOnce(unsignedTx)
      } catch (error: unknown) {
        if (!isStaleObjectError(error)) throw error
        throw new Error(
          'Sui: a recent transaction is still settling. Try again in a few seconds.'
        )
      }
    } catch (error: unknown) {
      if (isNoGasCoinsError(error)) {
        throw new InsufficientFundsError({ tokenId: null })
      }
      throw error
    }
  }

  /**
   * Builds and simulates on a single GraphQL node, raced across nodes. The
   * build resolves object versions that the simulation then checks, so the
   * pair has to see one node's view of the chain. Each attempt deserializes
   * its own `Transaction` so parallel builds cannot share internal state.
   */
  private async buildAndDryRunOnce(
    unsignedTx: string | Uint8Array
  ): Promise<{ serialized: Uint8Array; networkFee: string }> {
    return await this.tools.raceGraphql(async url => {
      const client = this.tools.makeResolverClient(url)
      const serialized = await Transaction.from(unsignedTx).build({
        client: client as unknown as BuildClient
      })
      const { effects } = await client.dryRunTransactionBlock({
        transactionBlock: serialized
      })
      if (effects.status.status !== 'success') {
        throw new Error(
          `Sui transaction would fail: ${
            effects.status.error ?? 'unknown error'
          }`
        )
      }
      // A storage rebate can exceed the cost, which leaves a net credit.
      // The fee shown for a spend never goes below zero.
      const fee = this.feeSum(effects.gasUsed)
      return { serialized, networkFee: lt(fee, '0') ? '0' : fee }
    })
  }

  /**
   * Reads every page of the address's balances from one node. The service
   * leaves out coin types the address holds none of.
   */
  private async fetchBalances(url: string): Promise<SuiGraphqlBalance[]> {
    const balances: SuiGraphqlBalance[] = []
    let after: string | null = null
    while (true) {
      const { balances: page, pageInfo } = cleanGraphqlBalances(
        await this.tools.callGraphql(url, BALANCES_QUERY, {
          address: this.suiAddress,
          after
        })
      )
      balances.push(...page)
      if (!pageInfo.hasNextPage) break
      if (pageInfo.endCursor == null || pageInfo.endCursor === after) {
        throw new Error('Sui GraphQL balances did not advance')
      }
      after = pageInfo.endCursor
    }
    // Validate inside the race, so a node with a corrupt SUI total loses to
    // the next one instead of setting the balance:
    checkSuiBalances(balances, this.networkInfo.totalSupply)
    return balances
  }

  async queryBalance(): Promise<void> {
    try {
      const balances = await this.tools.raceGraphql(
        async url => await this.fetchBalances(url)
      )

      const spendable = new Map<EdgeTokenId, string>()
      const detectedTokenIds: string[] = []

      for (const { coinType, totalBalance, coinBalance } of balances) {
        if (coinType === SUI_TYPE_ARG) {
          spendable.set(null, coinBalance)
          this.updateBalance(null, totalBalance)
          continue
        }

        const tokenId = this.tools.edgeTokenIdFromCoinType(coinType)
        const edgeToken = this.allTokensMap[tokenId]
        if (edgeToken == null) continue

        spendable.set(tokenId, coinBalance)
        this.updateBalance(tokenId, totalBalance)
        if (!this.enabledTokenIds.includes(tokenId)) {
          detectedTokenIds.push(tokenId)
        }
      }

      // A balance missing from the reply is zero, so a coin type the wallet
      // has emptied drops to zero rather than keeping its last amount:
      for (const tokenId of [null, ...this.enabledTokenIds]) {
        if (!spendable.has(tokenId)) {
          spendable.set(tokenId, '0')
          this.updateBalance(tokenId, '0')
        }
      }
      this.spendableBalances = spendable

      if (detectedTokenIds.length > 0) {
        this.currencyEngineCallbacks.onNewTokens(detectedTokenIds)
      }

      this.syncTracker.setBalanceRatios([null, ...this.enabledTokenIds], 1)
    } catch (e) {
      this.log.warn('queryBalance error:', e)
    }
  }

  async queryTransactions(): Promise<void> {
    return await this.queryTxMutex(
      async () => await this.queryTransactionsInnerLoop()
    )
  }

  async queryTransactionsInnerLoop(): Promise<void> {
    // A caller queued behind the mutex can land here after `killEngine` (a
    // resync or settings change wipes the session state next); do not write
    // into the fresh state.
    if (!this.engineOn) return

    try {
      const complete = await this.queryTransactionsInner()
      if (complete) {
        this.syncTracker.setHistoryRatios([null, ...this.enabledTokenIds], 1)
      }
    } catch (e) {
      this.log.warn('queryTransactions error:', e)
    } finally {
      this.sendTransactionEvents()
    }
  }

  /**
   * Sweeps the address's history to the end, trying each GraphQL node in a
   * shuffled order until one finishes. Moving to another node mid-sweep is
   * safe because each page saves its cursor as it goes. Resolves false when
   * the engine stopped before the sweep finished.
   */
  async queryTransactionsInner(): Promise<boolean> {
    const urls = shuffleArray([...this.tools.graphqlNodes])
    let lastError: Error | undefined

    for (const url of urls) {
      if (!this.engineOn) return false
      try {
        return await this.sweepTransactions(url)
      } catch (error: unknown) {
        lastError = error instanceof Error ? error : new Error(String(error))
        this.log.warn(`queryTransactions ${url} error:`, error)
      }
    }

    throw (
      lastError ??
      new Error(
        `No Sui GraphQL nodes configured for ${this.currencyInfo.pluginId}`
      )
    )
  }

  /**
   * Walks one node's pages of every transaction that changed the address,
   * oldest first, from the saved cursor. Resolves true once the last page is
   * stored and false when the engine stopped first.
   */
  private async sweepTransactions(url: string): Promise<boolean> {
    let cursor = this.otherData.historyCursor ?? null
    let firstPage = true

    while (true) {
      if (!this.engineOn) return false

      const sent = cursor
      let page: ReturnType<typeof cleanGraphqlHistoryPage>
      try {
        page = cleanGraphqlHistoryPage(
          await this.tools.callGraphql(url, HISTORY_QUERY, {
            address: this.suiAddress,
            after: sent
          })
        )
      } catch (error: unknown) {
        if (sent == null) throw error
        if (error instanceof SuiCursorError) {
          // The service no longer reads the saved cursor, so walk the whole
          // history again. Stored transactions are matched by digest, so the
          // second walk adds nothing twice.
          this.log.warn('queryTransactions cursor rejected, restarting:', error)
          this.saveHistoryCursor(undefined)
          this.cursorFailures = 0
          cursor = null
          firstPage = true
          continue
        }
        if (
          firstPage &&
          error instanceof SuiGraphqlError &&
          error.code == null
        ) {
          this.cursorFailures += 1
          if (this.cursorFailures >= MAX_CURSOR_FAILURES) {
            this.log.warn('queryTransactions dropping the saved cursor')
            this.saveHistoryCursor(undefined)
            this.cursorFailures = 0
          }
        }
        throw error
      }
      firstPage = false
      this.cursorFailures = 0

      const { transactions, pageInfo } = page
      for (const tx of transactions) {
        this.processTransaction(await this.tools.loadHistoryTx(url, tx))
      }

      const { endCursor, hasNextPage } = pageInfo
      if (endCursor != null) {
        cursor = endCursor
        // The service gives an end cursor even for a page with no
        // transactions. Only a cursor that sits on a transaction this wallet
        // has stored is saved.
        if (transactions.length > 0) this.saveHistoryCursor(endCursor)
      }

      if (!hasNextPage) return true
      if (endCursor == null || endCursor === sent) {
        throw new Error(`Sui GraphQL history did not advance: ${url}`)
      }
    }
  }

  private saveHistoryCursor(cursor: string | undefined): void {
    if (this.otherData.historyCursor === cursor) return
    this.otherData.historyCursor = cursor
    this.walletLocalDataDirty = true
  }

  /**
   * Records a transaction once per coin type whose balance it changed for
   * this address. The sign of the change sets the direction, so a transaction
   * this wallet paid for, a self-send included, is a send, and anything that
   * only added funds is a receive. The sender's SUI change already includes
   * the gas it paid.
   */
  processTransaction(tx: SuiHistoryTx): void {
    if (tx.checkpoint == null) return
    if (tx.rawTransaction == null) return

    if (tx.effects?.gasUsed == null) return
    const networkFee = this.feeSum(tx.effects?.gasUsed)
    const networkFees = [{ tokenId: null, nativeAmount: networkFee }]

    if (tx.timestampMs == null) return
    const date = Math.floor(parseInt(tx.timestampMs) / 1000)

    const coinTypeMap = new Map<string, string>()
    const balanceChanges = tx.balanceChanges ?? []
    for (const bal of balanceChanges) {
      const owner = bal.owner
      if (typeof owner === 'string') continue
      if ('AddressOwner' in owner && owner.AddressOwner === this.suiAddress) {
        const balance = coinTypeMap.get(bal.coinType) ?? '0'
        coinTypeMap.set(bal.coinType, add(balance, bal.amount))
      }
    }

    for (const [coinType, nativeAmount] of coinTypeMap) {
      let tokenId = null
      if (coinType !== SUI_TYPE_ARG) {
        tokenId = this.tools.edgeTokenIdFromCoinType(coinType)
        const edgeToken = this.allTokensMap[tokenId]
        if (edgeToken == null) continue
      }

      const currencyCode = this.getCurrencyCode(tokenId)
      if (currencyCode == null) continue

      const isSend = lt(nativeAmount, '0')
      const edgeTx: EdgeTransaction = {
        txid: tx.digest,
        date,
        currencyCode,
        confirmations: 'confirmed',
        blockHeight: parseInt(tx.checkpoint),
        nativeAmount,
        networkFee,
        networkFees,
        ourReceiveAddresses: isSend ? [] : [this.suiAddress],
        signedTx: tx.rawTransaction,
        isSend,
        memos: [], // TODO:
        tokenId,
        walletId: this.walletId
      }
      this.addTransaction(tokenId, edgeTx)
    }
  }

  /**
   * Gathers coins of one type until they cover `amount`. Read-only by design:
   * it returns the selection instead of touching the transaction. The node
   * stays pinned for the whole walk, so pagination follows one view.
   */
  private async collectCoins(
    url: string,
    coinType: string,
    amount: string
  ): Promise<{ coins: SuiGraphqlCoin[]; total: string }> {
    const client = this.tools.makeResolverClient(url)
    const coins: SuiGraphqlCoin[] = []
    let total = '0'
    let cursor: string | null = null

    while (true) {
      const { data, hasNextPage, nextCursor } = await client.getCoins({
        owner: this.suiAddress,
        coinType,
        cursor
      })

      for (const coin of data) {
        coins.push(coin)
        total = add(total, coin.balance)
        if (!lt(total, amount)) return { coins, total }
      }

      if (!hasNextPage || nextCursor == null || nextCursor === cursor) {
        return { coins, total }
      }
      cursor = nextCursor
    }
  }

  feeSum(gasUsed: GasCostSummary): string {
    const { computationCost, storageCost, storageRebate } = gasUsed
    return sub(add(computationCost, storageCost), storageRebate)
  }

  // // ****************************************************************************
  // // Public methods
  // // ****************************************************************************

  async startEngine(): Promise<void> {
    this.addToLoop('queryBalance', ADDRESS_POLL_MILLISECONDS)
    this.addToLoop('queryTransactions', ADDRESS_POLL_MILLISECONDS)
    await super.startEngine()
  }

  async killEngine(): Promise<void> {
    await super.killEngine()
    // Drain any in-flight transaction pass BEFORE `resyncBlockchain` clears
    // the cursor. That pass started while the engine was on and keeps running
    // (a promise cannot be cancelled); it can still save a cursor until it
    // finishes, so clearing first would let that late write bring back the
    // cursor the resync dropped. `super` already set `engineOn = false`, so a
    // pass queued behind the mutex exits immediately, and this empty pass
    // simply waits out the running one.
    await this.queryTxMutex(async () => {})
  }

  async resyncBlockchain(): Promise<void> {
    await this.killEngine()
    // `clearBlockchainCache` drops the history cursor, so the next sweep
    // walks from the wallet's oldest transaction again.
    await this.clearBlockchainCache()
    this.spendableBalances = undefined
    this.cursorFailures = 0
    await this.startEngine()
  }

  async getMaxSpendable(spendInfo: EdgeSpendInfo): Promise<string> {
    const { tokenId } = spendInfo
    const balance = this.getSpendableBalance(tokenId)
    const publicAddress = spendInfo.spendTargets[0]?.publicAddress
    if (publicAddress == null) {
      throw new Error('Missing publicAddress')
    }

    let maxAmount = '0'
    if (tokenId == null) {
      // We can actually send the whole balance but it requires a small change
      // to the transaction creation which cannot be nicely special-cased. We
      // can actually empty the wallet with upcoming makeMaxSpend API. For now
      // we leave 0.1 SUI behind.
      maxAmount = sub(balance, '100000000')
      if (lt(maxAmount, '0')) {
        throw new InsufficientFundsError({ tokenId: null })
      }
    } else {
      maxAmount = balance
    }

    spendInfo.spendTargets[0].nativeAmount = maxAmount
    // Use makeSpend to test for insufficient funds
    await this.makeSpend(spendInfo)
    return maxAmount
  }

  async makeSpend(edgeSpendInfoIn: EdgeSpendInfo): Promise<EdgeTransaction> {
    const { edgeSpendInfo, currencyCode } = this.makeSpendCheck(edgeSpendInfoIn)
    const { memos = [], tokenId } = edgeSpendInfo

    if (edgeSpendInfo.spendTargets.length !== 1) {
      throw new Error('Error: only one output allowed')
    }

    const { nativeAmount: amount, publicAddress } =
      edgeSpendInfo.spendTargets[0]

    if (publicAddress == null)
      throw new Error('makeSpend Missing publicAddress')
    if (amount == null) throw new NoAmountSpecifiedError()

    // Check what Coin objects hold before building, so a wallet whose funds
    // sit in the address balance gets insufficient funds, not a build error:
    const spendableSui = this.getSpendableBalance(null)
    if (tokenId == null) {
      if (gt(amount, spendableSui)) {
        throw new InsufficientFundsError({ tokenId: null })
      }
    } else {
      if (gt(amount, this.getSpendableBalance(tokenId))) {
        throw new InsufficientFundsError({ tokenId })
      }
      if (!gt(spendableSui, '0')) {
        throw new InsufficientFundsError({ tokenId: null })
      }
    }

    const tx = new Transaction()

    if (tokenId == null) {
      const coins = tx.splitCoins(tx.gas, [amount])
      tx.transferObjects([coins], publicAddress)
    } else {
      const networkLocation = asMaybeContractLocation(
        this.allTokensMap[tokenId].networkLocation
      )
      if (networkLocation == null) {
        throw new Error('Unknown token')
      }

      const setGasBudget = (coinCount: number): void => {
        // These are safe overestimates
        const base = 1000000
        const gasPerCoin = 1500000
        tx.setGasBudgetIfNotSet(base + coinCount * gasPerCoin)
      }

      // Gather coins from one node at a time, shuffled. Rotating on failure
      // OR shortfall drops a lagging node that under-reports coins in favor
      // of a healthy one; `InsufficientFundsError` surfaces only once every
      // node comes up short.
      const coinUrls = shuffleArray([...this.tools.graphqlNodes])
      let coins: SuiGraphqlCoin[] | undefined
      let total: string | undefined
      let lastCoinError: Error | undefined
      for (const url of coinUrls) {
        try {
          const result = await this.collectCoins(
            url,
            networkLocation.contractAddress,
            amount
          )
          if (lt(result.total, amount)) {
            lastCoinError = new InsufficientFundsError({ tokenId })
            continue
          }
          coins = result.coins
          total = result.total
          break
        } catch (error) {
          lastCoinError =
            error instanceof Error ? error : new Error(String(error))
        }
      }
      if (coins == null || total == null) {
        throw lastCoinError ?? new InsufficientFundsError({ tokenId })
      }

      const transferCoins = [...coins]
      if (gt(total, amount)) {
        // The final coin overshoots, so split off exactly what is needed and
        // send that alongside the whole coins gathered before it.
        const overshoot = transferCoins.pop() as SuiGraphqlCoin
        const amountNeeded = sub(overshoot.balance, sub(total, amount))
        const [newCoin] = tx.splitCoins(overshoot.coinObjectId, [amountNeeded])

        tx.transferObjects(
          [newCoin, ...transferCoins.map(c => tx.object(c.coinObjectId))],
          publicAddress
        )
        setGasBudget(transferCoins.length + 1)
      } else {
        // Exact match, so no split is needed.
        tx.transferObjects(
          transferCoins.map(c => tx.object(c.coinObjectId)),
          publicAddress
        )
        setGasBudget(transferCoins.length)
      }
    }

    tx.setSender(this.suiAddress)
    const { serialized, networkFee: estimatedFee } = await this.buildAndDryRun(
      await tx.toJSON()
    )
    let networkFee = estimatedFee

    let nativeAmount = amount
    let parentNetworkFee: string | undefined
    if (tokenId == null) {
      nativeAmount = add(amount, networkFee)
      if (gt(nativeAmount, spendableSui)) {
        throw new InsufficientFundsError({ tokenId: null, networkFee })
      }
    } else {
      if (gt(networkFee, spendableSui)) {
        throw new InsufficientFundsError({ tokenId: null, networkFee })
      }
      parentNetworkFee = networkFee
      networkFee = '0'
    }

    const edgeTx: EdgeTransaction = {
      blockHeight: 0,
      date: 0,
      currencyCode,
      isSend: true,
      memos,
      nativeAmount: `-${nativeAmount}`,
      networkFee,
      networkFees: [
        { tokenId: null, nativeAmount: parentNetworkFee ?? networkFee }
      ],
      parentNetworkFee,
      ourReceiveAddresses: [this.suiAddress],
      otherParams: {
        unsignedBase64: base64.stringify(serialized)
      },
      tokenId,
      txid: '',
      signedTx: '',
      walletId: this.walletId
    }
    return edgeTx
  }

  async signTx(
    edgeTransaction: EdgeTransaction,
    privateKeys: JsonObject
  ): Promise<EdgeTransaction> {
    const { unsignedBase64 } = asSuiUnsignedTx(getOtherParams(edgeTransaction))
    const tx = Transaction.from(unsignedBase64)

    const keys = asSuiPrivateKeys(this.currencyInfo.pluginId)(privateKeys)
    let pair: Ed25519Keypair
    if (keys.mnemonic != null) {
      pair = Ed25519Keypair.deriveKeypair(keys.mnemonic)
    } else if (keys.privateKey != null) {
      const secretKey = Buffer.from(keys.privateKey.replace(/^0x/i, ''), 'hex')
      pair = Ed25519Keypair.fromSecretKey(secretKey)
    } else {
      throw new Error('SUI: Missing keys for signing')
    }
    const res = await tx.sign({ signer: pair })
    edgeTransaction.signedTx = JSON.stringify(res)
    edgeTransaction.txid = await tx.getDigest()
    return edgeTransaction
  }

  async broadcastTx(
    edgeTransaction: EdgeTransaction
  ): Promise<EdgeTransaction> {
    try {
      const signedTxObj: SignatureWithBytes = asSuiSignedTx(
        JSON.parse(edgeTransaction.signedTx)
      )

      // Submit to every node at once. Execution is idempotent by digest, so
      // the duplicates are harmless, and a node reporting the transaction as
      // already executed is ignored as long as one submission succeeds.
      const result = await formatAggregateError(
        this.tools.blastGraphql(async url =>
          cleanGraphqlExecution(
            await this.tools.callGraphql(url, EXECUTE_MUTATION, {
              transactionDataBcs: signedTxObj.bytes,
              signatures: [signedTxObj.signature]
            })
          )
        ),
        'Sui broadcast failed:'
      )

      // A transaction that ran and failed is on chain with its gas charged,
      // so it is still a broadcast; history sync records what it cost.
      if (result.status.status !== 'success') {
        this.warn(
          `broadcastTx executed with failure: ${
            result.status.error ?? 'unknown error'
          }`
        )
      }

      edgeTransaction.txid = result.digest
      edgeTransaction.date = Date.now() / 1000
      this.warn(`SUCCESS broadcastTx\n${cleanTxLogs(edgeTransaction)}`)
      return edgeTransaction
    } catch (e: any) {
      this.warn('FAILURE broadcastTx failed: ', e)
      throw e
    }
  }

  async getAddresses(): Promise<EdgeAddress[]> {
    return [{ addressType: 'publicAddress', publicAddress: this.suiAddress }]
  }
}

export async function makeCurrencyEngine(
  env: PluginEnvironment<SuiNetworkInfo>,
  tools: SuiTools,
  walletInfo: EdgeWalletInfo,
  opts: EdgeCurrencyEngineOptions
): Promise<EdgeCurrencyEngine> {
  const safeWalletInfo = asSafeCommonWalletInfo(walletInfo)

  const engine = new SuiEngine(env, tools, safeWalletInfo, opts)

  await engine.loadEngine()

  return engine
}
