import {
  asArray,
  asBoolean,
  asCodec,
  asEither,
  asMaybe,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue,
  Cleaner
} from 'cleaners'
import { EdgeSpendInfo } from 'edge-core-js/types'

import {
  asIntegerString,
  asSafeCommonWalletInfo,
  WalletConnectPayload
} from '../common/types'
import { FeeAlgorithmConfig } from './feeAlgorithms/feeAlgorithmTypes'
import type { NetworkAdapterConfig } from './networkAdapters/networkAdapterTypes'

export interface EthereumInitOptions {
  alchemyApiKey?: string
  amberdataApiKey?: string
  blockchairApiKey?: string
  /**
   * For Blockscout's hosted API at `api.blockscout.com`, which bills per key
   * and answers 402 without one. Kept apart from `evmScanApiKey` because that
   * option holds a chain's Etherscan keys and one is picked at random per
   * request, so a key for a different service mixed in there would be skipped
   * on most calls.
   */
  blockscoutApiKey?: string | string[]
  drpcApiKey?: string
  /** For Etherscan v2 API */
  etherscanApiKey?: string | string[]
  /**
   * No scan server receives this key. Each key goes only to the host that
   * issued it (`etherscanApiKey` to Etherscan, `blockscoutApiKey` to
   * Blockscout's hosted API), and every other scan server is asked without
   * one. Still accepted so existing app configs keep validating.
   */
  evmScanApiKey?: string | string[]
  gasStationApiKey?: string
  infuraProjectId?: string
  nowNodesApiKey?: string
  poktPortalApiKey?: string
  quiknodeApiKey?: string
}

export const asEthereumInitOptions = asObject<EthereumInitOptions>({
  alchemyApiKey: asOptional(asString),
  amberdataApiKey: asOptional(asString),
  blockchairApiKey: asOptional(asString),
  blockscoutApiKey: asOptional(asEither(asString, asArray(asString))),
  drpcApiKey: asOptional(asString),
  etherscanApiKey: asOptional(asEither(asString, asArray(asString))),
  evmScanApiKey: asOptional(asEither(asString, asArray(asString))),
  gasStationApiKey: asOptional(asString),
  infuraProjectId: asOptional(asString),
  nowNodesApiKey: asOptional(asString),
  poktPortalApiKey: asOptional(asString),
  quiknodeApiKey: asOptional(asString)
})

function isKeyOfEthereumInitOptions(
  key: string
): key is keyof EthereumInitOptions {
  return key in asEthereumInitOptions.shape
}

export const asEthereumInitKeys = (raw: any): keyof EthereumInitOptions => {
  if (typeof raw !== 'string') {
    throw new Error('key must be a string')
  }

  if (isKeyOfEthereumInitOptions(raw)) {
    return raw
  }
  throw new Error(`${raw} not a key of EthereumInitOptions`)
}

export interface ChainParams {
  chainId: number
  name: string
}

export interface DecoyAddressConfig {
  /** The total number of decoy addresses to use. */
  count: number
  /**
   * The minimum transaction count required to accept an address as a decoy
   * address.
   */
  minTransactionCount: number
  /**
   * The maximum transaction count required to accept an address as a decoy
   * address.
   */
  maxTransactionCount: number
}

export interface EthereumNetworkInfo {
  addressQueryLookbackBlocks: number
  networkAdapterConfigs: NetworkAdapterConfig[]
  feeUpdateFrequencyMs?: number
  chainParams: ChainParams
  supportsEIP1559?: boolean
  feeAlgorithm?: FeeAlgorithmConfig
  optimismRollup?: boolean
  arbitrumRollupParams?: {
    nodeInterfaceAddress: string
  }
  disableEvmScanInternal?: boolean
  /**
   * A contract that exposes the native asset as an ERC-20 token at its own
   * precision, such as Arc's USDC at 0x3600…0000 (native 18 decimals, the
   * interface 6). A transfer through it moves the native balance without an
   * external or internal value transfer, so native history must include the
   * contract's Transfer events, scaled up to the native denomination.
   */
  nativeErc20Interface?: {
    contractAddress: string
    /** One whole unit at the interface's precision, such as '1000000' */
    multiplier: string
  }
  // Engine behavior flags (chain-specific quirks)
  useRpcBalanceForMaxSpendNative?: boolean
  nativeSendPrechargeWei?: string
  ercTokenStandard: string
  evmGasStationUrl: string | null
  hdPathCoinType: number
  // Coin type wallets used before `hdPathCoinType` was corrected. Wallets
  // created back then have no `derivationPath` in their keys, so they derive
  // from this instead and keep the address their stored private key signs for.
  legacyHdPathCoinType?: number
  networkFees: EthereumFees
  pluginMnemonicKeyName: string
  pluginRegularKeyName: string
  uriNetworks: string[]
  decoyAddressConfig?: DecoyAddressConfig
}

const asNetworkAdaptorConfigType = asValue(
  'alchemy',
  'amberdata-rpc',
  'blockbook',
  'blockbook-ws',
  'blockchair',
  'blockscout',
  'evmscan',
  'filfox',
  'pulsechain-scan',
  'rpc'
)
const asNetworkAdaptorConfig = asObject({
  type: asNetworkAdaptorConfigType,
  servers: asArray(asString),
  ethBalCheckerContract: asOptional(asString)
})
type InfoAdapterConfig = ReturnType<typeof asNetworkAdaptorConfig>

/**
 * The info server's adapter list for a plugin. An entry this version can't
 * read, such as an adapter type it has since removed, is skipped rather than
 * failing the whole payload, which would also discard the plugin's network
 * fees. A list with nothing readable left is ignored, so the plugin keeps its
 * built-in adapters instead of running with none.
 */
const asInfoAdapterConfigs = (
  raw: unknown
): InfoAdapterConfig[] | undefined => {
  const configs = asArray(asMaybe(asNetworkAdaptorConfig))(raw).filter(
    (config): config is InfoAdapterConfig => config != null
  )
  return configs.length > 0 ? configs : undefined
}

/**
 * Other Methods from EthereumTools
 */
export const ethOtherMethodNames = ['resolveEnsName'] as const

export const asEthereumFeesGasLimit = asObject({
  minGasLimit: asOptional(asString),
  regularTransaction: asString,
  tokenTransaction: asString
})

export type EthereumFeesGasLimit = ReturnType<typeof asEthereumFeesGasLimit>

export const asEthereumFeesGasPrice = asObject({
  highFee: asString,
  lowFee: asString,
  minGasPrice: asOptional(asString),

  // Represents the default "Optimized" standard fee option where
  // standardFeeLow is the fee for a transaction with a small
  // quantity and standardFeeHigh is the fee for a large transaction.
  standardFeeLow: asString,
  standardFeeHigh: asString,

  // Defines what is considered a "small" and "large" transaction
  // for the above two fee options.
  standardFeeLowAmount: asString,
  standardFeeHighAmount: asString
})

export type EthereumFeesGasPrice = ReturnType<typeof asEthereumFeesGasPrice>

export const asEthereumBaseFeeMultiplier = asObject({
  lowFee: asString,
  standardFeeLow: asString,
  standardFeeHigh: asString,
  highFee: asString
})

export type EthereumBaseMultiplier = ReturnType<
  typeof asEthereumBaseFeeMultiplier
>

export type KeysOfEthereumBaseMultiplier = keyof EthereumBaseMultiplier

export const asEthereumFee = asObject({
  baseFee: asOptional(asString),
  baseFeeMultiplier: asOptional(asEthereumBaseFeeMultiplier),
  gasLimit: asOptional(asEthereumFeesGasLimit),
  gasPrice: asOptional(asEthereumFeesGasPrice),
  minPriorityFee: asOptional(asString)
})

export type EthereumFee = ReturnType<typeof asEthereumFee>

export const asEthereumFees = asObject<EthereumFee>(asEthereumFee)

export type EthereumFees = ReturnType<typeof asEthereumFees>

export type EthereumEstimateGasParams = [
  {
    to: string
    from: string
    gas: string
    value: string | undefined
    data: string | undefined
  },
  string
]

export interface EthereumMiningFees {
  gasPrice: string
  gasLimit: string
  useEstimatedGasLimit: boolean
}

export interface OptimismRollupParams {
  baseFee: string
  baseFeeScalar: string
  blobBaseFee: string
  blobBaseFeeScalar: string
}

export interface CalcOptimismRollupFeeParams extends OptimismRollupParams {
  nonce?: string
  gasLimit: string
  to: string
  value?: string
  data?: string | null | undefined
  chainParams: ChainParams
}

export const asEvmScanGasResponseResult = asObject({
  LastBlock: asString,
  SafeGasPrice: asString,
  ProposeGasPrice: asString,
  FastGasPrice: asString,

  // Etherscan
  suggestBaseFee: asMaybe(asString),
  gasUsedRatio: asMaybe(asArray(asString))
})

export const asEvmScanGasResponse = asObject({
  status: asString,
  message: asString,
  result: asEither(asString, asObject(asEvmScanGasResponseResult))
})

export type EvmScanGasResponse = ReturnType<typeof asEvmScanGasResponse>

export interface EthereumTxParameterInformation {
  contractAddress?: string
  data?: string
  value?: string
}

export interface EthereumTxOtherParams {
  from: string[]
  to: string[]
  gas: string
  gasPrice: string
  gasUsed: string
  minerTip?: string
  tokenRecipientAddress?: string
  nonceUsed?: string
  replacedTxid?: string
  data?: string | null
  isFromMakeSpend: boolean
  /** The L1 gas already inside `gas`, on Arbitrum-style chains. */
  arbitrumL1Gas?: string
}
export const asEthereumTxOtherParams = asObject<EthereumTxOtherParams>({
  from: asArray(asString),
  to: asArray(asString),
  gas: asString,
  gasPrice: asString,
  gasUsed: asString,
  minerTip: asOptional(asString),
  tokenRecipientAddress: asOptional(asString),
  nonceUsed: asString,
  replacedTxid: asOptional(asString),
  data: asOptional(asEither(asString, asNull)),
  isFromMakeSpend: asOptional(asBoolean, false),
  arbitrumL1Gas: asOptional(asString)
})

/** The parts we use of an `eth_getTransactionReceipt` result. */
export const asEvmReceipt = asObject({
  blockNumber: asString,
  gasUsed: asString,
  effectiveGasPrice: asOptional(asString),
  /** What an OP-stack chain charges on top of the gas */
  l1Fee: asOptional(asString),
  /** `0x1` success, `0x0` reverted; absent before Byzantium */
  status: asOptional(asString)
})

const asDecoyAddress = asObject({
  address: asString,
  checkpoint: asString
})

export const asEthereumWalletOtherData = asObject({
  nextNonce: asMaybe(asString, '0'),
  /** @deprecated use nextNonce and count the observed pending transactions instead */
  unconfirmedNextNonce: asMaybe(asString, '0'),

  /** Decoy addresses that are pending inclusion in subscribedAddresses */
  pendingDecoyAddresses: asMaybe(asArray(asDecoyAddress), () => [])
})

export type EthereumWalletOtherData = ReturnType<
  typeof asEthereumWalletOtherData
>

export const asBlockbookBlockHeight = asObject({
  blockbook: asObject({
    bestHeight: asNumber
  })
})

export type BlockbookBlockHeight = ReturnType<typeof asBlockbookBlockHeight>

export const asBlockbookTokenBalance = asObject({
  symbol: asString,
  contract: asString,
  balance: asString
})

export type BlockbookTokenBalance = ReturnType<typeof asBlockbookTokenBalance>

export const asBlockbookAddress = asObject({
  balance: asString,
  unconfirmedBalance: asString,
  unconfirmedTxs: asNumber,
  nonce: asString,
  tokens: asMaybe(asArray(asBlockbookTokenBalance), () => [])
})

export type BlockbookAddress = ReturnType<typeof asBlockbookAddress>

export const asBlockChairAddress = asObject({
  balance: asString,
  token_address: asString,
  token_symbol: asString
})

export type BlockChairAddress = ReturnType<typeof asBlockChairAddress>

export const asCheckTokenBalBlockchair = asObject({
  data: asObject(
    asObject({
      address: asObject({
        balance: asString
      }),
      layer_2: asObject({
        erc_20: asArray(asOptional(asString))
      })
    })
  )
})

export type CheckTokenBalBlockchair = ReturnType<
  typeof asCheckTokenBalBlockchair
>

export const asCheckBlockHeightBlockchair = asObject({
  data: asObject({
    blocks: asNumber
  })
})

export const asAmberdataAccountsTx = asObject({
  hash: asString,
  timestamp: asString,
  blockNumber: asString,
  value: asString,
  fee: asString,
  gasLimit: asString,
  gasPrice: asString,
  gasUsed: asString,
  from: asArray(
    asObject({
      address: asString
    })
  ),
  to: asArray(
    asObject({
      address: asString
    })
  )
})

export const asRpcResultString = asObject({
  result: asString
})

export type RpcResultString = ReturnType<typeof asRpcResultString>

export const asGetTransactionReceipt = asObject({
  l1Fee: asString
})

export interface TxRpcParams {
  from?: string
  to: string
  data: string
  gas: string
  gasPrice: string
  value?: string
  nonce?: string
}

interface EIP712TypeData {
  name: string
  type: string
}

export interface EIP712TypedDataParam {
  types: {
    EIP712Domain: [EIP712TypeData]
    [type: string]: [EIP712TypeData]
  }
  primaryType: string
  domain: Object
  message: Object
}

export interface EthereumUtils {
  signTypedData: (
    typedData: EIP712TypedDataParam,
    privateKeys: EthereumPrivateKeys
  ) => string
  txRpcParamsToSpendInfo: (params: TxRpcParams) => EdgeSpendInfo
}

export const asEvmWcRpcPayload = asObject({
  id: asEither(asString, asNumber),
  method: asValue(
    'personal_sign',
    'eth_sign',
    'eth_signTypedData',
    'eth_signTypedData_v4',
    'eth_sendTransaction',
    'eth_signTransaction',
    'eth_sendRawTransaction'
  ),
  params: asArray(asUnknown)
})

export type EvmWcRpcPayload = ReturnType<typeof asEvmWcRpcPayload>

//
// Other Params and Other Methods:
//

export interface EthereumOtherMethods {
  parseWalletConnectV2Payload: (
    payload: EvmWcRpcPayload
  ) => Promise<WalletConnectPayload>
  txRpcParamsToSpendInfo: (params: TxRpcParams) => Promise<EdgeSpendInfo>
}

export const asEthereumSignMessageParams = asOptional(
  asObject({
    typedData: asOptional(asBoolean, false)
  }),
  { typedData: false }
)

//
// Wallet Info and Keys:
//

export type SafeEthWalletInfo = ReturnType<typeof asSafeEthWalletInfo>
export const asSafeEthWalletInfo = asSafeCommonWalletInfo

export interface EthereumPrivateKeys {
  mnemonic?: string
  privateKey: string
  derivationPath?: string
}
export const asEthereumPrivateKeys = (
  pluginId: string
): Cleaner<EthereumPrivateKeys> => {
  // Type hacks:
  type PluginId = 'x'
  type FromKeys = {
    [key in `${PluginId}Key`]: string
  } & {
    [key in `${PluginId}Mnemonic`]?: string
  } & { derivationPath?: string }
  const _pluginId = pluginId as PluginId
  // Derived cleaners from the generic parameter:
  const asFromKeys: Cleaner<FromKeys> = asObject({
    [`${_pluginId}Mnemonic`]: asOptional(asString),
    [`${_pluginId}Key`]: asString,
    derivationPath: asOptional(asString)
  }) as Cleaner<any>
  const asFromJackedKeys = asObject({ keys: asFromKeys })

  return asCodec(
    (value: unknown) => {
      // Handle potentially jacked-up keys:
      const fromJacked = asMaybe(asFromJackedKeys)(value)
      if (fromJacked != null) {
        const to: EthereumPrivateKeys = {
          mnemonic: fromJacked.keys[`${_pluginId}Mnemonic`],
          privateKey: fromJacked.keys[`${_pluginId}Key`],
          derivationPath: fromJacked.keys.derivationPath
        }
        return to
      }

      // Handle normal keys:
      const from = asFromKeys(value)
      const to: EthereumPrivateKeys = {
        mnemonic: from[`${_pluginId}Mnemonic`],
        privateKey: from[`${_pluginId}Key`],
        derivationPath: from.derivationPath
      }
      return to
    },
    ethPrivateKey => {
      return {
        [`${_pluginId}Mnemonic`]: ethPrivateKey.mnemonic,
        [`${_pluginId}Key`]: ethPrivateKey.privateKey,
        derivationPath: ethPrivateKey.derivationPath
      }
    }
  )
}

export const asMaybeEvmOverrideGasLimitLocation = asMaybe(
  asObject({
    overrideGasLimit: asIntegerString
  })
)

//
// Info Payload
//

export const asEthereumInfoPayload = asObject({
  networkAdapterConfigs: asOptional(asInfoAdapterConfigs),
  networkFees: asOptional(asEthereumFees)
})
export type EthereumInfoPayload = ReturnType<typeof asEthereumInfoPayload>

//
// User Settings
//

export interface EthereumUserSettings {
  networkPrivacy: 'none' | 'nym'
}

export const asEthereumUserSettings: Cleaner<EthereumUserSettings> = asObject({
  networkPrivacy: asOptional(asValue('none', 'nym'), 'none')
})
