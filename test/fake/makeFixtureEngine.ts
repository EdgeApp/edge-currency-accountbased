import { ChainRegistryFetcher } from '@chain-registry/client'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyEngine,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  EdgeFetchFunction,
  EdgeWalletInfo,
  makeFakeIo
} from 'edge-core-js'
import { base16, base64 } from 'rfc4648'

import edgeCorePlugins from '../../src/index'
import { PiratechainEngine } from '../../src/piratechain/PiratechainEngine'
import { ZcashEngine } from '../../src/zcash/ZcashEngine'
import { fakeEngineCallbacks } from './fakeEngineCallbacks'
import { fakeLog } from './fakeLog'
import {
  FakeAddressCheck,
  fakeSynchronizers,
  makeFakeNativeIo
} from './fakeNativeIo'

/** Stands in for all randomness, so each chain derives one fixed address. */
const FIXED_KEY = base16.parse(
  '39BD0F5C9A1C4B6E8D7F20314253647586978A9BACBDCEDFE0F1021324354657'
)

const offlineFetch: EdgeFetchFunction = async uri => {
  throw new Error(`Fixture tests are offline, but fetched ${uri}`)
}

export interface FixtureEngine {
  /** Every address the plugin asked its fake native module about. */
  addressChecks: FakeAddressCheck[]
  engine: EdgeCurrencyEngine
  plugin: EdgeCurrencyPlugin
  tools: EdgeCurrencyTools
}

/**
 * Builds a plugin, its tools and an engine through the public plugin factory,
 * with no network. The engine is loaded but never started.
 */
export async function makeFixtureEngine(
  pluginId: keyof typeof edgeCorePlugins,
  opts: {
    /** Replies to the plugin's requests, which otherwise all fail. */
    fetch?: EdgeFetchFunction
  } = {}
): Promise<FixtureEngine> {
  const { fetch = offlineFetch } = opts
  const fakeIo = makeFakeIo()
  const { addressChecks, nativeIo } = makeFakeNativeIo()

  const pluginOptions: EdgeCorePluginOptions = {
    infoPayload: {},
    initOptions: {},
    io: {
      ...fakeIo,
      fetch,
      fetchCors: fetch,
      random: size => FIXED_KEY.slice(0, size)
    },
    log: fakeLog,
    nativeIo,
    pluginDisklet: fakeIo.disklet
  }
  const plugin = edgeCorePlugins[pluginId](pluginOptions)
  const tools = await makeOfflineTools(plugin)

  const { walletType } = plugin.currencyInfo
  const privateWalletInfo: EdgeWalletInfo = {
    id: base64.stringify(FIXED_KEY),
    type: walletType,
    keys: {
      // The core adds this one to every wallet:
      dataKey: base64.stringify(FIXED_KEY),
      ...(await tools.createPrivateKey(walletType))
    }
  }
  const engine = await plugin.makeCurrencyEngine(
    {
      ...privateWalletInfo,
      keys: await tools.derivePublicKey(privateWalletInfo)
    },
    {
      callbacks: fakeEngineCallbacks,
      customTokens: {},
      enabledTokenIds: [],
      log: fakeLog,
      seenTxCheckpoint: undefined,
      userSettings: {},
      walletLocalDisklet: fakeIo.disklet,
      walletLocalEncryptedDisklet: fakeIo.disklet,
      walletSettings: {}
    }
  )

  // Only a started sync resolves these engines' synchronizer:
  if (pluginId === 'piratechain') {
    const piratechainEngine = engine as PiratechainEngine
    piratechainEngine.synchronizerResolver(fakeSynchronizers.piratechain)
  } else if (pluginId === 'zcash') {
    const zcashEngine = engine as ZcashEngine
    zcashEngine.synchronizerResolver(fakeSynchronizers.zcash)
  }

  return { addressChecks, engine, plugin, tools }
}

/**
 * The `CosmosTools` constructor refreshes its chain data with a fetch that
 * bypasses `io`. Failing that fetch keeps the data bundled with the plugin.
 */
async function makeOfflineTools(
  plugin: EdgeCurrencyPlugin
): Promise<EdgeCurrencyTools> {
  const originalFetch = ChainRegistryFetcher.prototype.fetch
  ChainRegistryFetcher.prototype.fetch = async url => {
    throw new Error(`Fixture tests are offline, but fetched ${url}`)
  }
  try {
    return await plugin.makeCurrencyTools()
  } finally {
    ChainRegistryFetcher.prototype.fetch = originalFetch
  }
}
