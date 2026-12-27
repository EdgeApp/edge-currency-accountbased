import { gt, sub } from 'biggystring'
import {
  asArray,
  asEither,
  asMaybe,
  asNull,
  asObject,
  asOptional,
  asString,
  asUnknown
} from 'cleaners'
import { EdgeTransaction } from 'edge-core-js/types'

import { hexToDecimal, normalizeAddress } from '../common/utils'
import { getFeeRateUsed, RpcMethod } from './EthereumNetwork'
import { asEthereumTxOtherParams, asEvmReceipt } from './ethereumTypes'
import { getPaidFee, makeFailedSend } from './networkAdapters/AlchemyAdapter'

/**
 * Each transaction takes two requests, and the batch takes one more. This only
 * bounds the batch's size, and is not a known server limit.
 */
const MAX_TXIDS_PER_BATCH = 100

/** A transaction this wallet sent and has not seen settle. */
export interface PendingSend {
  /** Normalized, as in the engine's `txIdMap` */
  txid: string
  nonceUsed: string
}

export interface PendingBatch {
  sends: PendingSend[]
  requests: Array<{ method: RpcMethod; params: string[] }>
}

/** What a receipt says about a send, as decimal strings. */
export interface SendReceipt {
  blockHeight: number
  gasUsed: string
  /** Undefined when the server reports no price */
  gasPrice?: string
  /** What an OP-stack chain charges on top of the gas */
  l1Fee?: string
}

export type SendOutcome =
  | { type: 'mined'; receipt: SendReceipt }
  | { type: 'failed'; receipt: SendReceipt }
  /** Another transaction has used the nonce */
  | { type: 'replaced' }
  /** The node has the transaction, and there is no receipt yet */
  | { type: 'waiting' }
  /** The node does not have the transaction, and its nonce is still free */
  | { type: 'lost' }

export interface PendingReply {
  accountNonce: string
  /** In the order of the batch's `sends` */
  outcomes: SendOutcome[]
}

/** Returns the send a row stands for, if the row is still pending. */
export function getPendingSend(
  tx: EdgeTransaction,
  address: string
): PendingSend | undefined {
  if (tx.blockHeight !== 0) return
  if (tx.confirmations === 'dropped' || tx.confirmations === 'failed') return

  const otherParams = asMaybe(asEthereumTxOtherParams)(tx.otherParams)
  if (otherParams?.nonceUsed == null || otherParams.nonceUsed === '') return

  const ourAddress = normalizeAddress(address)
  if (!otherParams.from.some(from => normalizeAddress(from) === ourAddress)) {
    return
  }
  return {
    txid: normalizeAddress(tx.txid),
    nonceUsed: otherParams.nonceUsed
  }
}

/**
 * Finds the sends to ask about, lowest nonce first. A transaction in several
 * token lists comes back once.
 */
export function findPendingSends(
  transactionList: { [tokenId: string]: EdgeTransaction[] },
  address: string
): PendingSend[] {
  const sends = new Map<string, PendingSend>()
  for (const txs of Object.values(transactionList)) {
    for (const tx of txs) {
      const send = getPendingSend(tx, address)
      if (send != null) sends.set(send.txid, send)
    }
  }
  return [...sends.values()].sort((a, b) =>
    Number(sub(a.nonceUsed, b.nonceUsed))
  )
}

/**
 * Finds the pending sends that a newer pending send was made to replace, as
 * `accelerate` does. Broadcasting one again would compete with its replacement.
 */
export function findReplacedTxids(
  transactionList: { [tokenId: string]: EdgeTransaction[] },
  address: string
): Set<string> {
  const replacedTxids = new Set<string>()
  for (const txs of Object.values(transactionList)) {
    for (const tx of txs) {
      if (getPendingSend(tx, address) == null) continue
      const { replacedTxid } = asEthereumTxOtherParams(tx.otherParams)
      if (replacedTxid != null) {
        replacedTxids.add(normalizeAddress(replacedTxid))
      }
    }
  }
  return replacedTxids
}

export function makePendingBatches(
  sends: PendingSend[],
  address: string
): PendingBatch[] {
  const batches: PendingBatch[] = []
  for (let i = 0; i < sends.length; i += MAX_TXIDS_PER_BATCH) {
    const batchSends = sends.slice(i, i + MAX_TXIDS_PER_BATCH)
    const requests: PendingBatch['requests'] = [
      { method: 'eth_getTransactionCount', params: [address, 'latest'] }
    ]
    for (const { txid } of batchSends) {
      const params = [`0x${txid}`]
      requests.push(
        { method: 'eth_getTransactionReceipt', params },
        { method: 'eth_getTransactionByHash', params }
      )
    }
    batches.push({ sends: batchSends, requests })
  }
  return batches
}

/**
 * Reads the replies to a batch, in request order. Throws on a malformed entry,
 * because taking one for "not found" could drop or rebroadcast a mined send.
 */
export function readPendingReply(
  sends: PendingSend[],
  replies: unknown
): PendingReply {
  const results = asArray(asRpcEntry)(replies).map(entry => entry.result)
  if (results.length !== 1 + 2 * sends.length) {
    throw new Error(
      `Pending send lookup got ${results.length} replies for ${sends.length} transactions`
    )
  }

  const accountNonce = hexToDecimal(asString(results[0]))
  const outcomes = sends.map((send, i) =>
    classifySend(
      send,
      accountNonce,
      asReceiptResult(results[1 + 2 * i]),
      asTransactionResult(results[2 + 2 * i])
    )
  )
  return { accountNonce, outcomes }
}

function classifySend(
  send: PendingSend,
  accountNonce: string,
  receipt: ReturnType<typeof asReceiptResult>,
  tx: ReturnType<typeof asTransactionResult>
): SendOutcome {
  if (receipt != null) {
    const gasPrice = receipt.effectiveGasPrice ?? tx?.gasPrice
    return {
      type: receipt.status === '0x0' ? 'failed' : 'mined',
      receipt: {
        blockHeight: parseInt(receipt.blockNumber, 16),
        gasUsed: hexToDecimal(receipt.gasUsed),
        gasPrice: gasPrice == null ? undefined : hexToDecimal(gasPrice),
        l1Fee: receipt.l1Fee == null ? undefined : hexToDecimal(receipt.l1Fee)
      }
    }
  }
  if (gt(accountNonce, send.nonceUsed)) {
    // A block number without a receipt means the node is between updates:
    return { type: tx?.blockNumber != null ? 'waiting' : 'replaced' }
  }
  return { type: tx == null ? 'lost' : 'waiting' }
}

/** Returns a copy of a pending row as its mined transaction. */
export function makeMinedSend(
  pending: EdgeTransaction,
  receipt: SendReceipt
): EdgeTransaction {
  const { blockHeight, gasPrice, gasUsed, l1Fee } = receipt
  const mined: EdgeTransaction = {
    ...pending,
    blockHeight,
    otherParams: { ...pending.otherParams, gasUsed }
  }
  if (gasPrice == null) return mined

  const fee = getPaidFee({ gasPrice, gasUsed, l1Fee })
  const { gas } = asEthereumTxOtherParams(pending.otherParams)
  mined.feeRateUsed = getFeeRateUsed(gasPrice, gas, gasUsed)
  mined.otherParams = { ...mined.otherParams, gasPrice }
  if (pending.tokenId == null) {
    // The amount of a native send includes its fee:
    mined.nativeAmount = sub(pending.nativeAmount, sub(fee, pending.networkFee))
    mined.networkFee = fee
  } else {
    mined.parentNetworkFee = fee
  }
  return mined
}

/** Returns a copy of a pending row as its reverted transaction. */
export function makeRevertedSend(
  pending: EdgeTransaction,
  receipt: SendReceipt
): EdgeTransaction {
  const { gasPrice } = receipt
  if (gasPrice != null) {
    const { gas } = asEthereumTxOtherParams(pending.otherParams)
    return makeFailedSend(pending, { ...receipt, gas, gasPrice })
  }
  // Without a price the fee stays as it was, and only the value comes back:
  return {
    ...pending,
    blockHeight: receipt.blockHeight,
    confirmations: 'failed',
    nativeAmount: pending.tokenId == null ? sub('0', pending.networkFee) : '0',
    otherParams: { ...pending.otherParams, gasUsed: receipt.gasUsed }
  }
}

/** Returns a copy of a pending row as dropped, which moves no value. */
export function makeDroppedSend(pending: EdgeTransaction): EdgeTransaction {
  return {
    ...pending,
    confirmations: 'dropped',
    nativeAmount: '0',
    otherParams: { ...pending.otherParams }
  }
}

const asRpcEntry = asObject({ result: asUnknown })

const asReceiptResult = asEither(asNull, asEvmReceipt)

const asTransactionResult = asEither(
  asNull,
  asObject({
    blockNumber: asOptional(asString),
    gasPrice: asOptional(asString)
  })
)
