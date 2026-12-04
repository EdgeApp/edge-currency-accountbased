import { WalletContractV5R1 } from '@ton/ton'
import { assert } from 'chai'
import { makeFakeIo } from 'edge-core-js'
import {
  EdgeCurrencyTools,
  EdgeWalletInfo,
  JsonObject
} from 'edge-core-js/types'
import { describe, it } from 'mocha'
import { base16 } from 'rfc4648'

import { ton } from '../../src/ton/tonInfo'
import { fakeLog } from '../fake/fakeLog'

// A BIP39 phrase, like every phrase Edge created before TON-native phrases.
// TON's own check rejects it:
const bip39Phrase = `${'abandon '.repeat(23)}art`

// A TON-native phrase from MyTonWallet's compatibility vectors,
// with the key MyTonWallet derives from it:
const tonPhrase =
  'this solve pencil path magnet sea extra input kangaroo economy home define spoil anger arctic document van display devote monitor wedding exile jewel cause'
const tonPhrasePublicKey =
  'b6b02c67c0b8daeec37a26fa6e6d653e35aef662545524f8dfacd2989ffb3d7a'

async function makeTools(): Promise<EdgeCurrencyTools> {
  const io = makeFakeIo()
  const plugin = ton({
    initOptions: {},
    io,
    log: fakeLog,
    nativeIo: {},
    pluginDisklet: io.disklet,
    infoPayload: {}
  })
  return await plugin.makeCurrencyTools()
}

function makeWalletInfo(keys: JsonObject): EdgeWalletInfo {
  return { id: 'test', type: 'wallet:ton', keys }
}

function v5r1Address(publicKey: string): string {
  return WalletContractV5R1.create({
    publicKey: Buffer.from(base16.parse(publicKey))
  }).address.toString({ bounceable: false })
}

describe('TON keys', function () {
  it('derives mnemonic keys the way released versions do', async function () {
    const tools = await makeTools()

    const { publicKey } = await tools.derivePublicKey(
      makeWalletInfo({ tonMnemonic: bip39Phrase, walletContract: 'v5r1' })
    )

    assert.equal(
      v5r1Address(publicKey),
      'UQBMe4Uy8xsQfJbL62kft4YzCWj0YLxcmJTWvkwRKLuWAatE'
    )
  })

  it('derives the key other wallets derive for a TON-native phrase', async function () {
    const tools = await makeTools()

    const { publicKey } = await tools.derivePublicKey(
      makeWalletInfo({ tonMnemonic: tonPhrase, walletContract: 'v5r1' })
    )

    assert.equal(publicKey.toLowerCase(), tonPhrasePublicKey)
  })
})
