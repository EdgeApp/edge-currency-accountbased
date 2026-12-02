import { asObject, asOptional, asString } from 'cleaners'
import { EdgeSignMessageOptions } from 'edge-core-js/types'

import { utf8 } from './utf8'

const asSignMessageParams = asObject({
  publicAddress: asOptional(asString)
})

/**
 * Checks that the caller asked to sign with the wallet's own address, for
 * engines whose wallets have one address. A caller that names no address
 * signs with that one.
 */
export function checkSignAddress(
  opts: EdgeSignMessageOptions,
  walletAddress: string,
  chainName: string
): void {
  const { publicAddress } = asSignMessageParams(opts.otherParams ?? {})
  if (publicAddress != null && publicAddress !== walletAddress) {
    throw new Error(
      `${chainName} can only sign messages for the wallet address`
    )
  }
}

// C0 controls other than tab, line feed and carriage return, plus DEL and
// the C1 controls:
const CONTROL_CHARACTERS =
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/

/**
 * Returns the bytes as text, or throws if they are not readable text:
 * well-formed UTF-8 with no control characters except tab, line feed and
 * carriage return.
 *
 * For engines that sign the bytes they are given with no domain
 * separation, as Solana's ed25519 does: a message signature from them is
 * also valid for any transaction with the same bytes. Transaction messages
 * are binary and always contain a byte this rejects: a Solana message
 * starts with its signature count, at most 19 in a 1232-byte transaction,
 * or with the 0x80 version byte that cannot start UTF-8.
 */
export function asSignableText(bytes: Uint8Array): string {
  let text: string
  try {
    // Throws on malformed UTF-8:
    text = utf8.stringify(bytes)
  } catch (error: unknown) {
    throw new Error('Only readable text messages can be signed')
  }
  if (CONTROL_CHARACTERS.test(text)) {
    throw new Error('Only readable text messages can be signed')
  }
  return text
}
