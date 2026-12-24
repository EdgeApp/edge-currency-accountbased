import { assert } from 'chai'
import { EdgeCurrencyTools, EdgeWalletInfo, makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'

import edgeCorePlugins from '../../src/index'
import { fakeLog } from '../fake/fakeLog'

// A public BIP39 test vector:
const mnemonic =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art'

// Both networks use coin type 461, so the phrase gives them the same xpub:
const accountXpub =
  'xpub6Cg9t7UnuoPuF9CUcnx46d9ZyrEnp85LYz4hySCUdJbS15YfDU2ad9Xkz36F4z2LV3vCWu2AkPpSiqvQDHQNQkoVfBVLXrrVxkMkij3hTYa'

async function makeTools(
  pluginId: 'filecoin' | 'calibration'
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

for (const pluginId of ['filecoin', 'calibration'] as const) {
  describe(`${pluginId} display keys`, function () {
    const makeWalletInfo = (keys: object): EdgeWalletInfo => ({
      id: 'fakeId',
      type: `wallet:${pluginId}`,
      keys
    })

    it('shows the phrase as the private key', async function () {
      const tools = await makeTools(pluginId)
      const keys = await tools.importPrivateKey?.(mnemonic)
      const text = await tools.getDisplayPrivateKey?.(
        makeWalletInfo(keys ?? {})
      )
      assert.equal(text, mnemonic)
    })

    it('shows the account xpub as the public key', async function () {
      const tools = await makeTools(pluginId)
      const keys = await tools.importPrivateKey?.(mnemonic)
      const publicKeys = await tools.derivePublicKey(makeWalletInfo(keys ?? {}))
      const text = await tools.getDisplayPublicKey?.(makeWalletInfo(publicKeys))
      assert.equal(text, accountXpub)
    })
  })
}
