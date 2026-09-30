import { mnemonicToSeedSync } from 'bip39'
import hdKey from 'ethereumjs-wallet/hdkey'

/**
 * Derives the first private key of a mnemonic on an Ethereum-style path, as
 * hex without a 0x prefix. Networks that share wallets must derive the same
 * key from the same words.
 */
export const evmMnemonicToHex = (
  mnemonic: string,
  hdPathCoinType: number
): string => {
  const hdwallet = hdKey.fromMasterSeed(mnemonicToSeedSync(mnemonic))
  const wallet = hdwallet
    .derivePath(`m/44'/${hdPathCoinType}'/0'/0/0`)
    .getWallet()
  return wallet.getPrivateKeyString().replace(/^0x/, '')
}
