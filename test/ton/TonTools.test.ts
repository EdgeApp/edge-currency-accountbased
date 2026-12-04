import {
  keyPairFromSeed,
  mnemonicValidate,
  mnemonicWordList
} from '@ton/crypto'
import { WalletContractV5R1 } from '@ton/ton'
import { validateMnemonic } from 'bip39'
import { assert } from 'chai'
import { createHash } from 'crypto'
import { makeFakeIo } from 'edge-core-js'
import {
  EdgeRandomFunction,
  EdgeWalletInfo,
  JsonObject
} from 'edge-core-js/types'
import { describe, it } from 'mocha'
import { base16 } from 'rfc4648'

import { ton } from '../../src/ton/tonInfo'
import { TonTools } from '../../src/ton/TonTools'
import { asSafeTonWalletInfo } from '../../src/ton/tonTypes'
import { expectRejection } from '../expectRejection'
import { fakeLog } from '../fake/fakeLog'

// A BIP39 phrase, like every phrase Edge created before TON-native phrases.
// TON's own check rejects it:
const bip39Phrase = `${'abandon '.repeat(23)}art`
const bip39PhraseTonKey =
  '88965e4e6f686bad4be63761f4d8fa1cc682bccf11f8382bd281304d07b76edc'

// The key other wallets derive for that phrase at m/44'/607'/0',
// which the ed25519-hd-key package gives too:
const bip39PhrasePathKey =
  '618373f1049ac823d23c406ac4155bef631d6b095b18f974abc4065c0bf7b96b'

// A TON-native phrase from MyTonWallet's compatibility vectors,
// with the keys MyTonWallet derives from it:
const tonPhrase =
  'this solve pencil path magnet sea extra input kangaroo economy home define spoil anger arctic document van display devote monitor wedding exile jewel cause'
const tonPhraseKey =
  'e99b542a1216dc62d840855cdc0dd69b5bf86be836fe9426d7fae11f25bf0cf3'
const tonPhrasePublicKey =
  'b6b02c67c0b8daeec37a26fa6e6d653e35aef662545524f8dfacd2989ffb3d7a'

async function makeTools(random?: EdgeRandomFunction): Promise<TonTools> {
  const io = makeFakeIo()
  const plugin = ton({
    initOptions: {},
    io: random == null ? io : { ...io, random },
    log: fakeLog,
    nativeIo: {},
    pluginDisklet: io.disklet,
    infoPayload: {}
  })
  return (await plugin.makeCurrencyTools()) as TonTools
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

  it('follows the mnemonic in keys that also have a private key', async function () {
    const tools = await makeTools()

    // Released versions only read the mnemonic:
    const { publicKey } = await tools.derivePublicKey(
      makeWalletInfo({
        tonMnemonic: tonPhrase,
        tonKey: bip39PhraseTonKey,
        walletContract: 'v5r1'
      })
    )

    assert.equal(publicKey.toLowerCase(), tonPhrasePublicKey)
  })
})

describe('TON private key display', function () {
  it('shows only the private key for a BIP39 phrase', async function () {
    const tools = await makeTools()

    const display = await tools.getDisplayPrivateKey(
      makeWalletInfo({ tonMnemonic: bip39Phrase, walletContract: 'v5r1' })
    )

    assert.equal(
      display,
      `Private Key:\n${bip39PhraseTonKey}\n\nVersion:\nv5r1`
    )
  })

  it('shows a TON-native phrase with its private key', async function () {
    const tools = await makeTools()

    const display = await tools.getDisplayPrivateKey(
      makeWalletInfo({ tonMnemonic: tonPhrase, walletContract: 'v5r1' })
    )

    assert.equal(
      display,
      `Seed Phrase:\n${tonPhrase}\n\nPrivate Key:\n${tonPhraseKey}\n\nVersion:\nv5r1`
    )
  })

  it('shows a private key that other wallets import at the same address', async function () {
    const tools = await makeTools()
    const walletInfo = makeWalletInfo({
      tonMnemonic: bip39Phrase,
      walletContract: 'v5r1'
    })

    const { publicKey } = await tools.derivePublicKey(walletInfo)
    const display = await tools.getDisplayPrivateKey(walletInfo)

    // Wallets that import a private key treat it as an ed25519 seed:
    const imported = keyPairFromSeed(Buffer.from(display.split('\n')[1], 'hex'))
    assert.equal(base16.stringify(imported.publicKey), publicKey)
  })

  it('shows only the private key for an imported private key', async function () {
    const tools = await makeTools()

    const display = await tools.getDisplayPrivateKey(
      makeWalletInfo({ tonKey: bip39PhraseTonKey, walletContract: 'v5r1' })
    )

    assert.equal(
      display,
      `Private Key:\n${bip39PhraseTonKey}\n\nVersion:\nv5r1`
    )
  })

  it('shows an imported BIP39 phrase with its private key', async function () {
    const tools = await makeTools()

    const display = await tools.getDisplayPrivateKey(
      makeWalletInfo({
        tonKey: bip39PhrasePathKey,
        tonRecoveryPhrase: bip39Phrase,
        walletContract: 'v5r1'
      })
    )

    assert.equal(
      display,
      `Seed Phrase:\n${bip39Phrase}\n\nPrivate Key:\n${bip39PhrasePathKey}\n\nVersion:\nv5r1`
    )
  })
})

describe('TON private key import', function () {
  it('imports a private key at the address it came from', async function () {
    const tools = await makeTools()

    const keys = await tools.importPrivateKey(bip39PhraseTonKey)

    // No `tonMnemonic`, so released versions refuse to load these keys:
    assert.deepEqual(keys, {
      tonKey: bip39PhraseTonKey,
      walletContract: 'v5r1'
    })
    assert.deepEqual(
      await tools.derivePublicKey(makeWalletInfo(keys)),
      await tools.derivePublicKey(
        makeWalletInfo({ tonMnemonic: bip39Phrase, walletContract: 'v5r1' })
      )
    )
  })

  it('accepts uppercase private keys with surrounding space', async function () {
    const tools = await makeTools()

    const keys = await tools.importPrivateKey(
      ` ${bip39PhraseTonKey.toUpperCase()}\n`
    )

    assert.deepEqual(keys, {
      tonKey: bip39PhraseTonKey,
      walletContract: 'v5r1'
    })
  })

  it('rejects a private key of the wrong length', async function () {
    const tools = await makeTools()

    await expectRejection(
      tools.importPrivateKey(bip39PhraseTonKey.slice(1)),
      'Error: Invalid mnemonic'
    )
  })
})

describe('TON phrase import', function () {
  it('imports a TON-native phrase the way other wallets read it', async function () {
    const tools = await makeTools()

    const keys = await tools.importPrivateKey(tonPhrase)

    assert.deepEqual(keys, { tonMnemonic: tonPhrase, walletContract: 'v5r1' })
    const { publicKey } = await tools.derivePublicKey(makeWalletInfo(keys))
    assert.equal(publicKey.toLowerCase(), tonPhrasePublicKey)
  })

  it('ignores case and extra space in a phrase', async function () {
    const tools = await makeTools()

    const keys = await tools.importPrivateKey(
      ` ${tonPhrase.toUpperCase().split(' ').join(' \n ')} `
    )

    assert.deepEqual(keys, { tonMnemonic: tonPhrase, walletContract: 'v5r1' })
  })

  it("rejects a 12-word phrase that only passes TON's check", async function () {
    const tools = await makeTools()

    // From MyTonWallet's vectors. TON's check passes for about 1 in 256
    // phrases of any length, so only 24-word phrases are read TON's way:
    await expectRejection(
      tools.importPrivateKey(
        'census balcony marriage exercise oblige inherit party dinner rude another giant radio'
      ),
      'Error: Invalid mnemonic'
    )
  })

  it('imports a BIP39 phrase at the address other wallets show', async function () {
    const tools = await makeTools()

    const keys = await tools.importPrivateKey(bip39Phrase)

    // No `tonMnemonic`, so released versions refuse to load these keys:
    assert.deepEqual(keys, {
      tonKey: bip39PhrasePathKey,
      tonRecoveryPhrase: bip39Phrase,
      walletContract: 'v5r1'
    })
    const { publicKey } = await tools.derivePublicKey(makeWalletInfo(keys))
    assert.equal(
      v5r1Address(publicKey),
      'UQC020bHeiUqqyw8BB4EttblmRidKkT_hnINJ-8rZCP0L1Dw'
    )
  })

  it('imports a 12-word BIP39 phrase', async function () {
    const tools = await makeTools()

    const keys = await tools.importPrivateKey(`${'abandon '.repeat(11)}about`)

    assert.equal(
      keys.tonKey,
      'b477ef5ed17fb8a2b8faddd7a9835a227243a82c70b190c7af4896155aa7df9f'
    )
  })

  it('rejects a phrase that passes neither check', async function () {
    const tools = await makeTools()

    await expectRejection(
      tools.importPrivateKey('abandon '.repeat(24).trim()),
      'Error: Invalid mnemonic'
    )
  })
})

describe('TON wallet creation', function () {
  it('creates a TON-native phrase that imports as the same keys', async function () {
    const tools = await makeTools(makeHashRandom())

    const keys = await tools.createPrivateKey('wallet:ton')

    // Released versions read these keys, and derive the same address:
    assert.hasAllKeys(keys, ['tonMnemonic', 'walletContract'])
    assert.equal(keys.walletContract, 'v5r1')
    const words = keys.tonMnemonic.split(' ')
    assert.equal(words.length, 24)
    assert.isTrue(await mnemonicValidate(words))
    assert.isFalse(validateMnemonic(keys.tonMnemonic))
    assert.deepEqual(await tools.importPrivateKey(keys.tonMnemonic), keys)
  })

  it('skips phrases that other wallets could read another way', async function () {
    const good =
      'spend novel bundle slide join child blade genre length strong erupt hill party coin dice token search drink brain large palace labor pull again'
    const tools = await makeTools(
      makePhraseRandom([
        // Fails TON's check:
        'orient brush detail merit warfare blossom divert behave valley excuse blade focus lemon smile habit juice document tomorrow egg method coyote color minute lounge',
        // Passes TON's check and BIP39's:
        'decide donate thought task since melody foil crowd nurse twin program funny comic plate aim decline hawk ivory walnut program century heart meadow size',
        // Passes TON's check and Tonkeeper's multi-account check:
        'stadium assume paddle tuition moral melody comfort autumn stick adjust rate provide slim admit speak crawl finger gas lunch cloud sample royal step gallery',
        good
      ])
    )

    const keys = await tools.createPrivateKey('wallet:ton')

    assert.deepEqual(keys, { tonMnemonic: good, walletContract: 'v5r1' })
  })
})

describe('TON wallet contracts', function () {
  it('imports a TON-native phrase as a v4r2 wallet', async function () {
    const tools = await makeTools()

    const keys = await tools.importPrivateKey(tonPhrase, {
      walletContract: 'v4r2'
    })

    // Released versions would build v5r1 from a `tonMnemonic`:
    assert.deepEqual(keys, {
      tonKey: tonPhraseKey,
      tonRecoveryPhrase: tonPhrase,
      walletContract: 'v4r2'
    })
    assert.deepEqual(await tools.derivePublicKey(makeWalletInfo(keys)), {
      publicKey: tonPhrasePublicKey.toUpperCase(),
      walletContract: 'v4r2'
    })
  })

  it('imports a private key as a v4r2 wallet', async function () {
    const tools = await makeTools()

    const keys = await tools.importPrivateKey(tonPhraseKey, {
      walletContract: 'v4r2'
    })

    assert.deepEqual(keys, { tonKey: tonPhraseKey, walletContract: 'v4r2' })
  })

  it('imports a BIP39 phrase as a v4r2 wallet', async function () {
    const tools = await makeTools()

    const keys = await tools.importPrivateKey(bip39Phrase, {
      walletContract: 'v4r2'
    })

    assert.deepEqual(keys, {
      tonKey: bip39PhrasePathKey,
      tonRecoveryPhrase: bip39Phrase,
      walletContract: 'v4r2'
    })
  })

  it('rejects contracts Edge does not build', async function () {
    const tools = await makeTools()

    await expectRejection(
      tools.importPrivateKey(tonPhrase, { walletContract: 'v3r2' })
    )
  })

  it('builds v5r1 from a mnemonic, as released versions do', async function () {
    const tools = await makeTools()

    const { walletContract } = await tools.derivePublicKey(
      makeWalletInfo({ tonMnemonic: tonPhrase, walletContract: 'v4r2' })
    )

    assert.equal(walletContract, 'v5r1')
  })

  it('reads public keys cached without a contract as v5r1', function () {
    const { keys } = asSafeTonWalletInfo({
      id: 'test',
      type: 'wallet:ton',
      keys: { publicKey: tonPhrasePublicKey.toUpperCase() }
    })

    assert.equal(keys.walletContract, 'v5r1')
  })

  it('shows the contract with the private key', async function () {
    const tools = await makeTools()

    const display = await tools.getDisplayPrivateKey(
      makeWalletInfo({ tonKey: tonPhraseKey, walletContract: 'v4r2' })
    )

    assert.equal(display, `Private Key:\n${tonPhraseKey}\n\nVersion:\nv4r2`)
  })
})

/**
 * Makes a repeatable random source.
 * The fake io's source repeats every 16 phrases, before any passes TON's check.
 */
function makeHashRandom(): EdgeRandomFunction {
  let counter = 0
  return bytes => {
    const out = new Uint8Array(bytes)
    for (let i = 0; i < bytes; i += 32) {
      const block = createHash('sha256').update(String(counter++)).digest()
      out.set(block.subarray(0, Math.min(32, bytes - i)), i)
    }
    return out
  }
}

/**
 * Makes a random source that returns these phrases, in order,
 * as the bytes the phrase generator reads.
 */
function makePhraseRandom(phrases: string[]): EdgeRandomFunction {
  let next = 0
  return bytes => {
    const out = new Uint8Array(bytes)
    phrases[next++].split(' ').forEach((word, i) => {
      const index = mnemonicWordList.indexOf(word)
      out[2 * i] = index >> 8
      out[2 * i + 1] = index & 0xff
    })
    return out
  }
}
