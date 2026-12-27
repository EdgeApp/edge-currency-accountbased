import {
  type EdgeFetchFunction,
  type EdgeFetchResponse,
  makeFakeIo
} from 'edge-core-js'

import { decimalToHex } from '../../src/common/utils'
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

type Method = 'eth_estimateGas' | 'eth_getBalance' | 'eth_getCode'

/** Answers JSON-RPC calls for every server an engine asks */
export class FakeNode {
  calls: string[] = []
  /** Methods that fail with HTTP 429 */
  throttled: Method[] = []
  /** Runs on each call, before the reply is picked */
  onCall: (method: string, uri: string) => void = () => {}

  /**
   * What every server answers. A missing method gets a JSON-RPC error, and
   * null gets a successful reply with a null result.
   */
  replies: { [method in Method]?: string | null } = {
    eth_estimateGas: decimalToHex('204600'),
    eth_getBalance: '0x0',
    eth_getCode: '0x'
  }

  fetch: EdgeFetchFunction = async (uri, opts) => {
    if (typeof opts?.body !== 'string') throw new Error('Not an RPC call')
    const { id, method } = JSON.parse(opts.body)
    this.calls.push(method)
    this.onCall(method, String(uri))
    const result =
      method === 'eth_getBlockByNumber'
        ? { baseFeePerGas: '0x3b9aca00' }
        : this.replies[method as Method]
    const reply =
      result === undefined
        ? { error: { code: -32000, message: 'no reply' } }
        : { result }
    const isRefused = this.throttled.includes(method)
    return fakeResponse({ id, jsonrpc: '2.0', ...reply }, isRefused ? 429 : 200)
  }
}
