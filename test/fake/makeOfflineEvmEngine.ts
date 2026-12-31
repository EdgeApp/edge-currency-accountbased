import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeTransaction,
  EdgeTransactionEvent,
  makeFakeIo
} from 'edge-core-js'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import type { EthereumTools } from '../../src/ethereum/EthereumTools'
import { EthereumNetworkInfo } from '../../src/ethereum/ethereumTypes'
import {
  builtinTokens,
  currencyInfo
} from '../../src/ethereum/info/ethereumInfo'
import { fakeLog } from './fakeLog'

export const OUR_ADDRESS = '0x9488eed0543De2A64Dd73d0E8e3bBd87915516B7'
export const OTHER_ADDRESS = '0x4ef026964fdec686efb7594835cb681faf44bc25'
export const USDC_TOKEN_ID = 'a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
export const USDT_TOKEN_ID = 'dac17f958d2ee523a2206206994597c13d831ec7'

/** Answers one JSON-RPC call, with the `result` or `error` part of the reply */
export type FakeRpc = (
  method: string,
  params: unknown[],
  server: string
) => { result: unknown } | { error: { code: number; message: string } }

export interface OfflineEvmEngine {
  /** Every transaction event the engine sent to core */
  events: EdgeTransactionEvent[]
  /** Builds another engine on the same disk, as an app restart does */
  restart: () => Promise<EthereumEngine>
  engine: EthereumEngine
}

/**
 * An Ethereum engine with an in-memory disk, whose RPC servers are answered
 * by `rpc`. The first engine starts with an empty history.
 */
export async function makeOfflineEvmEngine(
  opts: { enabledTokenIds?: string[]; rpc?: FakeRpc; servers?: string[] } = {}
): Promise<OfflineEvmEngine> {
  const {
    enabledTokenIds = [USDC_TOKEN_ID],
    rpc = () => ({ result: '0x5208' }),
    servers = ['https://one.example', 'https://two.example']
  } = opts
  const fakeIo = makeFakeIo()
  const events: EdgeTransactionEvent[] = []
  const noop = (): void => {}
  const callbacks: EdgeCurrencyEngineCallbacks = {
    onAddressChanged: noop,
    onAddressesChecked: noop,
    onBalanceChanged: noop,
    onBlockHeightChanged: noop,
    onNewTokens: noop,
    onSeenTxCheckpoint: noop,
    onStakingStatusChanged: noop,
    onSubscribeAddresses: noop,
    onSyncStatusChanged: noop,
    onTokenBalanceChanged: noop,
    onTransactions: newEvents => {
      events.push(...newEvents)
    },
    onTransactionsChanged: noop,
    onTxidsChanged: noop,
    onUnactivatedTokenIdsChanged: noop,
    onWcNewContractCall: noop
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
    networkFees: {
      default: {
        baseFee: undefined,
        baseFeeMultiplier: undefined,
        gasLimit: {
          minGasLimit: '21000',
          regularTransaction: '21000',
          tokenTransaction: '300000'
        },
        gasPrice: undefined,
        minPriorityFee: undefined
      }
    }
  }

  const makeEngine = async (): Promise<EthereumEngine> => {
    const engineOpts: EdgeCurrencyEngineOptions = {
      callbacks,
      customTokens: {},
      enabledTokenIds,
      log: fakeLog,
      seenTxCheckpoint: '0',
      userSettings: {},
      walletLocalDisklet: fakeIo.disklet,
      walletLocalEncryptedDisklet: fakeIo.disklet,
      walletSettings: {}
    }
    // The engine reads only these parts of its environment:
    const env = {
      builtinTokens,
      currencyInfo,
      initOptions: {},
      io: fakeIo,
      log: fakeLog,
      networkInfo
    } as unknown as PluginEnvironment<EthereumNetworkInfo>
    const tools = {} as unknown as EthereumTools

    const engine = new EthereumEngine(
      env,
      tools,
      {
        id: 'ethereum-wallet',
        type: 'wallet:ethereum',
        keys: { publicKey: OUR_ADDRESS }
      },
      {},
      engineOpts,
      currencyInfo
    )
    engine.engineFetch = async (uri, init) => {
      const { id, method, params } = JSON.parse(String(init?.body))
      const reply = { id, jsonrpc: '2.0', ...rpc(method, params, uri) }
      return new Response(JSON.stringify(reply))
    }
    await engine.loadEngine()
    engine.walletLocalData.totalBalances[''] = '1000000000000000000'
    engine.walletLocalData.totalBalances[USDC_TOKEN_ID] = '5000000'
    return engine
  }

  return { engine: await makeEngine(), events, restart: makeEngine }
}

/** A native send the wallet just broadcast */
export function makePendingSend(
  overrides: Partial<EdgeTransaction> = {}
): EdgeTransaction {
  return {
    blockHeight: 0,
    confirmations: 'unconfirmed',
    currencyCode: 'ETH',
    date: Date.now() / 1000,
    isSend: true,
    memos: [],
    nativeAmount: '-10000210000000000',
    networkFee: '210000000000',
    networkFees: [],
    otherParams: {
      from: [OUR_ADDRESS],
      gas: '21000',
      gasPrice: '10000000',
      gasUsed: '0',
      isFromMakeSpend: true,
      nonceUsed: '3',
      to: [OTHER_ADDRESS]
    },
    ourReceiveAddresses: [],
    signedTx: '0xdead',
    spendTargets: [
      {
        currencyCode: 'ETH',
        memo: undefined,
        nativeAmount: '10000000000000000',
        publicAddress: OTHER_ADDRESS,
        uniqueIdentifier: undefined
      }
    ],
    tokenId: null,
    txid: `0x${'11'.repeat(32)}`,
    walletId: 'ethereum-wallet',
    ...overrides
  }
}
