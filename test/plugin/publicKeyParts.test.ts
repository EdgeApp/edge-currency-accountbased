import { assert } from 'chai'
import { EdgeWalletInfo, JsonObject } from 'edge-core-js'
import { describe, it } from 'mocha'

import edgeCorePlugins from '../../src/index'
import { makeFakeTools, PluginId } from '../fake/makeFakeTools'

interface Fixture {
  pluginId: PluginId
  label: string

  /** The stored public keys. */
  keys: JsonObject

  /**
   * What `getDisplayPublicKey` returns. The app hashes this string to look for
   * exposed keys, so changing any byte breaks that check without an error.
   */
  display: string

  /** Each expected part as name, value and secret, in order. */
  parts: Array<[string, string, boolean]>
}

/** A fixture whose stored `publicKey` is the whole display string. */
const single = (
  pluginId: PluginId,
  name: 'address' | 'publicKey',
  publicKey: string
): Fixture => ({
  pluginId,
  label: name,
  keys: { publicKey },
  display: publicKey,
  parts: [[name, publicKey, false]]
})

// These all come from public test phrases, which are never funded:
const cosmosAddress = 'cosmos19rl4cm2hmr8afy4kldpxz3fka4jguq0auqdal4'
const cosmosPublicKey =
  '024F4E2AD99C34D60B9BA6283C9431A8418AF8673212961F97A77B6377FCD05B62'
const thorAddress = 'thor1gm00vwsfcp48enm4uv9e5dhm37jtd0ye27wrx0'
const thorPublicKey =
  '02205C476A22D5FE10B74489DB9479D0E36E25A32DA393A771FCF12380136A451F'
const cardanoAddress =
  'addr1qyqt0pru382hy9vjlsxv3ye02z50sfvt8xunscg5pgden77z73dpdfng2ctw2ekqplqgrljelz7h4dneac27nn3qx3rqrhqvwd'
const cardanoRootKey =
  'xpub12x4pmjkxxf95rjccfcn43x3q3dl3e9quvg8purgsg9xf0xvf5lpve3pzf8shnpxyfnecpdyf7ck907zq38s4qfzm7jwyxmgtjuyutrcys773v'
const tezosAddress = 'tz1Y1TaZzMBqdehUhMGg27PKXMnAjg3hehSJ'
const tezosPublicKey = 'edpktsPPJTD8uN1ENbCYJYsjZi5tH5nAjw1XbpfPAvoVnsietgQKyw'
const filecoinAddress = 'f1g3kf2gdojxpf4oa7zqd3faejk3cr4rqczu6wbeq'
const filecoinXpub =
  'xpub6Cg9t7UnuoPuF9CUcnx46d9ZyrEnp85LYz4hySCUdJbS15YfDU2ad9Xkz36F4z2LV3vCWu2AkPpSiqvQDHQNQkoVfBVLXrrVxkMkij3hTYa'
const eosActiveKey = 'EOS6MRyAjQq8ud7hVNYcfnVPJqcVpscN5So8BhtHuGYqET5GDW5CV'
const eosOwnerKey = 'EOS6UUbAGbTLLWfY2gAc8XmjGBz2c7WT4fYB5r1L1aHDwAY88ujex'

const fixtures: Fixture[] = [
  single('ethereum', 'address', '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'),
  single('tron', 'address', 'TUEZSdKsoDHQMeZwihtdoBiN46zxhGWYdH'),
  single(
    'polkadot',
    'address',
    '14HKDhPM8fr6JB9yk9TGZTsBUdk8WJq1AiMbi1YAzUarv1Jp'
  ),
  single(
    'liberland',
    'address',
    '5FM25N8HGtacre9TnWQGRK32d1kUp1Gs6Dd7YiYpSPZLjmj6'
  ),
  single('solana', 'address', 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'),
  single(
    'stellar',
    'address',
    'GB3JDWCQJCWMJ3IILWIGDTQJJC5567PGVEVXSCVPEQOTDN64VJBDQBYX'
  ),
  single('ripple', 'address', 'rKxpJQ6hLWYbo7p1oo7WHjrcrRFv1TUQeC'),
  single(
    'algorand',
    'address',
    'HNVCPPGOW2SC2YVDVDICU3YNONSTEFLXDXREHJR2YBEKDC2Z3IUZSC6YGI'
  ),
  single('binance', 'address', 'bnb127rvxqkcvzcfc6akfd7t90y9etdpdvk622znhs'),
  single(
    'hedera',
    'publicKey',
    '302a300506032b65700321001a1f3d0bd6d741e2c583cecdcda4dede5a6227bcc9a2e72b091ff72a564cfc2b'
  ),
  single(
    'ton',
    'publicKey',
    'ABBD2A1C784A6086850C172BCC7D56208E4DEA0A51B9389BA21D174FF864C17A'
  ),
  single('sui', 'publicKey', 'kAtNge7Oo98vdLFCAMT0zz9Jr6ynpjT/0s9v+Cva7PI='),
  single(
    'fio',
    'publicKey',
    'FIO87wawwaniQzqWPmNaCqGkiUNmCAhq9PiGUVNKKjRMTYgoBfKYa'
  ),
  {
    pluginId: 'cosmoshub',
    label: 'address and public key',
    keys: { bech32Address: cosmosAddress, publicKey: cosmosPublicKey },
    display: cosmosPublicKey,
    parts: [
      ['address', cosmosAddress, false],
      ['publicKey', cosmosPublicKey, false]
    ]
  },
  {
    pluginId: 'thorchainrune',
    label: 'address and public key',
    keys: { bech32Address: thorAddress, publicKey: thorPublicKey },
    display: thorPublicKey,
    parts: [
      ['address', thorAddress, false],
      ['publicKey', thorPublicKey, false]
    ]
  },
  {
    pluginId: 'cardano',
    label: 'address and root key',
    keys: { bech32Address: cardanoAddress, publicKey: cardanoRootKey },
    display: cardanoRootKey,
    parts: [
      ['address', cardanoAddress, false],
      ['rootPublicKey', cardanoRootKey, true]
    ]
  },
  {
    pluginId: 'tezos',
    label: 'address and public key',
    keys: { publicKey: tezosAddress, publicKeyEd: tezosPublicKey },
    display: tezosAddress,
    parts: [
      ['address', tezosAddress, false],
      ['publicKey', tezosPublicKey, false]
    ]
  },
  {
    pluginId: 'filecoin',
    label: 'address and account xpub',
    keys: { address: filecoinAddress, publicKey: filecoinXpub },
    display: filecoinXpub,
    parts: [
      ['address', filecoinAddress, false],
      ['accountXpub', filecoinXpub, true]
    ]
  },
  ...(['eos', 'telos', 'wax'] as const).flatMap((pluginId): Fixture[] => [
    {
      pluginId,
      label: 'owner and active keys',
      keys: { publicKey: eosActiveKey, ownerPublicKey: eosOwnerKey },
      display: `owner publicKey\n${eosOwnerKey}\n\nactive publicKey\n${eosActiveKey}\n\n`,
      parts: [
        ['activePublicKey', eosActiveKey, false],
        ['ownerPublicKey', eosOwnerKey, false]
      ]
    },
    {
      pluginId,
      label: 'active key only',
      keys: { publicKey: eosActiveKey },
      display: `active publicKey\n${eosActiveKey}\n\n`,
      parts: [['activePublicKey', eosActiveKey, false]]
    }
  ]),
  {
    pluginId: 'monero',
    label: 'address and view keys',
    keys: {
      moneroAddress: 'fakeAddress',
      moneroViewKeyPrivate: 'fakeViewPrivate',
      moneroViewKeyPublic: 'fakeViewPublic',
      moneroSpendKeyPublic: 'fakeSpendPublic'
    },
    display: 'fakeViewPrivate',
    parts: [
      ['address', 'fakeAddress', false],
      ['privateViewKey', 'fakeViewPrivate', true],
      ['publicViewKey', 'fakeViewPublic', false],
      ['publicSpendKey', 'fakeSpendPublic', false]
    ]
  },
  {
    pluginId: 'zcash',
    label: 'viewing key',
    keys: { birthdayHeight: 2000000, publicKey: 'uviewFake' },
    display: 'uviewFake',
    parts: [
      ['viewingKey', 'uviewFake', true],
      ['birthdayHeight', '2000000', false]
    ]
  },
  {
    pluginId: 'piratechain',
    label: 'viewing key',
    keys: { birthdayHeight: 2000000, publicKey: 'zxviewsFake' },
    display: 'zxviewsFake',
    parts: [
      ['viewingKey', 'zxviewsFake', true],
      ['birthdayHeight', '2000000', false]
    ]
  },
  {
    // Keys derived where the native module is missing have no viewing key:
    pluginId: 'piratechain',
    label: 'empty viewing key',
    keys: { birthdayHeight: 2000000, publicKey: '' },
    display: '',
    parts: [['birthdayHeight', '2000000', false]]
  },
  {
    pluginId: 'piratechain',
    label: 'no stored keys',
    keys: {},
    display: '',
    parts: []
  }
]

const makeWalletInfo = (
  pluginId: PluginId,
  keys: JsonObject
): EdgeWalletInfo => ({ id: 'fakeId', type: `wallet:${pluginId}`, keys })

describe('getDisplayPublicKeyParts', function () {
  // The first use of each plugin compiles its tools module:
  this.timeout(30000)

  it('exists for every plugin except zano', async function () {
    for (const pluginId of Object.keys(edgeCorePlugins) as PluginId[]) {
      const tools = await makeFakeTools(pluginId)
      if (pluginId === 'zano') {
        // The core must fall back to the engine, which has the view key:
        assert.isUndefined(tools.getDisplayPublicKeyParts)
        assert.isUndefined(tools.getDisplayPublicKey)
      } else {
        assert.isFunction(tools.getDisplayPublicKeyParts, pluginId)
      }
    }
  })

  for (const { display, keys, label, parts, pluginId } of fixtures) {
    it(`${pluginId} (${label}) returns bare named values`, async function () {
      const tools = await makeFakeTools(pluginId)
      const actual = await tools.getDisplayPublicKeyParts?.(
        makeWalletInfo(pluginId, keys)
      )

      assert.deepEqual(
        actual,
        parts.map(([name, value, secret]) => ({ name, value, secret }))
      )
      assert.equal(new Set(parts.map(([name]) => name)).size, parts.length)
      for (const [, value] of parts) assert.notMatch(value, /\s|:/)
    })

    it(`${pluginId} (${label}) keeps its display string`, async function () {
      const tools = await makeFakeTools(pluginId)
      assert.equal(
        await tools.getDisplayPublicKey?.(makeWalletInfo(pluginId, keys)),
        display
      )
    })
  }
})
