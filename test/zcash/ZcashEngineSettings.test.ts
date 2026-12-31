import { expect } from 'chai'
import { Disklet } from 'disklet'
import {
  EdgeCurrencyEngineOptions,
  EdgeIo,
  EdgeTxDatabase,
  JsonObject,
  makeFakeIo,
  makeMemoryTxDatabase
} from 'edge-core-js'
import { describe, it } from 'mocha'
import type { InitializerConfig } from 'zcash-native'

import { IMPORT_KEY } from '../../src/common/importFromDisklet'
import { PluginEnvironment } from '../../src/common/innerPlugin'
import { DATA_STORE_FILE, TRANSACTION_STORE_FILE } from '../../src/common/types'
import { ZcashEngine } from '../../src/zcash/ZcashEngine'
import { currencyInfo, networkInfo } from '../../src/zcash/zcashInfo'
import type { ZcashSynchronizer } from '../../src/zcash/zcashIo'
import type { ZcashTools } from '../../src/zcash/ZcashTools'
import {
  SafeZcashWalletInfo,
  ZcashNetworkInfo,
  ZcashUserSettings
} from '../../src/zcash/zcashTypes'
import { expectRejection } from '../expectRejection'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { makeRecordingLog } from '../fake/fakeLog'
import { makeReadOnlyDisklet } from '../fake/fakeStorage'
import { makeDeferred } from '../fake/makeDeferred'

const MNEMONIC = 'fake mnemonic words'
const BIRTHDAY = 2000000

const PRIVATE_KEYS = {
  zcashMnemonic: MNEMONIC,
  zcashBirthdayHeight: BIRTHDAY
}

async function waitUntil(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100; ++i) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  throw new Error('waitUntil timed out')
}

interface FakeSynchronizer {
  synchronizer: ZcashSynchronizer
  stopCalls: number
  subscribeCalls: number
  shieldCalls: number
  rescanCalls: number
}

interface FakeSynchronizerOpts {
  subscribe?: () => Promise<void>
  shieldFunds?: () => Promise<string>
}

function makeFakeSynchronizer(
  opts: FakeSynchronizerOpts = {}
): FakeSynchronizer {
  const out: FakeSynchronizer = {
    stopCalls: 0,
    subscribeCalls: 0,
    shieldCalls: 0,
    rescanCalls: 0,
    synchronizer: {
      on: () => () => {},
      subscribe: async () => {
        ++out.subscribeCalls
        if (opts.subscribe != null) await opts.subscribe()
      },
      deriveUnifiedAddress: async () => ({
        saplingAddress: 'zs1fake',
        transparentAddress: 't1fake',
        unifiedAddress: 'u1fake'
      }),
      stop: async () => {
        ++out.stopCalls
        return ''
      },
      shieldFunds: async () => {
        ++out.shieldCalls
        if (opts.shieldFunds != null) return await opts.shieldFunds()
        return 'shield-txid'
      },
      rescan: async () => {
        ++out.rescanCalls
      }
    } as unknown as ZcashSynchronizer
  }
  return out
}

interface TestEngine {
  engine: ZcashEngine
  configs: InitializerConfig[]
  warnings: string[]
  errors: string[]
}

async function makeZcashDatabase(): Promise<EdgeTxDatabase> {
  return await makeMemoryTxDatabase({
    walletId: 'wallet-1',
    pluginId: 'zcash'
  })
}

/** The files an older version of the app left, with one transaction. */
async function writeOldFiles(
  disklet: Disklet,
  ourReceiveAddresses: string[] = []
): Promise<void> {
  await disklet.setText(
    DATA_STORE_FILE,
    JSON.stringify({ blockHeight: 2000100 })
  )
  await disklet.setText(
    TRANSACTION_STORE_FILE,
    JSON.stringify({
      '': [
        {
          blockHeight: 2000050,
          currencyCode: 'ZEC',
          date: 1690000000,
          isSend: false,
          memos: [],
          nativeAmount: '1000',
          networkFee: '1000',
          networkFees: [],
          ourReceiveAddresses,
          signedTx: '',
          tokenId: null,
          txid: 'aa',
          walletId: 'wallet-1'
        }
      ]
    })
  )
}

async function makeEngine(
  userSettings: JsonObject | undefined,
  makeSynchronizer: (config: InitializerConfig) => Promise<ZcashSynchronizer>,
  fakeIo: EdgeIo & { disklet: Disklet } = makeFakeIo(),
  txDatabase?: EdgeTxDatabase
): Promise<TestEngine> {
  const { log, warnings, errors } = makeRecordingLog()
  const configs: InitializerConfig[] = []

  const opts: EdgeCurrencyEngineOptions = {
    callbacks: fakeEngineCallbacks,
    customTokens: {},
    enabledTokenIds: [],
    log,
    userSettings,
    legacyDisklet: makeReadOnlyDisklet(fakeIo.disklet),
    txDatabase: txDatabase ?? (await makeZcashDatabase()),
    walletLocalEncryptedDisklet: fakeIo.disklet,
    walletSettings: {}
  }

  const env = {
    builtinTokens: {},
    currencyInfo,
    initOptions: {},
    io: fakeIo,
    log,
    networkInfo
  } as unknown as PluginEnvironment<ZcashNetworkInfo>

  const walletInfo: SafeZcashWalletInfo = {
    id: 'AAECAwQFBgc=',
    type: 'wallet:zcash',
    keys: { publicKey: 'zcash-viewing-key', birthdayHeight: BIRTHDAY }
  }

  const engine = new ZcashEngine(
    env,
    {} as unknown as ZcashTools,
    walletInfo,
    opts,
    async config => {
      configs.push(config)
      return await makeSynchronizer(config)
    }
  )
  await engine.loadEngine()
  engine.engineOn = true
  engine.startRequested = true
  return { engine, configs, warnings, errors }
}

/**
 * Replaces startEngine with one that only turns the engine on, so a restart
 * leaves the sync task to the test.
 */
function stubStartEngine(engine: ZcashEngine): void {
  engine.startEngine = async () => {
    engine.engineOn = true
    engine.startRequested = true
  }
}

interface BackoffTimer {
  delays: number[]
  /** Ends the backoff waits started so far, as their timers would. */
  fire: () => void
  restore: () => void
}

/**
 * Holds every setTimeout of a second or more (the backoff waits) until
 * `fire`, so a test ends a wait without waiting it out. Shorter timers,
 * such as waitUntil's, run as usual.
 */
function holdBackoffTimers(): BackoffTimer {
  const delays: number[] = []
  const held: Array<() => void> = []
  const realSetTimeout = global.setTimeout
  global.setTimeout = ((callback: () => void, delay: number = 0) => {
    if (delay < 1000) return realSetTimeout(callback, delay)
    delays.push(delay)
    held.push(callback)
    return realSetTimeout(() => {}, 0)
  }) as typeof global.setTimeout
  return {
    delays,
    fire: () => held.splice(0).forEach(callback => callback()),
    restore: () => {
      global.setTimeout = realSetTimeout
    }
  }
}

/**
 * Starts syncNetwork, waits for it to park on stopSyncing, then releases it
 * through killEngine, as core does when the wallet stops.
 */
async function syncUntilParked(engine: ZcashEngine): Promise<void> {
  const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
  await waitUntil(() => engine.stopSyncing != null)
  await engine.killEngine()
  expect(await sync).equals(1000)
}

const customOn = (...customServers: string[]): ZcashUserSettings => ({
  enableCustomServers: true,
  customServers
})
const customOff: ZcashUserSettings = {
  enableCustomServers: false,
  customServers: []
}

describe('ZcashEngine custom lightwalletd server', function () {
  describe('syncNetwork', function () {
    it('logs "Synchronizer server: https://na.zec.rocks:443" for custom na.zec.rocks', async function () {
      const fake = makeFakeSynchronizer()
      const { engine, configs, warnings } = await makeEngine(
        customOn('na.zec.rocks'),
        async () => fake.synchronizer
      )
      await syncUntilParked(engine)

      expect(configs).deep.equals([
        {
          mnemonicSeed: MNEMONIC,
          birthdayHeight: BIRTHDAY,
          alias: '0001020304050607',
          newWallet: true,
          networkName: 'mainnet',
          defaultHost: 'https://na.zec.rocks:443',
          defaultPort: 443
        }
      ])
      expect(warnings).includes('Synchronizer server: https://na.zec.rocks:443')
    })

    it('logs "Synchronizer server: https://zec.rocks:443" with default settings', async function () {
      const fake = makeFakeSynchronizer()
      const { engine, configs, warnings } = await makeEngine(
        {},
        async () => fake.synchronizer
      )
      await syncUntilParked(engine)

      expect(configs.length).equals(1)
      expect(configs[0].defaultHost).equals('zec.rocks')
      expect(configs[0].defaultPort).equals(443)
      expect(warnings).includes('Synchronizer server: https://zec.rocks:443')
    })

    it('logs "Synchronizer server: https://zec.rocks:443" without stored settings', async function () {
      const fake = makeFakeSynchronizer()
      const { engine, configs, warnings } = await makeEngine(
        undefined,
        async () => fake.synchronizer
      )
      await syncUntilParked(engine)

      expect(configs[0].defaultHost).equals('zec.rocks')
      expect(warnings).includes('Synchronizer server: https://zec.rocks:443')
    })

    it('logs "Synchronizer server: https://zec.rocks:443" for malformed settings', async function () {
      const fake = makeFakeSynchronizer()
      const { engine, configs, warnings } = await makeEngine(
        { customServers: 'x' },
        async () => fake.synchronizer
      )
      await syncUntilParked(engine)

      expect(engine.currentSettings).deep.equals(customOff)
      expect(configs[0].defaultHost).equals('zec.rocks')
      expect(warnings).includes('Synchronizer server: https://zec.rocks:443')
    })

    it('does not sync and backs off for an invalid first entry', async function () {
      const fake = makeFakeSynchronizer()
      const { engine, configs, warnings, errors } = await makeEngine(
        customOn('https://na.zec.rocks/path', 'na.zec.rocks'),
        async () => fake.synchronizer
      )

      // Each attempt logs once and parks for twice as long as the last:
      for (const seconds of [2, 4, 8]) {
        const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
        await waitUntil(() => engine.stopSyncing != null)
        expect(errors.at(-1)).equals(
          `The first custom lightwalletd server is not a valid URL; not syncing until it is fixed; retrying in ${seconds} s`
        )
        await engine.restartSyncNetwork()
        expect(await sync).equals(1000)
      }

      expect(configs).deep.equals([])
      expect(engine.synchronizer).equals(undefined)
      expect(errors.length).equals(3)
      expect(warnings).deep.equals([])
    })

    it('restarts onto a valid server after an invalid entry', async function () {
      const fake = makeFakeSynchronizer()
      const { engine, configs, warnings } = await makeEngine(
        customOn('bad/path'),
        async () => fake.synchronizer
      )
      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => engine.stopSyncing != null)

      // The settings change releases the backoff wait at once:
      stubStartEngine(engine)
      await engine.changeUserSettings(customOn('na.zec.rocks'))
      expect(await sync).equals(1000)
      expect(warnings).includes(
        'Lightwalletd server changed (invalid custom server entry -> https://na.zec.rocks:443); restarting'
      )

      await syncUntilParked(engine)
      expect(configs.map(config => config.defaultHost)).deep.equals([
        'https://na.zec.rocks:443'
      ])
      expect(warnings).includes('Synchronizer server: https://na.zec.rocks:443')
    })

    it('rejects synchronizer callers while the first entry is invalid', async function () {
      const fake = makeFakeSynchronizer()
      const { engine } = await makeEngine(
        customOn('na.zec.rocks'),
        async () => fake.synchronizer
      )
      stubStartEngine(engine)
      engine.synchronizerStatus = 'SYNCED'
      await engine.changeUserSettings(customOn('bad/path'))
      expect(engine.isSynced()).equals(false)

      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => engine.stopSyncing != null)
      await expectRejection(
        engine.getAddresses(),
        'Error: The first custom lightwalletd server is not a valid URL'
      )
      await engine.killEngine()
      expect(await sync).equals(1000)
    })

    it('rejects callers that waited before an invalid entry', async function () {
      const fake = makeFakeSynchronizer()
      const { engine } = await makeEngine(
        customOn('bad/path'),
        async () => fake.synchronizer
      )
      const addresses = engine.getAddresses()
      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => engine.stopSyncing != null)

      await expectRejection(
        addresses,
        'Error: The first custom lightwalletd server is not a valid URL'
      )
      await engine.killEngine()
      expect(await sync).equals(1000)
    })

    it('rejects callers waiting on a start that fails', async function () {
      const pending = makeDeferred<ZcashSynchronizer>()
      const { engine, configs } = await makeEngine(
        {},
        async () => await pending.promise
      )
      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => configs.length === 1)
      const addresses = engine.getAddresses()
      pending.reject(new Error('connection refused'))

      await expectRejection(addresses, 'Error: connection refused')
      await waitUntil(() => engine.stopSyncing != null)
      await engine.killEngine()
      expect(await sync).equals(1000)
    })

    it('hands callers the synchronizer once a start succeeds after a failure', async function () {
      const fake = makeFakeSynchronizer()
      let calls = 0
      const { engine } = await makeEngine({}, async () => {
        if (++calls === 1) throw new Error('connection refused')
        return fake.synchronizer
      })

      // Parked in the backoff wait, callers get the start's error:
      const timer = holdBackoffTimers()
      try {
        const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
        await waitUntil(() => engine.stopSyncing != null)
        await expectRejection(
          engine.getAddresses(),
          'Error: connection refused'
        )
        // The wait ends on its own, without a restart:
        timer.fire()
        expect(await sync).equals(0)
      } finally {
        timer.restore()
      }

      // The sync task calls back in, and this start succeeds:
      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => engine.stopSyncing != null)
      expect(calls).equals(2)
      expect(
        (await engine.getAddresses()).map(entry => entry.publicAddress)
      ).deep.equals(['u1fake', 't1fake'])
      await engine.killEngine()
      expect(await sync).equals(1000)
    })

    it('hands callers during a retry the synchronizer that retry starts', async function () {
      const fake = makeFakeSynchronizer()
      const retry = makeDeferred<ZcashSynchronizer>()
      let calls = 0
      const { engine } = await makeEngine({}, async () => {
        if (++calls === 1) throw new Error('connection refused')
        return await retry.promise
      })

      const timer = holdBackoffTimers()
      try {
        const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
        await waitUntil(() => engine.stopSyncing != null)
        timer.fire()
        expect(await sync).equals(0)
      } finally {
        timer.restore()
      }

      // A caller arriving while the retry starts waits for it:
      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => calls === 2)
      const addresses = engine.getAddresses()
      retry.resolve(fake.synchronizer)
      expect((await addresses).map(entry => entry.publicAddress)).deep.equals([
        'u1fake',
        't1fake'
      ])
      await waitUntil(() => engine.stopSyncing != null)
      await engine.killEngine()
      expect(await sync).equals(1000)
    })

    it('raises no unhandled rejection when nobody awaits the synchronizer', async function () {
      const unhandled: unknown[] = []
      const onUnhandled = (reason: unknown): void => {
        unhandled.push(reason)
      }
      process.on('unhandledRejection', onUnhandled)
      try {
        const { engine, warnings } = await makeEngine(
          customOn('bad/path'),
          async () => {
            throw new Error('connection refused')
          }
        )
        engine.otherData.cachedAddresses = [
          { addressType: 'unifiedAddress', publicAddress: 'u1cached' }
        ]
        stubStartEngine(engine)

        // An invalid entry, with a background address refresh failing:
        let sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
        await waitUntil(() => engine.stopSyncing != null)
        expect(
          (await engine.getAddresses()).map(entry => entry.publicAddress)
        ).deep.equals(['u1cached'])
        await waitUntil(() =>
          warnings.includes(
            'getAddresses: refreshing cached addresses failed: Error The first custom lightwalletd server is not a valid URL'
          )
        )

        // A restart onto a server that fails to start, twice:
        await engine.changeUserSettings(customOff)
        expect(await sync).equals(1000)
        for (let i = 0; i < 2; ++i) {
          sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
          await waitUntil(() => engine.stopSyncing != null)
          await engine.killEngine()
          engine.engineOn = true
          engine.startRequested = true
          expect(await sync).equals(1000)
        }

        // Unhandled rejections surface after the microtask queue drains:
        await new Promise(resolve => setTimeout(resolve, 10))
        expect(unhandled).deep.equals([])
      } finally {
        process.off('unhandledRejection', onUnhandled)
      }
    })

    it('discards a synchronizer that finishes starting after a restart', async function () {
      const late = makeFakeSynchronizer()
      const current = makeFakeSynchronizer()
      const pending = makeDeferred<ZcashSynchronizer>()
      let calls = 0
      const { engine, configs, warnings } = await makeEngine(
        customOn('na.zec.rocks'),
        async () =>
          ++calls === 1 ? await pending.promise : current.synchronizer
      )
      const waiting = engine.synchronizerPromise

      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => configs.length === 1)
      await engine.killEngine()
      engine.currentSettings = customOff
      engine.engineOn = true
      engine.startRequested = true
      pending.resolve(late.synchronizer)

      expect(await sync).equals(1000)
      expect(late.stopCalls).equals(1)
      expect(late.subscribeCalls).equals(0)
      expect(engine.synchronizer).equals(undefined)
      expect(engine.stopSyncing).equals(undefined)
      expect(warnings).includes(
        'Discarding synchronizer for https://na.zec.rocks:443; the engine restarted while it started'
      )

      // The sync task calls back in and builds one on the current server:
      await syncUntilParked(engine)
      expect(configs.map(config => config.defaultHost)).deep.equals([
        'https://na.zec.rocks:443',
        'zec.rocks'
      ])
      expect(current.subscribeCalls).equals(1)
      // A caller waiting across the discard gets the current synchronizer:
      expect(await waiting).equals(current.synchronizer)
    })

    it('returns to the sync task when a discarded synchronizer fails to stop', async function () {
      const late = makeFakeSynchronizer()
      late.synchronizer.stop = async () => {
        throw new Error('stop failed')
      }
      const pending = makeDeferred<ZcashSynchronizer>()
      const { engine, configs, errors } = await makeEngine(
        customOn('na.zec.rocks'),
        async () => await pending.promise
      )

      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => configs.length === 1)
      await engine.killEngine()
      engine.engineOn = true
      engine.startRequested = true
      pending.resolve(late.synchronizer)

      expect(await sync).equals(1000)
      expect(engine.synchronizer).equals(undefined)
      expect(errors).includes('Synchronizer stop failed: Error: stop failed')
    })

    it('waits for a start a restart overtook before starting again', async function () {
      // zcash-native keys clients by wallet alias, and stop(alias) removes
      // whichever client holds it:
      const clients = new Map<string, ZcashSynchronizer>()
      const nativeStop = (alias: string, fake: FakeSynchronizer): void => {
        const stop = fake.synchronizer.stop
        fake.synchronizer.stop = async () => {
          clients.delete(alias)
          return await stop()
        }
      }
      const late = makeFakeSynchronizer()
      const current = makeFakeSynchronizer()
      const pending = makeDeferred<ZcashSynchronizer>()
      const { engine, configs, warnings } = await makeEngine(
        customOn('na.zec.rocks'),
        async config => {
          const fake = configs.length === 1 ? late : current
          nativeStop(config.alias, fake)
          const synchronizer =
            configs.length === 1 ? await pending.promise : current.synchronizer
          clients.set(config.alias, synchronizer)
          return synchronizer
        }
      )

      // Core pauses the wallet while the first start is still connecting,
      // then resumes it, and the new sync task calls in at once:
      const first = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => configs.length === 1)
      await engine.killEngine()
      engine.engineOn = true
      engine.startRequested = true
      const second = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await new Promise(resolve => setTimeout(resolve, 1))
      pending.resolve(late.synchronizer)

      expect(await first).equals(1000)
      expect(late.stopCalls).equals(1)
      // The second call started nothing while the first was in flight:
      expect(configs.length).equals(1)
      expect(await second).equals(0)
      expect(warnings).includes(
        'Waiting for the synchronizer start already running'
      )

      // The sync task calls back in and starts a client the discard left alone:
      const third = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => engine.stopSyncing != null)
      expect(engine.synchronizer).equals(current.synchronizer)
      expect(clients.get(configs[1].alias)).equals(current.synchronizer)
      await engine.killEngine()
      expect(await third).equals(1000)
    })

    it('logs the server and backs off when the synchronizer fails to start', async function () {
      const { engine, warnings } = await makeEngine({}, async () => {
        throw new Error('connection refused')
      })

      // Each failure parks the sync task for twice as long as the last:
      for (const seconds of [2, 4, 8]) {
        const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
        await waitUntil(() => engine.stopSyncing != null)
        expect(engine.synchronizer).equals(undefined)
        expect(warnings.at(-1)).equals(
          `Synchronizer start failed on https://zec.rocks:443: Error: connection refused; retrying in ${seconds} s`
        )
        await engine.restartSyncNetwork()
        expect(await sync).equals(1000)
      }

      // A restart (a settings change, for one) starts the backoff over:
      await engine.killEngine()
      engine.engineOn = true
      engine.startRequested = true
      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => engine.stopSyncing != null)
      expect(warnings.at(-1)).equals(
        'Synchronizer start failed on https://zec.rocks:443: Error: connection refused; retrying in 2 s'
      )
      await engine.killEngine()
      expect(await sync).equals(1000)
    })

    it('returns to the sync task when the backoff wait ends', async function () {
      const { engine } = await makeEngine({}, async () => {
        throw new Error('connection refused')
      })
      const timer = holdBackoffTimers()
      try {
        const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
        await waitUntil(() => engine.stopSyncing != null)
        timer.fire()
        expect(await sync).equals(0)
      } finally {
        timer.restore()
      }
      expect(timer.delays).deep.equals([2000])
      expect(engine.stopSyncing).equals(undefined)
    })

    it('does not back off for a start that fails after a restart', async function () {
      const pending = makeDeferred<ZcashSynchronizer>()
      const { engine, configs, warnings } = await makeEngine(
        {},
        async () => await pending.promise
      )

      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => configs.length === 1)
      await engine.killEngine()
      engine.engineOn = true
      engine.startRequested = true
      pending.reject(new Error('connection refused'))

      expect(await sync).equals(1000)
      expect(engine.stopSyncing).equals(undefined)
      expect(warnings.at(-1)).equals(
        'Synchronizer start failed on https://zec.rocks:443: Error: connection refused'
      )
    })

    it('returns to the sync task when a restart lands during autoshielding', async function () {
      const shield = makeDeferred<string>()
      const fake = makeFakeSynchronizer({
        shieldFunds: async () => await shield.promise
      })
      const { engine } = await makeEngine({}, async () => fake.synchronizer)
      engine.autoshielding.createAutoshieldTx = true

      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => fake.shieldCalls === 1)
      await engine.killEngine()
      engine.engineOn = true
      engine.startRequested = true
      shield.resolve('shield-txid')

      expect(await sync).equals(1000)
      expect(engine.stopSyncing).equals(undefined)
      expect(engine.autoshielding.txid).equals('shield-txid')
    })

    it('parks after autoshielding when no restart lands', async function () {
      const fake = makeFakeSynchronizer()
      const { engine } = await makeEngine({}, async () => fake.synchronizer)
      engine.autoshielding.createAutoshieldTx = true

      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => engine.stopSyncing != null)
      expect(fake.shieldCalls).equals(1)

      await engine.killEngine()
      expect(await sync).equals(1000)
    })

    it('returns to the sync task when a restart lands during subscribe', async function () {
      const subscribed = makeDeferred<undefined>()
      let firstSubscribe = true
      const fake = makeFakeSynchronizer({
        subscribe: async () => {
          if (!firstSubscribe) return
          firstSubscribe = false
          await subscribed.promise
        }
      })
      const { engine, configs, warnings } = await makeEngine(
        {},
        async () => fake.synchronizer
      )

      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => fake.subscribeCalls === 1)
      await engine.killEngine()
      engine.engineOn = true
      engine.startRequested = true
      subscribed.resolve(undefined)

      expect(await sync).equals(1000)
      expect(engine.stopSyncing).equals(undefined)
      expect(fake.stopCalls).equals(1)
      expect(warnings).includes(
        'Synchronizer restarted during subscribe; returning to the sync task'
      )

      await syncUntilParked(engine)
      expect(configs.length).equals(2)
    })
  })

  describe('changeUserSettings', function () {
    interface RestartRecorder {
      events: string[]
      restarts: number
    }

    async function makeStubbedEngine(
      userSettings: JsonObject
    ): Promise<TestEngine & RestartRecorder> {
      const test = await makeEngine(userSettings, async () => {
        throw new Error('not used')
      })
      const out = { ...test, events: [] as string[], restarts: 0 }
      const { engine } = test
      // The real killEngine (no synchronizer to stop) bumps the generation
      // changeUserSettings checks:
      const killEngine = engine.killEngine.bind(engine)
      engine.killEngine = async () => {
        out.events.push('kill start')
        await killEngine()
        await new Promise(resolve => setTimeout(resolve, 1))
        out.events.push('kill end')
      }
      engine.startEngine = async () => {
        out.events.push('start start')
        await new Promise(resolve => setTimeout(resolve, 1))
        engine.engineOn = true
        engine.startRequested = true
        ++out.restarts
        out.events.push(
          `start end ${engine.currentSettings.customServers.join()}`
        )
      }
      return out
    }

    it('does not restart for the same settings', async function () {
      const test = await makeStubbedEngine(customOn('na.zec.rocks'))
      await test.engine.changeUserSettings(customOn('na.zec.rocks'))
      expect(test.restarts).equals(0)
    })

    it('stores but does not restart when enabled with an empty list', async function () {
      const test = await makeStubbedEngine(customOff)
      await test.engine.changeUserSettings(customOn())
      expect(test.engine.currentSettings).deep.equals(customOn())
      expect(test.restarts).equals(0)
    })

    it('restarts once when enabled with a server', async function () {
      const test = await makeStubbedEngine(customOff)
      await test.engine.changeUserSettings(customOn('na.zec.rocks'))
      expect(test.engine.currentSettings).deep.equals(customOn('na.zec.rocks'))
      expect(test.events).deep.equals([
        'kill start',
        'kill end',
        'start start',
        'start end na.zec.rocks'
      ])
      expect(test.warnings).includes(
        'Lightwalletd server changed (https://zec.rocks:443 -> https://na.zec.rocks:443); restarting'
      )
    })

    it('runs two quick changes in call order without overlap', async function () {
      const test = await makeStubbedEngine(customOff)
      const first = test.engine.changeUserSettings(customOn('a.example'))
      const second = test.engine.changeUserSettings(customOn('b.example'))
      await Promise.all([first, second])
      expect(test.events).deep.equals([
        'kill start',
        'kill end',
        'start start',
        'start end a.example',
        'kill start',
        'kill end',
        'start start',
        'start end b.example'
      ])
    })

    it('restarts for each of on, off, on in quick succession', async function () {
      const test = await makeStubbedEngine(customOff)
      await Promise.all([
        test.engine.changeUserSettings(customOn('na.zec.rocks')),
        test.engine.changeUserSettings(customOff),
        test.engine.changeUserSettings(customOn('na.zec.rocks'))
      ])
      expect(test.restarts).equals(3)
      expect(test.engine.currentSettings).deep.equals(customOn('na.zec.rocks'))
      const changes = test.warnings.filter(line =>
        line.startsWith('Lightwalletd server changed')
      )
      expect(changes).deep.equals([
        'Lightwalletd server changed (https://zec.rocks:443 -> https://na.zec.rocks:443); restarting',
        'Lightwalletd server changed (https://na.zec.rocks:443 -> https://zec.rocks:443); restarting',
        'Lightwalletd server changed (https://zec.rocks:443 -> https://na.zec.rocks:443); restarting'
      ])
    })

    it('restarts between a valid server and an invalid entry', async function () {
      const test = await makeStubbedEngine(customOn('na.zec.rocks'))
      await test.engine.changeUserSettings(customOn('bad/one'))
      await test.engine.changeUserSettings(customOn('bad/two'))
      await test.engine.changeUserSettings(customOn('bad/two'))
      await test.engine.changeUserSettings(customOff)
      expect(test.restarts).equals(3)
      const changes = test.warnings.filter(line =>
        line.startsWith('Lightwalletd server changed')
      )
      expect(changes).deep.equals([
        'Lightwalletd server changed (https://na.zec.rocks:443 -> invalid custom server entry); restarting',
        'Lightwalletd server changed (invalid custom server entry -> invalid custom server entry); restarting',
        'Lightwalletd server changed (invalid custom server entry -> https://zec.rocks:443); restarting'
      ])
    })

    it('does not restart when the engine stops during the change', async function () {
      const test = await makeStubbedEngine(customOff)
      const change = test.engine.changeUserSettings(customOn('na.zec.rocks'))
      await waitUntil(() => test.events.includes('kill start'))
      // Core pauses the wallet while the restart is still stopping it:
      await test.engine.killEngine()
      await change

      expect(test.events).not.includes('start start')
      expect(test.restarts).equals(0)
      expect(test.warnings).includes(
        'Engine stopped during the server change; not restarting'
      )
    })

    it('restarts onto the new server after a resync it lands during', async function () {
      const fake = makeFakeSynchronizer()
      const { engine, warnings } = await makeEngine(
        customOff,
        async () => fake.synchronizer
      )
      engine.synchronizer = fake.synchronizer
      let starts = 0
      engine.startEngine = async () => {
        engine.engineOn = true
        engine.startRequested = true
        ++starts
      }
      const clearing = makeDeferred<undefined>()
      engine.clearBlockchainCache = async () => await clearing.promise

      // The resync has stopped the engine but kept its synchronizer:
      const resync = engine.resyncBlockchain()
      await waitUntil(() => !engine.engineOn)
      const change = engine.changeUserSettings(customOn('na.zec.rocks'))
      clearing.resolve(undefined)
      await Promise.all([resync, change])

      expect(fake.rescanCalls).equals(1)
      expect(fake.stopCalls).equals(1)
      expect(engine.synchronizer).equals(undefined)
      expect(starts).equals(2)
      expect(warnings).includes(
        'Lightwalletd server changed (https://zec.rocks:443 -> https://na.zec.rocks:443); restarting'
      )
    })

    it('clears the cache but stays off when the engine stops while a resync waits', async function () {
      const stopping = makeDeferred<string>()
      const fake = makeFakeSynchronizer()
      const stop = fake.synchronizer.stop
      fake.synchronizer.stop = async () => {
        await stop()
        return await stopping.promise
      }
      const { engine, warnings } = await makeEngine(
        customOff,
        async () => fake.synchronizer
      )
      engine.synchronizer = fake.synchronizer
      let starts = 0
      engine.startEngine = async () => {
        engine.engineOn = true
        engine.startRequested = true
        ++starts
      }
      let clears = 0
      engine.clearBlockchainCache = async () => {
        ++clears
      }

      // A server change is stopping the synchronizer, with a resync queued
      // behind it, when core pauses the wallet:
      const change = engine.changeUserSettings(customOn('na.zec.rocks'))
      await waitUntil(() => fake.stopCalls === 1)
      const resync = engine.resyncBlockchain()
      const pause = engine.killEngine()
      stopping.resolve('')
      await Promise.all([change, resync, pause])

      // Core already dropped its transactions, so the next start must still
      // rebuild the wallet from the seed:
      expect(clears).equals(1)
      expect(starts).equals(0)
      expect(fake.rescanCalls).equals(0)
      expect(engine.engineOn).equals(false)
      expect(engine.rescanSettling).equals(false)
      expect(warnings).includes(
        'Engine stopped before the resync ran; clearing the cache without starting it'
      )
    })

    it('ignores input the cleaner rejects', async function () {
      const test = await makeStubbedEngine(customOn('na.zec.rocks'))
      await test.engine.changeUserSettings('x' as unknown as JsonObject)
      expect(test.engine.currentSettings).deep.equals(customOn('na.zec.rocks'))
      expect(test.restarts).equals(0)
    })

    it('stores but does not restart a stopped engine', async function () {
      const test = await makeStubbedEngine(customOff)
      test.engine.engineOn = false
      await test.engine.changeUserSettings(customOn('na.zec.rocks'))
      expect(test.engine.currentSettings).deep.equals(customOn('na.zec.rocks'))
      expect(test.events).deep.equals([])
    })

    it('restarts onto the new server when the old synchronizer fails to stop', async function () {
      const test = await makeStubbedEngine(customOff)
      const fake = makeFakeSynchronizer()
      fake.synchronizer.stop = async () => {
        throw new Error('stop failed')
      }
      test.engine.synchronizer = fake.synchronizer
      await test.engine.changeUserSettings(customOn('na.zec.rocks'))
      expect(test.restarts).equals(1)
      expect(test.engine.synchronizer).equals(undefined)
      expect(test.errors).includes(
        'Synchronizer stop failed: Error: stop failed'
      )
    })

    it('rejects a failed restart and still runs later changes', async function () {
      const test = await makeStubbedEngine(customOff)
      const { engine } = test
      const startEngine = engine.startEngine
      engine.startEngine = async () => {
        engine.engineOn = true
        engine.startRequested = true
        throw new Error('start failed')
      }
      await expectRejection(
        engine.changeUserSettings(customOn('na.zec.rocks')),
        'Error: start failed'
      )

      engine.startEngine = startEngine
      await engine.changeUserSettings(customOff)
      expect(test.restarts).equals(1)
      expect(engine.currentSettings).deep.equals(customOff)
    })
  })

  it('moves the old files into rows', async function () {
    const fakeIo = makeFakeIo()
    const { disklet } = fakeIo
    const address = 'old-address'
    await writeOldFiles(disklet, [address])
    const { engine } = await makeEngine(
      customOff,
      async () => makeFakeSynchronizer().synchronizer,
      fakeIo
    )
    expect(await disklet.list('txEngineFolder')).deep.equals({})
    expect(engine.walletLocalData.blockHeight).equals(2000100)
    const [tx] = await engine.getTransactions({ tokenId: null })
    expect(tx.txid).equals('aa')
    expect(tx.ourReceiveAddresses).deep.equals([])

    const { txDatabase } = engine
    if (txDatabase == null) throw new Error('Missing database')
    const rows = [
      await txDatabase.getTxs(),
      await txDatabase.findRows('txDetail', {})
    ]
    expect(JSON.stringify(rows)).includes('"aa"').and.not.includes(address)
  })

  it('deletes the old files only once their rows are stored', async function () {
    const fakeIo = makeFakeIo()
    const { disklet } = fakeIo
    await writeOldFiles(disklet)
    const oldFiles = await disklet.list('txEngineFolder')
    expect(Object.keys(oldFiles)).has.members([
      DATA_STORE_FILE,
      TRANSACTION_STORE_FILE
    ])

    // Looks at the disk right before and after each write, and at the delete:
    const txDatabase = await makeZcashDatabase()
    const { batchWrite } = txDatabase
    let writes = 0
    txDatabase.batchWrite = async ops => {
      expect(await disklet.list('txEngineFolder')).deep.equals(oldFiles)
      await batchWrite(ops)
      expect(await disklet.list('txEngineFolder')).deep.equals(oldFiles)
      ++writes
    }
    // An error thrown from the delete would only be logged, so note what it
    // finds instead:
    const deletes: Array<{ path: string; isStored: boolean }> = []
    const checkStored = async (): Promise<boolean> => {
      const [meta] = await txDatabase.getRows([
        { table: 'meta', keys: [IMPORT_KEY] }
      ])
      const txs = await txDatabase.getTxs()
      return meta.rows[0] != null && txs.length === 1 && txs[0].txid === 'aa'
    }
    const watched: Disklet = {
      ...disklet,
      async delete(path) {
        const isStored = await checkStored().catch(() => false)
        deletes.push({ path, isStored })
        await disklet.delete(path)
      }
    }
    await makeEngine(
      customOff,
      async () => makeFakeSynchronizer().synchronizer,
      { ...fakeIo, disklet: watched },
      txDatabase
    )
    expect(writes).greaterThan(0)
    expect(deletes).has.deep.members([
      { path: DATA_STORE_FILE, isStored: true },
      { path: TRANSACTION_STORE_FILE, isStored: true }
    ])
    expect(await disklet.list('txEngineFolder')).deep.equals({})
  })

  it('keeps the old files when their import fails', async function () {
    const fakeIo = makeFakeIo()
    const { disklet } = fakeIo
    await writeOldFiles(disklet)
    const oldFiles = await disklet.list('txEngineFolder')
    const oldText = await disklet.getText(DATA_STORE_FILE)

    const txDatabase = await makeZcashDatabase()
    const { batchWrite } = txDatabase
    txDatabase.batchWrite = async () => {
      throw new Error('disk I/O error')
    }
    const start = async (): Promise<TestEngine> =>
      await makeEngine(
        customOff,
        async () => makeFakeSynchronizer().synchronizer,
        fakeIo,
        txDatabase
      )
    await expectRejection(start(), 'Error: disk I/O error')
    expect(await disklet.list('txEngineFolder')).deep.equals(oldFiles)
    expect(await disklet.getText(DATA_STORE_FILE)).equals(oldText)

    // The next start imports them:
    txDatabase.batchWrite = batchWrite
    const { engine } = await start()
    const [tx] = await engine.getTransactions({ tokenId: null })
    expect(tx.txid).equals('aa')
    expect(await disklet.list('txEngineFolder')).deep.equals({})
  })

  it('leaves the viewing key out of a log export', async function () {
    const { engine } = await makeEngine(
      customOff,
      async () => makeFakeSynchronizer().synchronizer
    )
    const dump = await engine.dumpData()
    expect(JSON.stringify(dump)).not.includes('zcash-viewing-key')
    expect(engine.walletLocalData.publicKey).equals('zcash-viewing-key')
  })

  describe('resyncBlockchain', function () {
    it('stays off when the core stops the engine during the clear', async function () {
      const fake = makeFakeSynchronizer()
      const { engine } = await makeEngine(
        customOff,
        async () => fake.synchronizer
      )
      engine.synchronizer = fake.synchronizer
      let starts = 0
      engine.startEngine = async () => {
        ++starts
      }
      engine.clearBlockchainCache = async () => {
        await engine.killEngine()
      }
      await engine.resyncBlockchain()
      expect(starts).equals(0)
      expect(engine.engineOn).equals(false)
    })

    it('reads the history again when the clear fails', async function () {
      const fake = makeFakeSynchronizer()
      const { engine } = await makeEngine(
        customOff,
        async () => fake.synchronizer
      )
      engine.synchronizer = fake.synchronizer
      engine.synchronizerStatus = 'SYNCED'
      stubStartEngine(engine)
      engine.clearBlockchainCache = async () => {
        throw new Error('disk full')
      }
      await expectRejection(engine.resyncBlockchain(), 'Error: disk full')
      expect(fake.rescanCalls).equals(1)
      expect(engine.synchronizerStatus).equals('SYNCING')
      expect(engine.otherData.isSdkInitializedOnDisk).equals(true)
      expect(engine.rescanSettling).equals(false)
      expect(engine.engineOn).equals(true)
    })

    it('clears the cache of a stopped engine without starting it', async function () {
      const { engine, configs, warnings } = await makeEngine(
        customOff,
        async () => makeFakeSynchronizer().synchronizer
      )
      // A wallet synced before, then paused by core:
      engine.otherData.isSdkInitializedOnDisk = true
      engine.engineOn = false
      let starts = 0
      engine.startEngine = async () => {
        engine.engineOn = true
        engine.startRequested = true
        ++starts
      }

      await engine.resyncBlockchain()
      expect(starts).equals(0)
      expect(engine.engineOn).equals(false)
      expect(engine.otherData.isSdkInitializedOnDisk).equals(false)
      expect(warnings).not.includes(
        'Engine stopped before the resync ran; clearing the cache without starting it'
      )

      // The next start rebuilds the wallet from the seed:
      engine.engineOn = true
      engine.startRequested = true
      await syncUntilParked(engine)
      expect(configs.map(config => config.newWallet)).deep.equals([true])
    })

    it('discards a synchronizer start in flight when a resync lands', async function () {
      const late = makeFakeSynchronizer()
      const current = makeFakeSynchronizer()
      const pending = makeDeferred<ZcashSynchronizer>()
      const { engine, configs, warnings } = await makeEngine(
        customOff,
        async () =>
          configs.length === 1 ? await pending.promise : current.synchronizer
      )
      // A wallet synced before, still connecting to a slow server:
      engine.otherData.isSdkInitializedOnDisk = true
      stubStartEngine(engine)
      const waiting = engine.synchronizerPromise
      const sync = engine.syncNetwork({ privateKeys: PRIVATE_KEYS })
      await waitUntil(() => configs.length === 1)

      await engine.resyncBlockchain()
      pending.resolve(late.synchronizer)

      // The start opened the wallet file the resync discards, so it is
      // stopped rather than installed:
      expect(await sync).equals(1000)
      expect(late.stopCalls).equals(1)
      expect(late.subscribeCalls).equals(0)
      expect(late.rescanCalls).equals(0)
      expect(engine.synchronizer).equals(undefined)
      expect(engine.otherData.isSdkInitializedOnDisk).equals(false)
      expect(warnings).includes(
        'Discarding synchronizer for https://zec.rocks:443; the engine restarted while it started'
      )

      // The next start rebuilds the wallet from the seed, and a caller
      // waiting across the resync gets its synchronizer:
      await syncUntilParked(engine)
      expect(configs.map(config => config.newWallet)).deep.equals([false, true])
      expect(await waiting).equals(current.synchronizer)
    })

    it('rebuilds the wallet on the next server after a resync with none', async function () {
      const fake = makeFakeSynchronizer()
      const { engine, configs } = await makeEngine(
        customOn('bad/path'),
        async () => fake.synchronizer
      )
      // A wallet synced before its first custom entry became invalid:
      engine.otherData.isSdkInitializedOnDisk = true
      stubStartEngine(engine)

      await engine.resyncBlockchain()
      expect(fake.rescanCalls).equals(0)
      expect(engine.otherData.isSdkInitializedOnDisk).equals(false)

      await engine.changeUserSettings(customOn('na.zec.rocks'))
      await syncUntilParked(engine)
      expect(configs.map(config => config.newWallet)).deep.equals([true])
      expect(engine.otherData.isSdkInitializedOnDisk).equals(true)
    })
  })
})
