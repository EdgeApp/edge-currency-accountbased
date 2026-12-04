import {
  asArray,
  asBoolean,
  asCodec,
  asMaybe,
  asNumber,
  asObject,
  asOptional,
  asString,
  asValue,
  Cleaner,
  uncleaner
} from 'cleaners'

import { asWalletInfo } from '../common/types'

export interface TonNetworkInfo {
  drpcUrl: string
  minimumAddressBalance: string
  pluginMnemonicKeyName: string
  tonCenterUrl: string
}

//
// Info Payload
//

export const asTonInfoPayload = asObject({
  drpcUrl: asOptional(asString)
})
export type TonInfoPayload = ReturnType<typeof asTonInfoPayload>

export const asTonWalletOtherData = asObject({
  contractState: asOptional(asString, 'uninitialized'), //  "active" | "uninitialized" | "frozen";
  mostRecentLogicalTime: asOptional(asString),
  mostRecentHash: asOptional(asString)
})
export type TonWalletOtherData = ReturnType<typeof asTonWalletOtherData>

//
// Wallet Info and Keys:
//

/** The wallet contracts Edge can build. */
export const asTonWalletContract = asValue('v4r2', 'v5r1')
export type TonWalletContract = ReturnType<typeof asTonWalletContract>

/**
 * A wallet's private keys, in one of two layouts.
 *
 * Mnemonic keys use TON's own phrase method on a v5r1 wallet.
 * Released app versions read only this layout and ignore `walletContract`,
 * so this layout must never mean anything else.
 *
 * Seed keys hold the 32-byte ed25519 seed as 64 hex characters,
 * plus the phrase it came from, if any, which is only for display.
 * Released app versions can't load them,
 * so they never show a different address for these wallets.
 */
export type TonPrivateKeys =
  | { mnemonic: string; walletContract: 'v5r1' }
  | { key: string; recoveryPhrase?: string; walletContract: TonWalletContract }

const asTonKey: Cleaner<string> = raw => {
  const key = asString(raw)
  if (!/^[0-9a-f]{64}$/.test(key)) {
    throw new TypeError('Expected 64 lowercase hex characters')
  }
  return key
}

export const asTonPrivateKeys = (pluginId: string): Cleaner<TonPrivateKeys> => {
  const mnemonicName = `${pluginId}Mnemonic`
  const keyName = `${pluginId}Key`
  const phraseName = `${pluginId}RecoveryPhrase`
  const asMnemonicKeys = asObject({
    [mnemonicName]: asString,
    walletContract: asString
  })
  const asSeedKeys = asObject({
    [keyName]: asTonKey,
    walletContract: asTonWalletContract
  })
  const asRecoveryPhrase = asObject({ [phraseName]: asOptional(asString) })

  return asCodec<TonPrivateKeys>(
    raw => {
      // Released versions read a mnemonic whenever there is one:
      const mnemonicKeys = asMaybe(asMnemonicKeys)(raw)
      if (mnemonicKeys != null) {
        return { mnemonic: mnemonicKeys[mnemonicName], walletContract: 'v5r1' }
      }

      const seedKeys = asSeedKeys(raw)
      return {
        key: seedKeys[keyName],
        recoveryPhrase: asRecoveryPhrase(raw)[phraseName],
        walletContract: seedKeys.walletContract
      }
    },
    clean => {
      if ('mnemonic' in clean) {
        return {
          [mnemonicName]: clean.mnemonic,
          walletContract: clean.walletContract
        }
      }
      const keys: Record<string, string> = {
        [keyName]: clean.key,
        walletContract: clean.walletContract
      }
      if (clean.recoveryPhrase != null) keys[phraseName] = clean.recoveryPhrase
      return keys
    }
  )
}
export const wasTonPrivateKeys = (pluginId: string): Cleaner<TonPrivateKeys> =>
  uncleaner(asTonPrivateKeys(pluginId))

export const asTonImportOptions = asObject({
  walletContract: asOptional(asTonWalletContract, 'v5r1')
})

/**
 * Public keys cached by app versions before v4r2 support
 * have no `walletContract`, and those versions only made v5r1 wallets.
 */
export const asSafeTonWalletInfo = asWalletInfo(
  asObject({
    publicKey: asString,
    walletContract: asOptional(asTonWalletContract, 'v5r1')
  })
)
export type SafeTonWalletInfo = ReturnType<typeof asSafeTonWalletInfo>

const asBigInt = (val: any): BigInt => {
  if (typeof val !== 'bigint') {
    throw new Error('Expected a BigInt')
  }
  return val
}

const asMessage = asObject({
  message: asOptional(asString),
  recipient: asString,
  sender: asOptional(asString),
  value: asOptional(asBigInt)
})

export const asParsedTx = asObject({
  hash: asString,
  inMessage: asMessage,
  lt: asBigInt,
  now: asNumber,
  originalTx: asObject({
    totalFees: asObject({
      coins: asBigInt
    })
  }),
  outMessages: asArray(asMessage)
})
export type ParsedTx = ReturnType<typeof asParsedTx>

export const asTonTxOtherParams = asObject({
  unsignedTxBase64: asString
})

// Params for the `otherMethods.makeTx` custom-transaction path (e.g. bridge
// deposits). The caller supplies a fully-built message body cell (base64 BOC),
// the destination contract, the native amount, and the bounce flag.
export const asTonMakeTxParams = asObject({
  toAddress: asString,
  amount: asString,
  bodyBoc: asString,
  bounce: asOptional(asBoolean, true)
})

export const asTonInitOptions = asObject({
  drpcApiKey: asOptional(asString),
  tonCenterApiKeys: asOptional(asArray(asString), () => [])
})
export type TonInitOptions = ReturnType<typeof asTonInitOptions>
