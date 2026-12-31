import {
  EdgeCurrencyEngine,
  JsonObject,
  makeFakeIo,
  makeMemoryTxDatabase
} from 'edge-core-js'

import plugins from '../../src/index'
import { fakeEngineCallbacks } from './fakeEngineCallbacks'
import { fakeLog } from './fakeLog'
import { makeMemoryPluginStore, makeReadOnlyDisklet } from './fakeStorage'

export const FAKE_WALLET_ID = 'wallet-1'

/**
 * Loads a real plugin on fake IO, and makes an engine for a wallet with these
 * public keys and nothing stored. Loading some plugins takes seconds, so a
 * test that calls this needs a longer timeout.
 */
export async function makeFakePluginEngine(
  pluginId: keyof typeof plugins,
  keys: JsonObject
): Promise<EdgeCurrencyEngine> {
  const fakeIo = makeFakeIo()
  const plugin = plugins[pluginId]({
    infoPayload: {},
    initOptions: {},
    io: fakeIo,
    log: fakeLog,
    nativeIo: {},
    pluginDatabase: makeMemoryPluginStore(),
    pluginDisklet: fakeIo.disklet
  })
  return await plugin.makeCurrencyEngine(
    { id: FAKE_WALLET_ID, type: plugin.currencyInfo.walletType, keys },
    {
      callbacks: fakeEngineCallbacks,
      customTokens: {},
      enabledTokenIds: [],
      legacyDisklet: makeReadOnlyDisklet(fakeIo.disklet),
      log: fakeLog,
      txDatabase: await makeMemoryTxDatabase({
        walletId: FAKE_WALLET_ID,
        pluginId
      }),
      userSettings: {},
      walletLocalEncryptedDisklet: fakeIo.disklet,
      walletSettings: {}
    }
  )
}
