import type { SuiClient } from '@mysten/sui/client'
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
import { SuiDryRunError } from './SuiDryRunError'
import {
  ADDRESS_TRANSACTIONS_QUERY,
  BALANCES_QUERY,
  cleanAddressTransactions,
  cleanBalances,
  cleanCoins,
  cleanExecute,
  cleanSimulate,
  COINS_QUERY,
  EXECUTE_MUTATION,
  SIMULATE_QUERY,
  SuiCoin,
  SuiGraphqlAddressTransactions,
  SuiGraphqlBalances,
  SuiGraphqlCoins,
  toSuiHistoryTx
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
   * `historyCheckpoint`, and `killEngine` drains this before a resync clears
   * it.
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

        // Check balance for fees
        const mainnetBalance = this.getBalance({ tokenId: null })
        let built: { serialized: Uint8Array; networkFee: string }
        try {
          built = await this.buildAndDryRun(unsignedTx)
        } catch (error) {
          // A transaction the wallet cannot pay the gas for aborts in
          // simulation, so check the fee before reporting the abort itself:
          if (
            error instanceof SuiDryRunError &&
            gt(error.networkFee, mainnetBalance)
          ) {
            throw new InsufficientFundsError({
              tokenId: null,
              networkFee: error.networkFee
            })
          }
          throw error
        }
        const { serialized, networkFee } = built
        if (gt(networkFee, mainnetBalance)) {
          throw new InsufficientFundsError({ tokenId: null, networkFee })
        }

        // For pre-built transactions, we can't determine the exact amount being sent
        // from the transaction data alone, so we set nativeAmount to '0'
        const nativeAmount = '0'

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
   * A simulation that aborts throws `SuiDryRunError`. The race rejects with
   * whichever error arrives last, which could be another node's timeout, so
   * a dry-run failure from any node is kept here and thrown in its place:
   * callers need to recognise it.
   */
  async buildAndDryRun(
    unsignedTx: string | Uint8Array
  ): Promise<{ serialized: Uint8Array; networkFee: string }> {
    let dryRunError: SuiDryRunError | undefined
    try {
      return await this.tools.raceGraphql(async url => {
        try {
          const serialized = await Transaction.from(unsignedTx).build({
            // The resolver answers only the `SuiClient` methods the SDK's
            // JSON-RPC resolver calls, which is all `build` needs:
            client: this.tools.makeResolverClient(url) as unknown as SuiClient
          })
          const simulation = await this.tools.queryGraphql(
            url,
            SIMULATE_QUERY,
            { bcs: base64.stringify(serialized) },
            cleanSimulate
          )
          const networkFee = this.feeSum(simulation.gasUsed)
          if (simulation.status === 'FAILURE') {
            throw new SuiDryRunError(
              simulation.error ?? 'unknown error',
              networkFee
            )
          }
          return { serialized, networkFee }
        } catch (error) {
          if (error instanceof SuiDryRunError) dryRunError = error
          throw error
        }
      })
    } catch (error) {
      throw dryRunError ?? error
    }
  }

  async queryBalance(): Promise<void> {
    try {
      const balances = await this.tools.raceGraphql(async url => {
        const nodeBalances: Array<{ coinType: string; totalBalance: string }> =
          []
        let after: string | null = null
        while (true) {
          const page: SuiGraphqlBalances = await this.tools.queryGraphql(
            url,
            BALANCES_QUERY,
            { owner: this.suiAddress, after },
            cleanBalances
          )
          nodeBalances.push(...page.balances)
          if (!page.hasNextPage) break
          if (page.endCursor == null) {
            throw new Error('Sui GraphQL gave no cursor for the next balances')
          }
          after = page.endCursor
        }
        // Validate inside the race, so a node with a corrupt SUI total
        // loses to the next one instead of setting the balance:
        checkSuiBalances(nodeBalances, this.networkInfo.totalSupply)
        return nodeBalances
      })

      const detectedTokenIds: string[] = []

      for (const bal of balances) {
        const { coinType, totalBalance } = bal

        if (coinType === SUI_TYPE_ARG) {
          this.updateBalance(null, totalBalance)
          continue
        }

        const tokenId = this.tools.edgeTokenIdFromCoinType(coinType)
        const edgeToken = this.allTokensMap[tokenId]
        if (edgeToken == null) continue

        this.updateBalance(tokenId, totalBalance)
        if (!this.enabledTokenIds.includes(tokenId)) {
          detectedTokenIds.push(tokenId)
        }
      }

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
      async () => await this.queryTransactionsInner()
    )
  }

  private async queryTransactionsInner(): Promise<void> {
    // A caller queued behind the mutex can land here after `killEngine` (a
    // resync or settings change wipes the session state next); do not write
    // into the fresh state.
    if (!this.engineOn) return

    let synced = false
    try {
      // The sweep reads the saved checkpoint again and matches the
      // transactions it already added by txid, but `loadEngine` only loads
      // the stored ones on a first-ever sync. Load them on a warm launch
      // too, or those transactions are reported as new a second time:
      if (!this.transactionsLoaded) await this.loadTransactions()
      await this.sweepTransactions()
      synced = true
    } catch (e) {
      this.log.warn('queryTransactions error:', e)
    }

    // Transactions a failed sweep did reach are still reported, but history
    // only counts as synced once a sweep has reached the end:
    this.sendTransactionEvents()
    // A sweep that `killEngine` stopped early did not reach the end:
    if (synced && this.engineOn) {
      this.syncTracker.setHistoryRatios([null, ...this.enabledTokenIds], 1)
    }
  }

  /**
   * Walks the wallet's history to the end, on one node at a time, shuffled
   * to spread load. Rotating to another node on failure is safe because each
   * page saves its checkpoint as it goes.
   */
  private async sweepTransactions(): Promise<void> {
    const urls = shuffleArray([...this.tools.graphqlNodes])
    let lastError: Error | undefined
    for (const url of urls) {
      try {
        await this.sweepTransactionsFrom(url)
        return
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error))
      }
    }
    throw lastError ?? new Error('Sui: no GraphQL node available for history')
  }

  /**
   * Pages through the transactions that touch the wallet, oldest first, from
   * the saved checkpoint. The saved checkpoint itself is read again, since
   * the last sweep may have stopped partway through it; the transactions it
   * already added are matched by txid. Page cursors are only good within one
   * sweep, so between sweeps the position is the checkpoint, which does not
   * expire. It stops between pages once the engine is off, so `killEngine`,
   * which waits for it, does not wait out a long history; the next sweep
   * resumes from the saved checkpoint.
   */
  private async sweepTransactionsFrom(url: string): Promise<void> {
    const saved = Number(this.otherData.historyCheckpoint)
    const afterCheckpoint = saved > 0 ? saved - 1 : undefined
    let after: string | null = null

    while (this.engineOn) {
      const page: SuiGraphqlAddressTransactions = await this.tools.queryGraphql(
        url,
        ADDRESS_TRANSACTIONS_QUERY,
        { owner: this.suiAddress, after, afterCheckpoint },
        cleanAddressTransactions
      )

      for (const row of page.transactions) {
        const tx = toSuiHistoryTx(
          row,
          await this.tools.loadBalanceChanges(url, row)
        )
        this.processTransaction(tx)
      }

      const last = page.transactions[page.transactions.length - 1]
      if (last != null) {
        this.saveHistoryCheckpoint(last.effects.checkpoint.sequenceNumber)
      }

      if (!page.hasNextPage) return
      if (page.endCursor == null) {
        throw new Error('Sui GraphQL gave no cursor for the next transactions')
      }
      after = page.endCursor
    }
  }

  private saveHistoryCheckpoint(checkpoint: string): void {
    if (this.otherData.historyCheckpoint === checkpoint) return
    this.otherData.historyCheckpoint = checkpoint
    this.walletLocalDataDirty = true
  }

  /**
   * Records one row per coin type whose balance the transaction changed for
   * the wallet. Each row is a send when that coin's net change is negative,
   * so in a swap the coin given up is sent and the coin gained is received.
   * Only the gas owner pays the fee, which may be someone other than the
   * sender (a sponsor). The SUI row carries the fee, which its balance change
   * already includes; a token row carries it as `parentNetworkFee`, as
   * `makeSpend` does.
   */
  processTransaction(tx: SuiHistoryTx): void {
    const paidGas = tx.gasOwner === this.suiAddress

    if (tx.checkpoint == null) return
    if (tx.rawTransaction == null) return

    if (tx.effects?.gasUsed == null) return
    // Only the gas owner pays the fee:
    const networkFee = paidGas ? this.feeSum(tx.effects.gasUsed) : '0'
    const networkFees = paidGas
      ? [{ tokenId: null, nativeAmount: networkFee }]
      : []

    if (tx.timestampMs == null) return
    const date = Math.floor(parseInt(tx.timestampMs) / 1000)

    const coinTypeMap = new Map<string, string>()
    const balanceChanges = tx.balanceChanges ?? []
    for (const bal of balanceChanges) {
      if (bal.owner.AddressOwner === this.suiAddress) {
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

      const isSend = lt(nativeAmount, '0')
      const edgeTx: EdgeTransaction = {
        txid: tx.digest,
        date,
        currencyCode,
        confirmations: 'confirmed',
        blockHeight: parseInt(tx.checkpoint),
        nativeAmount,
        networkFee: tokenId == null ? networkFee : '0',
        networkFees,
        parentNetworkFee: tokenId != null && paidGas ? networkFee : undefined,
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
  ): Promise<{ coins: SuiCoin[]; total: string }> {
    const coins: SuiCoin[] = []
    let total = '0'
    let after: string | null = null

    while (true) {
      // Each page is its own throttled, time-boxed request. The node stays
      // pinned for the whole walk, so pagination follows one node's view.
      const page: SuiGraphqlCoins = await this.tools.queryGraphql(
        url,
        COINS_QUERY,
        {
          owner: this.suiAddress,
          type: `0x2::coin::Coin<${coinType}>`,
          after
        },
        cleanCoins
      )

      for (const coin of page.coins) {
        coins.push(coin)
        total = add(total, coin.balance)
        if (!lt(total, amount)) return { coins, total }
      }

      if (!page.hasNextPage || page.endCursor == null) return { coins, total }
      after = page.endCursor
    }
  }

  feeSum(gasUsed: {
    computationCost: string
    storageCost: string
    storageRebate: string
  }): string {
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
    // `historyCheckpoint`. That pass started while the engine was on and keeps
    // running (a promise cannot be cancelled); it can still save a checkpoint
    // until it finishes, so clearing first would let that late write clobber
    // the reset and skip the history before it. `super` already set
    // `engineOn = false`, so a pass queued behind the mutex exits
    // immediately, and this empty pass simply waits out the running one.
    await this.queryTxMutex(async () => {})
  }

  async resyncBlockchain(): Promise<void> {
    await this.killEngine()
    // Drops `historyCheckpoint`, so the next sweep starts from the wallet's
    // first transaction:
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
      // a throttle and timeout per page, so a wallet with many coin objects
      // neither bursts a node's rate limit nor has to finish within one
      // request's timeout. Rotating on failure OR shortfall also drops a
      // lagging node that under-reports coins in favor of a healthy one;
      // `InsufficientFundsError` surfaces only once every node comes up short.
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
        const overshoot = transferCoins.pop() as SuiCoin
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
    let built: { serialized: Uint8Array; networkFee: string }
    try {
      built = await this.buildAndDryRun(await tx.toJSON())
    } catch (error) {
      // A spend above the balance still builds, then aborts in simulation, so
      // check the funds before reporting the abort itself:
      if (error instanceof SuiDryRunError) {
        this.checkSpendFunds(tokenId, amount, error.networkFee)
      }
      throw error
    }
    const { serialized } = built
    let networkFee = built.networkFee
    this.checkSpendFunds(tokenId, amount, networkFee)

    let nativeAmount = amount
    let parentNetworkFee: string | undefined
    if (tokenId == null) {
      nativeAmount = add(amount, networkFee)
    } else {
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

  /** Throws `InsufficientFundsError` if the wallet cannot cover a spend. */
  private checkSpendFunds(
    tokenId: string | null,
    amount: string,
    networkFee: string
  ): void {
    const mainnetBalance = this.getBalance({ tokenId: null })
    if (tokenId == null) {
      if (gt(add(amount, networkFee), mainnetBalance)) {
        throw new InsufficientFundsError({ tokenId: null, networkFee })
      }
      return
    }
    const tokenBalance = this.getBalance({ tokenId })
    if (gt(amount, tokenBalance)) {
      throw new InsufficientFundsError({ tokenId })
    }
    if (gt(networkFee, mainnetBalance)) {
      throw new InsufficientFundsError({ tokenId: null, networkFee })
    }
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
      const execution = await formatAggregateError(
        this.tools.blastGraphql(
          async url =>
            await this.tools.queryGraphql(
              url,
              EXECUTE_MUTATION,
              {
                bytes: signedTxObj.bytes,
                signatures: [signedTxObj.signature]
              },
              cleanExecute
            )
        ),
        'Sui broadcast failed:'
      )

      // An aborted transaction is still on chain and still charged gas, so
      // it is a broadcast like any other:
      if (execution.status === 'FAILURE') {
        this.warn(
          `broadcastTx executed with failure: ${String(execution.error)}`
        )
      }
      edgeTransaction.txid = execution.digest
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
