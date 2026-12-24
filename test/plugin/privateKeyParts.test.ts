import { assert } from 'chai'
import {
  EdgeCurrencyTools,
  EdgeDisplayKeyPart,
  JsonObject,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import edgeCorePlugins from '../../src/index'
import { fakeLog } from '../fake/fakeLog'

type PluginId = keyof typeof edgeCorePlugins

interface Fixture {
  pluginId: PluginId
  label: string

  /** The stored private keys. */
  keys: JsonObject

  /** Each expected part as name, value and secret, in order. */
  parts: Array<[string, string, boolean]>

  /** What `derivePublicKey` gives for these keys, if it runs in JavaScript. */
  publicKey?: string

  /**
   * The public key each part gives once imported, by part name.
   * Every secret part that `importPrivateKey` accepts is listed.
   */
  imports?: { [name: string]: string }
}

// Public test vectors, never funded:
const phrase12 = 'abandon '.repeat(11) + 'about'
const phrase24 = 'abandon '.repeat(23) + 'art'
const phrase25 = 'abandon '.repeat(24) + 'invest'
const zanoPhrase = 'like '.repeat(24) + 'shoulder mom'
const hex = '0123456789abcdef'.repeat(4)
const wif = '5KQwrPbwdL6PhXujxW37FSSQZ1JiwsST4cqQzDeyXtP79zkvFD3'
const ownerWif = '5HueCGU8rMjxEXxiPuD5BDku4MkFqeZyd4dZ1jvhTVqvbTLvyTJ'

/** A fixture with one address, which every listed part imports back to. */
const roundTrip = (
  pluginId: PluginId,
  label: string,
  publicKey: string,
  keys: JsonObject,
  parts: Fixture['parts'],
  importNames: string[]
): Fixture => ({
  pluginId,
  label,
  keys,
  parts,
  publicKey,
  imports: Object.fromEntries(importNames.map(name => [name, publicKey]))
})

const evmKey =
  '1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727'
const evmAddress = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
const avalancheKey =
  '53aca3dbf2e81050f91df9d03be93ec58378c6541da9bd844ce5d949592fc742'
const tronKey =
  'b5a4cea271ff424d7c31dc12a3e43e401df7a40d7412a15750f3f0b6b5449a28'
const polkadotKey =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef207a067892821e25d770f1fba0c47c11ff4b813e54162ece9eb839e076231ab6'
const solanaKey =
  '37df573b3ac4ad5b522e064e25b63ea16bcbe79d449e81a0268d1047948bb445f036276246a75b9de3349ed42b15e232f6518fc20f5fcd4f1d64e81f9bd258f7'
const solanaBase58 =
  '27npWoNE4HfmLeQo1TyWcW7NEA28qnsnDK7kcttDQEWrCWnro83HMJ97rMmpvYYZRwDAvG4KRuB7hTBacvwD7bgi'
const solanaAddress = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'
const cardanoAccountKey =
  'xprv1hqjsv2eczvyhy7u84v437058mwg46ta76lslrjxxuyvpkhker49m9um6qd7qhfyjslce0wdrrga44lu2hhy7fu3lh9y6ggrewykllju39pkkq8k0uz40cgfpz4xm0palfzwv7dwxkhd46cqfvpfv3v6v9uvce3jk'
const cardanoPrivateKey =
  'xprv1kpll8e3uzlxjupgyujla225cc3atmcvreng88rhu8p08vn7er49a05ueamhncn0k37kt8ug7ffx525f75832sqv25ddncpu8zn8aemwvcs3ynctesnzyeuuqkjylvtzhlpqgnc2sy3dlf8zrd59ewzw93up0n5l0'
const suiBech32 =
  'suiprivkey1qqqjx3t83x4ummcpydzk0zdtehhszg69v7y6hn00qy352euf40x77c6tmvx'
const suiPublicKey = 'IHoGeJKCHiXXcPH7oMR8Ef9LgT5UFi7Onrg54HYjGrY='
const stellarKey = 'SBUV3MRWKNS6AYKZ6E6MOUVF2OYMON3MIUASWL3JLY5E3ISDJFELYBRZ'
const stellarAddress =
  'GB3JDWCQJCWMJ3IILWIGDTQJJC5567PGVEVXSCVPEQOTDN64VJBDQBYX'
const hederaKey =
  '302e020100300506032b6570042204205bdc8d4c77debdc53fd1f2e2a3f89f1a02056007a2a72aad87ba58d871deb904'
const hederaDer = `302e020100300506032b657004220420${hex}`
const fioKey = '5JQMNStnheiA4bmPBbwHJLRuS3iKCGMitH5acmWsPpG44kxBMem'
const eosPublicKey = 'EOS6MRyAjQq8ud7hVNYcfnVPJqcVpscN5So8BhtHuGYqET5GDW5CV'
const eosOwnerPublicKey =
  'EOS6UUbAGbTLLWfY2gAc8XmjGBz2c7WT4fYB5r1L1aHDwAY88ujex'

const fixtures: Fixture[] = [
  roundTrip(
    'ethereum',
    'phrase',
    evmAddress,
    {
      ethereumMnemonic: phrase12,
      ethereumKey: evmKey,
      derivationPath: "m/44'/60'/0'/0/0"
    },
    [
      ['mnemonic', phrase12, true],
      ['privateKey', evmKey, true],
      ['derivationPath', "m/44'/60'/0'/0/0", false]
    ],
    ['mnemonic', 'privateKey']
  ),
  roundTrip(
    'ethereum',
    'phrase with no stored path',
    evmAddress,
    { ethereumMnemonic: phrase12, ethereumKey: evmKey },
    [
      ['mnemonic', phrase12, true],
      ['privateKey', evmKey, true]
    ],
    ['mnemonic', 'privateKey']
  ),
  roundTrip(
    'ethereum',
    'hex key only',
    '0xfcad0b19bb29d4674531d6f115237e16afce377c',
    { ethereumKey: hex },
    [['privateKey', hex, true]],
    ['privateKey']
  ),
  {
    // `derivePublicKey` cannot read this old shape:
    pluginId: 'ethereum',
    label: 'nested keys',
    keys: { keys: { ethereumKey: hex } },
    parts: [['privateKey', hex, true]],
    imports: { privateKey: '0xfcad0b19bb29d4674531d6f115237e16afce377c' }
  },
  // The phrase imports at coin type 60, but these wallets use 9000:
  roundTrip(
    'avalanche',
    'phrase from the legacy coin type',
    '0x38EDC949daC6a37Cf9d825e26f64aa2cb323cd82',
    { avalancheMnemonic: phrase12, avalancheKey },
    [
      ['mnemonic', phrase12, true],
      ['privateKey', avalancheKey, true]
    ],
    ['privateKey']
  ),
  // `importPrivateKey` rejects valid Tron hex keys, so only the phrase imports:
  roundTrip(
    'tron',
    'phrase',
    'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH',
    {
      tronMnemonic: phrase12,
      tronKey,
      derivationPath: "m/44'/195'/0'/0/0"
    },
    [
      ['mnemonic', phrase12, true],
      ['privateKey', tronKey, true],
      ['derivationPath', "m/44'/195'/0'/0/0", false]
    ],
    ['mnemonic']
  ),
  roundTrip(
    'tron',
    'hex key only',
    'TZ1EafTG8FRtE6ef3H2dhaucDdjv36fzPY',
    { tronKey: hex },
    [['privateKey', hex, true]],
    []
  ),
  roundTrip(
    'cosmoshub',
    'phrase',
    '024F4E2AD99C34D60B9BA6283C9431A8418AF8673212961F97A77B6377FCD05B62',
    { cosmoshubMnemonic: phrase12 },
    [['mnemonic', phrase12, true]],
    ['mnemonic']
  ),
  roundTrip(
    'thorchainrune',
    'phrase',
    '02205C476A22D5FE10B74489DB9479D0E36E25A32DA393A771FCF12380136A451F',
    { thorchainruneMnemonic: phrase12 },
    [['mnemonic', phrase12, true]],
    ['mnemonic']
  ),
  roundTrip(
    'algorand',
    'phrase',
    'HNVCPPGOW2SC2YVDVDICU3YNONSTEFLXDXREHJR2YBEKDC2Z3IUZSC6YGI',
    { algorandMnemonic: phrase25 },
    [['mnemonic', phrase25, true]],
    ['mnemonic']
  ),
  roundTrip(
    'cardano',
    'phrase with derived keys',
    'xpub12x4pmjkxxf95rjccfcn43x3q3dl3e9quvg8purgsg9xf0xvf5lpve3pzf8shnpxyfnecpdyf7ck907zq38s4qfzm7jwyxmgtjuyutrcys773v',
    {
      cardanoMnemonic: phrase24,
      accountKey: cardanoAccountKey,
      privateKey: cardanoPrivateKey
    },
    [['mnemonic', phrase24, true]],
    ['mnemonic']
  ),
  roundTrip(
    'cardano',
    'phrase only',
    'xpub12x4pmjkxxf95rjccfcn43x3q3dl3e9quvg8purgsg9xf0xvf5lpve3pzf8shnpxyfnecpdyf7ck907zq38s4qfzm7jwyxmgtjuyutrcys773v',
    { cardanoMnemonic: phrase24 },
    [['mnemonic', phrase24, true]],
    ['mnemonic']
  ),
  roundTrip(
    'tezos',
    'phrase',
    'tz1Y1TaZzMBqdehUhMGg27PKXMnAjg3hehSJ',
    { mnemonic: phrase24 },
    [['mnemonic', phrase24, true]],
    ['mnemonic']
  ),
  roundTrip(
    'binance',
    'phrase',
    'bnb127rvxqkcvzcfc6akfd7t90y9etdpdvk622znhs',
    { binanceMnemonic: phrase24, binanceKey: hex },
    [['mnemonic', phrase24, true]],
    ['mnemonic']
  ),
  roundTrip(
    'filecoin',
    'phrase',
    'xpub6Cg9t7UnuoPuF9CUcnx46d9ZyrEnp85LYz4hySCUdJbS15YfDU2ad9Xkz36F4z2LV3vCWu2AkPpSiqvQDHQNQkoVfBVLXrrVxkMkij3hTYa',
    { filecoinMnemonic: phrase24, filecoinKey: '00'.repeat(32) },
    [['mnemonic', phrase24, true]],
    ['mnemonic']
  ),
  roundTrip(
    'polkadot',
    'phrase',
    '14HKDhPM8fr6JB9yk9TGZTsBUdk8WJq1AiMbi1YAzUarv1Jp',
    { polkadotMnemonic: phrase12, polkadotKey },
    [
      ['mnemonic', phrase12, true],
      ['keyScheme', 'ed25519', false]
    ],
    ['mnemonic']
  ),
  roundTrip(
    'polkadot',
    'hex key only',
    '1janKbURYp86QuayehnQ1jCGBCDmkHsEh11cfeAyESxqd7S',
    { polkadotKey },
    [
      ['privateKey', polkadotKey, true],
      ['keyScheme', 'ed25519', false]
    ],
    ['privateKey']
  ),
  roundTrip(
    'solana',
    'phrase',
    solanaAddress,
    {
      solanaMnemonic: phrase12,
      solanaKey,
      publicKey: solanaAddress
    },
    [['mnemonic', phrase12, true]],
    ['mnemonic']
  ),
  roundTrip(
    'solana',
    'base58 key',
    solanaAddress,
    { solanaBase58Key: solanaBase58, solanaKey, publicKey: solanaAddress },
    [['privateKey', solanaBase58, true]],
    ['privateKey']
  ),
  roundTrip(
    'solana',
    'phrase and base58 key',
    solanaAddress,
    { solanaMnemonic: phrase12, solanaBase58Key: solanaBase58, solanaKey },
    [
      ['mnemonic', phrase12, true],
      ['privateKey', solanaBase58, true]
    ],
    ['mnemonic', 'privateKey']
  ),
  roundTrip(
    'solana',
    'hex key only',
    solanaAddress,
    { solanaKey, publicKey: solanaAddress },
    [['privateKey', solanaKey, true]],
    ['privateKey']
  ),
  roundTrip(
    'sui',
    'phrase',
    'kAtNge7Oo98vdLFCAMT0zz9Jr6ynpjT/0s9v+Cva7PI=',
    { suiMnemonic: phrase12, suiKey: hex },
    [['mnemonic', phrase12, true]],
    ['mnemonic']
  ),
  roundTrip(
    'sui',
    'bech32 key',
    suiPublicKey,
    { suiKey: hex, suiKeyDisplay: suiBech32 },
    [['privateKey', suiBech32, true]],
    ['privateKey']
  ),
  roundTrip(
    'sui',
    'hex key only',
    suiPublicKey,
    { suiKey: hex },
    [['privateKey', hex, true]],
    ['privateKey']
  ),
  roundTrip(
    'stellar',
    'phrase',
    stellarAddress,
    { stellarMnemonic: phrase12, stellarKey },
    [
      ['mnemonic', phrase12, true],
      ['privateKey', stellarKey, true]
    ],
    ['mnemonic', 'privateKey']
  ),
  roundTrip(
    'stellar',
    'secret key only',
    stellarAddress,
    { stellarKey },
    [['privateKey', stellarKey, true]],
    ['privateKey']
  ),
  roundTrip(
    'ripple',
    'phrase',
    'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC',
    { rippleMnemonic: phrase24 },
    [['mnemonic', phrase24, true]],
    ['mnemonic']
  ),
  roundTrip(
    'ripple',
    'family seed',
    'rJrRMgiRgrU6hDF4pgu5DXQdWyPbY35ErN',
    { rippleKey: 'sn259rEFXrQrWyx3Q7XneWcwV6dfL' },
    [['privateKey', 'sn259rEFXrQrWyx3Q7XneWcwV6dfL', true]],
    ['privateKey']
  ),
  roundTrip(
    'hedera',
    'phrase',
    '302a300506032b65700321001a1f3d0bd6d741e2c583cecdcda4dede5a6227bcc9a2e72b091ff72a564cfc2b',
    { hederaMnemonic: phrase24, hederaKey },
    [
      ['mnemonic', phrase24, true],
      ['privateKey', hederaKey, true]
    ],
    ['mnemonic', 'privateKey']
  ),
  roundTrip(
    'hedera',
    'DER key only',
    '302a300506032b6570032100207a067892821e25d770f1fba0c47c11ff4b813e54162ece9eb839e076231ab6',
    { hederaKey: hederaDer },
    [['privateKey', hederaDer, true]],
    ['privateKey']
  ),
  roundTrip(
    'fio',
    'phrase',
    'FIO87wawwaniQzqWPmNaCqGkiUNmCAhq9PiGUVNKKjRMTYgoBfKYa',
    { mnemonic: phrase12, fioKey },
    [
      ['mnemonic', phrase12, true],
      ['privateKey', fioKey, true]
    ],
    ['mnemonic', 'privateKey']
  ),
  roundTrip(
    'fio',
    'private key only',
    'FIO6MRyAjQq8ud7hVNYcfnVPJqcVpscN5So8BhtHuGYqET5GDW5CV',
    { fioKey: wif },
    [['privateKey', wif, true]],
    ['privateKey']
  ),
  roundTrip(
    'ton',
    'phrase',
    'ABBD2A1C784A6086850C172BCC7D56208E4DEA0A51B9389BA21D174FF864C17A',
    { tonMnemonic: phrase24, walletContract: 'v5r1' },
    [
      ['mnemonic', phrase24, true],
      ['walletContract', 'v5r1', false]
    ],
    ['mnemonic']
  ),
  ...(['eos', 'telos', 'wax'] as const).flatMap((pluginId): Fixture[] => [
    {
      pluginId,
      label: 'owner and active keys',
      keys: { eosOwnerKey: ownerWif, eosKey: wif },
      parts: [
        ['ownerKey', ownerWif, true],
        ['activeKey', wif, true]
      ],
      publicKey: eosPublicKey,
      // Any imported key becomes the active one:
      imports: { ownerKey: eosOwnerPublicKey, activeKey: eosPublicKey }
    },
    {
      pluginId,
      label: 'active key only',
      keys: { eosKey: wif },
      parts: [['activeKey', wif, true]],
      publicKey: eosPublicKey,
      imports: { activeKey: eosPublicKey }
    }
  ]),
  {
    pluginId: 'zcash',
    label: 'phrase',
    keys: { zcashMnemonic: phrase24, zcashBirthdayHeight: 2000000 },
    parts: [
      ['mnemonic', phrase24, true],
      ['birthdayHeight', '2000000', false]
    ]
  },
  {
    pluginId: 'piratechain',
    label: 'phrase',
    keys: { piratechainMnemonic: phrase24, piratechainBirthdayHeight: 2000000 },
    parts: [
      ['mnemonic', phrase24, true],
      ['birthdayHeight', '2000000', false]
    ]
  },
  ...[2000000, undefined].map(
    (moneroBirthdayHeight): Fixture => ({
      pluginId: 'monero',
      label: moneroBirthdayHeight == null ? 'no birthday' : 'phrase',
      keys: {
        dataKey: 'fakeDataKey',
        moneroKey: phrase25,
        moneroBirthdayHeight,
        moneroSpendKeyPrivate: 'fakeSpendKeyPrivate',
        moneroSpendKeyPublic: 'fakeSpendKeyPublic'
      },
      parts:
        moneroBirthdayHeight == null
          ? [['mnemonic', phrase25, true]]
          : [
              ['mnemonic', phrase25, true],
              ['birthdayHeight', '2000000', false]
            ]
    })
  ),
  ...[undefined, ''].map(zanoPassphrase =>
    roundTrip(
      'zano',
      zanoPassphrase == null ? 'no passphrase' : 'empty passphrase',
      'ZxCErvJMYURjo2LcMJzj5SM7N1YADhuy3hZqiaqvpkBhHWWZBxyTDm1aNpd8ZRfVJVVy3FncPDrGygB4gik9jhJv36cJT4HSg',
      {
        zanoMnemonic: zanoPhrase,
        zanoPassphrase,
        zanoStoragePath: 'fakeStoragePath'
      },
      [['mnemonic', zanoPhrase, true]],
      ['mnemonic']
    )
  ),
  {
    pluginId: 'zano',
    label: 'passphrase',
    keys: {
      zanoMnemonic: zanoPhrase,
      zanoPassphrase: 'correct horse',
      zanoStoragePath: 'fakeStoragePath'
    },
    parts: [
      ['mnemonic', zanoPhrase, true],
      ['passphrase', 'correct horse', true]
    ]
  }
]

const currentHeight = 3000000

async function makeTools(pluginId: PluginId): Promise<EdgeCurrencyTools> {
  const fakeIo = makeFakeIo()
  const plugin = edgeCorePlugins[pluginId]({
    infoPayload: {},
    initOptions: {},
    io: fakeIo,
    log: fakeLog,
    nativeIo: {
      monero: {
        callMonero: async () =>
          JSON.stringify({
            publicSpendKey: 'fakeSpendKeyPublic',
            secretSpendKey: 'fakeSpendKeyPrivate'
          })
      },
      piratechain: { getLatestNetworkHeight: async () => currentHeight },
      zano: { documentDirectory: '/fake/documents' },
      zcash: { Tools: { getBirthdayHeight: async () => currentHeight } }
    },
    pluginDisklet: fakeIo.disklet
  })
  return await plugin.makeCurrencyTools()
}

async function getParts(
  tools: EdgeCurrencyTools,
  pluginId: string,
  keys: JsonObject
): Promise<EdgeDisplayKeyPart[]> {
  const parts = await tools.getDisplayPrivateKeyParts?.({
    id: 'fakeId',
    type: `wallet:${pluginId}`,
    keys
  })
  if (parts == null) throw new Error(`${pluginId} has no private key parts`)
  return parts
}

async function importKeys(
  tools: EdgeCurrencyTools,
  value: string,
  opts?: JsonObject
): Promise<JsonObject> {
  if (tools.importPrivateKey == null) throw new Error('No importPrivateKey')
  return await tools.importPrivateKey(value, opts)
}

describe('getDisplayPrivateKeyParts', function () {
  // The first use of each plugin compiles its tools module:
  this.timeout(30000)

  it('exists for every plugin', async function () {
    for (const pluginId of Object.keys(edgeCorePlugins) as PluginId[]) {
      const tools = await makeTools(pluginId)
      assert.isFunction(tools.getDisplayPrivateKeyParts, pluginId)
    }
  })

  for (const fixture of fixtures) {
    const { imports = {}, keys, label, pluginId, publicKey } = fixture
    const type = `wallet:${pluginId}`

    // Hex keys give lowercase EVM addresses, and phrases checksummed ones:
    const normalize = (address: string): string =>
      address.startsWith('0x') ? address.toLowerCase() : address

    it(`${pluginId} (${label}) returns bare named values`, async function () {
      const tools = await makeTools(pluginId)
      const parts = await getParts(tools, pluginId, keys)

      assert.deepEqual(
        parts,
        fixture.parts.map(([name, value, secret]) => ({ name, value, secret }))
      )
      assert.equal(new Set(parts.map(part => part.name)).size, parts.length)
      for (const { value } of parts) {
        assert.notMatch(value, /\n|:|phrase|\bkey\b|height|version/i)
      }
    })

    if (publicKey != null) {
      it(`${pluginId} (${label}) has the expected address`, async function () {
        const tools = await makeTools(pluginId)
        const publicKeys = await tools.derivePublicKey({
          id: 'fakeId',
          type,
          keys
        })
        assert.equal(publicKeys.publicKey, publicKey)
      })
    }

    for (const name of Object.keys(imports)) {
      it(`${pluginId} (${label}) imports its ${name}`, async function () {
        const tools = await makeTools(pluginId)
        const parts = await getParts(tools, pluginId, keys)
        const value = parts.find(part => part.name === name)?.value ?? ''

        const imported = await importKeys(tools, value)
        const publicKeys = await tools.derivePublicKey({
          id: 'fakeId',
          type,
          keys: imported
        })
        assert.equal(normalize(publicKeys.publicKey), normalize(imports[name]))
      })
    }
  }

  it('rejects a Sui wallet with no keys', async function () {
    const tools = await makeTools('sui')
    const error = await getParts(tools, 'sui', {}).catch(
      (error: unknown) => error
    )
    assert.instanceOf(error, Error)
    assert.equal(error.message, 'NoPrivateKey')
  })

  // These plugins derive public keys in native code, so check what the
  // import stores instead:
  for (const pluginId of ['zcash', 'piratechain', 'monero'] as const) {
    it(`${pluginId} imports its phrase and birthday`, async function () {
      const fixture = fixtures.find(item => item.pluginId === pluginId)
      if (fixture == null) throw new Error('No fixture')
      const tools = await makeTools(pluginId)
      // Monero asks a server for the height:
      if (pluginId === 'monero') {
        Object.assign(tools, { getBlockCount: async () => currentHeight })
      }

      const [mnemonic, birthday] = await getParts(tools, pluginId, fixture.keys)
      const imported = await importKeys(tools, mnemonic.value, {
        birthdayHeight: birthday.value
      })
      assert.deepEqual({ ...fixture.keys, ...imported }, fixture.keys)
      assert.includeMembers(Object.values(imported), [mnemonic.value, 2000000])
    })
  }

  it('zano imports its phrase and passphrase', async function () {
    const calls: string[][] = []
    const tools = await makeTools('zano')
    Object.assign(tools, {
      zano: {
        init: async () => {},
        getSeedPhraseInfo: async (...args: string[]) => {
          calls.push(args)
          return { error_code: 'OK', response_data: { address: 'fakeAddress' } }
        }
      }
    })

    const [mnemonic, passphrase] = await getParts(tools, 'zano', {
      zanoMnemonic: zanoPhrase,
      zanoPassphrase: 'correct horse',
      zanoStoragePath: 'fakeStoragePath'
    })
    const imported = await importKeys(tools, mnemonic.value, {
      passphrase: passphrase.value
    })
    assert.equal(imported.zanoMnemonic, zanoPhrase)
    assert.equal(imported.zanoPassphrase, 'correct horse')
    assert.deepEqual(calls, [[zanoPhrase, 'correct horse']])
  })
})
