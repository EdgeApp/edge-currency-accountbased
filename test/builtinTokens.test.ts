import { expect } from 'chai'
import { describe, it } from 'mocha'

import { makeMetaTokens } from '../src/common/tokenHelpers'
import plugins from '../src/index'
import { fakePluginOptions } from './fake/fakePluginOptions'

const pluginIds = Object.keys(plugins) as Array<keyof typeof plugins>
const pluginsWithoutMetatokens: Record<string, boolean> = {
  algorand: true,
  ripple: true
}

describe('builtinTokens', function () {
  // Each case awaits `makeCurrencyTools`, which dynamically imports that
  // plugin's tools module. Compiling one of the larger ones on demand can
  // outrun mocha's 2s default, and which plugin pays that cost depends on
  // what a previous test already warmed.
  this.timeout(30000)

  for (const pluginId of pluginIds) {
    if (pluginsWithoutMetatokens[pluginId]) continue
    const plugin = plugins[pluginId](fakePluginOptions)

    it(`${pluginId} has the right tokenId's`, async function () {
      const builtinTokens =
        plugin.getBuiltinTokens == null ? {} : await plugin.getBuiltinTokens()
      const actual = Object.keys(builtinTokens)

      const metaTokens = makeMetaTokens(builtinTokens)
      expect(metaTokens.length).equals(actual.length)

      const tools = await plugin.makeCurrencyTools()
      const expected = await Promise.all(
        actual.map(async actualId =>
          tools.getTokenId == null
            ? ''
            : await tools.getTokenId(builtinTokens[actualId])
        )
      )

      expect(actual).deep.equals(expected)
    })
  }
})
