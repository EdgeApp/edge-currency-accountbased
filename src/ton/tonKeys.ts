import { KeyPair, mnemonicToPrivateKey } from '@ton/crypto'

import { TonPrivateKeys } from './tonTypes'

/**
 * Turns a wallet's private keys into its key pair.
 * Deriving the address and signing both go through here,
 * so they can never use different keys.
 */
export async function getTonKeyPair(keys: TonPrivateKeys): Promise<KeyPair> {
  return await mnemonicToPrivateKey(keys.mnemonic.split(' '))
}
