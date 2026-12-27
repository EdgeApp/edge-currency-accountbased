import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyInfo,
  EdgeIo,
  EdgeTokenMap
} from 'edge-core-js/types'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import type { EthereumTools } from '../../src/ethereum/EthereumTools'
import { EthereumNetworkInfo } from '../../src/ethereum/ethereumTypes'
import { fakeEngineCallbacks } from './fakeEngineCallbacks'
import { fakeLog } from './fakeLog'

export interface FakeEthereumEngineOpts {
  /** The wallet's address */
  address: string
  /** The balance of the native asset and of each enabled token */
  balance: string
  currencyInfo: EdgeCurrencyInfo
  /** Its disklet also holds the wallet's local files */
  io: EdgeIo
  networkInfo: EthereumNetworkInfo

  builtinTokens?: EdgeTokenMap
  callbacks?: EdgeCurrencyEngineCallbacks
  enabledTokenIds?: string[]
  /** Set once a wallet has synced; the stored history then loads on demand */
  seenTxCheckpoint?: string
}

/** A loaded `EthereumEngine` whose network loops have not started. */
export async function makeFakeEthereumEngine(
  opts: FakeEthereumEngineOpts
): Promise<EthereumEngine> {
  const {
    address,
    balance,
    builtinTokens = {},
    callbacks = fakeEngineCallbacks,
    currencyInfo,
    enabledTokenIds = [],
    io,
    networkInfo,
    seenTxCheckpoint
  } = opts
  const env = {
    builtinTokens,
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
      id: `${currencyInfo.pluginId}-wallet`,
      type: currencyInfo.walletType,
      keys: { publicKey: address }
    },
    {},
    {
      callbacks,
      customTokens: {},
      enabledTokenIds,
      log: fakeLog,
      seenTxCheckpoint,
      userSettings: {},
      walletLocalDisklet: io.disklet,
      walletLocalEncryptedDisklet: io.disklet,
      walletSettings: {}
    },
    currencyInfo
  )
  await engine.loadEngine()
  for (const tokenId of ['', ...enabledTokenIds]) {
    engine.walletLocalData.totalBalances[tokenId] = balance
  }
  return engine
}
