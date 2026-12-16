import type {
  EdgeMemoOption,
  EdgeObjectTemplate,
  JsonObject
} from 'edge-core-js/types'

import {
  asEthereumUserSettings,
  EthereumInfoPayload,
  EthereumNetworkInfo
} from '../ethereumTypes'
import { hasBalanceChecker } from '../networkAdapters/balanceChecker'

// We are using the memo to pass Ethereum contract calls:
export const evmMemoOptions: EdgeMemoOption[] = [
  {
    type: 'hex',
    hidden: true,
    memoName: 'data'
  }
]

export const evmCustomFeeTemplate: EdgeObjectTemplate = [
  {
    displayName: 'Gas Limit',
    key: 'gasLimit',
    type: 'string'
  },
  {
    displayName: 'Gas Price (Gwei)',
    key: 'gasPrice',
    type: 'string'
  }
]

export const evmCustomTokenTemplate: EdgeObjectTemplate = [
  {
    displayName: 'Contract Address',
    key: 'contractAddress',
    type: 'string'
  }
]

/**
 * The core has deprecated `defaultSettings`,
 * but the GUI still looks at it, so give the GUI just what it needs.
 */
export function makeEvmDefaultSettings(
  networkInfo: EthereumNetworkInfo
): JsonObject {
  return {
    customFeeSettings: ['gasLimit', 'gasPrice'],
    otherSettings: {
      chainParams: networkInfo.chainParams,
      ercTokenStandard: networkInfo.ercTokenStandard,
      networkAdapterConfigs: networkInfo.networkAdapterConfigs
    },
    ...asEthereumUserSettings({})
  }
}

/**
 * True when one of the network's adapters reports balances for every known
 * token, which takes an RPC adapter with a balance-checker contract.
 * The engine passes the tokens it finds to `onNewTokens`.
 *
 * Adapters from the info server replace the built-in ones. An Alchemy adapter
 * reports balances too, but drops out without its API key, so it does not
 * count by itself.
 */
export function hasEvmTokenDetection(
  networkInfo: Pick<EthereumNetworkInfo, 'networkAdapterConfigs'>,
  infoPayload?: EthereumInfoPayload
): boolean {
  const configs =
    infoPayload?.networkAdapterConfigs ?? networkInfo.networkAdapterConfigs
  return configs.some(
    config => config.type === 'rpc' && hasBalanceChecker(config)
  )
}
