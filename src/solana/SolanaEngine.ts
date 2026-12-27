import {
  ACCOUNT_SIZE,
  createAssociatedTokenAccountInstruction,
  createTransferCheckedInstruction,
  getAssociatedTokenAddressSync
} from '@solana/spl-token'
import {
  AccountInfo,
  BlockhashWithExpiryBlockHeight,
  ComputeBudgetProgram,
  ConfirmedSignatureInfo,
  Connection,
  Keypair,
  MessageV0,
  PublicKey,
  RecentPrioritizationFees,
  SignatureStatus,
  SolanaJSONRPCErrorCode,
  SystemProgram,
  TokenAmount,
  TokenBalance,
  TransactionError,
  TransactionInstruction,
  TransactionMessage,
  TransactionResponse,
  VersionedTransaction,
  VersionedTransactionResponse
} from '@solana/web3.js'
import { add, eq, gt, gte, lt, max, mul, sub } from 'biggystring'
import { asMaybe, asNumber, asObject } from 'cleaners'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineOptions,
  EdgeFetchFunction,
  EdgeSpendInfo,
  EdgeTokenId,
  EdgeTransaction,
  EdgeWalletInfo,
  InsufficientFundsError,
  JsonObject,
  NoAmountSpecifiedError
} from 'edge-core-js/types'
import { base16, base64 } from 'rfc4648'

import { CurrencyEngine } from '../common/CurrencyEngine'
import { PluginEnvironment } from '../common/innerPlugin'
import { getRandomDelayMs } from '../common/network'
import {
  asyncStaggeredRace,
  asyncWaterfall,
  formatAggregateError,
  promiseAny,
  timeout
} from '../common/promiseUtils'
import { makeTokenSyncTracker, TokenSyncTracker } from '../common/SyncTracker'
import { MakeTxParams } from '../common/types'
import {
  cache,
  cleanServerUrl,
  cleanTxLogs,
  getOtherParams,
  makeEngineFetch,
  redactText,
  shortenText,
  snooze
} from '../common/utils'
import { SolanaTools } from './SolanaTools'
import {
  AccountBalance,
  asAccountBalance,
  asSafeSolanaWalletInfo,
  asSolanaCustomFee,
  asSolanaMakeTxParams,
  asSolanaPrivateKeys,
  asSolanaSpendInfoOtherParams,
  asSolanaTxOtherParams,
  asSolanaWalletOtherData,
  asTokenBalances,
  ParsedTxAmount,
  RpcRequest,
  SafeSolanaWalletInfo,
  SolanaNetworkInfo,
  SolanaWalletOtherData,
  wasSolanaTxOtherParams
} from './solanaTypes'

const ACCOUNT_POLL_MILLISECONDS = getRandomDelayMs(20000)
const TRANSACTION_POLL_MILLISECONDS = getRandomDelayMs(20000)

// How long broadcastTx waits on one node before counting it as failed. Sends
// and status lookups are single requests.
const NODE_REQUEST_TIMEOUT_MS = 10000
// Confirming outlasts the blockhash, so a slow but healthy node still gets the
// whole window. A blockhash expires 150 blocks after its own: about 30 s with
// 200ms slots, and 60 s if blocks slow to the old 400ms pace.
const NODE_CONFIRM_TIMEOUT_MS = 60000
// Much tighter than the other two, because the resubmit loop asks every node
// for the height every 400ms: a node that cannot answer within a second is
// left out of that pass rather than holding up the next resubmission.
const NODE_HEIGHT_TIMEOUT_MS = 1000
// How often broadcastTx asks each node for the transaction's status while it
// waits to confirm. Since Alpenglow a status turns final within a second of
// landing, so a send usually settles within two polls.
const STATUS_POLL_MS = 500

const asRpcErrorCode = asMaybe(asObject({ code: asNumber }))

/**
 * An unsupported transaction version is a property of our request, not of the
 * node: every node answers it the same way on every sync, so asking again can
 * never succeed. Timeouts, rate limits and unhealthy nodes are the opposite,
 * and are the only failures worth freezing the watermark for.
 */
const isUnsupportedTransactionVersion = (error: unknown): boolean =>
  asRpcErrorCode(error)?.code ===
  SolanaJSONRPCErrorCode.JSON_RPC_SERVER_ERROR_UNSUPPORTED_TRANSACTION_VERSION

interface TransactionChunk {
  /** One entry per requested signature, in the order they were requested. */
  transactions: Array<VersionedTransactionResponse | null>
  /** Signatures no node served, for a reason another sync may not repeat. */
  unavailable: Set<string>
}

/** A node's answer that the transaction's version is newer than we declare. */
const UNSUPPORTED_VERSION = 'unsupportedVersion'

export class SolanaEngine extends CurrencyEngine<
  SolanaTools,
  SafeSolanaWalletInfo,
  TokenSyncTracker
> {
  lightMode: boolean
  networkInfo: SolanaNetworkInfo
  base58PublicKey: string
  feePerSignature: string
  getPriorityFee: () => Promise<string>
  getRecentBlockhash: () => Promise<BlockhashWithExpiryBlockHeight>
  otherData!: SolanaWalletOtherData
  fetch: EdgeFetchFunction
  progressRatio: number
  addressCache: Map<string, boolean>
  getMinimumAddressBalance: () => Promise<string>
  getTokenAccountRent: () => Promise<string>
  usedTokenIdSet: Set<EdgeTokenId> = new Set()

  /**
   * Counts the times the engine stopped. A sync pass that started under an
   * earlier count drops its results, since a resync may have cleared the
   * history they build on.
   */
  syncGeneration: number = 0

  constructor(
    env: PluginEnvironment<SolanaNetworkInfo>,
    tools: SolanaTools,
    walletInfo: SafeSolanaWalletInfo,
    opts: EdgeCurrencyEngineOptions
  ) {
    super(env, tools, walletInfo, opts, makeTokenSyncTracker)
    this.lightMode = opts.lightMode ?? false
    this.networkInfo = env.networkInfo
    this.fetch = makeEngineFetch(env.io, undefined, 'always')
    this.feePerSignature = '5000'
    this.getPriorityFee = cache(this.queryFee.bind(this), 30000)
    // Only seeds unsigned transactions. signTx fetches a fresh blockhash,
    // since one expires about 30 s after its block:
    this.getRecentBlockhash = cache(this.queryBlockhash.bind(this), 30000)
    this.base58PublicKey = walletInfo.keys.publicKey
    this.progressRatio = 0
    this.addressCache = new Map()
    this.getMinimumAddressBalance = cache(
      this.queryMinimumBalance.bind(this),
      30000
    )
    this.getTokenAccountRent = cache(
      this.queryTokenAccountRent.bind(this),
      30000
    )
    this.usedTokenIdSet = new Set()
  }

  setOtherData(raw: any): void {
    this.otherData = asSolanaWalletOtherData(raw)
  }

  async fetchRpcBulk(
    requests: RpcRequest[],
    overrideRpcNodes?: string[]
  ): Promise<any[]> {
    const options = {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(
        requests.map((req, i) => ({ jsonrpc: '2.0', id: i + 1, ...req }))
      )
    }

    const rpcNodes = overrideRpcNodes ?? this.networkInfo.rpcNodes
    const funcs = rpcNodes.map(serverUrl => async () => {
      serverUrl = this.tools.rpcWithApiKey(serverUrl)
      const res = await this.fetch(serverUrl, options)
      if (!res.ok) {
        const methods = requests.map(req => req.method).join(', ')
        const text = await res.text()
        // The reply could quote the URL, which can carry an API key. Hide the
        // key before cutting the text, since half a URL no longer matches:
        const reply = shortenText(redactText(text, [serverUrl]))
        throw new Error(
          `fetchRpcBulk ${methods} failed at ${cleanServerUrl(
            serverUrl
          )}: HTTP ${res.status}: ${reply}`
        )
      }
      const out = await res.json()

      return out
    })

    return await asyncWaterfall(funcs)
  }

  async queryBalance(): Promise<void> {
    const generation = this.syncGeneration
    try {
      const requests: RpcRequest[] = [
        {
          method: 'getBalance',
          params: [
            this.base58PublicKey,
            { commitment: this.networkInfo.commitment }
          ]
        },
        {
          method: 'getTokenAccountsByOwner',
          params: [
            this.base58PublicKey,
            { programId: this.networkInfo.tokenPublicKey },
            { commitment: this.networkInfo.commitment, encoding: 'jsonParsed' }
          ]
        },
        {
          method: 'getTokenAccountsByOwner',
          params: [
            this.base58PublicKey,
            { programId: this.networkInfo.token2022PublicKey },
            { commitment: this.networkInfo.commitment, encoding: 'jsonParsed' }
          ]
        }
      ]

      const balances: any = await this.fetchRpcBulk(requests)
      if (generation !== this.syncGeneration) {
        this.log('Dropped balances, since the engine stopped')
        return
      }

      const [mainnetBal, tokenBalsRaw, token2022BalsRaw]: [
        AccountBalance,
        TokenAmount[],
        TokenAmount[]
      ] = balances

      const balance = asAccountBalance(mainnetBal)
      this.updateBalance(null, balance.result.value.toString())

      const tokenBalances = [
        ...asTokenBalances(tokenBalsRaw).result.value,
        ...asTokenBalances(token2022BalsRaw).result.value
      ].flat()
      // From here on the set names every token the wallet has used:
      this.usedTokenIdSet.add(null)
      const tokenBalMap = tokenBalances.reduce(
        (acc: { [key: string]: string }, tokenBal) => {
          acc[tokenBal.account.data.parsed.info.mint] =
            tokenBal.account.data.parsed.info.tokenAmount.amount
          return acc
        },
        {}
      )

      const detectedTokenIds: string[] = []
      for (const tokenId of Object.keys(this.allTokensMap)) {
        let balance = '0'
        if (tokenBalMap[tokenId] != null) {
          this.usedTokenIdSet.add(tokenId)
          balance = tokenBalMap[tokenId] ?? '0'
        }
        this.updateBalance(tokenId, balance)

        if (gt(balance, '0')) {
          detectedTokenIds.push(tokenId)
        }
      }

      if (detectedTokenIds.length > 0) {
        this.currencyEngineCallbacks.onNewTokens(detectedTokenIds)
      }
    } catch (error: unknown) {
      // Nodes will return 0 for uninitiated accounts so thrown errors should be logged
      this.error(
        `Error checking ${this.currencyInfo.pluginId} address balance`,
        error instanceof Error ? error : new Error(String(error))
      )
    }
  }

  // https://solana.com/docs/core/rent
  async queryMinimumBalance(): Promise<string> {
    const funcs = this.tools.connections.map(connection => async () => {
      return await connection.getMinimumBalanceForRentExemption(50)
    })
    const minimumBalance: number = await asyncWaterfall(funcs)
    this.minimumAddressBalance = minimumBalance.toString()
    return this.minimumAddressBalance
  }

  async queryTokenAccountRent(): Promise<string> {
    const funcs = this.tools.connections.map(connection => async () => {
      return await connection.getMinimumBalanceForRentExemption(ACCOUNT_SIZE)
    })
    const tokenAccountRent: number = await asyncWaterfall(funcs)
    return tokenAccountRent.toString()
  }

  async getRecipientTokenAccountInfo(
    publicAddress: string,
    tokenId: EdgeTokenId
  ): Promise<{
    associatedTokenAddress: PublicKey
    tokenAddressExists: boolean
  }> {
    if (tokenId == null) {
      throw new Error('Token account lookup requires a tokenId')
    }

    const payee = new PublicKey(publicAddress)
    const tokenPubkey = new PublicKey(tokenId)
    const token = this.allTokensMap[tokenId]
    const tokenOwnerPubkey = this.tools.getTokenOwnerPublicKey(token)
    const associatedTokenProgramId = new PublicKey(
      this.networkInfo.associatedTokenPublicKey
    )

    const associatedTokenAddress = getAssociatedTokenAddressSync(
      tokenPubkey,
      payee,
      true, // payee may be a Program Derived Address
      tokenOwnerPubkey,
      associatedTokenProgramId
    )

    const addressCacheKey = `${publicAddress}:${tokenId}`
    let tokenAddressExists = this.addressCache.get(addressCacheKey)
    if (tokenAddressExists == null) {
      const funcs = this.tools.connections.map(connection => async () => {
        return await connection.getAccountInfo(
          associatedTokenAddress,
          this.networkInfo.commitment
        )
      })
      const accountRes: AccountInfo<Buffer> | null = await asyncWaterfall(funcs)
      tokenAddressExists = accountRes != null
      this.addressCache.set(addressCacheKey, tokenAddressExists)
    }

    return { associatedTokenAddress, tokenAddressExists }
  }

  async queryFee(): Promise<string> {
    const funcs = this.tools.connections.map(connection => async () => {
      return await connection.getRecentPrioritizationFees()
    })
    const recentPriorityFeesRes: RecentPrioritizationFees[] =
      await asyncWaterfall(funcs)

    if (recentPriorityFeesRes.length === 0) {
      return this.networkInfo.basePriorityFee.toString()
    }

    const recentPriorityFees = recentPriorityFeesRes.map(
      fee => fee.prioritizationFee
    )
    const averagePriorityFee =
      recentPriorityFees.reduce((acc, num) => acc + num, 0) /
      recentPriorityFees.length

    return Math.max(
      Math.ceil(averagePriorityFee),
      this.networkInfo.basePriorityFee
    ).toString()
  }

  async queryBlockhash(): Promise<BlockhashWithExpiryBlockHeight> {
    const results = await Promise.allSettled(
      this.tools.connections.map(async connection => {
        return await timeout(
          connection.getLatestBlockhash({
            commitment: 'finalized'
          }),
          2000
        )
      })
    )

    const sortedResults = results
      .filter(
        (
          a
        ): a is PromiseFulfilledResult<{
          blockhash: string
          lastValidBlockHeight: number
        }> => a.status !== 'rejected'
      )
      .sort((a, b) => {
        return b.value.lastValidBlockHeight - a.value.lastValidBlockHeight
      })

    const latest = sortedResults[0]
    if (latest == null) {
      throw new Error('No valid blockhash found')
    }

    return {
      blockhash: latest.value.blockhash,
      lastValidBlockHeight: latest.value.lastValidBlockHeight
    }
  }

  makeSolanaTransaction(
    tx: TransactionResponse | VersionedTransactionResponse,
    amounts: ParsedTxAmount,
    timestamp: number,
    memos: string[]
  ): EdgeTransaction | undefined {
    const ourReceiveAddresses = []

    const { amount, networkFee, parentNetworkFee, tokenId = null } = amounts
    const currencyCode = this.getCurrencyCode(tokenId)
    if (currencyCode == null) return

    if (gte(amount, '0')) {
      ourReceiveAddresses.push(this.base58PublicKey)
    }

    const edgeTransaction: EdgeTransaction = {
      blockHeight: tx.slot,
      confirmations: 'confirmed',
      currencyCode,
      date: timestamp,
      isSend: amount.startsWith('-'),
      memos: memos.map(memo => ({ type: 'text', value: memo })),
      nativeAmount: amount,
      networkFee,
      networkFees: [],
      ourReceiveAddresses,
      parentNetworkFee,
      signedTx: '',
      tokenId,
      txid: tx.transaction.signatures[0],
      walletId: this.walletId
    }
    return edgeTransaction
  }

  parseTxAmounts(
    tx: TransactionResponse | VersionedTransactionResponse,
    pubkey: PublicKey
  ): ParsedTxAmount[] {
    const index = tx.transaction.message.staticAccountKeys.findIndex(account =>
      account.equals(pubkey)
    )
    if (index < 0 || tx.meta == null) return []

    const {
      fee,
      preBalances,
      postBalances,
      preTokenBalances: maybePreTokenBalances,
      postTokenBalances: maybePostTokenBalancesRaw
    } = tx.meta
    const preTokenBalances = maybePreTokenBalances ?? []
    const postTokenBalances = maybePostTokenBalancesRaw ?? []
    const isTokenTransaction =
      tx.transaction.message.staticAccountKeys.find(
        pk =>
          pk.equals(this.tools.tokenProgramPublicKey) ||
          pk.equals(this.tools.token2022ProgramPublicKey)
      ) != null
    const networkFee = fee.toString()

    const out: ParsedTxAmount[] = []

    const solAmount = (postBalances[index] - preBalances[index]).toString()
    const isSend = index === 0
    const mainPubkey = new PublicKey(this.base58PublicKey)
    const mainIndex = tx.transaction.message.staticAccountKeys.findIndex(
      account => account.equals(mainPubkey)
    )
    const mainSolAmount =
      mainIndex < 0
        ? '0'
        : (postBalances[mainIndex] - preBalances[mainIndex]).toString()
    const isMainFeePayer = mainIndex === 0
    const totalSolSpent = lt(mainSolAmount, '0')
      ? mul(mainSolAmount, '-1')
      : '0'
    if (solAmount !== '0') {
      let solFee = networkFee
      if (isTokenTransaction && isSend) {
        // we'll capture the fee using parentNetworkFee later
        solFee = '0'
      }
      const amount = isSend ? sub(solAmount, solFee) : solAmount
      out.push({
        amount,
        networkFee: solFee
      })
    }

    const skip = (balObj: TokenBalance): boolean => {
      return (
        balObj.owner !== this.base58PublicKey || // isn't related to our wallet
        this.allTokensMap[balObj.mint] == null // never heard of it
      )
    }

    const tokenBalanceChangeMap = new Map<string, string>()
    for (const postTokenBal of postTokenBalances) {
      if (postTokenBal == null || skip(postTokenBal)) continue
      tokenBalanceChangeMap.set(
        postTokenBal.mint,
        postTokenBal.uiTokenAmount.amount
      )
    }
    for (const preTokenBal of preTokenBalances) {
      if (preTokenBal == null || skip(preTokenBal)) continue
      const current = tokenBalanceChangeMap.get(preTokenBal.mint) ?? '0'
      tokenBalanceChangeMap.set(
        preTokenBal.mint,
        sub(current, preTokenBal.uiTokenAmount.amount)
      )
    }

    tokenBalanceChangeMap.forEach((balanceChange, tokenId) => {
      // Swap routes can pass through a token account we own and leave it
      // unchanged, which is not a transaction for that token:
      if (eq(balanceChange, '0')) return
      const isTokenSend = lt(balanceChange, '0')
      out.push({
        amount: balanceChange,
        networkFee: '0',
        parentNetworkFee: isTokenSend
          ? gt(totalSolSpent, '0')
            ? totalSolSpent
            : isMainFeePayer
            ? networkFee
            : undefined
          : undefined,
        tokenId
      })
    })

    return out
  }

  async queryTransactions(): Promise<void> {
    // Each query below logs what it drops when the engine stops:
    const generation = this.syncGeneration
    if (this.usedTokenIdSet.size === 0) {
      // queryBalance needs to run once before we lookup transactions
      await this.queryBalance()
      if (generation !== this.syncGeneration) return
    }

    const mainPubkey = new PublicKey(this.base58PublicKey)
    const listed = await this.queryTransactionsInner(null, mainPubkey)
    if (generation !== this.syncGeneration) return
    this.sendTransactionEvents()
    if (listed) this.syncTracker.updateHistoryRatio(null, 1)

    // Until a balance query succeeds, a token with history looks unused:
    if (this.usedTokenIdSet.size === 0) return

    for (const tokenId of this.enabledTokenIds) {
      const token = this.allTokensMap[tokenId]
      if (this.usedTokenIdSet.has(tokenId)) {
        const tokenOwnerPubkey = this.tools.getTokenOwnerPublicKey(token)

        const pk = getAssociatedTokenAddressSync(
          new PublicKey(tokenId),
          mainPubkey,
          false,
          tokenOwnerPubkey,
          new PublicKey(this.networkInfo.associatedTokenPublicKey)
        )
        const listed = await this.queryTransactionsInner(tokenId, pk)
        if (generation !== this.syncGeneration) return
        this.sendTransactionEvents()
        if (!listed) continue
      }
      this.syncTracker.updateHistoryRatio(tokenId, 1)
    }
  }

  /**
   * Fetches the transaction bodies for a chunk of signatures.
   *
   * The batch call is the fast path, but `getTransactions` throws on the first
   * error in the batch and discards every good result alongside it. Because the
   * history loop walks oldest to newest, one transaction the RPC or the client
   * cannot serve would otherwise freeze the wallet's history at that signature.
   * Retrying the chunk one signature at a time turns that into a single missing
   * row.
   *
   * `unavailable` holds the signatures no node served. That includes a null
   * result: a node lagging behind the one that listed the signature answers
   * null for a transaction it will hold moments later, so a null is never
   * taken as final while another node might still serve the row. The one
   * failure kept out is an unsupported transaction version, which a node
   * reports identically on every sync until the client learns the version.
   */
  async fetchTransactionChunk(signatures: string[]): Promise<TransactionChunk> {
    const generation = this.syncGeneration
    const options = {
      commitment: this.networkInfo.commitment,
      // Solana v1 transactions arrive with Agave 4.2. The RPC answers
      // -32015 for any transaction newer than the version declared here.
      maxSupportedTransactionVersion: 1
    }

    let transactions: Array<VersionedTransactionResponse | null> =
      signatures.map(() => null)
    try {
      const funcs = this.tools.archiveConnections.map(
        connection => async () => {
          return await connection.getTransactions(signatures, options)
        }
      )
      transactions = await asyncStaggeredRace(funcs)
    } catch (error: unknown) {
      this.error(
        'getTransactions batch failed, retrying one at a time: ',
        error instanceof Error ? error : new Error(String(error))
      )
    }

    // Retry each row the batch did not serve across every node. A node that
    // answers null throws here, so the race moves on to the next node instead
    // of letting the first null win. A node that reports an unsupported
    // version answers, so an outage on another node cannot hide that answer.
    const unavailable = new Set<string>()
    for (let i = 0; i < signatures.length; i++) {
      if (transactions[i] != null) continue
      // The caller drops the whole chunk once the engine stops:
      if (generation !== this.syncGeneration) break
      const signature = signatures[i]
      const funcs = this.tools.archiveConnections.map(
        connection => async () => {
          try {
            const tx = await connection.getTransaction(signature, options)
            if (tx == null) throw new Error(`No transaction for ${signature}`)
            return tx
          } catch (error: unknown) {
            if (isUnsupportedTransactionVersion(error)) {
              return UNSUPPORTED_VERSION
            }
            throw error
          }
        }
      )
      try {
        const answer:
          | VersionedTransactionResponse
          | typeof UNSUPPORTED_VERSION = await asyncStaggeredRace(funcs)
        if (answer !== UNSUPPORTED_VERSION) transactions[i] = answer
      } catch (error: unknown) {
        this.error(
          `getTransaction failed for ${signature}: `,
          error instanceof Error ? error : new Error(String(error))
        )
        unavailable.add(signature)
      }
    }
    return { transactions, unavailable }
  }

  /**
   * Adds an address's new transactions to the wallet. Returns false when no
   * node could list them, or when the engine stopped in the meantime, so the
   * caller leaves the history unfinished until a later pass succeeds.
   */
  async queryTransactionsInner(
    tokenId: EdgeTokenId,
    pubkey: PublicKey
  ): Promise<boolean> {
    const generation = this.syncGeneration
    const safeTokenId = tokenId ?? ''
    let before: string | undefined
    const until =
      this.otherData.newestTxid[safeTokenId] !== ''
        ? this.otherData.newestTxid[safeTokenId]
        : undefined
    let txids: ConfirmedSignatureInfo[] = []
    try {
      // Gather all transaction IDs since we last updated
      while (true) {
        const funcs = this.tools.archiveConnections.map(
          connection => async () => {
            return await connection.getSignaturesForAddress(pubkey, {
              until,
              before,
              limit: this.networkInfo.txQueryLimit
            })
          }
        )
        const response: ConfirmedSignatureInfo[] = await asyncStaggeredRace(
          funcs
        )
        if (generation !== this.syncGeneration) {
          this.log('Dropped a transaction list, since the engine stopped')
          return false
        }
        txids = txids.concat(response)
        if (response.length < this.networkInfo.txQueryLimit) break // RPC limit
        before = response[this.networkInfo.txQueryLimit - 1].signature
      }
    } catch (error: unknown) {
      this.error(
        'getTransactionSignatures failed with error: ',
        error instanceof Error ? error : new Error(String(error))
      )
      return false
    }

    if (txids.length === 0) {
      this.syncTracker.updateHistoryRatio(tokenId, 1)
      return true
    }

    // Break apart the txids into chunks and query them from oldest to newest
    const CHUNK_SIZE = 50
    let numProcessedTx = 0
    const transactionRequests = txids.map(txid => txid.signature).reverse()

    // A row we could not read for a retryable reason freezes the watermark for
    // the rest of the pass. Without that, a later chunk's success would write
    // its own signature into `newestTxid` and the next sync's `until` would
    // skip straight past the rows we never got.
    let sawRetryableGap = false
    // A row skipped for a reason that recurs on every sync still moves the
    // watermark, so a trailing unreadable row is not refetched on every poll.
    const advanceWatermark = (signature: string): void => {
      if (!sawRetryableGap) this.otherData.newestTxid[safeTokenId] = signature
    }

    for (let i = 0; i < transactionRequests.length; i += CHUNK_SIZE) {
      const transactionRequest = transactionRequests.slice(i, i + CHUNK_SIZE)
      const { transactions, unavailable } = await this.fetchTransactionChunk(
        transactionRequest
      )
      if (generation !== this.syncGeneration) {
        this.log('Dropped transactions, since the engine stopped')
        return false
      }

      // Process the transactions from oldest to newest
      for (let i = 0; i < transactions.length; i++) {
        numProcessedTx++
        const tx = transactions[i]
        const signature = transactionRequest[i]
        if (tx == null) {
          if (unavailable.has(signature)) sawRetryableGap = true
          else advanceWatermark(signature)
          continue
        }
        if (tx.meta?.err != null) {
          advanceWatermark(signature)
          continue
        }
        const matchingTxid = txids.find(
          t => t.signature === tx.transaction.signatures[0]
        )
        if (matchingTxid == null) {
          advanceWatermark(signature)
          continue
        }

        let blocktime = matchingTxid.blockTime ?? tx.blockTime
        if (blocktime == null) {
          const funcs = this.tools.archiveConnections.map(
            connection => async () => {
              return await connection.getBlockTime(tx.slot)
            }
          )
          // `getBlockTime` hands back a bare `number | null`, not an RPC
          // envelope, so the three answers mean different things. A number is
          // the timestamp. A `null` is the node saying the slot carries no
          // block time, which no retry changes, so the row is dropped and the
          // watermark keeps moving. Every node throwing is the only case where
          // nobody answered, and that one holds the watermark.
          let blocktimeClean: number | undefined
          try {
            blocktimeClean = asMaybe(asNumber)(await asyncStaggeredRace(funcs))
          } catch (error: unknown) {
            this.error(
              `getBlockTime failed for slot ${tx.slot}: `,
              error instanceof Error ? error : new Error(String(error))
            )
            sawRetryableGap = true
            continue
          }
          if (generation !== this.syncGeneration) {
            this.log('Dropped transactions, since the engine stopped')
            return false
          }
          if (blocktimeClean == null) {
            advanceWatermark(signature)
            continue
          }

          blocktime = blocktimeClean
        }
        const timestamp = blocktime

        const memos: string[] = []
        if (matchingTxid.memo != null) {
          const regex = /^\[\d+\]\s(.*)$/ // memo field includes a length prefix ie. "[17] " that needs to be ignored
          const match = matchingTxid.memo.match(regex)
          if (match != null) {
            memos.push(match[1])
          }
        }
        let edgeTransactions: EdgeTransaction[] = []
        try {
          edgeTransactions = this.parseTxAmounts(tx, pubkey)
            .map(amount =>
              this.makeSolanaTransaction(tx, amount, timestamp, memos)
            )
            .filter(
              (edgeTransaction): edgeTransaction is EdgeTransaction =>
                edgeTransaction != null
            )
        } catch (error: unknown) {
          // A transaction we cannot interpret costs one history row. Advancing
          // the watermark past it keeps the rest of the history flowing.
          this.error(
            `Could not process transaction ${tx.transaction.signatures[0]}: `,
            error instanceof Error ? error : new Error(String(error))
          )
        }
        // Nothing is recorded until every amount has built, so a transaction
        // that fails part way through leaves no half-recorded row behind.
        for (const edgeTransaction of edgeTransactions) {
          this.addTransaction(edgeTransaction.tokenId, edgeTransaction)
        }
        advanceWatermark(signature)

        // Update progress
        const percent = 1 - numProcessedTx / txids.length
        if (percent !== this.progressRatio) {
          if (Math.abs(percent - this.progressRatio) > 0.25 || percent === 1) {
            this.progressRatio = percent
            this.syncTracker.updateHistoryRatio(tokenId, this.progressRatio)
          }
        }
      }
    }

    this.walletLocalDataDirty = true
    this.sendTransactionEvents()
    return true
  }

  // // ****************************************************************************
  // // Public methods
  // // ****************************************************************************

  async startEngine(): Promise<void> {
    await this.tools.connectClient()

    this.addToLoop('queryBalance', ACCOUNT_POLL_MILLISECONDS)
    if (this.lightMode) {
      this.syncTracker.setHistoryRatios([null, ...this.enabledTokenIds], 1)
    } else {
      this.addToLoop('queryTransactions', TRANSACTION_POLL_MILLISECONDS)
    }
    await super.startEngine()
  }

  async killEngine(): Promise<void> {
    ++this.syncGeneration
    await this.tools.disconnectClient()
    await super.killEngine()
  }

  async resyncBlockchain(): Promise<void> {
    await this.killEngine()
    await this.clearBlockchainCache()
    await this.startEngine()
  }

  async getMaxSpendable(spendInfo: EdgeSpendInfo): Promise<string> {
    // todo: Stop using deprecated currencyCode
    const { tokenId } = spendInfo
    const balance = this.getBalance({
      tokenId
    })

    spendInfo.spendTargets[0].nativeAmount = '1'
    const edgeTx = await this.makeSpend(spendInfo)
    const minimumAddressBalance = await this.getMinimumAddressBalance()

    let spendableBalance: string
    if (tokenId == null) {
      spendableBalance = sub(
        sub(balance, edgeTx.networkFee),
        minimumAddressBalance
      )
    } else {
      const solBalance = this.getBalance({
        tokenId: null
      })
      const solNetworkFee = edgeTx.parentNetworkFee ?? edgeTx.networkFee
      if (gt(add(solNetworkFee, minimumAddressBalance), solBalance)) {
        throw new InsufficientFundsError({
          networkFee: solNetworkFee,
          tokenId: null
        })
      }
      spendableBalance = balance
    }
    if (lt(spendableBalance, '0')) throw new InsufficientFundsError({ tokenId })

    return spendableBalance
  }

  async makeSpend(edgeSpendInfoIn: EdgeSpendInfo): Promise<EdgeTransaction> {
    const { edgeSpendInfo, currencyCode } = this.makeSpendCheck(edgeSpendInfoIn)
    const {
      customNetworkFee,
      memos = [],
      networkFeeOption,
      tokenId,
      otherParams: spendInfoOtherParams = {}
    } = edgeSpendInfo

    if (edgeSpendInfo.spendTargets.length !== 1) {
      throw new Error('Error: only one output allowed')
    }

    const { nativeAmount, publicAddress } = edgeSpendInfo.spendTargets[0]

    if (publicAddress == null)
      throw new Error('makeSpend Missing publicAddress')
    if (nativeAmount == null) throw new NoAmountSpecifiedError()

    const isTokenTx = tokenId != null

    let totalTxAmount = '0'
    let nativeNetworkFee = this.feePerSignature
    let parentNetworkFee: string | undefined
    let recipientAtaRent = '0'
    const balance = this.getBalance({ tokenId })

    // pubkeys
    const payer = new PublicKey(this.base58PublicKey)
    const payee = new PublicKey(publicAddress)

    const instructions: TransactionInstruction[] = []

    // calculate priority fee. Multipliers are arbitrary just to establish some ranges
    const priorityFee = await this.getPriorityFee()
    let microLamports = '0'
    switch (networkFeeOption) {
      case 'low':
        microLamports = max('0', mul(priorityFee, '0.75'))
        break
      case undefined:
      case 'standard':
        microLamports = priorityFee
        break
      case 'high':
        microLamports = max('1', mul(priorityFee, '1.25'))
        break
      case 'custom': {
        microLamports = asSolanaCustomFee(customNetworkFee).microLamports
        break
      }
    }

    const minimumAddressBalance = await this.getMinimumAddressBalance()

    if (gt(microLamports, '0')) {
      const priorityFeeInstruction = ComputeBudgetProgram.setComputeUnitPrice({
        microLamports: parseInt(microLamports)
      })
      instructions.push(priorityFeeInstruction)
      nativeNetworkFee = add(nativeNetworkFee, microLamports)
    }

    if (isTokenTx) {
      const tokenPubkey = new PublicKey(tokenId)
      const token = this.allTokensMap[tokenId]
      const tokenOwnerPubkey = this.tools.getTokenOwnerPublicKey(token)

      const decimals =
        token.denominations[0].multiplier.match(/0/g)?.length ?? 0
      const associatedTokenProgramId = new PublicKey(
        this.networkInfo.associatedTokenPublicKey
      )

      // derive recipient address
      const associatedDestinationTokenAddrPayee = getAssociatedTokenAddressSync(
        tokenPubkey,
        payee,
        true, // payee may be a Program Derived Address
        tokenOwnerPubkey,
        associatedTokenProgramId
      )

      const { tokenAddressExists } = await this.getRecipientTokenAccountInfo(
        publicAddress,
        tokenId
      )

      // Add token account creation instruction and fund its rent
      if (!tokenAddressExists) {
        const tokenCreationInstruction =
          createAssociatedTokenAccountInstruction(
            payer,
            associatedDestinationTokenAddrPayee,
            payee,
            tokenPubkey,
            tokenOwnerPubkey,
            associatedTokenProgramId
          )
        instructions.push(tokenCreationInstruction)
        recipientAtaRent = await this.getTokenAccountRent()
      }

      parentNetworkFee = nativeNetworkFee
      nativeNetworkFee = '0'
      totalTxAmount = nativeAmount
      if (gt(nativeAmount, balance)) {
        throw new InsufficientFundsError({ tokenId })
      }

      const balanceSol = this.getBalance({ tokenId: null })
      const totalSolRequired = add(
        add(parentNetworkFee, recipientAtaRent),
        minimumAddressBalance
      )
      if (gt(totalSolRequired, balanceSol)) {
        throw new InsufficientFundsError({
          networkFee: add(parentNetworkFee, recipientAtaRent),
          tokenId: null
        })
      }

      parentNetworkFee = add(parentNetworkFee, recipientAtaRent)

      // derive our address
      const associatedDestinationTokenAddrPayer = getAssociatedTokenAddressSync(
        tokenPubkey,
        payer,
        false,
        tokenOwnerPubkey,
        associatedTokenProgramId
      )
      const tokenTransferInstruction = createTransferCheckedInstruction(
        associatedDestinationTokenAddrPayer,
        new PublicKey(tokenId),
        associatedDestinationTokenAddrPayee,
        payer,
        BigInt(nativeAmount),
        decimals,
        [],
        tokenOwnerPubkey
      )
      instructions.push(tokenTransferInstruction)
    } else {
      totalTxAmount = add(nativeAmount, nativeNetworkFee)
      const transferInstruction = SystemProgram.transfer({
        fromPubkey: payer,
        toPubkey: payee,
        lamports: parseInt(nativeAmount)
      })
      instructions.push(transferInstruction)

      if (eq(totalTxAmount, balance)) {
        // This is a max token send so we don't need to consider the minimumAddressBalance
      } else if (gt(add(totalTxAmount, minimumAddressBalance), balance)) {
        throw new InsufficientFundsError({ tokenId })
      }
    }

    if (memos[0]?.type === 'text') {
      const memoInstruction = new TransactionInstruction({
        keys: [
          {
            pubkey: payer,
            isSigner: true,
            isWritable: true
          }
        ],
        programId: new PublicKey(this.networkInfo.memoPublicKey),
        data: Buffer.from(memos[0].value, 'utf-8')
      })
      instructions.push(memoInstruction)
    }

    const recentBlockhash = await this.getRecentBlockhash()
    const versionedMessage = MessageV0.compile({
      instructions,
      payerKey: payer,
      recentBlockhash: recentBlockhash.blockhash
    })
    const versionedTx = new VersionedTransaction(versionedMessage)

    const unsignedTx =
      asSolanaSpendInfoOtherParams(spendInfoOtherParams)?.unsignedTx ??
      versionedTx.serialize()

    const otherParams = wasSolanaTxOtherParams({
      unsignedTx,
      blockhash: recentBlockhash.blockhash,
      lastValidBlockHeight: recentBlockhash.lastValidBlockHeight
    })

    // **********************************
    // Create the unsigned EdgeTransaction

    const edgeTransaction: EdgeTransaction = {
      blockHeight: 0,
      currencyCode,
      date: 0,
      isSend: true,
      memos,
      nativeAmount: mul(totalTxAmount, '-1'),
      networkFee: nativeNetworkFee,
      networkFees: [],
      otherParams,
      ourReceiveAddresses: [],
      parentNetworkFee,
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
    const solanaPrivateKeys = asSolanaPrivateKeys(this.currencyInfo.pluginId)(
      privateKeys
    )
    const { unsignedTx } = asSolanaTxOtherParams(
      getOtherParams(edgeTransaction)
    )

    const solTx = VersionedTransaction.deserialize(unsignedTx)
    const recentBlockhash = await this.queryBlockhash()
    solTx.message.recentBlockhash = recentBlockhash.blockhash

    const keypair = Keypair.fromSecretKey(
      base16.parse(solanaPrivateKeys.privateKey)
    )
    solTx.sign([
      {
        publicKey: keypair.publicKey,
        secretKey: keypair.secretKey
      }
    ])
    edgeTransaction.signedTx = base64.stringify(solTx.serialize())
    edgeTransaction.otherParams = wasSolanaTxOtherParams({
      unsignedTx,
      blockhash: recentBlockhash.blockhash,
      lastValidBlockHeight: recentBlockhash.lastValidBlockHeight
    })
    this.warn(`signTx\n${cleanTxLogs(edgeTransaction)}`)

    // Remove all false values from addressCache
    this.addressCache = new Map(
      Array.from(this.addressCache.entries()).filter(([_, value]) => value)
    )

    return edgeTransaction
  }

  async broadcastTx(
    edgeTransaction: EdgeTransaction
  ): Promise<EdgeTransaction> {
    if (edgeTransaction.signedTx == null) throw new Error('Missing signedTx')

    const { blockhash, lastValidBlockHeight } = asSolanaTxOtherParams(
      getOtherParams(edgeTransaction)
    )
    const { commitment } = this.networkInfo
    const rpcConnections = this.tools.connections
    // promiseAny never settles over an empty list:
    if (rpcConnections.length === 0) {
      throw new Error('No Solana RPC connections')
    }
    const stakedConnections = this.tools.makeConnections(
      this.networkInfo.stakedConnectionRpcNodes
    )
    const allConnections = [...rpcConnections, ...stakedConnections]

    const confirmationController = new AbortController()
    const retryTxController = new AbortController()

    // Each stage below asks every node and takes the first success. A node's
    // failure only counts once every node has failed or timed out, so one
    // node answering wrong cannot fail a send that landed.

    const submitTx = async (): Promise<string> => {
      const broadcastPromises = allConnections.map(
        async connection =>
          await timeout(
            connection.sendEncodedTransaction(edgeTransaction.signedTx, {
              skipPreflight: true
            }),
            NODE_REQUEST_TIMEOUT_MS
          )
      )
      return await formatAggregateError(
        promiseAny(broadcastPromises),
        'Broadcast failed:'
      )
    }

    // The lowest height any node reports, so a node reporting too high cannot
    // end the resubmissions early. A lagging node only adds a few extra
    // resubmissions.
    const checkBlockheight = async (): Promise<number | undefined> => {
      const blockheightResults = await Promise.allSettled(
        rpcConnections.map(
          async connection =>
            await timeout(
              connection.getBlockHeight(commitment),
              NODE_HEIGHT_TIMEOUT_MS
            )
        )
      )
      const blockheights = blockheightResults
        .filter(p => p.status === 'fulfilled')
        .map(r => (r as PromiseFulfilledResult<number>).value)
      if (blockheights.length === 0) return
      return Math.min(...blockheights)
    }

    // Resubmits until the confirmations settle or the blockhash expires. It
    // only stops resubmitting; the confirmations decide whether the send
    // failed.
    let loggedResubmitFailure = false
    const retryTxSubmission = async (): Promise<void> => {
      while (!retryTxController.signal.aborted) {
        await snooze(400) // pause for about two 200ms blocks
        if (retryTxController.signal.aborted) return
        const height = await checkBlockheight()
        if (height != null && height > lastValidBlockHeight) return
        // A node already accepted the transaction, so a failed resubmission
        // does not fail the send. Only the first one is logged: every node
        // rejecting is worth seeing, but this loop runs every 400ms.
        await submitTx().catch((error: unknown) => {
          if (!loggedResubmitFailure) {
            this.warn(
              'broadcastTx resubmit failed: ',
              error instanceof Error ? error : new Error(String(error))
            )
          }
          loggedResubmitFailure = true
        })
      }
    }

    // A status at the commitment or beyond means the node holds the
    // transaction for good:
    const isCommitted = (
      status: SignatureStatus | null
    ): status is SignatureStatus =>
      status != null &&
      (status.confirmationStatus === commitment ||
        status.confirmationStatus === 'finalized')

    // Resolves with the on-chain error, or null, once this node sees the
    // transaction confirm. Rejects if the node sees the blockhash expire,
    // cannot answer, or takes too long.
    //
    // confirmTransaction waits on a websocket subscription, and not every
    // node's websocket delivers, so the status is polled over HTTP as well.
    // The subscription's expiry and timeout still decide when to give up.
    const confirmOn = async (
      connection: Connection,
      txid: string
    ): Promise<TransactionError | null> => {
      let settled = false

      const subscribed = timeout(
        connection.confirmTransaction(
          {
            signature: txid,
            blockhash,
            lastValidBlockHeight,
            abortSignal: confirmationController.signal
          },
          commitment
        ),
        NODE_CONFIRM_TIMEOUT_MS
      ).then(({ value }) => value.err)

      const polled = (async (): Promise<TransactionError | null> => {
        while (true) {
          await snooze(STATUS_POLL_MS)
          if (settled || confirmationController.signal.aborted) {
            throw new Error('Stopped polling the transaction status')
          }
          // A poll that fails is simply asked again on the next pass:
          const status = await timeout(
            connection.getSignatureStatuses([txid]),
            NODE_REQUEST_TIMEOUT_MS
          ).then(
            ({ value }) => value[0],
            () => null
          )
          if (isCommitted(status)) return status.err
        }
      })()

      try {
        return await Promise.race([subscribed, polled])
      } finally {
        settled = true
      }
    }

    // Every node failing to confirm does not mean the transaction missed, so
    // look it up before reporting a failure. Resolves with the first confirmed
    // status any node holds. Confirmed is enough here even when the commitment
    // is finalized: the send landed, and reporting it as failed invites the
    // user to pay twice.
    const checkSignatureStatus = async (
      txid: string
    ): Promise<SignatureStatus> => {
      const statusPromises = rpcConnections.map(async connection => {
        const { value } = await timeout(
          connection.getSignatureStatuses([txid], {
            searchTransactionHistory: true
          }),
          NODE_REQUEST_TIMEOUT_MS
        )
        const status = value[0]
        if (
          status == null ||
          (status.confirmationStatus !== 'confirmed' &&
            status.confirmationStatus !== 'finalized')
        ) {
          throw new Error(`Transaction ${txid} is not confirmed`)
        }
        return status
      })
      return await promiseAny(statusPromises)
    }

    try {
      const txid = await submitTx()
      // The loop swallows its own failures, so this only fires if a later
      // change makes it throw:
      retryTxSubmission().catch((error: unknown) => {
        this.warn(
          'broadcastTx resubmit loop failed: ',
          error instanceof Error ? error : new Error(String(error))
        )
      })

      let txError: TransactionError | null
      try {
        txError = await formatAggregateError(
          promiseAny(
            rpcConnections.map(
              async connection => await confirmOn(connection, txid)
            )
          ),
          'Confirmation failed:'
        )
      } catch (error: unknown) {
        const status = await checkSignatureStatus(txid).catch(() => undefined)
        if (status == null) throw error
        txError = status.err
      }
      // Any error means the transaction failed on-chain, whether the node
      // reports it as a string or as an object like InstructionError:
      if (txError != null) {
        throw new Error(
          `Transaction failed: ${
            typeof txError === 'string' ? txError : JSON.stringify(txError)
          }`
        )
      }

      edgeTransaction.txid = txid
      edgeTransaction.date = Date.now() / 1000
      this.warn(`SUCCESS broadcastTx\n${cleanTxLogs(edgeTransaction)}`)
    } catch (e: any) {
      this.warn('FAILURE broadcastTx failed: ', e)
      throw e
    } finally {
      // Stop resubmitting, and release the nodes still confirming:
      retryTxController.abort()
      confirmationController.abort()
    }

    return edgeTransaction
  }

  otherMethods = {
    // Build a custom-instruction transaction (e.g. a bridge deposit). The caller
    // supplies raw program instruction(s); signing (blockhash refresh + wallet
    // signature) and broadcast reuse the generic otherParams.unsignedTx path,
    // exactly like makeSpend.
    //
    // Caller constraints:
    // - Transactions are compiled as LEGACY (no address lookup tables), so
    //   account-heavy instruction sets may exceed the transaction size limit.
    // - The wallet is the fee payer and the only signer; instructions that
    //   require additional signers are not supported.
    // - networkFee is reported as the flat per-signature fee; include your own
    //   ComputeBudget instructions if priority fees are needed.
    // - nativeAmount and tokenId are trusted for balance checks and display
    //   accounting; they are not derived from the instructions. Callers must
    //   ensure they match what the instructions actually spend.
    // Report the maximum amount spendable by a makeTx transaction. Native
    // sends spend the full balance minus the flat per-signature fee; token
    // sends spend the full token balance (the fee is paid in SOL).
    getMaxTx: async (makeTxParams: MakeTxParams): Promise<string> => {
      if (makeTxParams.type !== 'MakeTx') {
        throw new Error('Unrecognized makeTx type')
      }
      const { tokenId } = asSolanaMakeTxParams(
        JSON.parse(new TextDecoder().decode(makeTxParams.unsignedTx))
      )
      if (tokenId != null) return this.getBalance({ tokenId })
      const balance = this.getBalance({ tokenId: null })
      const max = sub(balance, this.feePerSignature)
      return lt(max, '0') ? '0' : max
    },
    makeTx: async (makeTxParams: MakeTxParams): Promise<EdgeTransaction> => {
      if (makeTxParams.type !== 'MakeTx') {
        throw new Error('Unrecognized makeTx type')
      }
      const { unsignedTx, metadata } = makeTxParams
      const { instructions, nativeAmount, tokenId } = asSolanaMakeTxParams(
        JSON.parse(new TextDecoder().decode(unsignedTx))
      )

      const currencyCode = this.getCurrencyCode(tokenId)
      if (currencyCode == null) throw new Error('Unknown tokenId')

      // The transaction fee comes out of the same native balance the deposit
      // spends, so reject amounts the wallet cannot actually cover. Like
      // makeSpend, reserve the rent-exempt minimum unless the transaction
      // drains the account to exactly zero.
      const solBalance = this.getBalance({ tokenId: null })
      const minimumAddressBalance = await this.getMinimumAddressBalance()
      if (tokenId == null) {
        const totalTxAmount = add(nativeAmount, this.feePerSignature)
        if (eq(totalTxAmount, solBalance)) {
          // A full-balance send may drain the account to zero
        } else if (gt(add(totalTxAmount, minimumAddressBalance), solBalance)) {
          throw new InsufficientFundsError({ tokenId: null })
        }
      } else {
        if (gt(nativeAmount, this.getBalance({ tokenId }))) {
          throw new InsufficientFundsError({ tokenId })
        }
        if (gt(add(this.feePerSignature, minimumAddressBalance), solBalance)) {
          throw new InsufficientFundsError({ tokenId: null })
        }
      }

      const payer = new PublicKey(this.base58PublicKey)
      const txInstructions = instructions.map(
        ix =>
          new TransactionInstruction({
            programId: new PublicKey(ix.programId),
            keys: ix.keys.map(k => ({
              pubkey: new PublicKey(k.pubkey),
              isSigner: k.isSigner,
              isWritable: k.isWritable
            })),
            data: Buffer.from(ix.data)
          })
      )

      const recentBlockhash = await this.getRecentBlockhash()
      // Compile a legacy (non-versioned) message: the bridge tooling parses
      // deposits with legacy transactions, and v0 transactions error on
      // getTransaction calls that omit maxSupportedTransactionVersion.
      const legacyMessage = new TransactionMessage({
        instructions: txInstructions,
        payerKey: payer,
        recentBlockhash: recentBlockhash.blockhash
      }).compileToLegacyMessage()
      const versionedTx = new VersionedTransaction(legacyMessage)

      const otherParams = wasSolanaTxOtherParams({
        unsignedTx: versionedTx.serialize(),
        blockhash: recentBlockhash.blockhash,
        lastValidBlockHeight: recentBlockhash.lastValidBlockHeight
      })

      const networkFee = this.feePerSignature
      const isNative = tokenId == null

      const edgeTransaction: EdgeTransaction = {
        assetAction: metadata?.assetAction,
        savedAction: metadata?.savedAction,
        metadata: metadata?.metadata,
        swapData: metadata?.swapData,
        blockHeight: 0,
        currencyCode,
        date: Date.now() / 1000,
        isSend: true,
        memos: metadata?.memos ?? [],
        nativeAmount: isNative
          ? `-${add(nativeAmount, networkFee)}`
          : `-${nativeAmount}`,
        // The signature fee is a SOL cost: token transactions report it only
        // as parentNetworkFee, matching the engine's makeSpend convention.
        networkFee: isNative ? networkFee : '0',
        networkFees: [],
        otherParams,
        ourReceiveAddresses: [],
        parentNetworkFee: isNative ? undefined : networkFee,
        signedTx: '',
        tokenId,
        txid: '',
        walletId: this.walletId
      }
      return edgeTransaction
    }
  }
}

export async function makeCurrencyEngine(
  env: PluginEnvironment<SolanaNetworkInfo>,
  tools: SolanaTools,
  walletInfo: EdgeWalletInfo,
  opts: EdgeCurrencyEngineOptions
): Promise<EdgeCurrencyEngine> {
  const safeWalletInfo = asSafeSolanaWalletInfo(walletInfo)
  const engine = new SolanaEngine(env, tools, safeWalletInfo, opts)

  // Do any async initialization necessary for the engine
  await engine.loadEngine()

  return engine
}
