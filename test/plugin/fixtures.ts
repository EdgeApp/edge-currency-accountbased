import type edgeCorePlugins from '../../src/index'
import { fakeNativeAddresses } from '../fake/fakeNativeIo'

export default [
  {
    pluginId: 'binance',
    WALLET_TYPE: 'wallet:binance',
    'Test Currency code': 'BNB',
    key: [
      39, 190, 34, 129, 208, 32, 145, 88, 191, 217, 226, 98, 183, 16, 52, 150,
      52, 53, 31, 137, 164, 40, 236, 146, 128, 107, 129, 59, 192, 240, 40, 238
    ],
    mnemonic:
      'chicken valve parrot park animal proof youth detail glance review artwork cluster drive more charge lunar uncle neglect brain act rose job photo spot',
    xpub: 'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
    key_length: 64,
    'invalid key name': {
      type: 'wallet:binance',
      keys: { stellarKeyz: '12345678abcd' }
    },
    'invalid wallet type': {
      type: 'wallet:stellarz',
      keys: { stellarKeyz: '12345678abcd' }
    },
    parseUri: {
      'address only': [
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv'
      ],
      'invalid address': [
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv1',
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695lu',
        'tnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv'
      ],
      'uri address': [
        'binance:bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv'
      ],
      'uri address with amount': [
        'binance:bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv?amount=12.34567',
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
        '1234567000',
        'BNB'
      ],
      'uri address with unique identifier': [
        'binance:bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv?memo=123456700',
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
        'BNB',
        '123456700'
      ],
      'uri address with unique identifier and without network prefix': [
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv?memo=123456700',
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
        'BNB',
        '123456700'
      ],
      'uri address with amount & label': [
        'binance:bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv?amount=12.34567&label=Johnny%20Binance',
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
        '1234567000',
        'BNB',
        'Johnny Binance'
      ],
      'uri address with amount, label & message': [
        'binance:bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv?amount=12.34567&label=Johnny%20Binance&message=Hellow%20Binance%20World',
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
        '1234567000',
        'BNB',
        'Johnny Binance',
        'Hello Binance World'
      ],
      'uri address with unsupported param': [
        'binance:bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv?amount=12.34567&unsupported=I%20am%20unsupported',
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
        '1234567000',
        'BNB'
      ],
      'RenBrige Gateway uri address': {
        args: ['binance://bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv'],
        output: {
          publicAddress: 'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
          metadata: {
            gateway: true
          }
        }
      },
      'RenBrige Gateway uri address with amount, label & message': {
        args: [
          'binance://bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv?amount=12.34567&label=Johnny%20Binance&message=Hello%20World,%20I%20miss%20you%20!'
        ],
        output: {
          publicAddress: 'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
          metadata: {
            name: 'Johnny Binance',
            notes: 'Hello World, I miss you !',
            gateway: true
          },
          nativeAmount: '1234567000',
          currencyCode: 'BNB'
        }
      }
    },
    encodeUri: {
      'address only': [
        {
          publicAddress: 'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv'
        },
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv'
      ],
      'weird address': [
        {
          publicAddress: 'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv'
        },
        'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv'
      ],
      'invalid address': [
        { publicAddress: 'bnt1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv' },
        { publicAddress: 'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695lu' },
        { publicAddress: 'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luvw' }
      ],
      'address & amount': [
        {
          publicAddress: 'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
          nativeAmount: '12345678000000'
        },
        'binance:bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv?amount=123456.78'
      ],
      'address, amount, and label': [
        {
          publicAddress: 'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
          nativeAmount: '12300',
          currencyCode: 'BNB',
          label: 'Johnny Ripple'
        },
        'binance:bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv?amount=0.000123&label=Johnny%20Ripple'
      ],
      'address, amount, label, & message': [
        {
          publicAddress: 'bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv',
          nativeAmount: '12300',
          currencyCode: 'BNB',
          label: 'Johnny Ripple',
          message: 'Hello World, I miss you !'
        },
        'binance:bnb1ytwkmhg4k3zqzqwfuyeqr7cxs2xzlrgx695luv?amount=0.000123&label=Johnny%20Ripple&message=Hello%20World,%20I%20miss%20you%20!'
      ]
    }
  },
  {
    pluginId: 'stellar',
    WALLET_TYPE: 'wallet:stellar',
    'Test Currency code': 'XLM',
    key: [
      39, 190, 34, 129, 208, 32, 145, 88, 191, 217, 226, 98, 183, 16, 52, 150,
      52, 53, 31, 137, 164, 40, 236, 146, 128, 107, 129, 59, 192, 240, 40, 238
    ],
    xpub: 'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
    key_length: 56,
    'invalid key name': {
      type: 'wallet:stellar',
      keys: { stellarKeyz: '12345678abcd' }
    },
    'invalid wallet type': {
      type: 'wallet:stellarz',
      keys: { stellarKeyz: '12345678abcd' }
    },
    parseUri: {
      'address only': [
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5'
      ],
      'invalid address': [
        'dDUHWCM6NMEVYZKLPJBS45H5OFRVUO4KOIVBIGWZEPMZUOTHBGOL5FAD',
        'GDUHWCM6NMEVYZKLPJBS45H5OFRVUO4KOIVBIGWZEPMZUOTHBGOL5FA',
        'GDUHWCN6NMEVYZKLPJBS45H5OFRVUO4KOIVBIGWZEPMZUOTHBGOL5FAD'
      ],
      'uri address': [
        'web+stellar:pay?destination=GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5'
      ],
      'uri address with amount': [
        'web+stellar:pay?destination=GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5&amount=12345.6789',
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
        '123456789000',
        'XLM'
      ],
      'uri address with unique identifier': [
        'web+stellar:pay?destination=GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5&memo=123456789&memo_type=MEMO_ID',
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
        'XLM',
        '123456789'
      ],
      'uri address with unique identifier and without network prefix': [
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5?memo=123456789&memo_type=MEMO_ID',
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
        'XLM',
        '123456789'
      ],
      'uri address with amount & label': [
        'web+stellar:pay?destination=GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5&amount=1234.56789&label=Johnny%20Ripple',
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
        '12345678900',
        'XLM',
        'Johnny Ripple'
      ],
      'uri address with amount, label & message': [
        'web+stellar:pay?destination=GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5&amount=1234.56789&label=Johnny%20Ripple&msg=Hello%20World,%20I%20miss%20you%20!',
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
        '12345678900',
        'XLM',
        'Johnny Ripple',
        'Hello World, I miss you !'
      ],
      'uri address with unsupported param': [
        'web+stellar:pay?destination=GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5&unsupported=helloworld&amount=12345.6789',
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
        '123456789000',
        'XLM'
      ]
    },
    encodeUri: {
      'address only': [
        {
          publicAddress:
            'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5'
        },
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5'
      ],
      'weird address': [
        {
          publicAddress:
            'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5'
        },
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5'
      ],
      'invalid address': [
        { publicAddress: 'rf1GeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn' },
        { publicAddress: 'sf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn' },
        { publicAddress: 'rf1BiGeXwwQol8Z2ueFYTEXSwuJYfV2Jpn' }
      ],
      'address & amount': [
        {
          publicAddress:
            'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
          nativeAmount: '1234567800000'
        },
        'web+stellar:pay?destination=GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5&amount=123456.78'
      ],
      'address, amount, and label': [
        {
          publicAddress:
            'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
          nativeAmount: '1230',
          currencyCode: 'XLM',
          label: 'Johnny Ripple'
        },
        'web+stellar:pay?destination=GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5&amount=0.000123&label=Johnny%20Ripple'
      ],
      'address, amount, label, & message': [
        {
          publicAddress:
            'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
          nativeAmount: '1230',
          currencyCode: 'XLM',
          label: 'Johnny Ripple',
          message: 'Hello World, I miss you !'
        },
        'web+stellar:pay?destination=GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5&amount=0.000123&label=Johnny%20Ripple&msg=Hello%20World,%20I%20miss%20you%20!'
      ]
    }
  },
  {
    pluginId: 'ripple',
    WALLET_TYPE: 'wallet:ripple',
    'Test Currency code': 'XRP',
    key: [
      39, 190, 34, 129, 208, 32, 145, 88, 191, 217, 226, 98, 183, 16, 52, 150,
      52, 53, 31, 137, 164, 40, 236, 146, 128, 107, 129, 59, 192, 240, 40, 238
    ],
    mnemonic:
      'chicken valve parrot park animal proof youth detail glance review artwork cluster drive more charge lunar uncle neglect brain act rose job photo spot',
    xpub: 'rM4832TJYm61rUee1aRbFXbvMPwsUF2EMz',
    key_length: 31,
    'invalid key name': {
      type: 'wallet:ripple',
      keys: { rippleKeyz: '12345678abcd' }
    },
    'invalid wallet type': {
      type: 'shitcoin',
      keys: { rippleKey: '12345678abcd' }
    },
    parseUri: {
      'address only': [
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn'
      ],
      'invalid address': [
        'sf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2JpnJ',
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2lpn'
      ],
      'uri address': [
        'ripple:rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn'
      ],
      'uri address with amount': [
        'ripple:rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn?amount=12345.6789',
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
        '12345678900',
        'XRP'
      ],
      'uri address with unique identifier': [
        'ripple:rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn?dt=123456789',
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
        'XRP',
        '123456789'
      ],
      'uri address with unique identifier and without network prefix': [
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn?dt=123456789',
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
        'XRP',
        '123456789'
      ],
      'uri address with amount & label': [
        'ripple:rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn?amount=1234.56789&label=Johnny%20Ripple',
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
        '1234567890',
        'XRP',
        'Johnny Ripple'
      ],
      'uri address with amount, label & message': [
        'ripple:rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn?amount=1234.56789&label=Johnny%20Ripple&message=Hello%20World,%20I%20miss%20you%20!',
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
        '1234567890',
        'XRP',
        'Johnny Ripple',
        'Hello World, I miss you !'
      ],
      'uri address with unsupported param': [
        'ripple:rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn?unsupported=helloworld&amount=12345.6789',
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
        '12345678900',
        'XRP'
      ]
    },
    encodeUri: {
      'address only': [
        { publicAddress: 'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn' },
        'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn'
      ],
      'weird address': [
        { publicAddress: 'rmUSRn9LEnaHztzm13ZGAeAvy48A4r7u9' },
        'rmUSRn9LEnaHztzm13ZGAeAvy48A4r7u9'
      ],
      'invalid address': [
        { publicAddress: 'rf1GeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn' },
        { publicAddress: 'sf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn' },
        { publicAddress: 'rf1BiGeXwwQol8Z2ueFYTEXSwuJYfV2Jpn' }
      ],
      'address & amount': [
        {
          publicAddress: 'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
          nativeAmount: '123456780000'
        },
        'ripple:rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn?amount=123456.78'
      ],
      'address, amount, and label': [
        {
          publicAddress: 'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
          nativeAmount: '123',
          currencyCode: 'XRP',
          label: 'Johnny Ripple'
        },
        'ripple:rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn?amount=0.000123&label=Johnny%20Ripple'
      ],
      'address, amount, label, & message': [
        {
          publicAddress: 'rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn',
          nativeAmount: '123',
          currencyCode: 'XRP',
          label: 'Johnny Ripple',
          message: 'Hello World, I miss you !'
        },
        'ripple:rf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn?amount=0.000123&label=Johnny%20Ripple&message=Hello%20World,%20I%20miss%20you%20!'
      ]
    }
  },
  {
    /*
    abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about m/44'/461'/0'/0/0
    f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq

    room soda device label bicycle hill fork nest lion knee purpose hen m/44'/461'/0'/0/0
    f1l5o3gou4vzh2v6wagaan7mvomwa7tlwrpndxhya 
    */
    pluginId: 'filecoin',
    WALLET_TYPE: 'wallet:filecoin',
    'Test Currency code': 'FIL',
    key: [
      39, 190, 34, 129, 208, 32, 145, 88, 191, 217, 226, 98, 183, 16, 52, 150,
      52, 53, 31, 137, 164, 40, 236, 146, 128, 107, 129, 59, 192, 240, 40, 238
    ],
    mnemonic:
      'room soda device label bicycle hill fork nest lion knee purpose hen',
    xpub: 'xpub6C6UdTHYiyFsD5m3LtRpvuSHXxNE2e3CiVYwhztwVFR9AHGUveisJnr75hvyW18uTT6Qi2HwkXyoZcM8gNPi8C887DoqmrvmtFTFrqitGHg', // m/44'/461'/0'
    key_length: 64,
    'invalid key name': {
      type: 'wallet:filecoin',
      keys: { filecoinKeyz: '12345678abcd' }
    },
    'invalid wallet type': {
      type: 'shitcoin',
      keys: { filecoinKey: '12345678abcd' }
    },
    parseUri: {
      'address only': [
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq',
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq'
      ],
      'address with provided currency code': {
        args: ['f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq', 'USDC'],
        output: {
          publicAddress: 'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq'
        }
      },
      'checksum address only': [
        '0x3C40cbb7F82A7E1bc83C4E3E98590b19e0e1bf07',
        '0x3C40cbb7F82A7E1bc83C4E3E98590b19e0e1bf07'
      ],
      'invalid checksum address only': [
        '0x3C40cbb7F82A7E1bc83C4E3E98590b19e0e1Bf07'
      ],
      'invalid address': [
        '0x466d506cd7fbcd29a06015da03f0de814df050ez',
        '0466d506cd7fbcd29a06015da03f0de814df050ee',
        '0x466d506cd7fbcd29a06015da03f0de814df050ee1'
      ],
      'uri address': [
        'filecoin:f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq',
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq'
      ],
      'uri address with amount': [
        'filecoin:f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq?amount=12345.6789',
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq',
        '12345678900000000000000',
        'FIL'
      ],
      'uri address with unique identifier': [
        'filecoin:f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq?dt=123456789',
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq',
        'FIL'
      ],
      'uri address with unique identifier and without network prefix': [
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq?dt=123456789',
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq',
        'FIL'
      ],
      'uri address with amount & label': [
        'filecoin:f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq?amount=1234.56789&label=Johnny%20Ripple',
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq',
        '1234567890000000000000',
        'FIL',
        'Johnny Ripple'
      ],
      'uri address with amount, label & message': [
        'filecoin:f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq?amount=1234.56789&label=Johnny%20Ripple&message=Hello%20World,%20I%20miss%20you%20!',
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq',
        '1234567890000000000000',
        'FIL',
        'Johnny Ripple',
        'Hello World, I miss you !'
      ],
      'uri address with unsupported param': [
        'filecoin:f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq?unsupported=helloworld&amount=12345.6789',
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq',
        '12345678900000000000000',
        'FIL'
      ]
    },
    encodeUri: {
      'address only': [
        { publicAddress: 'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq' },
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq'
      ],
      'weird address': [
        { publicAddress: 'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq' },
        'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq'
      ],
      'invalid address': [
        { publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122az' },
        { publicAddress: '04b6b3bcbc16a5fb6a20301d650f8def513122a8' },
        { publicAddress: 'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhqa' }
      ],
      'address & amount': [
        {
          publicAddress: 'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq',
          nativeAmount: '123456780000'
        },
        'filecoin:f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq?amount=0.00000012345678'
      ],
      'address, amount, and label': [
        {
          publicAddress: 'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq',
          nativeAmount: '123000000000000',
          currencyCode: 'FIL',
          label: 'Johnny Filecoin'
        },
        'filecoin:f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq?amount=0.000123&label=Johnny%20Filecoin'
      ],
      'address, amount, label, & message': [
        {
          publicAddress: 'f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq',
          nativeAmount: '123000000000000',
          currencyCode: 'FIL',
          label: 'Johnny Filecoin',
          message: 'Hello World, I miss you !'
        },
        'filecoin:f1qode47ievxlxzk6z2viuovedabmn3tq6t57uqhq?amount=0.000123&label=Johnny%20Filecoin&message=Hello%20World,%20I%20miss%20you%20!'
      ]
    }
  },
  {
    pluginId: 'ethereum',
    WALLET_TYPE: 'wallet:ethereum',
    'Test Currency code': 'ETH',
    key: [
      39, 190, 34, 129, 208, 32, 145, 88, 191, 217, 226, 98, 183, 16, 52, 150,
      52, 53, 31, 137, 164, 40, 236, 146, 128, 107, 129, 59, 192, 240, 40, 238
    ],
    mnemonic:
      'room soda device label bicycle hill fork nest lion knee purpose hen',
    xpub: '0x21D45Fd06e291C49AbFa135460DE827b6579Cef5',
    key_length: 64,
    'invalid key name': {
      type: 'wallet:ethereum',
      keys: { ethereumKeyz: '12345678abcd' }
    },
    'invalid wallet type': {
      type: 'shitcoin',
      keys: { ethereumKey: '12345678abcd' }
    },
    parseUri: {
      'address only': [
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8'
      ],
      'address with provided currency code': {
        args: ['0x04b6b3bcbc16a5fb6a20301d650f8def513122a8', 'USDC'],
        output: {
          publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8'
        }
      },
      'checksum address only': [
        '0x3C40cbb7F82A7E1bc83C4E3E98590b19e0e1bf07',
        '0x3c40cbb7f82a7e1bc83c4e3e98590b19e0e1bf07'
      ],
      'invalid checksum address only': [
        '0x3C40cbb7F82A7E1bc83C4E3E98590b19e0e1Bf07'
      ],
      'invalid address': [
        '0x466d506cd7fbcd29a06015da03f0de814df050ez',
        '0466d506cd7fbcd29a06015da03f0de814df050ee',
        '0x466d506cd7fbcd29a06015da03f0de814df050ee1'
      ],
      'uri address': [
        'ethereum:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8'
      ],
      'uri address with amount': [
        'ethereum:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=12345.6789',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '12345678900000000000000',
        'ETH'
      ],
      'uri address with unique identifier': [
        'ethereum:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?dt=123456789',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        'ETH'
      ],
      'uri address with unique identifier and without network prefix': [
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?dt=123456789',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        'ETH'
      ],
      'uri address with amount & label': [
        'ethereum:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=1234.56789&label=Johnny%20Ripple',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '1234567890000000000000',
        'ETH',
        'Johnny Ripple'
      ],
      'uri address with amount, label & message': [
        'ethereum:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=1234.56789&label=Johnny%20Ripple&message=Hello%20World,%20I%20miss%20you%20!',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '1234567890000000000000',
        'ETH',
        'Johnny Ripple',
        'Hello World, I miss you !'
      ],
      'uri address with unsupported param': [
        'ethereum:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?unsupported=helloworld&amount=12345.6789',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '12345678900000000000000',
        'ETH'
      ],
      'uri eip681 payment address': {
        args: ['ethereum:0xf5d81254c269a1e984044e4d542adc07bf18c541?value=123'],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541',
          nativeAmount: '123'
        }
      },
      'uri eip681 payment address with pay prefix': {
        args: [
          'ethereum:pay-0xf5d81254c269a1e984044e4d542adc07bf18c541?value=123'
        ],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541',
          nativeAmount: '123'
        }
      },
      'uri eip681 payment address with chainId': {
        args: ['ethereum:0xf5d81254c269a1e984044e4d542adc07bf18c541@0x1'],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541'
        }
      },
      'uri eip681 payment address with decimal chainId': {
        args: ['ethereum:0xf5d81254c269a1e984044e4d542adc07bf18c541@1'],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541'
        }
      },
      'uri eip681 payment address with pay prefix and chainId': {
        args: ['ethereum:pay-0xf5d81254c269a1e984044e4d542adc07bf18c541@0x1'],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541'
        }
      },
      'uri eip681 payment address with pay prefix, chainId, and amount': {
        args: [
          'ethereum:pay-0xf5d81254c269a1e984044e4d542adc07bf18c541@0x1?value=123'
        ],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541',
          nativeAmount: '123'
        }
      },
      'uri eip681 payment address using scientific notation': {
        args: [
          'ethereum:0xf5d81254c269a1e984044e4d542adc07bf18c541?value=2.014e18'
        ],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541',
          nativeAmount: '2014000000000000000'
        }
      },
      'uri eip681 transfer contract invocation': {
        args: [
          'ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48/transfer?address=0xf5d81254c269a1e984044e4d542adc07bf18c541&uint256=2.014e6',
          'USDC'
        ],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541',
          nativeAmount: '2014000',
          currencyCode: 'USDC'
        }
      },
      'uri eip681 transfer contract invocation with decimal chainId': {
        args: [
          'ethereum:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48@1/transfer?address=0xf5d81254c269a1e984044e4d542adc07bf18c541&uint256=2.014e6',
          'USDC'
        ],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541',
          nativeAmount: '2014000',
          currencyCode: 'USDC'
        }
      },
      'RenBrige Gateway uri address': {
        args: ['ethereum://0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'],
        output: {
          publicAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
          metadata: {
            gateway: true
          }
        }
      },
      'RenBrige Gateway uri address with amount, label & message': {
        args: [
          'ethereum://0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48?amount=12345.6789&label=Johnny%20Ethereum&message=Hello%20World,%20I%20miss%20you%20!'
        ],
        output: {
          publicAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
          metadata: {
            name: 'Johnny Ethereum',
            notes: 'Hello World, I miss you !',
            gateway: true
          },
          nativeAmount: '12345678900000000000000',
          currencyCode: 'ETH'
        }
      }
    },
    encodeUri: {
      'address only': [
        { publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8' },
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8'
      ],
      'weird address': [
        { publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8' },
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8'
      ],
      'invalid address': [
        { publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122az' },
        { publicAddress: '04b6b3bcbc16a5fb6a20301d650f8def513122a8' },
        { publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8a' }
      ],
      'address & amount': [
        {
          publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
          nativeAmount: '123456780000'
        },
        'ethereum:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=0.00000012345678'
      ],
      'address, amount, and label': [
        {
          publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
          nativeAmount: '123000000000000',
          currencyCode: 'ETH',
          label: 'Johnny Ether'
        },
        'ethereum:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=0.000123&label=Johnny%20Ether'
      ],
      'address, amount, label, & message': [
        {
          publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
          nativeAmount: '123000000000000',
          currencyCode: 'ETH',
          label: 'Johnny Ether',
          message: 'Hello World, I miss you !'
        },
        'ethereum:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=0.000123&label=Johnny%20Ether&message=Hello%20World,%20I%20miss%20you%20!'
      ]
    }
  },
  {
    pluginId: 'rsk',
    WALLET_TYPE: 'wallet:rsk',
    'Test Currency code': 'RBTC',
    key: [
      50, 192, 187, 195, 192, 185, 27, 214, 12, 103, 95, 39, 42, 98, 19, 120,
      189, 200, 169, 242, 151, 116, 39, 138, 171, 229, 103, 252, 87, 185, 25,
      135
    ],
    mnemonic:
      'latin seat grit casual fold cluster soon buyer turn school human exhibit',
    xpub: '0xe38884FF92C9834DC3255D33b8662B80154a06Dd',
    key_length: 64,
    'invalid key name': {
      type: 'wallet:rsk',
      keys: { rskKeyz: '12345678abcd' }
    },
    'invalid wallet type': {
      type: 'shitcoin',
      keys: { rskKey: '12345678abcd' }
    },
    parseUri: {
      'address only': [
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8'
      ],
      'invalid address': [
        '0x466d506cd7fbcd29a06015da03f0de814df050ez',
        '0466d506cd7fbcd29a06015da03f0de814df050ee',
        '0x466d506cd7fbcd29a06015da03f0de814df050ee1'
      ],
      'uri address': [
        'rsk:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8'
      ],
      'uri address with amount': [
        'rsk:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=12345.6789',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '12345678900000000000000',
        'RBTC'
      ],
      'uri eip681 payment address with chainId': {
        args: ['rsk:0xf5d81254c269a1e984044e4d542adc07bf18c541@0x1E'],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541'
        }
      },
      'uri eip681 payment address with pay prefix and chainId': {
        args: ['ethereum:pay-0xf5d81254c269a1e984044e4d542adc07bf18c541@0x1E'],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541'
        }
      },
      'uri eip681 payment address with pay prefix, chainId, and amount': {
        args: [
          'ethereum:pay-0xf5d81254c269a1e984044e4d542adc07bf18c541@0x1E?value=123'
        ],
        output: {
          publicAddress: '0xf5d81254c269a1e984044e4d542adc07bf18c541',
          nativeAmount: '123'
        }
      },
      'uri address with unique identifier': [
        'rsk:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?dt=123456789',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        'RBTC'
      ],
      'uri address with unique identifier and without network prefix': [
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?dt=123456789',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        'RBTC'
      ],
      'uri address with amount & label': [
        'rsk:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=1234.56789&label=Johnny%20Ripple',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '1234567890000000000000',
        'RBTC',
        'Johnny Ripple'
      ],
      'uri address with amount, label & message': [
        'rsk:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=1234.56789&label=Johnny%20Ripple&message=Hello%20World,%20I%20miss%20you%20!',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '1234567890000000000000',
        'RBTC',
        'Johnny Ripple',
        'Hello World, I miss you !'
      ],
      'uri address with unsupported param': [
        'rsk:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?unsupported=helloworld&amount=12345.6789',
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
        '12345678900000000000000',
        'RBTC'
      ]
    },
    encodeUri: {
      'address only': [
        { publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8' },
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8'
      ],
      'weird address': [
        { publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8' },
        '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8'
      ],
      'invalid address': [
        { publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122az' },
        { publicAddress: '04b6b3bcbc16a5fb6a20301d650f8def513122a8' },
        { publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8a' }
      ],
      'address & amount': [
        {
          publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
          nativeAmount: '123456780000'
        },
        'rsk:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=0.00000012345678'
      ],
      'address, amount, and label': [
        {
          publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
          nativeAmount: '123000000000000',
          currencyCode: 'RBTC',
          label: 'Johnny Rootstock'
        },
        'rsk:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=0.000123&label=Johnny%20Rootstock'
      ],
      'address, amount, label, & message': [
        {
          publicAddress: '0x04b6b3bcbc16a5fb6a20301d650f8def513122a8',
          nativeAmount: '123000000000000',
          currencyCode: 'RBTC',
          label: 'Johnny Rootstock',
          message: 'Hello World, I miss you !'
        },
        'rsk:0x04b6b3bcbc16a5fb6a20301d650f8def513122a8?amount=0.000123&label=Johnny%20Rootstock&message=Hello%20World,%20I%20miss%20you%20!'
      ]
    }
  },
  {
    pluginId: 'fio',
    WALLET_TYPE: 'wallet:fio',
    'Test Currency code': 'FIO',
    key: [
      39, 190, 34, 129, 208, 32, 145, 88, 191, 217, 226, 98, 183, 16, 52, 150,
      52, 53, 31, 137, 164, 40, 236, 146, 128, 107, 129, 59, 192, 240, 40, 238
    ],
    xpub: 'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
    key_length: 51,
    'invalid key name': {
      type: 'wallet:fio',
      keys: {
        fioKeyz: '5KG4yxR4j1S1UFk4mGraAfGrWh7TS5uiJmhtkG4vPunFWg84wuP',
        mnemonic:
          'chicken valve parrot park animal proof youth detail glance review artwork cluster drive more charge lunar uncle neglect brain act rose job photo spot'
      }
    },
    'invalid wallet type': {
      type: 'wallet:fiox',
      keys: { fiokey: '5KG4yxR4j1S1UFk4mGraAfGrWh7TS5uiJmhtkG4vPunFWg84wuP' }
    },
    parseUri: {
      'address only': [
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z'
      ],
      'invalid address': [
        'FIOHWCM6NMEVYZKLPJBS45H5OFRVUO4KOIVBIGWZEPMZUOTHBGOL',
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
        'GDUHWCM6NMEVYZKLPJBS45H5OFRVUO4KOIVBIGWZEPMZUOTHBGOL5'
      ],
      'uri address': [
        'fio:FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z'
      ],
      'uri address with amount': [
        'fio:FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z?amount=12345.6789',
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
        '12345678900000',
        'FIO'
      ],
      'uri address with unique identifier': [
        'fio:FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z?memo=123456789&memo_type=MEMO_ID',
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
        'FIO'
      ],
      'uri address with unique identifier and without network prefix': [
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z?memo=123456789&memo_type=MEMO_ID',
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
        'FIO'
      ],
      'uri address with amount & label': [
        'fio:FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z?amount=1234.56789&label=Johnny%20Ripple',
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
        '1234567890000',
        'FIO',
        'Johnny Ripple'
      ],
      'uri address with amount, label & message': [
        'fio:FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z?amount=1234.56789&label=Johnny%20Ripple&msg=Hello%20World,%20I%20miss%20you%20!',
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
        '1234567890000',
        'FIO',
        'Johnny Ripple',
        'Hello World, I miss you !'
      ],
      'uri address with unsupported param': [
        'fio:FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z?unsupported=helloworld&amount=12345.6789',
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
        '12345678900000',
        'FIO'
      ]
    },
    encodeUri: {
      'address only': [
        {
          publicAddress: 'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z'
        },
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z'
      ],
      'weird address': [
        {
          publicAddress: 'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z'
        },
        'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z'
      ],
      'invalid address': [
        { publicAddress: 'rf1GeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn' },
        { publicAddress: 'sf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn' },
        { publicAddress: 'rf1BiGeXwwQol8Z2ueFYTEXSwuJYfV2Jpn' }
      ],
      'address & amount': [
        {
          publicAddress:
            'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
          nativeAmount: '1234567800000'
        },
        'fio:FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z?amount=1234.5678'
      ],
      'address, amount, and label': [
        {
          publicAddress:
            'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
          nativeAmount: '1230',
          currencyCode: 'FIO',
          label: 'Johnny Ripple'
        },
        'fio:FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z?amount=0.00000123&label=Johnny%20Ripple'
      ],
      'address, amount, label, & message': [
        {
          publicAddress:
            'FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z',
          nativeAmount: '1230',
          currencyCode: 'FIO',
          label: 'Johnny Ripple',
          message: 'Hello World, I miss you !'
        },
        'fio:FIO522SwA96CmFo2sZLuSUbhJmgHhb9reUheYCJd3JtrAnSsvGD5Z?amount=0.00000123&label=Johnny%20Ripple&message=Hello%20World,%20I%20miss%20you%20!'
      ]
    }
  },
  {
    pluginId: 'hedera',
    WALLET_TYPE: 'wallet:hedera',
    'Test Currency code': 'HBAR',
    key: [
      39, 190, 34, 129, 208, 32, 145, 88, 191, 217, 226, 98, 183, 16, 52, 150,
      52, 53, 31, 137, 164, 40, 236, 146, 128, 107, 129, 59, 192, 240, 40, 238
    ],
    xpub: '302a300506032b6570032100720c6934e5c1c79a0ec8c8de809071dd8142cad11bb299d1b711de1292259b69',
    mnemonic:
      'chicken valve parrot park animal proof youth detail glance review artwork cluster drive more charge lunar uncle neglect brain act rose job photo spot',
    key_length: 96,
    'invalid key name': {
      type: 'wallet:hedera',
      keys: {
        hederaKeyz: '5KG4yxR4j1S1UFk4mGraAfGrWh7TS5uiJmhtkG4vPunFWg84wuP',
        mnemonic:
          'chicken valve parrot park animal proof youth detail glance review artwork spot'
      }
    },
    'invalid wallet type': {
      type: 'wallet:hederax',
      keys: {
        hederakey:
          'ffd3dadf65d2fb2889f3a22de0aab48691ee8a3d3e0ea8a70c2b48482a08bb68'
      }
    },
    parseUri: {
      'address only': ['0.0.443395', '0.0.443395'],
      'invalid address': [
        'HBARHWCM6NMEVYZKLPJBS45H5OFRVUO4KOIVBIGWZEPMZUOTHBGOL',
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
        'GDUHWCM6NMEVYZKLPJBS45H5OFRVUO4KOIVBIGWZEPMZUOTHBGOL5'
      ],
      'uri address': ['hedera:0.0.443395', '0.0.443395'],
      'uri address with amount': [
        'hedera:0.0.443395?amount=12345.6789',
        '0.0.443395',
        '1234567890000',
        'HBAR'
      ],
      'uri address with unique identifier': [
        'hedera:0.0.443395?memo=123456789&memo_type=MEMO_ID',
        '0.0.443395',
        'HBAR'
      ],
      'uri address with unique identifier and without network prefix': [
        '0.0.443395?memo=123456789&memo_type=MEMO_ID',
        '0.0.443395',
        'HBAR'
      ],
      'uri address with amount & label': [
        'hedera:0.0.443395?amount=1234.56789&label=Johnny%20Ripple',
        '0.0.443395',
        '123456789000',
        'HBAR',
        'Johnny Ripple'
      ],
      'uri address with amount, label & message': [
        'hedera:0.0.443395?amount=1234.56789&label=Johnny%20Ripple&msg=Hello%20World,%20I%20miss%20you%20!',
        '0.0.443395',
        '123456789000',
        'HBAR',
        'Johnny Ripple',
        'Hello World, I miss you !'
      ],
      'uri address with unsupported param': [
        'hedera:0.0.443395?unsupported=helloworld&amount=12345.6789',
        '0.0.443395',
        '1234567890000',
        'HBAR'
      ]
    },
    encodeUri: {
      'address only': [
        {
          publicAddress: '0.0.443395'
        },
        '0.0.443395'
      ],
      'weird address': [
        {
          publicAddress: '0.0.443395'
        },
        '0.0.443395'
      ],
      'invalid address': [
        { publicAddress: 'rf1GeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn' },
        { publicAddress: 'sf1BiGeXwwQoi8Z2ueFYTEXSwuJYfV2Jpn' },
        { publicAddress: 'rf1BiGeXwwQol8Z2ueFYTEXSwuJYfV2Jpn' }
      ],
      'address & amount': [
        {
          publicAddress: '0.0.443395',
          nativeAmount: '123456780000'
        },
        'hedera:0.0.443395?amount=1234.5678'
      ],
      'address, amount, and label': [
        {
          publicAddress: '0.0.443395',
          nativeAmount: '1230',
          currencyCode: 'HBAR',
          label: 'Johnny Ripple'
        },
        'hedera:0.0.443395?amount=0.0000123&label=Johnny%20Ripple'
      ],
      'address, amount, label, & message': [
        {
          publicAddress: '0.0.443395',
          nativeAmount: '1230',
          currencyCode: 'HBAR',
          label: 'Johnny Ripple',
          message: 'Hello World, I miss you !'
        },
        'hedera:0.0.443395?amount=0.0000123&label=Johnny%20Ripple&message=Hello%20World,%20I%20miss%20you%20!'
      ]
    }
  },
  {
    pluginId: 'tron',
    WALLET_TYPE: 'wallet:tron',
    'Test Currency code': 'TRX',
    key: [
      39, 190, 34, 129, 208, 32, 145, 88, 191, 217, 226, 98, 183, 16, 52, 150,
      52, 53, 31, 137, 164, 40, 236, 146, 128, 107, 129, 59, 192, 240, 40, 238
    ],
    xpub: 'TJqRvtjz2ugL2MXXzdVUw7CW6NL1YBwfdv',
    mnemonic:
      'chicken valve parrot park animal proof youth detail glance review artwork cluster drive more charge lunar uncle neglect brain act rose job photo spot',
    key_length: 64,
    'invalid key name': {
      type: 'wallet:tron',
      keys: {
        tronKeyz: '5KG4yxR4j1S1UFk4mGraAfGrWh7TS5uiJmhtkG4vPunFWg84wuP',
        mnemonic:
          'chicken valve parrot park animal proof youth detail glance review artwork spot'
      }
    },
    'invalid wallet type': {
      type: 'wallet:tronx',
      keys: {
        tronkey:
          'ffd3dadf65d2fb2889f3a22de0aab48691ee8a3d3e0ea8a70c2b48482a08bb68'
      }
    },
    parseUri: {
      'address only': [
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j',
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j'
      ],
      'invalid address': [
        'HBARHWCM6NMEVYZKLPJBS45H5OFRVUO4KOIVBIGWZEPMZUOTHBGOL',
        'GB3C74VK2C2NMUFTBGU7XOP2EHPMCVDEVVBKXWKALXELGUSHJC347YR5',
        'GDUHWCM6NMEVYZKLPJBS45H5OFRVUO4KOIVBIGWZEPMZUOTHBGOL5'
      ],
      'uri address': [
        'tron:TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j',
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j'
      ],
      'uri address with amount': [
        'tron:TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j?amount=12345.6789',
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j',
        '12345678900',
        'TRX'
      ],
      'uri address with unique identifier': [
        'tron:TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j?memo=123456789',
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j',
        'TRX',
        '123456789'
      ],
      'uri address with unique identifier and without network prefix': [
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j?memo=123456789',
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j',
        'TRX',
        '123456789'
      ],
      'uri address with amount & label': [
        'tron:TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j?amount=1234.56789&label=Johnny%20Ripple',
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j',
        '1234567890',
        'TRX',
        'Johnny Ripple'
      ],
      'uri address with amount, label & message': [
        'tron:TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j?amount=1234.56789&label=Johnny%20Ripple&msg=Hello%20World,%20I%20miss%20you%20!',
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j',
        '123456789',
        'TRX',
        'Johnny Ripple',
        'Hello World, I miss you !'
      ],
      'uri address with unsupported param': [
        'tron:TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j?unsupported=helloworld&amount=12345.6789',
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j',
        '1234567890',
        'TRX'
      ]
    },
    encodeUri: {
      'address only': [
        {
          publicAddress: 'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j'
        },
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j'
      ],
      'weird address': [
        {
          publicAddress: 'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j'
        },
        'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j'
      ],
      'invalid address': [
        { publicAddress: 'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6k' },
        { publicAddress: 'tMPp445UqCUpr27D4Z343xWKZQW5cnbp6j' },
        { publicAddress: 'TmPp445UqCUpr27D4Z343xWKZQW5cnbp6j' }
      ],
      'address & amount': [
        {
          publicAddress: 'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j',
          nativeAmount: '123456780000'
        },
        'tron:TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j?amount=123456.78'
      ],
      'address, amount, and label': [
        {
          publicAddress: 'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j',
          nativeAmount: '1230',
          currencyCode: 'TRX',
          label: 'Johnny Ripple'
        },
        'tron:TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j?amount=0.00123&label=Johnny%20Ripple'
      ],
      'address, amount, label, & message': [
        {
          publicAddress: 'TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j',
          nativeAmount: '1230',
          currencyCode: 'TRX',
          label: 'Johnny Ripple',
          message: 'Hello World, I miss you !'
        },
        'tron:TMPp445UqCUpr27D4Z343xWKZQW5cnbp6j?amount=0.00123&label=Johnny%20Ripple&message=Hello%20World,%20I%20miss%20you%20!'
      ]
    }
  }
]

export interface ExplorerFixture {
  caseId: string
  pluginId: keyof typeof edgeCorePlugins

  /** The link for `explorerSamples.address`, or undefined if hidden. */
  addressUrl: string | undefined

  /**
   * What the app puts in the transaction link instead of the txid, for a chain
   * whose transactions carry an `otherParams.explorerPath`.
   */
  explorerPath?: string

  /** The link for `explorerPath`, or else for `explorerSamples.txid`. */
  transactionUrl: string
}

export const explorerSamples = {
  address: 'sampleAddress',
  txid: 'sampleTxid'
}

export const explorerFixtures: ExplorerFixture[] = [
  {
    caseId: '780984',
    pluginId: 'abstract',
    addressUrl: 'https://abscan.org/address/sampleAddress',
    transactionUrl: 'https://abscan.org/tx/sampleTxid'
  },
  {
    caseId: '781022',
    pluginId: 'arbitrum',
    addressUrl: 'https://arbiscan.io/address/sampleAddress',
    transactionUrl: 'https://arbiscan.io/tx/sampleTxid'
  },
  {
    caseId: '780043',
    pluginId: 'avalanche',
    addressUrl: 'https://avascan.info/blockchain/c/address/sampleAddress',
    transactionUrl: 'https://avascan.info/blockchain/c/tx/sampleTxid'
  },
  {
    caseId: '781029',
    pluginId: 'base',
    addressUrl: 'https://basescan.org/address/sampleAddress',
    transactionUrl: 'https://basescan.org/tx/sampleTxid'
  },
  {
    caseId: '781032',
    pluginId: 'binancesmartchain',
    addressUrl: 'https://bscscan.com/address/sampleAddress',
    transactionUrl: 'https://bscscan.com/tx/sampleTxid'
  },
  {
    caseId: '781036',
    pluginId: 'bobevm',
    addressUrl: 'https://explorer.gobob.xyz/address/sampleAddress',
    transactionUrl: 'https://explorer.gobob.xyz/tx/sampleTxid'
  },
  {
    caseId: '781043',
    pluginId: 'celo',
    addressUrl: 'https://explorer.celo.org/address/sampleAddress',
    transactionUrl: 'https://explorer.celo.org/tx/sampleTxid'
  },
  {
    caseId: '781053',
    pluginId: 'ethereum',
    addressUrl: 'https://etherscan.io/address/sampleAddress',
    transactionUrl: 'https://etherscan.io/tx/sampleTxid'
  },
  {
    caseId: '781056',
    pluginId: 'ethereumclassic',
    addressUrl: 'https://blockscout.com/etc/mainnet/address/sampleAddress',
    transactionUrl: 'https://blockscout.com/etc/mainnet/tx/sampleTxid'
  },
  {
    caseId: '781058',
    pluginId: 'ethereumpow',
    addressUrl: 'https://www.oklink.com/en/ethw/address/sampleAddress',
    transactionUrl: 'https://www.oklink.com/en/ethw/tx/sampleTxid'
  },
  {
    caseId: '779973',
    pluginId: 'filecoinfevm',
    addressUrl: 'https://filfox.info/en/address/sampleAddress',
    transactionUrl: 'https://filfox.info/en/message/sampleTxid'
  },
  {
    caseId: '781069',
    pluginId: 'hyperevm',
    addressUrl: 'https://hyperevmscan.io/address/sampleAddress',
    transactionUrl: 'https://hyperevmscan.io/tx/sampleTxid'
  },
  {
    caseId: '780988',
    pluginId: 'monad',
    addressUrl: 'https://monadvision.com/address/sampleAddress',
    transactionUrl: 'https://monadvision.com/tx/sampleTxid'
  },
  {
    caseId: '780992',
    pluginId: 'opbnb',
    addressUrl: 'https://opbnbscan.com/address/sampleAddress',
    transactionUrl: 'https://opbnbscan.com/tx/sampleTxid'
  },
  {
    caseId: '781081',
    pluginId: 'optimism',
    addressUrl: 'https://optimistic.etherscan.io/address/sampleAddress',
    transactionUrl: 'https://optimistic.etherscan.io/tx/sampleTxid'
  },
  {
    caseId: '781086',
    pluginId: 'polygon',
    addressUrl: 'https://polygonscan.com/address/sampleAddress',
    transactionUrl: 'https://polygonscan.com/tx/sampleTxid'
  },
  {
    caseId: '780996',
    pluginId: 'rsk',
    addressUrl: 'https://explorer.rsk.co/address/sampleAddress',
    transactionUrl: 'https://explorer.rsk.co/tx/sampleTxid'
  },
  {
    caseId: '781094',
    pluginId: 'sonic',
    addressUrl: 'https://sonicscan.org/address/sampleAddress',
    transactionUrl: 'https://sonicscan.org/tx/sampleTxid'
  },
  {
    caseId: '781119',
    pluginId: 'zksync',
    addressUrl: 'https://explorer.zksync.io/address/sampleAddress',
    transactionUrl: 'https://explorer.zksync.io/tx/sampleTxid'
  },
  {
    caseId: '781023',
    pluginId: 'cosmoshub',
    addressUrl: 'https://www.mintscan.io/cosmos/address/sampleAddress',
    transactionUrl: 'https://www.mintscan.io/cosmos/tx/sampleTxid'
  },
  {
    caseId: '781027',
    pluginId: 'axelar',
    addressUrl: 'https://www.mintscan.io/axelar/address/sampleAddress',
    transactionUrl: 'https://www.mintscan.io/axelar/tx/sampleTxid'
  },
  {
    caseId: '781077',
    pluginId: 'mayachain',
    addressUrl: 'https://mayascan.org/address/sampleAddress',
    transactionUrl: 'https://mayascan.org/tx/sampleTxid'
  },
  {
    caseId: '781008',
    pluginId: 'nym',
    addressUrl: 'https://nym.explorers.guru/account/sampleAddress',
    transactionUrl: 'https://nym.explorers.guru/transaction/sampleTxid'
  },
  {
    caseId: '780046',
    pluginId: 'osmosis',
    addressUrl: 'https://www.mintscan.io/osmosis/address/sampleAddress',
    transactionUrl: 'https://www.mintscan.io/osmosis/tx/sampleTxid'
  },
  {
    caseId: '781102',
    pluginId: 'thorchainrune',
    addressUrl: 'https://viewblock.io/thorchain/address/sampleAddress',
    transactionUrl: 'https://viewblock.io/thorchain/tx/sampleTxid'
  },
  {
    caseId: '781000',
    pluginId: 'piratechain',
    addressUrl: undefined,
    transactionUrl: 'https://explorer.pirate.black/tx/sampleTxid'
  },
  {
    caseId: '781112',
    pluginId: 'monero',
    addressUrl: 'https://xmrchain.net/search?value=sampleAddress',
    transactionUrl: 'https://monerospace.org/tx/sampleTxid'
  },
  {
    caseId: '781116',
    pluginId: 'zano',
    addressUrl: undefined,
    transactionUrl: 'https://explorer.zano.org/transaction/sampleTxid'
  },
  {
    caseId: '779948',
    pluginId: 'zcash',
    addressUrl:
      'https://blockchair.com/zcash/address/sampleAddress?from=edgeapp',
    transactionUrl:
      'https://blockchair.com/zcash/transaction/sampleTxid?from=edgeapp'
  },
  {
    caseId: '781020',
    pluginId: 'cardano',
    addressUrl: 'https://cardanoscan.io/address/sampleAddress',
    transactionUrl: 'https://cardanoscan.io/transaction/sampleTxid'
  },
  {
    caseId: '781004',
    pluginId: 'algorand',
    addressUrl: 'https://allo.info/account/sampleAddress',
    transactionUrl: 'https://allo.info/tx/sampleTxid'
  },
  {
    caseId: '781050',
    pluginId: 'polkadot',
    addressUrl: 'https://assethub-polkadot.subscan.io/account/sampleAddress',
    transactionUrl: 'https://assethub-polkadot.subscan.io/extrinsic/sampleTxid'
  },
  {
    caseId: '779968',
    pluginId: 'filecoin',
    addressUrl: 'https://filfox.info/en/address/sampleAddress',
    transactionUrl: 'https://filfox.info/en/message/sampleTxid'
  },
  {
    caseId: '781064',
    pluginId: 'fio',
    addressUrl: 'https://fio.bloks.io/key/sampleAddress',
    transactionUrl: 'https://fio.bloks.io/transaction/sampleTxid'
  },
  {
    caseId: '779558',
    pluginId: 'hedera',
    addressUrl: 'https://hashscan.io/mainnet/account/sampleAddress',
    transactionUrl: 'https://hashscan.io/mainnet/transaction/sampleTxid'
  },
  {
    caseId: '781011',
    pluginId: 'liberland',
    addressUrl: 'https://chainscan.mainnet.liberland.org/account/sampleAddress',
    explorerPath: 'transfer/sampleExtrinsicId',
    transactionUrl:
      'https://chainscan.mainnet.liberland.org/transfer/sampleExtrinsicId'
  },
  {
    caseId: '780011',
    pluginId: 'solana',
    addressUrl: 'https://explorer.solana.com/address/sampleAddress',
    transactionUrl: 'https://explorer.solana.com/tx/sampleTxid'
  },
  {
    caseId: '781098',
    pluginId: 'sui',
    addressUrl: 'https://suivision.xyz/account/sampleAddress',
    transactionUrl: 'https://suivision.xyz/txblock/sampleTxid'
  },
  {
    caseId: '781106',
    pluginId: 'ton',
    addressUrl: 'https://tonscan.org/address/sampleAddress',
    transactionUrl: 'https://tonscan.org/tx/sampleTxid'
  },
  {
    caseId: '781108',
    pluginId: 'tron',
    addressUrl: 'https://tronscan.org/#/address/sampleAddress',
    transactionUrl: 'https://tronscan.org/#/transaction/sampleTxid'
  },
  {
    caseId: '781014',
    pluginId: 'stellar',
    addressUrl: 'https://stellarchain.io/address/sampleAddress',
    transactionUrl: 'https://stellarchain.io/tx/sampleTxid'
  },
  {
    caseId: '781018',
    pluginId: 'ripple',
    addressUrl: 'https://xrpscan.com/account/sampleAddress',
    transactionUrl: 'https://xrpscan.com/tx/sampleTxid'
  },
  {
    caseId: '781115',
    pluginId: 'tezos',
    addressUrl: 'https://tzstats.com/sampleAddress',
    transactionUrl: 'https://tzstats.com/sampleTxid'
  }
]

export interface AddressFixture {
  pluginId: keyof typeof edgeCorePlugins

  /** TestRail ids of the cases this chain's addresses cover. */
  invalidAddressCaseId: string
  insufficientFundsCaseId: string
  singleAddressCaseId?: string

  /** The wallet's receive address, derived from the fixed key or faked. */
  address: string

  /** A second receive address that the plugin returns beside `address`. */
  transparentAddress?: string

  /**
   * Who the spend tests send to, in the format the chain's cases name. This is
   * another wallet, except on TON: there it is this wallet's `EQ` form.
   */
  recipientAddress: string

  /** True if the case sends to the wallet's own receive address. */
  sendsToOwnAddress?: boolean

  /**
   * How `makeSpend` ends, offline, for a spend that the balance covers. If it
   * resolves, the spend has passed every balance check of the engine. In all
   * other cases only `makeSpendCheck`, the check that every engine shares, is
   * shown to accept it, because the engine stops before its own balance check:
   * at an error with the `stopsAt` text, or at a step that a test cannot run
   * (`notRun`).
   */
  fundedSpend: 'resolves' | 'notRun' | { stopsAt: string }

  /** Strings that `parseUri` must reject. */
  invalidAddresses: string[]

  /** What `parseUri` throws, if not `InvalidPublicAddressError`. */
  invalidAddressError?: string
}

/**
 * The Polkadot wallet's receive address. Its network prefix is not
 * Liberland's, so the Liberland plugin must reject it.
 */
export const polkadotAddress =
  '16fPR5rCVq2XmDXaWaEfZpg35zZnVSZpPYDdWnVa4cNYeoWY'

/** The Ethereum wallet's receive address. */
export const ethereumAddress = '0x382Ec050225E00c45CB3531cd649F9E14c694dF8'

/** The XRP Ledger wallet's receive address. */
export const rippleAddress = 'rsiRQVdT7r7GjeaTE3dSHidT96L7QYPBir'

export const addressFixtures: AddressFixture[] = [
  {
    pluginId: 'algorand',
    invalidAddressCaseId: '736998',
    insufficientFundsCaseId: '736999',
    singleAddressCaseId: '737005',
    address: 'TSXYPAWU5CE3T3WSIZW6NUH5DFE4DCZ2R2R4RR7U6NADSV5XD6SNQW2DDM',
    recipientAddress:
      '25URJMEYWQBLZAXGLCYS72HW22BXXYZWHH4PI4NR4S356JDCNPOCLV6OOA',
    // The suggested fee comes from the network:
    fundedSpend: { stopsAt: 'empty or 0 values' },
    invalidAddresses: ['ALGO12345notvalid']
  },
  // The case also names a `cosmos1…` address, which the plugin accepts for
  // IBC sends:
  {
    pluginId: 'axelar',
    invalidAddressCaseId: '737024',
    insufficientFundsCaseId: '737025',
    singleAddressCaseId: '737031',
    address: 'axelar1t4tjzdf6dsmcqdzrvg4uwj66clp62f7uhparht',
    recipientAddress: 'axelar1mp39ktvfkpej0nptfvvaprkhz2p5sj36vpw50h',
    sendsToOwnAddress: true,
    fundedSpend: { stopsAt: 'No StargateClient' },
    invalidAddresses: ['axelar1zzzznotvalid']
  },
  {
    pluginId: 'cardano',
    invalidAddressCaseId: '737091',
    insufficientFundsCaseId: '737092',
    singleAddressCaseId: '737098',
    address:
      'addr1q8vn9eud7zh48qfehfz9lkalknkf7h7wve520nwjmkcrl6yacly6h3lxez4lkkw2camgr7z037hv9r3dvmus7umfj3uq076j9k',
    recipientAddress:
      'addr1qxp63cd55xy4zl2fs6fr03mtthnlvv745a4zxxltaldg5m63acxd0dqtdrsthxn3tlyqph7jx342xr9qh97thn78pjpq32gvh6',
    // The fee parameters come from the network:
    fundedSpend: { stopsAt: 'No network params' },
    invalidAddresses: ['addr1notavalidcardanoaddress']
  },
  {
    pluginId: 'coreum',
    invalidAddressCaseId: '737128',
    insufficientFundsCaseId: '737129',
    singleAddressCaseId: '737135',
    address: 'core1yh4cd9z7zmrf84h48dx7dt0m5fw6rqksgt2a6j',
    recipientAddress: 'core1352jzcpvx30dp57f6usxfxzrnckul8unea6km3',
    fundedSpend: { stopsAt: 'No StargateClient' },
    invalidAddresses: ['core1zzzznotvalid999']
  },
  {
    pluginId: 'cosmoshub',
    invalidAddressCaseId: '737152',
    insufficientFundsCaseId: '737153',
    singleAddressCaseId: '737159',
    address: 'cosmos1t4tjzdf6dsmcqdzrvg4uwj66clp62f7un0ttu2',
    recipientAddress: 'cosmos1mp39ktvfkpej0nptfvvaprkhz2p5sj36g0cuyk',
    fundedSpend: { stopsAt: 'No StargateClient' },
    invalidAddresses: ['cosmos1zzzznotvalid999']
  },
  {
    pluginId: 'ethereum',
    invalidAddressCaseId: '738398',
    insufficientFundsCaseId: '738399',
    address: ethereumAddress,
    recipientAddress: '0x569D2734b88fcDF6821bacc79b66390E70aD5710',
    sendsToOwnAddress: true,
    fundedSpend: 'resolves',
    // The second one is the valid address with a broken checksum: the case of
    // one letter differs.
    invalidAddresses: ['0x123', '0x382Ec050225E00c45CB3531cd649F9E14c694df8']
  },
  {
    pluginId: 'filecoin',
    invalidAddressCaseId: '737299',
    insufficientFundsCaseId: '737300',
    singleAddressCaseId: '737306',
    address: 'f1vdz3qtbreopcxgznphftse52ajwbeyanhytxxhi',
    recipientAddress: 'f1hj3abyrvvmxccq5oki7so3dk6ocotngfp2kqgta',
    // The gas estimate goes online without `io`:
    fundedSpend: 'notRun',
    invalidAddresses: ['f1notarealaddress123']
  },
  {
    pluginId: 'filecoinfevm',
    invalidAddressCaseId: '737328',
    insufficientFundsCaseId: '737329',
    singleAddressCaseId: '737335',
    address: '0xc4D1B93717e5cDAF764a28ec1f2469C7a036162c',
    recipientAddress: '0x10D6B62586d52c8d9A2769Eb6bf08f3d4dA817Da',
    fundedSpend: 'resolves',
    invalidAddresses: ['0x1234']
  },
  {
    pluginId: 'hedera',
    invalidAddressCaseId: '737394',
    insufficientFundsCaseId: '737395',
    singleAddressCaseId: '737401',
    address: '0.0.12345',
    recipientAddress: '0.0.67890',
    fundedSpend: 'resolves',
    invalidAddresses: ['0.0.notvalid', 'abc123']
  },
  {
    pluginId: 'liberland',
    invalidAddressCaseId: '737421',
    insufficientFundsCaseId: '737422',
    singleAddressCaseId: '737428',
    address: '5Hj6Gkb8e3m4KgX4YwBfRfqtENa8o91gK3V9MVWDWXM2UbzQ',
    recipientAddress: '5Er6xarVHEKEXdHhWPm8ZvhvNcsMfUp2MDqLzfwc1xYDnxvh',
    // The existential deposit comes from a connected `api`:
    fundedSpend: { stopsAt: "reading 'consts'" },
    invalidAddresses: ['notanaddress']
  },
  {
    pluginId: 'mayachain',
    invalidAddressCaseId: '737465',
    insufficientFundsCaseId: '737466',
    singleAddressCaseId: '737472',
    address: 'maya17hjcdpq4z7jfjvgrj34sa4ayx9raqvanuls273',
    recipientAddress: 'maya1w0m44v0lf23cyhednzltcftth0kfyd4f5jed3t',
    fundedSpend: { stopsAt: 'Fixture tests are offline' },
    invalidAddresses: ['maya1notavalidaddressxxxxxxx']
  },
  {
    pluginId: 'monero',
    invalidAddressCaseId: '737489',
    insufficientFundsCaseId: '737490',
    singleAddressCaseId: '737496',
    address: fakeNativeAddresses.monero,
    recipientAddress: fakeNativeAddresses.moneroRecipient,
    // `makeSpend` waits for a wallet that only a sync opens:
    fundedSpend: 'notRun',
    invalidAddresses: ['4abc123notarealmoneroaddress']
  },
  // The case also names a `cosmos1…` address, which the plugin accepts for
  // IBC sends:
  {
    pluginId: 'nym',
    invalidAddressCaseId: '737509',
    insufficientFundsCaseId: '737510',
    singleAddressCaseId: '737516',
    address: 'n1t4tjzdf6dsmcqdzrvg4uwj66clp62f7uptufr0',
    recipientAddress: 'n1mp39ktvfkpej0nptfvvaprkhz2p5sj366t07mn',
    sendsToOwnAddress: true,
    fundedSpend: { stopsAt: 'No StargateClient' },
    invalidAddresses: ['n1zzzznotvalid']
  },
  {
    pluginId: 'osmosis',
    invalidAddressCaseId: '737530',
    insufficientFundsCaseId: '737531',
    singleAddressCaseId: '737537',
    address: 'osmo1t4tjzdf6dsmcqdzrvg4uwj66clp62f7um5cm2c',
    recipientAddress: 'osmo1mp39ktvfkpej0nptfvvaprkhz2p5sj36q5tvjy',
    fundedSpend: { stopsAt: 'No StargateClient' },
    invalidAddresses: ['osmo1zzzznotvalid999']
  },
  {
    pluginId: 'piratechain',
    invalidAddressCaseId: '737577',
    insufficientFundsCaseId: '737578',
    singleAddressCaseId: '737584',
    address: fakeNativeAddresses.piratechain,
    recipientAddress: fakeNativeAddresses.piratechainRecipient,
    fundedSpend: 'resolves',
    invalidAddresses: ['zs0000notarealaddress']
  },
  {
    pluginId: 'polkadot',
    invalidAddressCaseId: '737600',
    insufficientFundsCaseId: '737601',
    singleAddressCaseId: '737607',
    address: polkadotAddress,
    recipientAddress: '13nQ6v7Z91ahyAJDU2p8i5Y5EEs1MnNARiZq9xvxa3ZjyKKc',
    // The existential deposit comes from a connected `api`:
    fundedSpend: { stopsAt: "reading 'consts'" },
    invalidAddresses: [
      '16fPR5rCVq2XmDXaWaEfZpg35zZnVSZpPYDdWnVa4cNYeoXX',
      'notanaddress'
    ]
  },
  {
    pluginId: 'solana',
    invalidAddressCaseId: '737666',
    insufficientFundsCaseId: '737667',
    singleAddressCaseId: '737673',
    address: '7yL7WByYA1JTACsaqUA3eX3kH5JgrX4wgoD7iA6P83ox',
    recipientAddress: 'CYtKYB51op4nQ1fXqy7AhLGTZ9VHM5aCzxjD2wzhjApQ',
    // Only an engine with servers can ask for the priority fee:
    fundedSpend: { stopsAt: "reading 'length'" },
    invalidAddresses: ['SOL0Ol1notvalid']
  },
  {
    pluginId: 'stellar',
    invalidAddressCaseId: '737702',
    insufficientFundsCaseId: '737703',
    singleAddressCaseId: '737709',
    address: 'GAJREUXMERIYAGPAPPICMR2HP6MNVEKDCE5F4WVFROJPOEHQSGO4ISTG',
    recipientAddress:
      'GCEKAFNKPULSINBPEW7ENQGH2LXRV3LF4PQUJQU7OACCXTSZ7SLCF452',
    fundedSpend: { stopsAt: 'Fixture tests are offline' },
    invalidAddresses: ['GZZZnotvalid123']
  },
  {
    pluginId: 'sui',
    invalidAddressCaseId: '737727',
    insufficientFundsCaseId: '737728',
    singleAddressCaseId: '737734',
    address:
      '0x84ac578c5d2e6f7064b12c4831b9cca88dcce706dfa77f4974e345b415377fdb',
    recipientAddress:
      '0xe63df5c6abb390b787278fe64160eb5102cd92e73e552147a7a1b4b4478402fe',
    fundedSpend: { stopsAt: 'Fixture tests are offline' },
    invalidAddresses: [ethereumAddress, '0x84ac57']
  },
  {
    pluginId: 'thorchainrune',
    invalidAddressCaseId: '737749',
    insufficientFundsCaseId: '737750',
    singleAddressCaseId: '737756',
    address: 'thor17hjcdpq4z7jfjvgrj34sa4ayx9raqvanugwxgp',
    recipientAddress: 'thor1w0m44v0lf23cyhednzltcftth0kfyd4f598p8m',
    fundedSpend: { stopsAt: 'Fixture tests are offline' },
    invalidAddresses: ['thor1notavalidaddressxxxxxxx']
  },
  {
    pluginId: 'ton',
    invalidAddressCaseId: '737783',
    insufficientFundsCaseId: '737784',
    singleAddressCaseId: '737790',
    address: 'UQAEXZz_P9TFcYDqbflwSbRPVQvPK1cerYOnCfl_q7tnncyc',
    recipientAddress: 'EQAEXZz_P9TFcYDqbflwSbRPVQvPK1cerYOnCfl_q7tnnZFZ',
    fundedSpend: { stopsAt: 'Fixture tests are offline' },
    invalidAddresses: ['EQzzz123notanaddress']
  },
  {
    pluginId: 'tezos',
    invalidAddressCaseId: '737803',
    insufficientFundsCaseId: '737804',
    singleAddressCaseId: '737810',
    address: 'tz1QJabWdrGAfBmz9xMkFn2YLhfp8ffpYfwd',
    recipientAddress: 'tz1QLnhb6wzg4DNGXhhDqQ33scRYnkf8MVjY',
    fundedSpend: { stopsAt: 'Fixture tests are offline' },
    invalidAddresses: ['tz1notarealtezosaddress123'],
    invalidAddressError: 'InvalidUriError'
  },
  {
    pluginId: 'tron',
    invalidAddressCaseId: '737824',
    insufficientFundsCaseId: '737825',
    singleAddressCaseId: '737831',
    address: 'TVp4UJJBVbEcNkUiBGhetyBKAkA9ZQijkS',
    recipientAddress: 'TEBce6V8HyMyvmHjg3fWEGNtxexL62az6a',
    fundedSpend: 'resolves',
    invalidAddresses: ['TVp4UJJBVbEcNkUiBGhetyBKAkA9ZQijkX', 'notanaddress']
  },
  {
    pluginId: 'ripple',
    invalidAddressCaseId: '737903',
    insufficientFundsCaseId: '737904',
    singleAddressCaseId: '737910',
    address: rippleAddress,
    recipientAddress: 'rLSF6Hg9WepjeZXCZf7gbnEbi2LSxPTcrU',
    fundedSpend: 'resolves',
    invalidAddresses: ['rZZZnotvalid123']
  },
  {
    pluginId: 'zano',
    invalidAddressCaseId: '737990',
    insufficientFundsCaseId: '737991',
    singleAddressCaseId: '737997',
    address: fakeNativeAddresses.zano,
    recipientAddress: fakeNativeAddresses.zanoRecipient,
    fundedSpend: 'resolves',
    invalidAddresses: ['Zx0000notarealaddress']
  },
  {
    pluginId: 'zcash',
    invalidAddressCaseId: '738032',
    insufficientFundsCaseId: '738033',
    singleAddressCaseId: '738039',
    address: fakeNativeAddresses.zcashUnified,
    transparentAddress: fakeNativeAddresses.zcashTransparent,
    recipientAddress: fakeNativeAddresses.zcashRecipient,
    fundedSpend: 'resolves',
    invalidAddresses: ['zs1notavalidzcashaddress']
  }
]

/** The receive address of one chain's wallet, from `addressFixtures`. */
export function getFixtureAddress(
  pluginId: AddressFixture['pluginId']
): string {
  const fixture = addressFixtures.find(row => row.pluginId === pluginId)
  if (fixture == null) throw new Error(`No address fixture for ${pluginId}`)
  return fixture.address
}

/** An Ethereum address, which Zano and Polkadot must reject. */
export const ethereumRecipient = '0xCc17229B3f6D1D361a53551a76714922C6323113'

/**
 * The case's example has `?value=`, but the plugin writes the amount, in ETH,
 * as `?amount=`.
 */
export const paymentUriFixture = {
  caseId: '738537',
  publicAddress: ethereumAddress,
  nativeAmount: '2000000000000000000',
  uri: `ethereum:${ethereumAddress}?amount=2`
}
