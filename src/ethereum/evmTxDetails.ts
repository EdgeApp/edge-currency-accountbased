import { mul, sub } from 'biggystring'
import {
  asEither,
  asMaybe,
  asNull,
  asObject,
  asOptional,
  asString
} from 'cleaners'
import { EdgeTransaction } from 'edge-core-js/types'

import { hexToDecimal } from '../common/utils'
import { getFeeRateUsed } from './EthereumNetwork'

/**
 * Sender, nonce and gas figures for one of the wallet's own transactions,
 * as decimal strings.
 */
export interface EvmTxDetails {
  from: string
  to: string | null
  nonce: string
  gas: string
  gasPrice: string
  gasUsed: string
  blockHeight: number
  /** From the receipt status; undefined on a pre-Byzantium receipt */
  succeeded: boolean | undefined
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
    blockHeight: parseInt(receipt.blockNumber, 16),
    succeeded: receipt.status == null ? undefined : receipt.status !== '0x0'
  }
}

/**
 * The row for a wallet send whose receipt shows a revert: the value stayed
 * put, the fee was still paid, and the row keeps its pending metadata.
 */
export function makeFailedSend(
  pending: EdgeTransaction,
  details: EvmTxDetails
): EdgeTransaction {
  const fee = mul(details.gasPrice, details.gasUsed)
  const tokenTx = pending.tokenId != null
  return {
    ...pending,
    blockHeight: details.blockHeight,
    confirmations: 'failed',
    feeRateUsed: getFeeRateUsed(details.gasPrice, details.gas, details.gasUsed),
    isSend: true,
    nativeAmount: tokenTx ? '0' : sub('0', fee),
    networkFee: tokenTx ? '0' : fee,
    parentNetworkFee: tokenTx ? fee : undefined,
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

const asEvmReceipt = asObject({
  blockNumber: asString,
  gasUsed: asString,
  effectiveGasPrice: asOptional(asString),
  /** `0x1` success, `0x0` reverted; absent before Byzantium */
  status: asOptional(asString)
})
