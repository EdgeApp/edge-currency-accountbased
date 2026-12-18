import { EdgeTransaction } from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { fakeNativeAddresses } from '../fake/fakeNativeIo'
import {
  connectFakeMonero,
  connectFakePiratechain,
  connectFakeZano,
  connectFakeZcash,
  FakeNativeSync,
  FakeNativeTransfer,
  FakeNativeWallet,
  makeFakeMoneroFetch,
  makeFakeNativeWallet
} from '../fake/fakeNativeSync'
import { FixtureEngine, makeFixtureEngine } from '../fake/makeFixtureEngine'
import {
  ChainDriver,
  checkHistory,
  checkReceive,
  checkResync,
  checkSend,
  closeSessions,
  ExpectedTransaction
} from './engineCases'

// The native SDKs are fakes, so these tests prove what the plugin makes of an
// SDK's answers and what it asks for, not the scanning or the signing.

interface NativeFixture {
  connect: (
    wallet: FakeNativeWallet,
    fixtureEngine: FixtureEngine
  ) => FakeNativeSync
  /** The SDK calls that rebuild the wallet. */
  expectedRescan: string[]
  /** The fee that the engine shows for a transaction it received. */
  incomingFee: string
  /** Empty on a chain whose SDK does not name the address. */
  ourReceiveAddresses: string[]
  pluginId: 'monero' | 'piratechain' | 'zano' | 'zcash'

  // TestRail case ids:
  history: string
  receive: string
  resync: string
}

const piratechainFixture: NativeFixture = {
  pluginId: 'piratechain',
  connect: connectFakePiratechain,
  // The wallet's birthday:
  expectedRescan: ['rescan from 3000000'],
  incomingFee: '10000',
  ourReceiveAddresses: [],
  history: '780999',
  receive: '780998',
  resync: '780940'
}

const zanoFixture: NativeFixture = {
  pluginId: 'zano',
  connect: connectFakeZano,
  // With its file gone, the SDK restores the wallet from the seed:
  expectedRescan: ['close', 'deleteWallet', 'restore'],
  incomingFee: '0',
  ourReceiveAddresses: [fakeNativeAddresses.zano],
  history: '780128',
  receive: '780233',
  resync: '780947'
}

const nativeFixtures: NativeFixture[] = [
  {
    pluginId: 'monero',
    connect: connectFakeMonero,
    // The wallet's birthday:
    expectedRescan: ['closeWallet', 'deleteWallet', 'openWallet from 3000000'],
    incomingFee: '10000',
    ourReceiveAddresses: [fakeNativeAddresses.monero],
    history: '781111',
    receive: '781110',
    resync: '780152'
  },
  piratechainFixture,
  zanoFixture,
  {
    pluginId: 'zcash',
    connect: connectFakeZcash,
    expectedRescan: ['rescan'],
    // The SDK gives no fee, so the engine fills in its default:
    incomingFee: '10000',
    ourReceiveAddresses: [],
    history: '781118',
    receive: '781117',
    resync: '780948'
  }
]

const TXID_IN = '1'.repeat(64)
const TXID_OUT = '2'.repeat(64)
const TXID_GAIN = '3'.repeat(64)

// What the SDK has:
const received: FakeNativeTransfer = {
  amount: '30000000000',
  blockHeight: 3400000,
  date: 1719000000,
  fee: '10000',
  isSend: false,
  txid: TXID_IN
}
const sent: FakeNativeTransfer = {
  amount: '10000000000',
  blockHeight: 3400010,
  date: 1719000010,
  fee: '10000',
  isSend: true,
  txid: TXID_OUT
}
const gain: FakeNativeTransfer = {
  ...received,
  amount: '2500000000',
  blockHeight: 3500005,
  date: 1720000005,
  txid: TXID_GAIN
}

/**
 * A wallet that has received 30000000000 and sent 10000000000, with a fee of
 * 10000. `gain` adds 2500000000 in the newest block.
 */
function makeNativeDriver(fixture: NativeFixture): ChainDriver {
  const {
    connect,
    expectedRescan,
    incomingFee,
    ourReceiveAddresses,
    pluginId
  } = fixture

  // What the engine makes of it:
  const incoming: ExpectedTransaction = {
    blockHeight: 3400000,
    confirmations: 'confirmed',
    date: 1719000000,
    isSend: false,
    nativeAmount: '30000000000',
    networkFee: incomingFee,
    ourReceiveAddresses,
    txid: TXID_IN
  }
  const outgoing: ExpectedTransaction = {
    blockHeight: 3400010,
    confirmations: 'confirmed',
    date: 1719000010,
    isSend: true,
    nativeAmount: '-10000010000',
    networkFee: '10000',
    ourReceiveAddresses: [],
    txid: TXID_OUT
  }

  return {
    expected: [
      {
        balance: '19999990000',
        tokenId: null,
        transactions: [outgoing, incoming]
      }
    ],
    expectedGain: {
      balance: '22499990000',
      tokenId: null,
      transaction: {
        ...incoming,
        blockHeight: 3500005,
        confirmations: 1,
        date: 1720000005,
        nativeAmount: '2500000000',
        txid: TXID_GAIN
      }
    },
    expectedRescan,

    async make(callbacks) {
      const wallet = makeFakeNativeWallet({
        balance: '19999990000',
        blockHeight: 3500000,
        transfers: [received, sent]
      })
      const fixtureEngine = await makeFixtureEngine(pluginId, {
        callbacks,
        fakeSync: true,
        ...(pluginId === 'monero' ? { fetch: makeFakeMoneroFetch(wallet) } : {})
      })
      const { close, sync } = connect(wallet, fixtureEngine)

      return {
        close,
        engine: fixtureEngine.engine as CurrencyEngine<any, any, any>,
        privateKeys: fixtureEngine.privateKeys,
        sdkCalls: wallet.sdkCalls,
        sync,
        unexpectedRequests: wallet.unexpectedRequests,

        gain() {
          wallet.balance = '22499990000'
          wallet.blockHeight = 3500005
          wallet.transfers = [received, sent, gain]
        }
      }
    }
  }
}

/** What Zano's `broadcastTx` gives to the SDK, which then signs it. */
function decodeZanoSend({ otherParams, signedTx }: EdgeTransaction): unknown {
  return { otherParams, signedTx }
}

/** Zano's main asset, by the id that its SDK uses. */
const ZANO_ASSET_ID =
  'd6329b5b1f7c0805b5c345f4957554002a2f557845f64d7645dae0e051a6498a'

describe('Native engines', function () {
  this.timeout(30000)
  afterEach(closeSessions)

  for (const fixture of nativeFixtures) {
    const { history, pluginId, receive, resync } = fixture
    const driver = makeNativeDriver(fixture)

    it(`#${history} ${pluginId} lists its history`, async function () {
      await checkHistory(driver)
    })

    it(`#${receive} ${pluginId} reports a receive once`, async function () {
      await checkReceive(driver)
    })

    it(`#${resync} ${pluginId} asks its SDK to rescan and rebuilds its history and balance on a resync`, async function () {
      await checkResync(driver)
    })
  }

  // The SDKs of Pirate Chain and Zano sign inside `broadcastTx`, so these tests
  // stop at what the engine would hand over.

  it('#780997 piratechain prepares a send', async function () {
    await checkSend(makeNativeDriver(piratechainFixture), {
      decode: ({ memos, signedTx, spendTargets = [] }) => ({
        memos,
        recipients: spendTargets.map(({ nativeAmount, publicAddress }) => ({
          nativeAmount,
          publicAddress
        })),
        signedTx
      }),
      expected: {
        nativeAmount: '-500010000',
        networkFee: '10000',
        sdkCalls: ['prepareSpend'],
        signed: {
          memos: [],
          recipients: [
            {
              nativeAmount: '500000000',
              publicAddress: fakeNativeAddresses.piratechainRecipient
            }
          ],
          signedTx: ''
        }
      },
      spendInfo: {
        spendTargets: [
          {
            nativeAmount: '500000000',
            publicAddress: fakeNativeAddresses.piratechainRecipient
          }
        ],
        tokenId: null
      }
    })
  })

  it('#780166 zano prepares a send', async function () {
    await checkSend(makeNativeDriver(zanoFixture), {
      decode: decodeZanoSend,
      expected: {
        nativeAmount: '-10500000000',
        networkFee: '10000000000',
        sdkCalls: [],
        signed: {
          otherParams: {
            comment: undefined,
            fee: 10000000000,
            transfers: [
              {
                assetId: ZANO_ASSET_ID,
                nativeAmount: 500000000,
                recipient: fakeNativeAddresses.zanoRecipient
              }
            ]
          },
          signedTx: ''
        }
      },
      spendInfo: {
        spendTargets: [
          {
            nativeAmount: '500000000',
            publicAddress: fakeNativeAddresses.zanoRecipient
          }
        ],
        tokenId: null
      }
    })
  })

  it('#779525 zano adds up a send to several recipients', async function () {
    const secondRecipient = 'ZxFakeSecondRecipient'
    await checkSend(makeNativeDriver(zanoFixture), {
      decode: decodeZanoSend,
      expected: {
        nativeAmount: '-10750000000',
        networkFee: '10000000000',
        sdkCalls: [],
        signed: {
          otherParams: {
            comment: undefined,
            fee: 10000000000,
            transfers: [
              {
                assetId: ZANO_ASSET_ID,
                nativeAmount: 500000000,
                recipient: fakeNativeAddresses.zanoRecipient
              },
              {
                assetId: ZANO_ASSET_ID,
                nativeAmount: 250000000,
                recipient: secondRecipient
              }
            ]
          },
          signedTx: ''
        }
      },
      spendInfo: {
        spendTargets: [
          {
            nativeAmount: '500000000',
            publicAddress: fakeNativeAddresses.zanoRecipient
          },
          { nativeAmount: '250000000', publicAddress: secondRecipient }
        ],
        tokenId: null
      }
    })
  })
})
