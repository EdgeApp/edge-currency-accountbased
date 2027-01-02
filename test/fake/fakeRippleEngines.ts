import { assert } from 'chai'
import { makeFakeIo } from 'edge-core-js'
import { afterEach } from 'mocha'

import type { XrpEngine } from '../../src/ripple/RippleEngine'
import { ripple } from '../../src/ripple/rippleInfo'
import type { RippleTools } from '../../src/ripple/RippleTools'
import { fakeEngineCallbacks } from './fakeEngineCallbacks'
import { makeRecordingLog } from './fakeLog'
import type { FakeRippled } from './fakeRippled'

interface RippleTestWallet {
  engine: XrpEngine
  errors: string[]
  heights: number[]
  unactivated: string[][]
}

interface RippleTestPlugin {
  plugin: ReturnType<typeof ripple>
  tools: RippleTools
  warnings: string[]
  makeWallet: (id: string) => Promise<RippleTestWallet>
}

/** Makes a real XRP plugin that uses these servers. */
export async function makeRipplePlugin(servers: FakeRippled[]): Promise<{
  plugin: ReturnType<typeof ripple>
  tools: RippleTools
  warnings: string[]
}> {
  const io = makeFakeIo()
  const { log, warnings } = makeRecordingLog()
  const rippledServers = servers.map(server => server.url)
  const plugin = ripple({
    infoPayload: { rippledServers },
    initOptions: {},
    io,
    log,
    nativeIo: {},
    pluginDisklet: io.disklet
  })
  const tools = (await plugin.makeCurrencyTools()) as RippleTools
  // Tests may never reach the built-in servers:
  assert.deepEqual(tools.networkInfo.rippledServers, rippledServers)
  return { plugin, tools, warnings }
}

/**
 * Makes real XRP plugins and wallets that use one fake server,
 * and stops the wallets after each test of one `describe` block.
 */
export function useRippleEngines(): (
  server: FakeRippled
) => Promise<RippleTestPlugin> {
  const engines: XrpEngine[] = []
  afterEach(async function () {
    for (const engine of engines.splice(0)) await engine.killEngine()
  })

  return async server => {
    const { plugin, tools, warnings } = await makeRipplePlugin([server])
    return {
      plugin,
      tools,
      warnings,
      async makeWallet(id) {
        const keys: any = await tools.createPrivateKey('wallet:ripple')
        const walletInfo = { id, type: 'wallet:ripple', keys }
        Object.assign(keys, await tools.derivePublicKey(walletInfo))

        const { log, errors } = makeRecordingLog()
        const heights: number[] = []
        const unactivated: string[][] = []
        const { disklet } = makeFakeIo()
        const engine: any = await plugin.makeCurrencyEngine(walletInfo, {
          callbacks: {
            ...fakeEngineCallbacks,
            onBlockHeightChanged(height) {
              heights.push(height)
            },
            onUnactivatedTokenIdsChanged(tokenIds) {
              unactivated.push(tokenIds)
            }
          },
          customTokens: {},
          enabledTokenIds: [],
          log,
          userSettings: {},
          walletLocalDisklet: disklet,
          walletLocalEncryptedDisklet: disklet,
          walletSettings: {}
        })
        engines.push(engine)
        return { engine, errors, heights, unactivated }
      }
    }
  }
}
