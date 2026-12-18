import { expect } from 'chai'
import { EdgeCorePluginOptions, makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import { makeMetaTokens } from '../src/common/tokenHelpers'
import plugins from '../src/index'
import { builtinTokensFixtures } from './builtinTokensFixtures'
import { fakeLog } from './fake/fakeLog'

const fakeIo = makeFakeIo()
const fakePluginOptions: EdgeCorePluginOptions = {
  infoPayload: {},
  initOptions: {},
  io: fakeIo,
  log: fakeLog,
  nativeIo: {
    'edge-currency-accountbased': {
      piratechain: {},
      zcash: {}
    },
    monero: {},
    // Mirrors a healthy native module: react-native-zano >=0.5.0 fails
    // closed at construction when the iOS side reports no document
    // directory, since that means the wallet directory could not be
    // created or excluded from device backups.
    zano: { documentDirectory: '/fake/documents' }
  },
  pluginDisklet: fakeIo.disklet
}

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

describe('builtinTokens of each chain', function () {
  this.timeout(30000)

  const offlineFetch = async (): Promise<never> => {
    throw new Error('Builtin token tests are offline')
  }
  const offlinePluginOptions: EdgeCorePluginOptions = {
    ...fakePluginOptions,
    io: { ...fakeIo, fetch: offlineFetch, fetchCors: offlineFetch }
  }

  for (const { caseId, match, pluginId, tokens } of builtinTokensFixtures) {
    const codes = tokens.map(([, currencyCode]) => currencyCode).join(', ')
    const title =
      tokens.length === 0
        ? 'has no builtin tokens'
        : match === 'exact'
        ? `has exactly the builtin tokens ${codes}`
        : `has the builtin tokens ${codes}`

    it(`#${caseId} ${pluginId} ${title}`, async function () {
      const plugin = plugins[pluginId](offlinePluginOptions)
      if (plugin.getBuiltinTokens == null) {
        throw new Error(`${pluginId} does not support tokens`)
      }
      const builtinTokens = await plugin.getBuiltinTokens()

      const tokenIds =
        match === 'exact'
          ? Object.keys(builtinTokens)
          : tokens.map(([tokenId]) => tokenId)
      const actual = tokenIds.map(tokenId => [
        tokenId,
        builtinTokens[tokenId]?.currencyCode
      ])
      expect(actual).to.have.deep.members(tokens)
    })
  }
})
