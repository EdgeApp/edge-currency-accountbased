import { assert, expect } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyTools,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import { builtinTokens } from '../../src/ethereum/info/ethereumInfo'
import edgeCorePlugins from '../../src/index'
import { expectRejection } from '../expectRejection'
import { fakeLog } from '../fake/fakeLog'

const OLD_MATIC = '0x7d1afa7b718fb893db30a3abc0cfc608aacfebb0'
const NEW_MATIC = '0x455e53cbb86018ac2b8092fdcd39d8444affc3f6'
const RECIPIENT = '0xf5d81254c269a1e984044e4d542adc07bf18c541'

const makeTools = async (): Promise<EdgeCurrencyTools> => {
  const fakeIo = makeFakeIo()
  const opts: EdgeCorePluginOptions = {
    initOptions: {},
    infoPayload: {},
    io: { ...fakeIo, fetchCors: fakeIo.fetch },
    log: fakeLog,
    nativeIo: {},
    pluginDisklet: fakeIo.disklet
  }
  return await edgeCorePlugins.ethereum(opts).makeCurrencyTools()
}

describe('Ethereum builtin token codes', () => {
  it('gives every builtin token its own currency code', () => {
    const seen = new Map<string, string>()
    for (const [tokenId, token] of Object.entries(builtinTokens)) {
      const other = seen.get(token.currencyCode)
      assert.isUndefined(
        other,
        `${token.currencyCode} is shared by ${other ?? ''} and ${tokenId}`
      )
      seen.set(token.currencyCode, tokenId)
    }
  })

  it('parses a MATIC transfer URI for the current Polygon token', async () => {
    const tools = await makeTools()
    const parsed = await tools.parseUri(
      `ethereum:${NEW_MATIC}/transfer?address=${RECIPIENT}&uint256=1e18`,
      'MATIC'
    )
    expect(parsed.currencyCode).equals('MATIC')
    expect(parsed.publicAddress).equals(RECIPIENT)
  })

  it('rejects a MATIC transfer URI that names the old Polygon token', async () => {
    const tools = await makeTools()
    await expectRejection(
      tools.parseUri(
        `ethereum:${OLD_MATIC}/transfer?address=${RECIPIENT}&uint256=1e18`,
        'MATIC'
      ),
      'Error: InternalErrorInvalidCurrencyCode'
    )
    const parsed = await tools.parseUri(
      `ethereum:${OLD_MATIC}/transfer?address=${RECIPIENT}&uint256=1e18`
    )
    expect(parsed.currencyCode).equals('MATICV1')
  })
})
