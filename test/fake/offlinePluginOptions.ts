import { EdgeCorePluginOptions, EdgeIo, makeFakeIo } from 'edge-core-js'

import { fakeLog } from './fakeLog'

async function offlineFetch(uri: string): Promise<never> {
  throw new Error(`Fixture tests are offline, but fetched ${uri}`)
}

/**
 * The options that the core passes to a plugin, with an `io` whose requests all
 * fail. The `io` argument replaces parts of it. A library that makes its own
 * requests, such as Filecoin's RPC client, bypasses this and still goes online.
 */
export function makeOfflinePluginOptions(
  nativeIo: EdgeCorePluginOptions['nativeIo'] = {},
  io: Partial<EdgeIo> = {}
): EdgeCorePluginOptions {
  const fakeIo = makeFakeIo()
  return {
    infoPayload: {},
    initOptions: {},
    io: { ...fakeIo, fetch: offlineFetch, fetchCors: offlineFetch, ...io },
    log: fakeLog,
    nativeIo,
    pluginDisklet: fakeIo.disklet
  }
}
