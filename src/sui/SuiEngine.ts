import { CoinStruct, GasCostSummary } from '@mysten/sui/client'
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
  shuffleArray
} from '../common/utils'
import { SuiCursorRejectedError } from './suiGraphql'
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

/** What the SDK's gas resolver throws when the sender has no SUI coins. */
const NO_GAS_COINS_MESSAGE = 'No valid gas coins found for the transaction.'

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
   * The part of each balance held in coin objects, keyed by token. The SDK
   * pays gas and splits only from coins, so anything in the address balance
   * counts toward the total but cannot be sent. Filled by `queryBalance`.
   */
  private readonly spendableBalances = new Map<EdgeTokenId, string>()

  /**
   * Set once a rejected cursor has sent history back to the start. A later
   * rejection moves on to the next node instead, so providers with
   * incompatible cursors cannot force a full walk on every poll. A resync
   * clears it along with the cursor.
   */
  private cursorRewalked = false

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
        this.checkSpendable(null, '0')
        const { serialized, networkFee } = await this.buildAndDryRun(unsignedTx)

        // For pre-built transactions, we can't determine the exact amount being sent
        // from the transaction data alone, so we set nativeAmount to '0'
        const nativeAmount = '0'

        // Check balance for fees
        if (gt(networkFee, this.getSpendableBalance(null))) {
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
   * Builds and dry-runs on a single node, raced across nodes. The build
   * resolves object versions that the dry run then validates, so the pair has
   * to see one node's view of the chain -- but racing the pair as a unit still
   * spreads load. Each attempt deserializes its own `Transaction` so that
   * parallel builds cannot interleave on shared internal state.
   *
   * A failed simulation throws: a build with an explicit gas budget skips the
   * SDK's own status check, and a failed simulation must never produce a fee
   * the user can sign.
   */
  async buildAndDryRun(
    unsignedTx: string | Uint8Array
  ): Promise<{ serialized: Uint8Array; networkFee: string }> {
    return await this.tools.raceRpc(this.tools.graphqlNodes, async client => {
      let serialized: Uint8Array
      try {
        serialized = await Transaction.from(unsignedTx).build({ client })
      } catch (error: unknown) {
        if (error instanceof Error && error.message === NO_GAS_COINS_MESSAGE) {
          throw new InsufficientFundsError({ tokenId: null })
        }
        throw error
      }

      const { effects } = await client.dryRunTransactionBlock({
        transactionBlock: serialized
      })
      if (effects.status.status !== 'success') {
        throw new Error(
          `Sui transaction simulation failed: ${
            effects.status.error ?? 'unknown error'
          }`
        )
      }

      return { serialized, networkFee: this.feeSum(effects.gasUsed) }
    })
  }

  async queryBalance(): Promise<void> {
    try {
      const balances = await this.tools.raceRpc(
        this.tools.graphqlNodes,
        async (_client, url) => {
          const nodeBalances = await this.tools.fetchBalances(
            url,
            this.suiAddress
          )
          // Validate inside the race, so a node with a corrupt SUI total
          // loses to the next one instead of setting the balance:
          checkSuiBalances(nodeBalances, this.networkInfo.totalSupply)
          return nodeBalances
        }
      )

      const detectedTokenIds: string[] = []
      const reported = new Set<EdgeTokenId>()

      for (const bal of balances) {
        const { coinType, totalBalance, coinBalance } = bal

        if (coinType === SUI_TYPE_ARG) {
          this.updateBalances(null, totalBalance, coinBalance)
          reported.add(null)
          continue
        }

        const tokenId = this.tools.edgeTokenIdFromCoinType(coinType)
        const edgeToken = this.allTokensMap[tokenId]
        if (edgeToken == null) continue

        this.updateBalances(tokenId, totalBalance, coinBalance)
        reported.add(tokenId)
        if (!this.enabledTokenIds.includes(tokenId)) {
          detectedTokenIds.push(tokenId)
        }
      }

      // The service lists only the coin types the address holds now, so a
      // balance spent down to nothing disappears instead of reading zero:
      for (const tokenId of [null, ...this.enabledTokenIds]) {
        if (!reported.has(tokenId)) this.updateBalances(tokenId, '0', '0')
      }

      if (detectedTokenIds.length > 0) {
        this.currencyEngineCallbacks.onNewTokens(detectedTokenIds)
      }

      this.syncTracker.setBalanceRatios([null, ...this.enabledTokenIds], 1)
    } catch (e) {
      this.log.warn('queryBalance error:', e)
    }
  }

  private updateBalances(
    tokenId: EdgeTokenId,
    totalBalance: string,
    coinBalance: string
  ): void {
    this.updateBalance(tokenId, totalBalance)
    this.spendableBalances.set(tokenId, coinBalance)
  }

  /**
   * The amount of `tokenId` the wallet can send: the part held in coin
   * objects. Before the first balance query of a session there is no figure
   * yet, so this falls back to the stored total and leaves the dry run to
   * catch a shortfall.
   */
  getSpendableBalance(tokenId: EdgeTokenId): string {
    return this.spendableBalances.get(tokenId) ?? this.getBalance({ tokenId })
  }

  /**
   * Rejects a send the coin objects cannot cover before building it, so the
   * user sees insufficient funds instead of a build or simulation error.
   * Every send pays gas from SUI coins, so it needs some.
   */
  private checkSpendable(tokenId: EdgeTokenId, amount: string): void {
    if (!gt(this.getSpendableBalance(null), '0')) {
      throw new InsufficientFundsError({ tokenId: null })
    }
    if (gt(amount, this.getSpendableBalance(tokenId))) {
      throw new InsufficientFundsError({ tokenId })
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

    let complete = false
    try {
      complete = await this.queryTransactionsInner()
    } catch (e) {
      this.log.warn('queryTransactions error:', e)
    }

    this.sendTransactionEvents()

    // Only report progress that actually happened, so an outage shows as a
    // wallet failing to sync rather than one that looks finished.
    if (complete) {
      this.syncTracker.setHistoryRatios([null, ...this.enabledTokenIds], 1)
    }
  }

  /**
   * Sweeps the address's history to the newest transaction, one node at a
   * time in shuffled order to spread load. Rotating on failure is safe
   * because each page commits its cursor as it goes, and every node continues
   * from that one cursor. A node that stops handing out new cursors before
   * the end also passes the sweep on. Throws the last error when any node
   * failed, and resolves false when every node stalled.
   */
  async queryTransactionsInner(): Promise<boolean> {
    const urls = shuffleArray([...this.tools.graphqlNodes])
    let lastError: Error | undefined
    let stalled = false

    for (let i = 0; i < urls.length; ) {
      try {
        if (await this.sweepTransactions(urls[i])) return true
        stalled = true
        ++i
      } catch (error: unknown) {
        if (error instanceof SuiCursorRejectedError && !this.cursorRewalked) {
          // A cursor the service no longer accepts would fail every poll.
          // Walk again from the start on the same node; `addTransaction`
          // skips the transactions already stored.
          this.cursorRewalked = true
          this.log.warn(`Sui history restarting: ${error.message}`)
          this.saveCursor(undefined)
          continue
        }
        lastError = error instanceof Error ? error : new Error(String(error))
        ++i
      }
    }

    if (lastError != null) throw lastError
    if (stalled) return false
    throw new Error('Sui: no GraphQL node available for tx query')
  }

  private async sweepTransactions(url: string): Promise<boolean> {
    while (true) {
      const after = this.otherData.txCursor
      const { nodes, hasNextPage, endCursor } =
        await this.tools.fetchTransactionPage(url, this.suiAddress, after)

      for (const tx of nodes) {
        this.processTransaction(
          tx,
          tx.sender === this.suiAddress ? 'from' : 'to'
        )
      }

      // An empty page still carries a cursor, marking how far the service
      // scanned, so it is saved too. Committing every page keeps the progress
      // of a sweep that fails partway.
      if (endCursor != null) this.saveCursor(endCursor)
      if (!hasNextPage) return true

      // Asking again with the same cursor would loop forever:
      if (endCursor == null || endCursor === after) {
        this.log.warn(
          `Sui history stalled after cursor ${String(after)} on ${url}`
        )
        return false
      }
    }
  }

  private saveCursor(cursor: string | undefined): void {
    if (this.otherData.txCursor === cursor) return
    this.otherData.txCursor = cursor
    this.walletLocalDataDirty = true
  }

  processTransaction(tx: SuiHistoryTx, direction: 'from' | 'to'): void {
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

    for (const [coinType, bal] of coinTypeMap) {
      let tokenId = null
      const nativeAmount = bal
      if (coinType !== SUI_TYPE_ARG) {
        tokenId = this.tools.edgeTokenIdFromCoinType(coinType)
        const edgeToken = this.allTokensMap[tokenId]
        if (edgeToken == null) continue
      }

      const currencyCode = this.getCurrencyCode(tokenId)
      if (currencyCode == null) continue

      // The sender pays unless someone sponsors the gas, so a wallet that
      // paid gas for another sender's transaction also loses SUI:
      const isSend = direction === 'from' || lt(nativeAmount, '0')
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
   * it returns the selection instead of touching the transaction, so racing it
   * across nodes cannot produce two conflicting builds.
   */
  private async collectCoins(
    url: string,
    coinType: string,
    amount: string
  ): Promise<{ coins: CoinStruct[]; total: string }> {
    const coins: CoinStruct[] = []
    let total = '0'
    let cursor: string | null | undefined

    while (true) {
      // Each page is its own throttled, time-boxed request. The node stays
      // pinned for the whole walk, so pagination follows a single provider's
      // view.
      const { data, hasNextPage, nextCursor } = await this.tools
        .getClient(url)
        .getCoins({
          owner: this.suiAddress,
          coinType,
          cursor
        })

      for (const coin of data) {
        coins.push(coin)
        total = add(total, coin.balance)
        if (!lt(total, amount)) return { coins, total }
      }

      // Without the cursor the node would hand back the first page again:
      if (!hasNextPage || nextCursor == null) return { coins, total }
      cursor = nextCursor
    }
  }

  /**
   * Gas charged net of the storage rebate. A rebate larger than the costs, as
   * when merging many coins, nets out negative; that counts as free rather
   * than as a negative fee.
   */
  feeSum(gasUsed: GasCostSummary): string {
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
    // Drain any in-flight transaction pass BEFORE `resyncBlockchain` clears the
    // cursor. That pass started while the engine was on and keeps running (a
    // promise cannot be cancelled); it can still `saveCursor` until it
    // finishes, so clearing first would let that late write put the old cursor
    // back and skip the history the resync is meant to reload. `super` already
    // set `engineOn = false`, so a pass queued behind the mutex exits
    // immediately, and this empty pass simply waits out the running one.
    await this.queryTxMutex(async () => {})
  }

  async resyncBlockchain(): Promise<void> {
    await this.killEngine()
    // `clearBlockchainCache` drops the cursor, so the next sweep walks from
    // the wallet's first transaction again.
    await this.clearBlockchainCache()
    this.spendableBalances.clear()
    this.cursorRewalked = false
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
    this.checkSpendable(tokenId, amount)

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
      // per-page throttle + timeout (like `sweepTransactions`). Rotating on
      // failure OR shortfall also drops a lagging node that under-reports
      // coins in favor of a healthy one; `InsufficientFundsError` surfaces
      // only once every node comes up short.
      const coinUrls = shuffleArray([...this.tools.graphqlNodes])
      let coins: CoinStruct[] | undefined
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

      // Pass each coin by the version and digest the lookup returned, so the
      // build needs no second object lookup to resolve them:
      const coinRef = (
        coin: CoinStruct
      ): ReturnType<Transaction['objectRef']> =>
        tx.objectRef({
          objectId: coin.coinObjectId,
          version: coin.version,
          digest: coin.digest
        })

      const transferCoins = [...coins]
      if (gt(total, amount)) {
        // The final coin overshoots, so split off exactly what is needed and
        // send that alongside the whole coins gathered before it.
        const overshoot = transferCoins.pop() as CoinStruct
        const amountNeeded = sub(overshoot.balance, sub(total, amount))
        const [newCoin] = tx.splitCoins(coinRef(overshoot), [amountNeeded])

        tx.transferObjects(
          [newCoin, ...transferCoins.map(coinRef)],
          publicAddress
        )
        setGasBudget(transferCoins.length + 1)
      } else {
        // Exact match, so no split is needed.
        tx.transferObjects(transferCoins.map(coinRef), publicAddress)
        setGasBudget(transferCoins.length)
      }
    }

    tx.setSender(this.suiAddress)
    const { serialized, networkFee: estimatedFee } = await this.buildAndDryRun(
      await tx.toJSON()
    )
    let networkFee = estimatedFee

    const mainnetBalance = this.getSpendableBalance(null)
    let nativeAmount = amount
    let parentNetworkFee: string | undefined
    if (tokenId == null) {
      nativeAmount = add(amount, networkFee)
      if (gt(nativeAmount, mainnetBalance)) {
        throw new InsufficientFundsError({ tokenId: null, networkFee })
      }
    } else {
      const tokenBalance = this.getSpendableBalance(tokenId)
      if (gt(nativeAmount, tokenBalance)) {
        throw new InsufficientFundsError({ tokenId })
      }
      if (gt(networkFee, mainnetBalance)) {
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
        this.tools.blastRpc(
          this.tools.graphqlNodes,
          async (_client, url) =>
            await this.tools.executeTransaction(url, signedTxObj.bytes, [
              signedTxObj.signature
            ])
        ),
        'Sui broadcast failed:'
      )

      if (result.errors.length > 0) {
        this.warn(
          `broadcastTx executed with errors: ${result.errors.join('; ')}`
        )
      }
      if (result.status === 'FAILURE') {
        // The chain ran it and charged gas, so it is a real transaction with
        // a txid, not a failed broadcast to retry:
        this.warn(
          `broadcastTx executed but failed: ${result.error ?? 'unknown error'}`
        )
      }

      if (result.digest !== '') edgeTransaction.txid = result.digest
      edgeTransaction.date = Date.now() / 1000
      this.warn(`SUCCESS broadcastTx\n${cleanTxLogs(edgeTransaction)}`)
      return edgeTransaction
    } catch (error: unknown) {
      this.warn(`FAILURE broadcastTx failed: ${String(error)}`)
      throw error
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
