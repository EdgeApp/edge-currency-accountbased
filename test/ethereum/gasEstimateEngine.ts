import { EdgeCurrencyEngineOptions, EdgeIo, makeFakeIo } from 'edge-core-js'
import fetch from 'node-fetch'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import type { EthereumTools } from '../../src/ethereum/EthereumTools'
import { EthereumNetworkInfo } from '../../src/ethereum/ethereumTypes'
import { currencyInfo } from '../../src/ethereum/info/ethereumInfo'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { fakeLog } from '../fake/fakeLog'

export const TEST_WALLET = '0x0000000000000000000000000000000000000001'
export const USDC_TOKEN_ID = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'

/**
 * An Ethereum engine that talks only to `servers` and holds 1 ETH and 1 USDC.
 * `plainGasLimit` is the chain's limit for a plain transfer, and
 * `tokenGasLimit` its default for a token transfer. `gasPrice` replaces every
 * fee level, in wei.
 */
export async function makeGasEstimateEngine(
  servers: string[],
  opts: {
    arbitrumRollup?: boolean
    gasPrice?: string
    nativeSendPrechargeWei?: string
    optimismRollup?: boolean
    plainGasLimit?: string
    tokenGasLimit?: string
  } = {}
): Promise<EthereumEngine> {
  const {
    arbitrumRollup,
    gasPrice,
    nativeSendPrechargeWei,
    optimismRollup,
    plainGasLimit = '21000',
    tokenGasLimit = '300000'
  } = opts
  const io: EdgeIo = {
    ...makeFakeIo(),
    fetch: fetch as unknown as EdgeIo['fetch']
  }
  const engineOpts: EdgeCurrencyEngineOptions = {
    callbacks: fakeEngineCallbacks,
    customTokens: {},
    enabledTokenIds: [USDC_TOKEN_ID],
    log: fakeLog,
    userSettings: {},
    walletLocalDisklet: io.disklet,
    walletLocalEncryptedDisklet: io.disklet,
    walletSettings: {}
  }
  const networkInfo: EthereumNetworkInfo = {
    addressQueryLookbackBlocks: 1250,
    networkAdapterConfigs: [{ type: 'rpc', servers }],
    uriNetworks: ['ethereum'],
    ercTokenStandard: 'ERC20',
    chainParams: { chainId: 1, name: 'Ethereum Mainnet' },
    supportsEIP1559: true,
    hdPathCoinType: 60,
    pluginMnemonicKeyName: 'ethereumMnemonic',
    pluginRegularKeyName: 'ethereumKey',
    evmGasStationUrl: null,
    arbitrumRollupParams:
      arbitrumRollup === true
        ? { nodeInterfaceAddress: '0x00000000000000000000000000000000000000C8' }
        : undefined,
    nativeSendPrechargeWei,
    optimismRollup,
    networkFees: {
      default: {
        baseFee: undefined,
        baseFeeMultiplier: undefined,
        gasLimit: {
          regularTransaction: plainGasLimit,
          tokenTransaction: tokenGasLimit,
          minGasLimit: plainGasLimit
        },
        gasPrice: {
          lowFee: gasPrice ?? '1000000001',
          standardFeeLow: gasPrice ?? '40000000001',
          standardFeeHigh: gasPrice ?? '300000000001',
          standardFeeLowAmount: '100000000000000000',
          standardFeeHighAmount: '10000000000000000000',
          highFee: gasPrice ?? '40000000001',
          minGasPrice: gasPrice ?? '1000000000'
        },
        minPriorityFee: '2000000000'
      }
    }
  }
  const env = {
    builtinTokens: {
      [USDC_TOKEN_ID]: {
        currencyCode: 'USDC',
        denominations: [{ multiplier: '1000000', name: 'USDC' }],
        displayName: 'USD Coin',
        networkLocation: { contractAddress: `0x${USDC_TOKEN_ID}` }
      }
    },
    currencyInfo,
    initOptions: {},
    io,
    log: fakeLog,
    networkInfo
  } as unknown as PluginEnvironment<EthereumNetworkInfo>

  const engine = new EthereumEngine(
    env,
    {} as unknown as EthereumTools,
    {
      id: 'ethereum-wallet',
      type: 'wallet:ethereum',
      keys: { publicKey: TEST_WALLET }
    },
    {},
    engineOpts,
    currencyInfo
  )
  await engine.loadEngine()
  engine.walletLocalData.totalBalances[''] = '1000000000000000000'
  engine.walletLocalData.totalBalances[USDC_TOKEN_ID] = '1000000'
  return engine
}
