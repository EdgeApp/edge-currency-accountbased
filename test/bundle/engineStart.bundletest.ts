import { assert } from 'chai'
import { makeMemoryDisklet } from 'disklet'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  EdgeIo,
  EdgeLog,
  EdgeWalletInfo,
  makeFakeIo
} from 'edge-core-js'
import { after, afterEach, before, describe, it } from 'mocha'
import { AddressInfo } from 'react-native-zano'
import { base64 } from 'rfc4648'

import { snooze } from '../../src/common/utils'
import edgeCorePlugins from '../../src/index'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { joinWithStacks, makeRecordingLog } from '../fake/fakeLog'
import { loadBundle } from './loadBundle'
import { FAILURE_MS, offlineFetch, OfflineWebSocket } from './offlineNetwork'

/**
 * TestRail C799018: every chain's engine can be made and started.
 *
 * The app runs the webpack bundle, where each family of chains is a script of
 * its own in one shared page. One script can break another, with errors such as
 * "Cannot access 'q' before initialization", though the source is fine.
 * So this loads every chain into one page first, and then starts each engine.
 *
 * It stops there. The core goes on to call `syncNetwork`, where the EVM chains
 * ask for balances and transactions, and FIO for its payment requests.
 */

/**
 * Errors that mean the code itself is broken, not that it is offline. The last
 * one comes from the native fakes below.
 */
const BROKEN_CODE =
  /TypeError|ReferenceError|SyntaxError|before initialization|Unexpected \w+ call/

/**
 * Broken code that ships today, by chain. EthereumPoW has an adapter with no
 * servers, and reads the answer it never gets:
 * https://github.com/EdgeApp/edge-currency-accountbased/issues/1184
 */
const KNOWN_BROKEN_CODE: { [pluginId: string]: RegExp } = {
  ethereumpow: /TypeError.*'result'/
}

/** The lines that show broken code, apart from what is known. */
function findBrokenCode(pluginId: string, lines: string[]): string[] {
  const known = KNOWN_BROKEN_CODE[pluginId]
  return lines
    .filter(line => BROKEN_CODE.test(line) && !known?.test(line))
    .map(line => `${pluginId}: ${line}`)
}

/**
 * Chains that connect through a web socket inside `startEngine`. With no
 * server to answer, their tests cover the start only up to the connection.
 * The Polkadot ones never finish starting, so they get `START_MS`. None of
 * them can stop either, which is a bug of its own. Once it is fixed, the
 * check for its error fails, and can go:
 * https://github.com/EdgeApp/edge-currency-accountbased/issues/1211
 */
const SOCKET_CHAINS = ['liberland', 'liberlandtestnet', 'polkadot', 'ripple']
const START_MS = 1000

/** Time for one chain to load before the next one goes on without it. */
const LOAD_MS = 10000

/**
 * Time for an engine's first requests to fail. Some engines try many servers
 * one by one, so the last test waits longer, and checks every log again.
 */
const FIRST_REQUESTS_MS = 5 * FAILURE_MS
const LAST_REQUESTS_MS = 50 * FAILURE_MS

/**
 * The app gives its plugins API keys, and some of them skip a server without
 * one. Every plugin gets all of these, and picks out its own.
 */
const initOptions = {
  alchemyApiKey: 'fake-key',
  amberdataApiKey: 'fake-key',
  blockchairApiKey: 'fake-key',
  blockscoutApiKey: 'fake-key',
  drpcApiKey: 'fake-key',
  edgeApiKey: 'fake-key',
  etherscanApiKey: 'fake-key',
  evmScanApiKey: 'fake-key',
  gasStationApiKey: 'fake-key',
  glifApiKey: 'fake-key',
  heliusApiKey: 'fake-key',
  infuraProjectId: 'fake-key',
  koiosApiKey: 'fake-key',
  maestroApiKey: 'fake-key',
  ninerealmsClientId: 'fake-key',
  nowNodesApiKey: 'fake-key',
  poktPortalApiKey: 'fake-key',
  quiknodeApiKey: 'fake-key',
  subscanApiKey: 'fake-key',
  tonCenterApiKeys: ['fake-key']
}

/**
 * The key functions of the four chains that need a native module. Their native
 * syncing starts in `syncNetwork`, which this test does not reach: only the
 * core calls it, with the private keys.
 */
const nativeIo: EdgeCorePluginOptions['nativeIo'] = {
  monero: {
    documentDirectory: '/fake',
    methodNames: [],
    on: () => () => {},
    async callMonero(name: string) {
      if (name === 'generateWallet' || name === 'seedAndKeysFromMnemonic') {
        return JSON.stringify({
          address: 'fakeAddress',
          mnemonic: 'fake mnemonic',
          publicSpendKey: 'fakePublicSpendKey',
          publicViewKey: 'fakePublicViewKey',
          secretSpendKey: 'fakeSecretSpendKey',
          secretViewKey: 'fakeSecretViewKey'
        })
      }
      throw new Error(`Unexpected Monero call ${name}`)
    }
  },
  piratechain: {
    deriveViewingKey: async () => 'fakeViewingKey',
    getLatestNetworkHeight: async () => 3000000
  },
  zano: {
    documentDirectory: '/fake',
    methodNames: [],
    async callZano(name: string) {
      if (name !== 'getAddressInfo') {
        throw new Error(`Unexpected Zano call ${name}`)
      }
      const info: AddressInfo = {
        auditable: false,
        payment_id: false,
        valid: true,
        wrap: false
      }
      return JSON.stringify(info)
    }
  },
  zcash: {
    Tools: {
      deriveViewingKey: async () => 'fakeViewingKey',
      getBirthdayHeight: async () => 3000000
    }
  }
}

describe('engines in the webpack bundle C799018', function () {
  this.timeout(60000)

  // Some libraries bring their own requests past the `io` a plugin gets. The
  // bundle can only reach what is global in its page, so with these two
  // replaced before it loads, nothing in it can use the network:
  Object.assign(globalThis, {
    fetch: offlineFetch,
    WebSocket: OfflineWebSocket
  })
  const plugins = loadBundle()

  /**
   * A chain as it loaded. Each has its own `io`, so no plugin sees another's
   * files, and its own log, since some engines keep running after they stop:
   * https://github.com/EdgeApp/edge-currency-accountbased/issues/1187
   */
  interface LoadedChain {
    io: EdgeIo
    lines: string[]
    log: EdgeLog
    loaded: Promise<{ plugin: EdgeCurrencyPlugin; tools: EdgeCurrencyTools }>
  }
  const chains = new Map<string, LoadedChain>()

  // Some engines report to the console, and so does a script that fails to
  // load. Others leave a rejection that nobody awaits, which Mocha ignores.
  // Neither says which chain it came from, only which one ran at the time:
  let current = ''
  const pageLines = new Map<string, string[]>()
  const { error: realError, warn: realWarn } = console
  const record = (...args: unknown[]): void => {
    const lines = pageLines.get(current) ?? []
    pageLines.set(current, [...lines, joinWithStacks(args)])
  }
  before('record the console', function () {
    console.error = console.warn = record
    process.on('unhandledRejection', record)
    // Some engines log an error as JSON, which has no message by itself:
    // https://github.com/EdgeApp/edge-currency-accountbased/issues/1213
    // eslint-disable-next-line no-extend-native
    Object.defineProperty(Error.prototype, 'toJSON', {
      configurable: true,
      value(this: Error) {
        return String(this)
      },
      writable: true
    })
  })
  afterEach('show the log of a failed chain', function () {
    const { state, title } = this.currentTest ?? {}
    if (state !== 'failed' || title !== `starts ${current}`) return
    const lines = [
      ...(chains.get(current)?.lines ?? []),
      ...(pageLines.get(current) ?? [])
    ]
    realError(lines.slice(-20).join('\n'))
  })
  after('restore the console', function () {
    console.error = realError
    console.warn = realWarn
    process.off('unhandledRejection', record)
    Reflect.deleteProperty(Error.prototype, 'toJSON')
  })

  before('load every chain', async function () {
    this.timeout(120000)
    for (const [pluginId, makePlugin] of Object.entries(plugins)) {
      const { lines, log } = makeRecordingLog()
      current = pluginId
      const io = makeFakeIo()
      const load = async (): LoadedChain['loaded'] => {
        const plugin = makePlugin({
          infoPayload: {},
          initOptions,
          io: { ...io, fetch: offlineFetch, fetchCors: offlineFetch },
          log,
          nativeIo,
          pluginDisklet: io.disklet
        })
        return { plugin, tools: await plugin.makeCurrencyTools() }
      }
      const loaded = load()
      chains.set(pluginId, { io, lines, loaded, log })

      // One after the other, so every run loads the scripts in the same order.
      // The chain's own test reports a load that fails or hangs:
      await Promise.race([loaded.catch(() => undefined), snooze(LOAD_MS)])
    }
  })

  it('has every plugin', function () {
    assert.sameMembers(Object.keys(plugins), Object.keys(edgeCorePlugins))
  })

  for (const pluginId of Object.keys(plugins)) {
    it(`starts ${pluginId}`, async function () {
      const chain = chains.get(pluginId)
      if (chain == null) throw new Error('The chain did not load')
      const { io, lines, loaded, log } = chain
      current = pluginId
      const { plugin, tools } = await loaded

      const { walletType } = plugin.currencyInfo
      const privateInfo: EdgeWalletInfo = {
        id: 'fakeWalletId',
        type: walletType,
        keys: {
          // The core gives every wallet one of these:
          dataKey: base64.stringify(io.random(32)),
          ...(await tools.createPrivateKey(walletType))
        }
      }
      // The core gives an engine its public keys alone:
      const walletInfo: EdgeWalletInfo = {
        ...privateInfo,
        keys: await tools.derivePublicKey(privateInfo)
      }

      const engine = await plugin.makeCurrencyEngine(walletInfo, {
        callbacks: fakeEngineCallbacks,
        customTokens: {},
        enabledTokenIds: [],
        log,
        userSettings: {},
        // Every wallet starts out empty:
        walletLocalDisklet: makeMemoryDisklet(),
        walletLocalEncryptedDisklet: makeMemoryDisklet(),
        walletSettings: {}
      })
      if (SOCKET_CHAINS.includes(pluginId)) {
        // A chain that cannot stop retries its own address, which is not new:
        const { size } = OfflineWebSocket.opened
        const start = engine.startEngine()
        start.catch(record)
        await Promise.race([start, snooze(START_MS)])
        assert.isAbove(OfflineWebSocket.opened.size, size)
        const stopError = await engine.killEngine().then(
          () => undefined,
          (error: unknown) => error
        )
        assert.match(String(stopError), /reading 'disconnect'/)
      } else {
        await engine.startEngine()
        await snooze(FIRST_REQUESTS_MS)
        await engine.killEngine()
      }

      assert.deepEqual(findBrokenCode(pluginId, lines), [])
    })
  }

  it('logs no broken code later on', async function () {
    await snooze(LAST_REQUESTS_MS)
    const broken = [...chains].flatMap(([pluginId, { lines }]) => [
      ...findBrokenCode(pluginId, lines),
      ...findBrokenCode(pluginId, pageLines.get(pluginId) ?? [])
    ])
    assert.deepEqual(broken, [])

    // Once a known bug is fixed, this fails, and its entry can go:
    for (const [pluginId, known] of Object.entries(KNOWN_BROKEN_CODE)) {
      assert.match(chains.get(pluginId)?.lines.join('\n') ?? '', known)
    }
  })
})
