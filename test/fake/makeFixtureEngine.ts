import { ChainRegistryFetcher } from '@chain-registry/client'
import {
  EdgeCurrencyEngine,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  EdgeFetchFunction,
  EdgeWalletInfo,
  JsonObject
} from 'edge-core-js'
import { base16, base64 } from 'rfc4648'

import { makeSerialQueue } from '../../src/common/promiseUtils'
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
import { makeOfflinePluginOptions } from './offlinePluginOptions'

/** Stands in for all randomness, so each chain derives one fixed address. */
const FIXED_KEY = base16.parse(
  '39BD0F5C9A1C4B6E8D7F20314253647586978A9BACBDCEDFE0F1021324354657'
)

export interface FixtureEngine {
  /** Every address the plugin asked its fake native module about. */
  addressChecks: FakeAddressCheck[]
  engine: EdgeCurrencyEngine
  plugin: EdgeCurrencyPlugin
  /** The wallet's keys, as the core passes them to `signTx`. */
  privateKeys: JsonObject
  tools: EdgeCurrencyTools
}

/**
 * Builds a plugin, its tools and an engine through the public plugin factory,
 * with no network. The engine is loaded but not started. A test that starts it
 * has to script its servers, and to kill it afterwards.
 */
export async function makeFixtureEngine(
  pluginId: keyof typeof edgeCorePlugins,
  opts: {
    /** What the engine reports to. The default ignores everything. */
    callbacks?: EdgeCurrencyEngineCallbacks
    enabledTokenIds?: string[]
    /**
     * Leaves the synchronizer of Pirate Chain and Zcash unresolved, for a test
     * that starts their sync with a synchronizer of its own.
     */
    fakeSync?: boolean
    /**
     * Replies to the plugin's requests through `io`, which otherwise all fail.
     * Some requests bypass `io` and still go online:
     *
     * - Filecoin's `makeSpend`, `getMaxSpendable` and `broadcastTx`, and
     *   Hedera's `broadcastTx`. `refuseClients` in `fetchCaseServers.ts` refuses
     *   their requests, and `answerFilecoinRpc` there answers those of Filecoin's
     *   `makeSpend` and `getMaxSpendable`.
     * - Algorand's queries, `signTx` and `broadcastTx`. `connectClient` in
     *   `clientCaseServers.ts` replaces their client.
     * - Once started, EVM engines, through `ethers`. `interceptEthers` in
     *   `fakeEvmServer.ts` replaces that.
     * - Once started, the engines of FIO, Liberland, Polkadot and the XRP Ledger.
     *   `connectClient` replaces their clients too.
     * - Once started, Cosmos engines, unless the test replaces
     *   `CosmosTools.connectClient`, as `cosmosCases.test.ts` does.
     */
    fetch?: EdgeFetchFunction
    /** The plugin's API keys. */
    initOptions?: JsonObject
  } = {}
): Promise<FixtureEngine> {
  const {
    callbacks = fakeEngineCallbacks,
    enabledTokenIds = [],
    fakeSync = false,
    fetch,
    initOptions = {}
  } = opts
  const { addressChecks, nativeIo } = makeFakeNativeIo()
  const pluginOptions = {
    ...makeOfflinePluginOptions(nativeIo, {
      ...(fetch == null ? {} : { fetch, fetchCors: fetch }),
      random: size => FIXED_KEY.slice(0, size)
    }),
    initOptions
  }
  const { pluginDisklet } = pluginOptions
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
      callbacks,
      customTokens: {},
      enabledTokenIds,
      log: fakeLog,
      seenTxCheckpoint: undefined,
      userSettings: {},
      walletLocalDisklet: pluginDisklet,
      walletLocalEncryptedDisklet: pluginDisklet,
      walletSettings: {}
    }
  )

  // Only a started sync resolves these engines' synchronizer:
  if (fakeSync) {
    // The test provides the synchronizer.
  } else if (pluginId === 'piratechain') {
    const piratechainEngine = engine as PiratechainEngine
    piratechainEngine.synchronizerResolver(fakeSynchronizers.piratechain)
  } else if (pluginId === 'zcash') {
    const zcashEngine = engine as ZcashEngine
    zcashEngine.synchronizerResolver(fakeSynchronizers.zcash)
  }

  return {
    addressChecks,
    engine,
    plugin,
    privateKeys: privateWalletInfo.keys,
    tools
  }
}

/** Keeps overlapping calls from saving each other's stub as the original. */
const chainRegistryQueue = makeSerialQueue()

/**
 * The `CosmosTools` constructor refreshes its chain data with a fetch that
 * bypasses `io`. Failing that fetch keeps the data bundled with the plugin.
 */
async function makeOfflineTools(
  plugin: EdgeCurrencyPlugin
): Promise<EdgeCurrencyTools> {
  return await chainRegistryQueue(async () => {
    const originalFetch = ChainRegistryFetcher.prototype.fetch
    ChainRegistryFetcher.prototype.fetch = async url => {
      throw new Error(`Fixture tests are offline, but fetched ${url}`)
    }
    try {
      return await plugin.makeCurrencyTools()
    } finally {
      ChainRegistryFetcher.prototype.fetch = originalFetch
    }
  })
}
