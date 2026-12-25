import type { ApiPromise } from '@polkadot/api'
import { expect } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyEngineOptions,
  EdgeFetchFunction,
  EdgeTokenMap,
  EdgeWalletInfo,
  JsonObject,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import type { CurrencyEngine } from '../../src/common/CurrencyEngine'
import type { EosEngine } from '../../src/eos/EosEngine'
import type { HederaEngine } from '../../src/hedera/HederaEngine'
import edgeCorePlugins from '../../src/index'
import type { PolkadotEngine } from '../../src/polkadot/PolkadotEngine'
import type { TronEngine } from '../../src/tron/TronEngine'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { makeRecordingLog } from '../fake/fakeLog'

// Every engine has its own tools, wallet and sync tracker types:
type AnyEngine = CurrencyEngine<any, any, any> & {
  refresh?: () => Promise<void>
}
type PluginId = keyof typeof edgeCorePlugins

/** The functions the engines in the table poll with. */
const POLLED_FUNCTIONS = [
  'checkAccountCreationStatus',
  'checkAccountInnerLoop',
  'checkBalance',
  'checkBlockHeight',
  'checkBlockchainInnerLoop',
  'checkTokenBalances',
  'checkTransactions',
  'checkTransactionsInnerLoop',
  'getNewTransactions',
  'queryBalance',
  'queryBlockheight',
  'queryTransactions'
]

/** Three tokens, to see a token loop end early. */
const TOKENS: EdgeTokenMap = {}
for (const tokenId of ['token1', 'token2', 'token3']) {
  TOKENS[tokenId] = {
    currencyCode: tokenId.toUpperCase(),
    displayName: tokenId,
    denominations: [{ name: tokenId, multiplier: '1' }],
    networkLocation: { contractAddress: tokenId }
  }
}

interface TestEngine<Engine> {
  engine: Engine
  /** Every URL the engine asked for. */
  requests: string[]
  warnings: string[]
}

/**
 * Builds a plugin's own engine, with no network behind it. The engine is on,
 * but its polling is not started.
 */
async function makeEngine<Engine extends AnyEngine = AnyEngine>(
  pluginId: PluginId,
  opts: { keys?: JsonObject; tokens?: EdgeTokenMap } = {}
): Promise<TestEngine<Engine>> {
  const { tokens = {} } = opts
  const fakeIo = makeFakeIo()
  const { log, warnings } = makeRecordingLog()
  const requests: string[] = []
  const fetch: EdgeFetchFunction = async uri => {
    requests.push(uri)
    throw new Error('No network in unit tests')
  }

  const pluginOpts: EdgeCorePluginOptions = {
    infoPayload: {},
    initOptions: {},
    io: { ...fakeIo, fetch, fetchCors: fetch },
    log,
    nativeIo: {
      monero: {},
      piratechain: {},
      zano: { documentDirectory: '/' },
      zcash: {}
    },
    pluginDisklet: fakeIo.disklet
  }
  const plugin = edgeCorePlugins[pluginId](pluginOpts)
  const { walletType: type } = plugin.currencyInfo
  const tools = await plugin.makeCurrencyTools()

  const walletInfo: EdgeWalletInfo = { id: 'AAECAwQFBgc=', type, keys: {} }
  if (opts.keys != null) {
    walletInfo.keys = opts.keys
  } else {
    const keys = await tools.createPrivateKey(type)
    walletInfo.keys = await tools.derivePublicKey({ ...walletInfo, keys })
  }

  const engineOpts: EdgeCurrencyEngineOptions = {
    callbacks: fakeEngineCallbacks,
    customTokens: tokens,
    enabledTokenIds: Object.keys(tokens),
    log,
    userSettings: {},
    walletLocalDisklet: fakeIo.disklet,
    walletLocalEncryptedDisklet: fakeIo.disklet,
    walletSettings: {}
  }
  const engine = (await plugin.makeCurrencyEngine(
    walletInfo,
    engineOpts
  )) as Engine
  engine.engineOn = true
  return { engine, requests, warnings }
}

/** Replaces the engine's polled functions with ones that record their names. */
function recordPolledFunctions(engine: AnyEngine): string[] {
  const calls: string[] = []
  const methods = engine as unknown as Record<string, unknown>
  for (const name of POLLED_FUNCTIONS) {
    if (typeof methods[name] !== 'function') continue
    methods[name] = async () => {
      calls.push(name)
    }
  }
  return calls
}

describe('engine refresh', function () {
  // Each plugin's code compiles on demand, which can outrun mocha's 2s default:
  this.timeout(30000)

  const refreshed: Array<[PluginId, string, string[]]> = [
    ['algorand', 'AlgorandEngine', ['queryBalance']],
    ['cardano', 'CardanoEngine', ['queryBalance']],
    ['cosmoshub', 'CosmosEngine', ['queryBalance']],
    ['thorchainrune', 'ThorchainEngine', ['queryBalance']],
    ['mayachain', 'MayachainEngine', ['queryBalance']],
    ['polkadot', 'PolkadotEngine', ['queryBalance']],
    ['liberland', 'PolkadotEngine', ['queryBalance']],
    ['solana', 'SolanaEngine', ['queryBalance']],
    ['sui', 'SuiEngine', ['queryBalance']],
    ['ton', 'TonEngine', ['queryBalance']],
    ['eos', 'EosEngine', ['checkAccountInnerLoop']],
    ['telos', 'EosEngine', ['checkAccountInnerLoop']],
    ['wax', 'EosEngine', ['checkAccountInnerLoop']],
    ['fio', 'FioEngine', ['checkAccountInnerLoop']],
    ['ripple', 'XrpEngine', ['checkAccountInnerLoop']],
    ['stellar', 'StellarEngine', ['checkAccountInnerLoop']],
    ['tezos', 'TezosEngine', ['checkAccountInnerLoop']],
    ['tron', 'TronEngine', ['checkAccountInnerLoop', 'checkTokenBalances']],
    ['filecoin', 'FilecoinEngine', ['checkBalance']]
  ]
  for (const [pluginId, className, expected] of refreshed) {
    it(`${pluginId} (${className}): ${expected.join(', ')}`, async function () {
      const { engine, requests } = await makeEngine(pluginId)
      expect(engine.constructor.name).equals(className)
      const calls = recordPolledFunctions(engine)

      await engine.refresh?.()

      expect(calls).deep.equals(expected)
      expect(requests).deep.equals([])
    })
  }

  it('hedera (HederaEngine) with an account: queryBalance', async function () {
    const { engine } = await makeEngine<HederaEngine>('hedera')
    engine.otherData.hederaAccount = '0.0.1234'
    const calls = recordPolledFunctions(engine)
    await engine.refresh()
    expect(calls).deep.equals(['queryBalance'])
  })

  it('hedera (HederaEngine) without an account: checkAccountCreationStatus', async function () {
    const { engine } = await makeEngine<HederaEngine>('hedera')
    const calls = recordPolledFunctions(engine)
    await engine.refresh()
    expect(calls).deep.equals(['checkAccountCreationStatus'])
  })

  it('tron still checks its tokens when the first check rejects', async function () {
    const { engine, warnings } = await makeEngine<TronEngine>('tron')
    const calls = recordPolledFunctions(engine)
    engine.checkAccountInnerLoop = async () => {
      throw new Error('server down')
    }
    await engine.refresh()
    expect(calls).deep.equals(['checkTokenBalances'])
    expect(warnings).deep.equals([
      'refresh error in checkAccountInnerLoop: Error: server down'
    ])
  })

  const withoutRefresh: Array<[PluginId, string, JsonObject]> = [
    ['binance', 'CurrencyEngine', { publicKey: 'bnb1fake' }],
    [
      'monero',
      'MoneroEngine',
      {
        moneroAddress: '4fake',
        moneroViewKeyPrivate: 'fake',
        moneroViewKeyPublic: 'fake',
        moneroSpendKeyPublic: 'fake'
      }
    ],
    ['piratechain', 'PiratechainEngine', {}],
    ['zano', 'ZanoEngine', { publicKey: 'ZxFake' }],
    ['zcash', 'ZcashEngine', { publicKey: 'uviewfake', birthdayHeight: 0 }]
  ]
  for (const [pluginId, className, keys] of withoutRefresh) {
    it(`${pluginId} (${className}): none`, async function () {
      const { engine } = await makeEngine(pluginId, { keys })
      expect(engine.constructor.name).equals(className)
      expect(engine.refresh).equals(undefined)
    })
  }

  describe('token loops', function () {
    const ALL_TOKENS = Object.keys(TOKENS)

    /** An Eos engine that records its requests and runs a hook on each one. */
    async function makeEos(
      onRequest: (engine: EosEngine) => void = () => {}
    ): Promise<{ engine: EosEngine; asked: string[] }> {
      const { engine } = await makeEngine<EosEngine>('eos', { tokens: TOKENS })
      const asked: string[] = []
      engine.otherData.accountName = 'edgeaccount1'
      engine.multicastServers = async (func, contractAddress) => {
        asked.push(func === 'getCurrencyBalance' ? contractAddress : func)
        onRequest(engine)
        if (func === 'getCurrencyBalance') return []
        const available = { toNumber: () => 1 }
        return { cpu_limit: { available }, net_limit: { available } }
      }
      return { engine, asked }
    }

    /** A Polkadot engine that records its requests, like `makeEos`. */
    async function makePolkadot(
      onRequest: (engine: PolkadotEngine) => void = () => {}
    ): Promise<{ engine: PolkadotEngine; asked: string[] }> {
      const { engine } = await makeEngine<PolkadotEngine>('polkadot', {
        tokens: TOKENS
      })
      const asked: string[] = []
      engine.api = {
        query: {
          system: {
            account: async () => {
              asked.push('native')
              onRequest(engine)
              return { nonce: { toNumber: () => 0 }, data: { free: '1' } }
            }
          },
          assets: {
            account: async (contractAddress: string) => {
              asked.push(contractAddress)
              onRequest(engine)
              return { isSome: false }
            }
          }
        }
      } as unknown as ApiPromise
      return { engine, asked }
    }

    it('eos asks for every token when polling', async function () {
      const { engine, asked } = await makeEos()
      await engine.checkAccountInnerLoop()
      expect(asked).deep.equals(['eosio.token', ...ALL_TOKENS, 'getAccount'])
    })

    it('eos refresh asks for every token', async function () {
      const { engine, asked } = await makeEos()
      await engine.refresh()
      expect(asked).deep.equals(['eosio.token', ...ALL_TOKENS, 'getAccount'])
    })

    it('eos refresh asks for no further token once stopped', async function () {
      const { engine, asked } = await makeEos(engine => {
        if (asked.length === 2) engine.engineOn = false
      })
      await engine.refresh()
      expect(asked).deep.equals(['eosio.token', 'token1'])
    })

    it('eos refresh skips getAccount when stopped at the last token', async function () {
      const { engine, asked } = await makeEos(engine => {
        if (asked.length === 4) engine.engineOn = false
      })
      await engine.refresh()
      expect(asked).deep.equals(['eosio.token', ...ALL_TOKENS])
    })

    it('polkadot asks for every token when polling', async function () {
      const { engine, asked } = await makePolkadot()
      await engine.queryBalance()
      expect(asked).deep.equals(['native', ...ALL_TOKENS])
    })

    it('polkadot refresh asks for every token', async function () {
      const { engine, asked } = await makePolkadot()
      await engine.refresh()
      expect(asked).deep.equals(['native', ...ALL_TOKENS])
    })

    it('polkadot refresh asks for no further token once stopped', async function () {
      const { engine, asked } = await makePolkadot(engine => {
        if (asked.length === 2) engine.engineOn = false
      })
      await engine.refresh()
      expect(asked).deep.equals(['native', 'token1'])
    })
  })
})
