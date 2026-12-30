import { add, mul, sub } from 'biggystring'
import {
  asEither,
  asMaybe,
  asNull,
  asObject,
  asOptional,
  asString
} from 'cleaners'
import { EdgeTransaction } from 'edge-core-js/types'

import { hexToDecimal, normalizeAddress } from '../common/utils'
import { getFeeRateUsed } from './EthereumNetwork'

/** How a mined transaction ended */
export interface EvmTxOutcome {
  blockHeight: number
  /** From the receipt status; undefined on a pre-Byzantium receipt */
  succeeded: boolean | undefined
}

/**
 * Sender, nonce and gas figures for one of the wallet's own transactions,
 * as decimal strings.
 */
export interface EvmTxDetails extends EvmTxOutcome {
  from: string
  to: string | null
  nonce: string
  gas: string
  gasPrice: string
  gasUsed: string
  /** The data fee an OP Stack rollup adds on top of gas, or '0' */
  l1Fee: string
}

/**
 * Joins the results of `eth_getTransactionByHash` and
 * `eth_getTransactionReceipt`. Returns undefined when either is missing, as
 * for a transaction that is pending, reorged or not indexed yet.
 */
export function makeEvmTxDetails(
  rawTransaction: unknown,
  rawReceipt: unknown
): EvmTxDetails | undefined {
  const tx = asMaybe(asEvmTransaction)(rawTransaction)
  const receipt = asMaybe(asEvmReceipt)(rawReceipt)
  if (tx == null || receipt == null) return
  const gasPrice = receipt.effectiveGasPrice ?? tx.gasPrice ?? '0x0'
  return {
    from: tx.from,
    to: tx.to,
    nonce: hexToDecimal(tx.nonce),
    gas: hexToDecimal(tx.gas),
    gasPrice: hexToDecimal(gasPrice),
    gasUsed: hexToDecimal(receipt.gasUsed),
    l1Fee: hexToDecimal(receipt.l1Fee ?? '0x0'),
    ...getEvmTxOutcome(receipt)
  }
}

export function getEvmTxOutcome(
  receipt: ReturnType<typeof asEvmReceipt>
): EvmTxOutcome {
  return {
    blockHeight: parseInt(receipt.blockNumber, 16),
    succeeded: receipt.status == null ? undefined : receipt.status !== '0x0'
  }
}

/**
 * The row for a wallet send whose receipt shows a revert: the value stayed
 * put, the sender still paid the fee, and the row keeps its pending metadata.
 * A relayed send, such as a gasless swap, costs the wallet nothing.
 */
export function makeFailedSend(
  pending: EdgeTransaction,
  details: EvmTxDetails,
  ourAddress: string
): EdgeTransaction {
  const paidFee =
    normalizeAddress(details.from) === normalizeAddress(ourAddress)
  const fee = paidFee
    ? add(mul(details.gasPrice, details.gasUsed), details.l1Fee)
    : '0'
  const tokenTx = pending.tokenId != null
  return {
    ...pending,
    blockHeight: details.blockHeight,
    confirmations: 'failed',
    feeRateUsed: paidFee
      ? getFeeRateUsed(details.gasPrice, details.gas, details.gasUsed)
      : undefined,
    isSend: true,
    nativeAmount: tokenTx ? '0' : sub('0', fee),
    networkFee: tokenTx ? '0' : fee,
    parentNetworkFee: tokenTx && paidFee ? fee : undefined,
    otherParams: {
      ...pending.otherParams,
      gasPrice: details.gasPrice,
      gasUsed: details.gasUsed
    }
  }
}

const asEvmTransaction = asObject({
  from: asString,
  to: asEither(asString, asNull),
  nonce: asString,
  gas: asString,
  gasPrice: asOptional(asString)
})

export const asEvmReceipt = asObject({
  blockNumber: asString,
  gasUsed: asString,
  effectiveGasPrice: asOptional(asString),
  l1Fee: asOptional(asString),
  /** `0x1` success, `0x0` reverted; absent before Byzantium */
  status: asOptional(asString)
})
