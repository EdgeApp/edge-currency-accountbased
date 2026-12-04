import {
  deriveEd25519Path,
  KeyPair,
  keyPairFromSeed,
  mnemonicToPrivateKey,
  mnemonicValidate
} from '@ton/crypto'
import { mnemonicToSeed } from 'bip39'

import { TonPrivateKeys } from './tonTypes'

/**
 * Turns a wallet's private keys into its key pair.
 * Deriving the address and signing both go through here,
 * so they can never use different keys.
 */
export async function getTonKeyPair(keys: TonPrivateKeys): Promise<KeyPair> {
  if ('key' in keys) return keyPairFromSeed(Buffer.from(keys.key, 'hex'))
  return await mnemonicToPrivateKey(keys.mnemonic.split(' '))
}

/**
 * The private key other TON wallets import, as 64 hex characters.
 * This is the 32-byte ed25519 seed, so it gives the same address anywhere.
 */
export async function getTonPrivateKey(keys: TonPrivateKeys): Promise<string> {
  const { secretKey } = await getTonKeyPair(keys)
  return secretKey.subarray(0, 32).toString('hex')
}

/**
 * The phrase to show next to the private key, if any.
 * Edge used to create BIP39 phrases and read them TON's way.
 * Other wallets read those phrases as BIP39 and open a different address,
 * so only the private key restores those wallets.
 */
export async function getTonDisplayPhrase(
  keys: TonPrivateKeys
): Promise<string | undefined> {
  if ('key' in keys) return keys.recoveryPhrase
  if (await isTonMnemonic(keys.mnemonic)) return keys.mnemonic
  return undefined
}

/**
 * Derives the private key that Tonkeeper, MyTonWallet and Trust Wallet use
 * for a BIP39 phrase, at m/44'/607'/0'.
 */
export async function bip39ToTonKey(phrase: string): Promise<string> {
  const seed = await mnemonicToSeed(phrase)
  const key = await deriveEd25519Path(seed, [44, 607, 0])
  return key.toString('hex')
}

/**
 * True for a phrase made for TON's own method.
 * Wallets try TON's method before BIP39, so they read these phrases the same way.
 * TON's check accepts about 1 in 256 phrases of any length,
 * so requiring the 24 words TON phrases have
 * keeps 12-word BIP39 phrases from passing it by chance.
 */
export async function isTonMnemonic(phrase: string): Promise<boolean> {
  const words = phrase.split(' ')
  return words.length === 24 && (await mnemonicValidate(words))
}
