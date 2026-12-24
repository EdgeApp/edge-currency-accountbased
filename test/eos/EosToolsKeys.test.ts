import { assert } from 'chai'
import { EdgeCurrencyTools, EdgeWalletInfo, makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import edgeCorePlugins from '../../src/index'
import { fakeLog } from '../fake/fakeLog'

const activeKey = '5KQwrPbwdL6PhXujxW37FSSQZ1JiwsST4cqQzDeyXtP79zkvFD3'
const ownerKey = '5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ'

async function makeTools(
  pluginId: 'eos' | 'telos' | 'wax'
): Promise<EdgeCurrencyTools> {
  const fakeIo = makeFakeIo()
  const plugin = edgeCorePlugins[pluginId]({
    infoPayload: {},
    initOptions: {},
    io: fakeIo,
    nativeIo: {},
    log: fakeLog,
    pluginDisklet: fakeIo.disklet
  })
  return await plugin.makeCurrencyTools()
}

for (const pluginId of ['eos', 'telos', 'wax'] as const) {
  describe(`${pluginId} getDisplayPrivateKey`, function () {
    const makeWalletInfo = (keys: object): EdgeWalletInfo => ({
      id: 'fakeId',
      type: `wallet:${pluginId}`,
      keys
    })

    it('shows the owner key and the active key', async function () {
      const tools = await makeTools(pluginId)
      const text = await tools.getDisplayPrivateKey?.(
        makeWalletInfo({ eosOwnerKey: ownerKey, eosKey: activeKey })
      )
      assert.equal(
        text,
        `owner key\n${ownerKey}\n\nactive key\n${activeKey}\n\n`
      )
    })

    it('shows only the active key of an imported wallet', async function () {
      const tools = await makeTools(pluginId)
      const keys = await tools.importPrivateKey?.(activeKey)
      const text = await tools.getDisplayPrivateKey?.(
        makeWalletInfo(keys ?? {})
      )
      assert.equal(text, `active key\n${activeKey}\n\n`)
    })
  })
}
