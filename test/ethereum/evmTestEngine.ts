import {
  type EdgeFetchFunction,
  type EdgeFetchResponse,
  makeFakeIo
} from 'edge-core-js'

import type { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import edgeCorePlugins from '../../src/index'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { fakeLog } from '../fake/fakeLog'

/**
 * Builds an engine from a plugin as it ships, with its real network settings,
 * sending all network traffic through `fetch`. The engine is never started.
 */
export async function makeEvmTestEngine(opts: {
  fetch: EdgeFetchFunction
  nativeBalance: string
  pluginId:
    | 'base'
    | 'ethereum'
    | 'ethereumclassic'
    | 'filecoinfevm'
    | 'pulsechain'
    | 'sepolia'
  publicKey: string
}): Promise<EthereumEngine> {
  const { fetch, nativeBalance, pluginId, publicKey } = opts
  const fakeIo = makeFakeIo()
  const plugin = edgeCorePlugins[pluginId]({
    infoPayload: {},
    initOptions: {},
    io: { ...fakeIo, fetch, fetchCors: fetch },
    log: fakeLog,
    nativeIo: {},
    pluginDisklet: fakeIo.disklet
  })
  const engine = (await plugin.makeCurrencyEngine(
    {
      id: 'test-wallet',
      type: plugin.currencyInfo.walletType,
      keys: { publicKey }
    },
    {
      callbacks: fakeEngineCallbacks,
      customTokens: {},
      enabledTokenIds: [],
      log: fakeLog,
      userSettings: {},
      walletLocalDisklet: fakeIo.disklet,
      walletLocalEncryptedDisklet: fakeIo.disklet,
      walletSettings: {}
    }
  )) as EthereumEngine
  engine.walletLocalData.totalBalances[''] = nativeBalance
  return engine
}

/** Builds the reply of a server that answers with JSON */
export function fakeResponse(body: unknown, status = 200): EdgeFetchResponse {
  const text = JSON.stringify(body)
  return {
    headers: { forEach() {}, get: () => null, has: () => false },
    ok: status === 200,
    status,
    arrayBuffer: async () => new ArrayBuffer(0),
    json: async () => JSON.parse(text),
    text: async () => text
  }
}
