import { assert, expect } from 'chai'
import { asNumber, asObject } from 'cleaners'
import type {
  EdgeCorePluginOptions,
  EdgeCurrencyInfo,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  EdgeLog,
  JsonObject
} from 'edge-core-js'
import { makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import type { InnerPlugin } from '../../src/common/innerPlugin'
import { makeOuterPlugin } from '../../src/common/innerPlugin'
import { expectRejection } from '../expectRejection'
import { fakeLog, makeRecordingLog } from '../fake/fakeLog'

type FakeInnerPlugin = InnerPlugin<{}, EdgeCurrencyTools, {}>

const fakeIo = makeFakeIo()
const fakePluginOptions: EdgeCorePluginOptions = {
  infoPayload: {},
  initOptions: {},
  io: fakeIo,
  log: fakeLog,
  nativeIo: {},
  pluginDisklet: fakeIo.disklet
}

const fakeCurrencyInfo: EdgeCurrencyInfo = {
  addressExplorer: '',
  assetDisplayName: 'Fake',
  chainDisplayName: 'Fake',
  currencyCode: 'FAKE',
  denominations: [{ name: 'FAKE', multiplier: '1' }],
  displayName: 'Fake',
  pluginId: 'fake',
  transactionExplorer: '',
  walletType: 'wallet:fake'
}

const fakeTools: EdgeCurrencyTools = {
  async createPrivateKey() {
    return {}
  },
  async derivePublicKey() {
    return {}
  },
  async encodeUri() {
    return ''
  },
  async parseUri() {
    return {}
  }
}

const fakeInnerPlugin: FakeInnerPlugin = {
  async makeCurrencyEngine() {
    throw new Error('Not implemented')
  },
  async makeCurrencyTools() {
    return fakeTools
  },
  async updateInfoPayload() {}
}

const fakeChunkUrl =
  'https://edge.bundle/edge-currency-accountbased/zcash.chunk.js'

/**
 * Mimics the error webpack throws when a chunk's script tag fails.
 */
function makeChunkLoadError(): Error {
  const error = new Error(
    `Loading chunk 6478 failed.\n(timeout: ${fakeChunkUrl})`
  )
  return Object.assign(error, {
    name: 'ChunkLoadError',
    request: fakeChunkUrl,
    type: 'timeout'
  })
}

interface FakeCrash {
  error: unknown
  metadata: JsonObject
}

describe('makeOuterPlugin', function () {
  function makeFakePlugin(
    getInnerPlugin: () => Promise<FakeInnerPlugin>,
    log: EdgeLog = fakeLog
  ): EdgeCurrencyPlugin {
    return makeOuterPlugin<{}, EdgeCurrencyTools, {}>({
      asInfoPayload: asObject({}),
      currencyInfo: fakeCurrencyInfo,
      networkInfo: {},
      getInnerPlugin
    })({ ...fakePluginOptions, log })
  }

  function makeCrashLog(crashes: FakeCrash[]): EdgeLog {
    return Object.assign(() => undefined, fakeLog, {
      crash(error: unknown, metadata: JsonObject) {
        crashes.push({ error, metadata })
      }
    })
  }

  it('loads the inner plugin once', async function () {
    let loads = 0
    const plugin = makeFakePlugin(async () => {
      ++loads
      return fakeInnerPlugin
    })

    expect(await plugin.makeCurrencyTools()).equals(fakeTools)
    expect(await plugin.makeCurrencyTools()).equals(fakeTools)
    expect(loads).equals(1)
  })

  it('loads the inner plugin again after a failure', async function () {
    let loads = 0
    const plugin = makeFakePlugin(async () => {
      if (++loads < 2) throw new Error('Broken module')
      return fakeInnerPlugin
    })

    await expectRejection(plugin.makeCurrencyTools(), 'Error: Broken module')
    expect(await plugin.makeCurrencyTools()).equals(fakeTools)
    expect(loads).equals(2)
  })

  it('reports a chunk load failure', async function () {
    const crashes: FakeCrash[] = []
    const chunkLoadError = makeChunkLoadError()
    const plugin = makeFakePlugin(async () => {
      throw chunkLoadError
    }, makeCrashLog(crashes))

    await expectRejection(
      plugin.makeCurrencyTools(),
      `ChunkLoadError: Loading chunk 6478 failed.\n(timeout: ${fakeChunkUrl})`
    )
    expect(crashes.length).equals(1)
    expect(crashes[0].error).equals(chunkLoadError)
    expect(crashes[0].metadata.type).equals('timeout')
    expect(crashes[0].metadata.request).equals(fakeChunkUrl)
    expect(crashes[0].metadata.startPerfMs).a('number')
  })

  it('does not report other load failures', async function () {
    const crashes: FakeCrash[] = []
    const plugin = makeFakePlugin(async () => {
      throw new Error('Broken module')
    }, makeCrashLog(crashes))

    await expectRejection(plugin.makeCurrencyTools(), 'Error: Broken module')
    expect(crashes.length).equals(0)
  })

  describe('info payload', function () {
    const asPayload = asObject({ version: asNumber })
    type Payload = ReturnType<typeof asPayload>

    /** Makes a plugin that records each payload it applies. */
    function makePayloadPlugin(
      infoPayload: JsonObject,
      hooks: { onLoad?: () => void; onUpdate?: () => void } = {}
    ): {
      applied: number[]
      plugin: EdgeCurrencyPlugin
      warnings: string[]
    } {
      const { onLoad = () => {}, onUpdate = () => {} } = hooks
      const applied: number[] = []
      const { log, warnings } = makeRecordingLog()
      const plugin = makeOuterPlugin<{}, EdgeCurrencyTools, Payload>({
        asInfoPayload: asPayload,
        currencyInfo: fakeCurrencyInfo,
        networkInfo: {},
        async getInnerPlugin() {
          onLoad()
          return {
            ...fakeInnerPlugin,
            async updateInfoPayload(env, payload) {
              onUpdate()
              applied.push(payload.version)
            }
          }
        }
      })({ ...fakePluginOptions, infoPayload, log })
      return { applied, plugin, warnings }
    }

    it('applies an update that came before the plugin loaded', async function () {
      const { applied, plugin } = makePayloadPlugin({ version: 1 })
      await plugin.updateInfoPayload?.({ version: 2 })
      assert.deepEqual(applied, [])
      await plugin.makeCurrencyTools()
      assert.deepEqual(applied, [2])
    })

    it('keeps a later update when the plugin is used again', async function () {
      const { applied, plugin } = makePayloadPlugin({ version: 1 })
      await plugin.makeCurrencyTools()
      await plugin.updateInfoPayload?.({ version: 2 })
      await plugin.makeCurrencyTools()
      assert.deepEqual(applied, [1, 2, 2])
    })

    it('ends with an update that comes while the plugin loads', async function () {
      const { applied, plugin } = makePayloadPlugin({ version: 1 })
      const loading = plugin.makeCurrencyTools()
      await plugin.updateInfoPayload?.({ version: 2 })
      await loading
      assert.equal(applied[applied.length - 1], 2)
    })

    it('keeps an update that comes while the plugin fails to load', async function () {
      let loads = 0
      const { applied, plugin } = makePayloadPlugin(
        { version: 1 },
        {
          onLoad() {
            if (++loads < 2) throw new Error('Broken module')
          }
        }
      )
      const loading = expectRejection(
        plugin.makeCurrencyTools(),
        'Error: Broken module'
      )
      await plugin.updateInfoPayload?.({ version: 2 })
      await loading
      assert.deepEqual(applied, [])
      await plugin.makeCurrencyTools()
      assert.deepEqual(applied, [2])
    })

    it('ignores a malformed update', async function () {
      const { applied, plugin, warnings } = makePayloadPlugin({ version: 1 })
      await plugin.updateInfoPayload?.({ version: 'x' })
      await plugin.makeCurrencyTools()
      await plugin.updateInfoPayload?.({ version: 'x' })
      await plugin.makeCurrencyTools()
      assert.deepEqual(applied, [1, 1])
      assert.lengthOf(warnings, 2)
    })

    it('ignores a malformed startup payload', async function () {
      const { applied, plugin, warnings } = makePayloadPlugin({ version: 'x' })
      await plugin.makeCurrencyTools()
      await plugin.updateInfoPayload?.({ version: 2 })
      assert.deepEqual(applied, [2])
      assert.lengthOf(warnings, 1)
    })

    it('logs an update that the plugin cannot apply', async function () {
      const { plugin, warnings } = makePayloadPlugin(
        { version: 1 },
        {
          onUpdate() {
            throw new Error('Broken update')
          }
        }
      )
      expect(await plugin.makeCurrencyTools()).equals(fakeTools)
      await plugin.updateInfoPayload?.({ version: 2 })
      assert.lengthOf(warnings, 2)
      assert.match(warnings[0], /Broken update/)
    })
  })
})
