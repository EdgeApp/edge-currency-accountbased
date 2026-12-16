import { assert } from 'chai'
import { EdgeCorePluginOptions, makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import { algorandtestnet } from '../src/algorand/algorandTestnetInfo'
import plugins from '../src/index'
import { fakeLog } from './fake/fakeLog'

const fakeIo = makeFakeIo()
const fakePluginOptions: EdgeCorePluginOptions = {
  infoPayload: {},
  initOptions: {},
  io: fakeIo,
  log: fakeLog,
  nativeIo: {},
  pluginDisklet: fakeIo.disklet
}

/**
 * Plugins whose engines report balances of known tokens the user has not
 * enabled. Swap plugins read `hasTokenDetection` to decide whether a token
 * delivered to the wallet will appear without user action, so a plugin
 * missing from this list, or listed wrongly, changes which swap routes
 * are offered.
 */
const detectingPluginIds = [
  // EVM chains with Alchemy or a balance-checker contract:
  'arbitrum',
  'arc',
  'avalanche',
  'base',
  'binancesmartchain',
  'celo',
  'ethereum',
  'ethereumclassic',
  'ethereumpow',
  'fantom',
  'filecoinfevm',
  'holesky',
  'hyperevm',
  'monad',
  'opbnb',
  'optimism',
  'polygon',
  'pulsechain',
  'robinhood',
  'rsk',
  'sepolia',
  'sonic',
  'zksync',
  // Other chains:
  'algorand',
  'axelar',
  'coreum',
  'cosmoshub',
  'mayachain',
  'nym',
  'osmosis',
  'ripple',
  'solana',
  'sui',
  'suitestnet',
  'thorchainrune',
  'thorchainrunestagenet',
  'tron',
  'zano'
]

describe('hasTokenDetection', function () {
  const pluginIds = Object.keys(plugins) as Array<keyof typeof plugins>

  for (const pluginId of pluginIds) {
    const expected = detectingPluginIds.includes(pluginId)
    it(`${pluginId} is ${expected ? '' : 'not '}flagged`, function () {
      const { currencyInfo } = plugins[pluginId](fakePluginOptions)
      assert.strictEqual(currencyInfo.hasTokenDetection === true, expected)
    })
  }

  it('algorandtestnet is flagged like algorand', function () {
    const { currencyInfo } = algorandtestnet(fakePluginOptions)
    assert.strictEqual(currencyInfo.hasTokenDetection, true)
  })

  it('lists only real plugins', function () {
    for (const pluginId of detectingPluginIds) {
      assert.include(pluginIds, pluginId)
    }
  })
})
