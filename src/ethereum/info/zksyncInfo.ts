import { EdgeCurrencyInfo, EdgeTokenMap } from 'edge-core-js/types'

import { makeOuterPlugin } from '../../common/innerPlugin'
import { createEvmTokenId, makeMetaTokens } from '../../common/tokenHelpers'
import type { EthereumTools } from '../EthereumTools'
import {
  asEthereumInfoPayload,
  EthereumFees,
  EthereumInfoPayload,
  EthereumNetworkInfo
} from '../ethereumTypes'
import {
  evmCustomFeeTemplate,
  evmCustomTokenTemplate,
  evmMemoOptions,
  hasEvmTokenDetection,
  makeEvmDefaultSettings
} from './ethereumCommonInfo'

const builtinTokens: EdgeTokenMap = {
  '493257fd37edb34451f62edf8d2a0c418852ba4c': {
    currencyCode: 'USDT',
    displayName: 'USDT',
    denominations: [{ name: 'USDT', multiplier: '1000000' }],
    networkLocation: {
      contractAddress: '0x493257fD37EDB34451f62EDf8D2a0C418852bA4C'
    }
  },
  '4b9eb6c0b6ea15176bbf62841c6b2a8a398cb656': {
    currencyCode: 'DAI',
    displayName: 'DAI',
    denominations: [{ name: 'DAI', multiplier: '1000000000000000000' }],
    networkLocation: {
      contractAddress: '0x4B9eb6c0b6ea15176BBF62841C6B2A8a398cb656'
    }
  },
  '5a7d6b2f92c77fad6ccabd7ee0624e64907eaf3e': {
    currencyCode: 'ZK',
    displayName: 'ZK',
    denominations: [{ name: 'ZK', multiplier: '1000000000000000000' }],
    networkLocation: {
      contractAddress: '0x5A7d6b2F92C77FAD6CCaBd7EE0624E64907Eaf3E'
    }
  },
  '3355df6d4c9c3035724fd0e3914de96a5a83aaf4': {
    currencyCode: 'USDC.e',
    displayName: 'USD Coin',
    denominations: [{ name: 'USDC.e', multiplier: '1000000' }],
    networkLocation: {
      contractAddress: '0x3355df6D4c9C3035724Fd0e3914dE96A5a83aaf4'
    }
  },
  '1d17cbcf0d6d143135ae902365d2e5e2a16538d4': {
    currencyCode: 'USDC',
    displayName: 'USD Coin',
    denominations: [{ name: 'USDC', multiplier: '1000000' }],
    networkLocation: {
      contractAddress: '0x1d17CBcF0D6D143135aE902365D2E5e2A16538D4'
    }
  }
}

// Fees are in Wei
const networkFees: EthereumFees = {
  default: {
    baseFee: undefined,
    baseFeeMultiplier: {
      lowFee: '1',
      standardFeeLow: '1.25',
      standardFeeHigh: '1.5',
      highFee: '1.75'
    },
    gasLimit: undefined, // Limits must always be estimated by eth_estimateGas
    gasPrice: {
      lowFee: '1000000001',
      standardFeeLow: '40000000001',
      standardFeeHigh: '300000000001',
      standardFeeLowAmount: '100000000000000000',
      standardFeeHighAmount: '10000000000000000000',
      highFee: '40000000001',
      minGasPrice: '10000000'
    },
    minPriorityFee: '2000000000'
  }
}

const networkInfo: EthereumNetworkInfo = {
  addressQueryLookbackBlocks: 60, // ~2 minutes
  networkAdapterConfigs: [
    {
      type: 'rpc',
      servers: [
        'https://mainnet.era.zksync.io',
        'https://lb.drpc.org/ogrpc?network=zksync&dkey={{drpcApiKey}}'
      ],
      ethBalCheckerContract: '0xc0D6b7D8fFee371C4c17249A35cEB003D350d1a1'
    },
    {
      type: 'evmscan',
      gastrackerSupport: true,
      servers: [
        'https://api.etherscan.io',
        'https://block-explorer-api.mainnet.zksync.io',
        'https://api-era.zksync.network'
      ]
    }
  ],
  uriNetworks: ['zksync'],
  ercTokenStandard: 'ERC20',
  chainParams: {
    chainId: 324,
    name: 'zkSync'
  },
  hdPathCoinType: 60,
  pluginMnemonicKeyName: 'zksyncMnemonic',
  pluginRegularKeyName: 'zksyncKey',
  evmGasStationUrl: null,
  networkFees,
  decoyAddressConfig: {
    count: 5,
    minTransactionCount: 10,
    maxTransactionCount: 100
  }
}

const currencyInfo: EdgeCurrencyInfo = {
  canReplaceByFee: true,
  currencyCode: 'ETH',
  evmChainId: 324,
  customFeeTemplate: evmCustomFeeTemplate,
  customTokenTemplate: evmCustomTokenTemplate,
  chainDisplayName: 'zkSync',
  assetDisplayName: 'Ethereum',
  memoOptions: evmMemoOptions,
  pluginId: 'zksync',
  walletType: 'wallet:zksync',
  hasTokenDetection: hasEvmTokenDetection(networkInfo),

  // Explorers:
  addressExplorer: 'https://explorer.zksync.io/address/%s',
  transactionExplorer: 'https://explorer.zksync.io/tx/%s',

  denominations: [
    {
      name: 'ETH',
      multiplier: '1000000000000000000',
      symbol: 'Ξ'
    }
  ],

  usesChangeServer: true,

  // Deprecated:
  defaultSettings: makeEvmDefaultSettings(networkInfo),
  displayName: 'zkSync',
  metaTokens: makeMetaTokens(builtinTokens)
}

export const zksync = makeOuterPlugin<
  EthereumNetworkInfo,
  EthereumTools,
  EthereumInfoPayload
>({
  builtinTokens,
  currencyInfo,
  asInfoPayload: asEthereumInfoPayload,
  createTokenId: createEvmTokenId,
  networkInfo,

  async getInnerPlugin() {
    return await import(
      /* webpackChunkName: "ethereum" */
      '../EthereumTools'
    )
  }
})
