import { SignatureWithBytes } from '@mysten/sui/cryptography'
import type { ClientWithCoreApi } from '@mysten/sui/experimental'
import { Ed25519Keypair, Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519'
import { Transaction } from '@mysten/sui/transactions'
import { SUI_TYPE_ARG } from '@mysten/sui/utils'
import { add, gt, lt, sub } from 'biggystring'
import {
  EdgeAddress,
  EdgeCurrencyEngine,
  EdgeCurrencyEngineOptions,
  EdgeSpendInfo,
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
  shuffleArray
} from '../common/utils'
import {
  isInsufficientCoinBalance,
  isLowGasBalanceError,
  SuiCoin,
  SuiCursorError,
  SuiGraphqlGasSummary,
  SuiGraphqlPageInfo
} from './suiGraphql'
import { SuiTools, SuiTransactionPage } from './SuiTools'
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

/** A built transaction and what the network expects running it to do. */
interface SuiDryRun {
  serialized: Uint8Array
  networkFee: string
  /** Why the transaction would abort, or null if it would succeed. */
  executionError: string | null
}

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
   * Serializes transaction passes, the way Tron, Polkadot, Algorand, and
   * Monero guard `queryTransactions`. Overlapping passes would race the saved
   * cursor, and `killEngine` drains this before a resync clears it.
   */
  private readonly queryTxMutex = makeMutex()

  /** The stored-transaction load in progress, if any. */
  private transactionsLoading: Promise<void> | undefined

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
        const { serialized, networkFee, executionError } =
          await this.buildAndDryRun(unsignedTx)

        // For pre-built transactions, we can't determine the exact amount being sent
        // from the transaction data alone, so we set nativeAmount to '0'
        const nativeAmount = '0'

        // Check balance for fees
        const mainnetBalance = this.getBalance({ tokenId: null })
        if (gt(networkFee, mainnetBalance)) {
          throw new InsufficientFundsError({ tokenId: null, networkFee })
        }
        this.checkExecution(executionError, networkFee)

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
   * Makes every caller wait for the one load in progress. The base class
   * marks the transactions loaded before it reads the disk, so a second
   * caller would otherwise go on with the stored rows still missing, and a
   * history walk would see its rewritten rows overwritten when they arrive.
   * A load that fails is read again on the next call.
   */
  protected async loadTransactions(): Promise<void> {
    if (this.transactionsLoading == null) {
      this.transactionsLoading = super
        .loadTransactions()
        .catch((error: unknown) => {
          this.transactionsLoaded = false
          throw error
        })
        .finally(() => {
          this.transactionsLoading = undefined
        })
    }
    await this.transactionsLoading
  }

  /**
   * Builds and dry-runs on a single node, raced across nodes. The build
   * resolves object versions that the dry run then validates, so the pair has
   * to see one node's view of the chain, but racing the pair as a unit still
   * spreads load. Each attempt deserializes its own `Transaction` so that
   * parallel builds cannot interleave on shared internal state.
   *
   * A wallet that cannot cover the gas fails before any fee is known, so
   * that arrives as an `InsufficientFundsError` without one.
   */
  async buildAndDryRun(unsignedTx: string | Uint8Array): Promise<SuiDryRun> {
    // The race rejects with whichever node failed last, which may be a
    // timeout on one node after another has already said the wallet cannot
    // pay. Any node saying so is the answer the user needs.
    let unaffordable = false
    try {
      return await this.tools.raceGraphql(async url => {
        try {
          // With no `core` API on the client, `build` falls back to the SDK's
          // JSON-RPC resolver, which calls only the methods this adapter has.
          const client = this.tools.makeResolverClient(
            url
          ) as unknown as ClientWithCoreApi
          const serialized = await Transaction.from(unsignedTx).build({
            client
          })
          const simulation = await this.tools.simulateTransaction(
            url,
            serialized
          )
          return {
            serialized,
            networkFee: this.feeSum(simulation.gasSummary),
            executionError: simulation.executionError
          }
        } catch (error: unknown) {
          if (isUnaffordable(error)) unaffordable = true
          throw error
        }
      })
    } catch (error: unknown) {
      if (unaffordable || isUnaffordable(error)) {
        throw new InsufficientFundsError({ tokenId: null })
      }
      throw error
    }
  }

  /**
   * Rejects a transaction the dry run says would abort. Runs after the
   * balance checks, which give the more specific error when they apply.
   */
  private checkExecution(
    executionError: string | null,
    networkFee: string
  ): void {
    if (executionError == null) return
    if (isInsufficientCoinBalance(executionError)) {
      throw new InsufficientFundsError({ tokenId: null, networkFee })
    }
    throw new Error(`Sui transaction would fail: ${executionError}`)
  }

  async queryBalance(): Promise<void> {
    try {
      const balances = await this.tools.raceGraphql(async url => {
        const nodeBalances = await this.tools.fetchBalances(
          url,
          this.suiAddress
        )
        // Validate inside the race, so a node with a corrupt SUI total
        // loses to the next one instead of setting the balance:
        checkSuiBalances(nodeBalances, this.networkInfo.totalSupply)
        return nodeBalances
      })

      const detectedTokenIds: string[] = []
      const reported = new Set<string | null>()

      for (const bal of balances) {
        const { coinType, totalBalance } = bal

        if (coinType === SUI_TYPE_ARG) {
          this.updateBalance(null, totalBalance)
          reported.add(null)
          continue
        }

        const tokenId = this.tools.edgeTokenIdFromCoinType(coinType)
        const edgeToken = this.allTokensMap[tokenId]
        if (edgeToken == null) continue

        this.updateBalance(tokenId, totalBalance)
        reported.add(tokenId)
        if (!this.enabledTokenIds.includes(tokenId)) {
          detectedTokenIds.push(tokenId)
        }
      }

      // The service lists only coin types the address holds, so a balance
      // missing from the reply is zero. Without this, spending a token down
      // to nothing would leave its last balance showing.
      for (const tokenId of [null, ...this.enabledTokenIds]) {
        if (!reported.has(tokenId)) this.updateBalance(tokenId, '0')
      }

      if (detectedTokenIds.length > 0) {
        this.currencyEngineCallbacks.onNewTokens(detectedTokenIds)
      }

      this.syncTracker.setBalanceRatios([null, ...this.enabledTokenIds], 1)
    } catch (e: unknown) {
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
      // Report progress only for a sweep that reached the end, so an outage
      // shows as a wallet that is not synced rather than one that is.
      if (complete) {
        this.syncTracker.setHistoryRatios([null, ...this.enabledTokenIds], 1)
      }
    } catch (e: unknown) {
      this.log.warn('queryTransactions error:', e)
    } finally {
      this.sendTransactionEvents()
    }
  }

  /**
   * Sweeps history to the newest transaction. The node stays pinned for the
   * whole sweep so pagination follows a single provider's view of history,
   * while the choice of node is shuffled per sweep to spread load. Rotating
   * to another node on failure is safe because each page commits its cursor
   * as it goes. Resolves false if the engine stopped partway.
   */
  async queryTransactionsInner(): Promise<boolean> {
    const urls = shuffleArray([...this.tools.graphqlNodes])
    let lastError: unknown = new Error('No Sui GraphQL nodes configured')

    for (const url of urls) {
      try {
        return await this.sweepTransactions(url)
      } catch (error: unknown) {
        lastError = error
        this.log.warn(`queryTransactions failed on ${url}:`, error)
      }
    }
    throw lastError
  }

  private async sweepTransactions(url: string): Promise<boolean> {
    let cursor = this.otherData.historyCursor ?? null
    let restarted = false
    let loaded = false

    while (true) {
      if (!this.engineOn) return false

      let page: SuiTransactionPage
      try {
        page = await this.tools.fetchTransactionPage(
          url,
          this.suiAddress,
          cursor
        )
      } catch (error: unknown) {
        if (!(error instanceof SuiCursorError) || cursor == null || restarted) {
          throw error
        }
        // The node rejects the saved cursor itself, which happens when it came
        // from a different provider. Walking from the start is the only way
        // forward, and processing a transaction twice is harmless. If this
        // first page fails too, the node is down rather than the cursor
        // foreign, and the cursor stays for the next node to try.
        page = await this.tools.fetchTransactionPage(url, this.suiAddress, null)
        this.log.warn('Sui GraphQL rejected the saved history cursor')
        this.saveTxCursor(undefined)
        cursor = null
        restarted = true
      }
      // A page can rewrite rows the wallet already has on disk, such as ones
      // the JSON-RPC engine stored with the fee counted twice, on a first walk
      // or on one resumed after the first walk stopped partway. Loading them
      // first lets each rewritten row replace its stored copy; loaded later,
      // the stored copies would overwrite the new rows. An empty page, the
      // usual one once the wallet is synced, leaves the load deferred.
      if (!loaded && page.txs.length > 0) {
        await this.loadTransactions()
        loaded = true
      }
      if (!this.engineOn) return false

      for (const tx of page.txs) this.processTransaction(tx)
      this.sendTransactionEvents()

      const { endCursor, hasNextPage } = page.pageInfo
      // Only a page with transactions moves the saved cursor, so it always
      // sits just past a transaction this wallet has processed.
      if (endCursor != null && page.txs.length > 0) {
        this.saveTxCursor(endCursor)
      }

      if (!hasNextPage) return true
      // A long walk, such as a wallet's first, would otherwise show no
      // progress at all until it ends. This never moves a ratio backwards.
      for (const tokenId of [null, ...this.enabledTokenIds]) {
        this.syncTracker.updateHistoryRatio(tokenId, 0.5)
      }
      if (endCursor == null || endCursor === cursor) {
        throw new Error('Sui GraphQL stopped advancing through history')
      }
      cursor = endCursor
    }
  }

  private saveTxCursor(cursor: string | undefined): void {
    if (this.otherData.historyCursor === cursor) return
    this.otherData.historyCursor = cursor
    this.walletLocalDataDirty = true
  }

  /**
   * Turns one transaction into an entry per currency whose balance it moved.
   * Balance changes already include gas, so the native amount is the full net
   * change. The fee belongs to this wallet only when it paid the gas: a
   * receive or a sponsored send cost it nothing.
   */
  processTransaction(tx: SuiHistoryTx): void {
    if (tx.checkpoint == null) return
    if (tx.timestampMs == null) return
    if (tx.effects?.gasUsed == null) return

    const fee =
      tx.gasOwner === this.suiAddress ? this.feeSum(tx.effects.gasUsed) : '0'
    const date = Math.floor(parseInt(tx.timestampMs) / 1000)

    const coinTypeMap = new Map<string, string>()
    for (const bal of tx.balanceChanges ?? []) {
      const owner = bal.owner
      if (typeof owner === 'string') continue
      if ('AddressOwner' in owner && owner.AddressOwner === this.suiAddress) {
        const balance = coinTypeMap.get(bal.coinType) ?? '0'
        coinTypeMap.set(bal.coinType, add(balance, bal.amount))
      }
    }

    for (const [coinType, nativeAmount] of coinTypeMap) {
      let tokenId: string | null = null
      if (coinType !== SUI_TYPE_ARG) {
        tokenId = this.tools.edgeTokenIdFromCoinType(coinType)
        if (this.allTokensMap[tokenId] == null) continue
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
        networkFee: tokenId == null ? fee : '0',
        networkFees: [{ tokenId: null, nativeAmount: fee }],
        parentNetworkFee: tokenId == null ? undefined : fee,
        ourReceiveAddresses: isSend ? [] : [this.suiAddress],
        signedTx: tx.rawTransaction ?? '',
        isSend,
        memos: [],
        tokenId,
        walletId: this.walletId
      }
      this.addTransaction(tokenId, edgeTx)
    }
  }

  /**
   * Gathers coins of one type until they cover `amount`. Read-only by design:
   * it returns the selection instead of touching the transaction, so racing it
   * across nodes cannot produce two conflicting builds.
   */
  private async collectCoins(
    url: string,
    coinType: string,
    amount: string
  ): Promise<{ coins: SuiCoin[]; total: string }> {
    const coins: SuiCoin[] = []
    let total = '0'
    let after: string | null = null

    while (true) {
      // One request per page, so each is throttled and time-boxed on its own.
      // The node stays pinned for the whole walk, so pagination follows a
      // single provider's view.
      const page: { coins: SuiCoin[]; pageInfo: SuiGraphqlPageInfo } =
        await this.tools.fetchCoins(url, this.suiAddress, coinType, after)

      for (const coin of page.coins) {
        coins.push(coin)
        total = add(total, coin.balance)
        if (!lt(total, amount)) return { coins, total }
      }

      const { hasNextPage, endCursor } = page.pageInfo
      if (!hasNextPage || endCursor == null || endCursor === after) {
        return { coins, total }
      }
      after = endCursor
    }
  }

  /**
   * The net gas cost. A transaction that frees more storage than it uses
   * earns a rebate instead, which already shows in its balance change, so
   * the fee floors at zero.
   */
  feeSum(
    gasUsed: Pick<
      SuiGraphqlGasSummary,
      'computationCost' | 'storageCost' | 'storageRebate'
    >
  ): string {
    const { computationCost, storageCost, storageRebate } = gasUsed
    const fee = sub(add(computationCost, storageCost), storageRebate)
    return lt(fee, '0') ? '0' : fee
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
    // (a promise cannot be cancelled), so it could still save a cursor over
    // the cleared one. `super` already set `engineOn = false`, so the running
    // pass stops at its next page, a pass queued behind the mutex exits
    // immediately, and this empty pass simply waits them out.
    await this.queryTxMutex(async () => {})
  }

  async resyncBlockchain(): Promise<void> {
    await this.killEngine()
    await this.clearBlockchainCache()
    await this.startEngine()
  }

  async getMaxSpendable(spendInfo: EdgeSpendInfo): Promise<string> {
    const { tokenId } = spendInfo
    const balance = this.getBalance({
      tokenId
    })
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

      // Gather coins from one node at a time, shuffled, paging that node with
      // per-page throttle and timeout (like `sweepTransactions`). Rotating on
      // failure OR shortfall also drops a lagging node that under-reports
      // coins in favor of a healthy one; `InsufficientFundsError` surfaces
      // only once every node comes up short.
      const coinUrls = shuffleArray([...this.tools.graphqlNodes])
      let coins: SuiCoin[] | undefined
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
        } catch (error: unknown) {
          lastCoinError =
            error instanceof Error ? error : new Error(String(error))
        }
      }
      if (coins == null || total == null) {
        throw lastCoinError ?? new InsufficientFundsError({ tokenId })
      }

      // Pass each coin by id alone, so the build resolves its current version
      // on the same node as the dry run. Pinning the version read during
      // selection would fail the dry run whenever a coin moved in between,
      // such as right after a previous send lands.
      const coinRef = (coin: SuiCoin): ReturnType<typeof tx.object> =>
        tx.object(coin.coinObjectId)

      const transferCoins = [...coins]
      const overshoot = transferCoins.pop()
      if (overshoot != null && gt(total, amount)) {
        // The final coin overshoots, so split off exactly what is needed and
        // send that alongside the whole coins gathered before it.
        const amountNeeded = sub(overshoot.balance, sub(total, amount))
        const [newCoin] = tx.splitCoins(coinRef(overshoot), [amountNeeded])

        tx.transferObjects(
          [newCoin, ...transferCoins.map(coinRef)],
          publicAddress
        )
        setGasBudget(transferCoins.length + 1)
      } else {
        // Exact match, so no split is needed.
        if (overshoot != null) transferCoins.push(overshoot)
        tx.transferObjects(transferCoins.map(coinRef), publicAddress)
        setGasBudget(transferCoins.length)
      }
    }

    tx.setSender(this.suiAddress)
    const {
      serialized,
      networkFee: estimatedFee,
      executionError
    } = await this.buildAndDryRun(await tx.toJSON())
    let networkFee = estimatedFee

    const mainnetBalance = this.getBalance({ tokenId: null })
    let nativeAmount = amount
    let parentNetworkFee: string | undefined
    if (tokenId == null) {
      nativeAmount = add(amount, networkFee)
      if (gt(nativeAmount, mainnetBalance)) {
        throw new InsufficientFundsError({ tokenId: null, networkFee })
      }
    } else {
      const tokenBalance = this.getBalance({ tokenId })
      if (gt(nativeAmount, tokenBalance)) {
        throw new InsufficientFundsError({ tokenId })
      }
      if (gt(networkFee, mainnetBalance)) {
        throw new InsufficientFundsError({ tokenId: null, networkFee })
      }
      parentNetworkFee = networkFee
      networkFee = '0'
    }
    this.checkExecution(executionError, parentNetworkFee ?? networkFee)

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
      const broadcastResult = await formatAggregateError(
        this.tools.blastGraphql(
          async url =>
            await this.tools.executeTransaction(url, signedTxObj.bytes, [
              signedTxObj.signature
            ])
        ),
        'Sui broadcast failed:'
      )

      // An aborted transaction moved nothing but its gas, so reporting it as
      // a successful send would be wrong. It is still on chain, and the next
      // history sweep records the gas it cost.
      if (broadcastResult.status === 'FAILURE') {
        throw new Error(
          `Sui transaction ${broadcastResult.digest} failed on chain`
        )
      }
      edgeTransaction.txid = broadcastResult.digest
      edgeTransaction.date = Date.now() / 1000
      this.warn(`SUCCESS broadcastTx\n${cleanTxLogs(edgeTransaction)}`)
      return edgeTransaction
    } catch (e: unknown) {
      const error = e instanceof Error ? e : new Error(String(e))
      this.warn('FAILURE broadcastTx failed: ', error)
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

/**
 * The ways a build or dry run reports a wallet that cannot pay its gas. None
 * carry a code, so they are matched on their text.
 */
const isUnaffordable = (error: unknown): boolean => {
  if (isLowGasBalanceError(error)) return true
  const message = error instanceof Error ? error.message : String(error)
  return (
    /no valid gas coins found/i.test(message) ||
    isInsufficientCoinBalance(message)
  )
}
