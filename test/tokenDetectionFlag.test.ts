import { assert } from 'chai'
import { describe, it } from 'mocha'

import { algorandtestnet } from '../src/algorand/algorandTestnetInfo'
import { ethereumPlugins } from '../src/ethereum/ethereumInfos'
import { hasEvmTokenDetection } from '../src/ethereum/info/ethereumCommonInfo'
import plugins from '../src/index'
import { fakePluginOptions } from './fake/fakePluginOptions'

/**
 * Plugins whose engines report balances of known tokens the user has not
 * enabled. Swap plugins read `hasTokenDetection` to decide whether a token
 * delivered to the wallet will appear without user action, so a plugin
 * missing from this list, or listed wrongly, changes which swap routes
 * are offered.
 */
const detectingPluginIds = new Set([
  // EVM chains with a balance-checker contract:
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
])

describe('hasTokenDetection', function () {
  const pluginIds = Object.keys(plugins) as Array<keyof typeof plugins>

  for (const pluginId of pluginIds) {
    const expected = detectingPluginIds.has(pluginId)
    it(`${pluginId} is ${expected ? '' : 'not '}flagged`, function () {
      const { currencyInfo } = plugins[pluginId](fakePluginOptions)
      assert.strictEqual(currencyInfo.hasTokenDetection === true, expected)
    })
  }

  // Catches a new EVM chain that leaves out `detectsTokens`:
  for (const [pluginId, plugin] of Object.entries(ethereumPlugins)) {
    it(`${pluginId} is flagged by its adapters`, function () {
      const { currencyInfo } = plugin(fakePluginOptions)
      // A chain with nothing for the GUI to read has no `defaultSettings`:
      const { networkAdapterConfigs = [] } =
        currencyInfo.defaultSettings?.otherSettings ?? {}
      assert.strictEqual(
        currencyInfo.hasTokenDetection,
        hasEvmTokenDetection({ networkAdapterConfigs })
      )
    })
  }

  it('algorandtestnet is flagged like algorand', function () {
    const { currencyInfo } = algorandtestnet(fakePluginOptions)
    assert.strictEqual(currencyInfo.hasTokenDetection, true)
  })

  it('follows the adapters the info server sends at startup', function () {
    const { currencyInfo } = plugins.base({
      ...fakePluginOptions,
      infoPayload: {
        networkAdapterConfigs: [
          { type: 'rpc', servers: ['https://rpc.example'] }
        ]
      }
    })
    assert.strictEqual(currencyInfo.hasTokenDetection, false)
  })

  it('keeps the built-in adapters when the startup payload is malformed', function () {
    const { currencyInfo } = plugins.base({
      ...fakePluginOptions,
      infoPayload: { networkAdapterConfigs: 'oops' }
    })
    assert.strictEqual(currencyInfo.hasTokenDetection, true)
  })

  it('lists only real plugins', function () {
    for (const pluginId of detectingPluginIds) {
      assert.include(pluginIds, pluginId)
    }
  })
})
