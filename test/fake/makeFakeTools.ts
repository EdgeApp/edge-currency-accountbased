import { EdgeCurrencyTools, makeFakeIo } from 'edge-core-js'

import edgeCorePlugins from '../../src/index'
import { fakeLog } from './fakeLog'

export type PluginId = keyof typeof edgeCorePlugins

/** The chain height the stub native modules report. */
export const fakeNetworkHeight = 3000000

/**
 * Makes any plugin's tools, with stubs for the ones that need native code.
 */
export async function makeFakeTools(
  pluginId: PluginId
): Promise<EdgeCurrencyTools> {
  const fakeIo = makeFakeIo()
  const plugin = edgeCorePlugins[pluginId]({
    infoPayload: {},
    initOptions: {},
    io: fakeIo,
    log: fakeLog,
    nativeIo: {
      monero: {
        callMonero: async () =>
          JSON.stringify({
            publicSpendKey: 'fakeSpendKeyPublic',
            secretSpendKey: 'fakeSpendKeyPrivate'
          })
      },
      piratechain: { getLatestNetworkHeight: async () => fakeNetworkHeight },
      zano: { documentDirectory: '/fake/documents' },
      zcash: { Tools: { getBirthdayHeight: async () => fakeNetworkHeight } }
    },
    pluginDisklet: fakeIo.disklet
  })
  return await plugin.makeCurrencyTools()
}
