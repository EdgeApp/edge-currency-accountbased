import { EdgeTransaction } from 'edge-core-js/types'
import { afterEach, describe, it } from 'mocha'

import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { fakeNativeAddresses } from '../fake/fakeNativeIo'
import {
  FAKE_SEND_TXID,
  FakeNativeTransfer,
  makeFakeMoneroFetch,
  makeFakeNativeWallet,
  makeRefusingFetch
} from '../fake/fakeNativeSync'
import { FAKE_NATIVE_ASSET_ID } from '../fake/fakeZanoEngine'
import { makeFixtureEngine } from '../fake/makeFixtureEngine'
import {
  NativeFixture,
  nativeFixtures,
  piratechainFixture,
  zanoFixture
} from '../fixtures/nativeCaseFixtures'
import {
  ChainDriver,
  checkHistory,
  checkReceive,
  checkResync,
  checkSend,
  closeSessionsAfterTest,
  ExpectedTransaction
} from './engineCases'

// The native SDKs are fakes, so these tests prove what the plugin makes of an
// SDK's answers and what it asks for, not the scanning or the signing.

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
        fetch:
          pluginId === 'monero'
            ? makeFakeMoneroFetch(wallet)
            : makeRefusingFetch(wallet)
      })
      const { close, sync } = connect(wallet, fixtureEngine)

      return {
        close,
        engine: fixtureEngine.engine as CurrencyEngine<any, any, any>,
        privateKeys: fixtureEngine.privateKeys,
        requests: wallet.requests,
        sdkCalls: wallet.sdkCalls,
        sync,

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

describe('Native engines', function () {
  this.timeout(30000)
  afterEach(closeSessionsAfterTest)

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

  // The SDKs of Pirate Chain and Zano sign inside `broadcastTx`. Pirate Chain's
  // engine builds the SDK's request there too, so its test calls it, and the fake
  // SDK notes the request. Zano's has it ready before, so its tests read that.

  it('#780997 piratechain hands a send to its SDK', async function () {
    const { piratechainRecipient } = fakeNativeAddresses
    await checkSend(makeNativeDriver(piratechainFixture), {
      async decode(transaction, engine) {
        const { signedTx, txid } = await engine.broadcastTx(transaction)
        return { signedTx, txid }
      },
      expected: {
        nativeAmount: '-500010000',
        networkFee: '10000',
        sdkCalls: [
          'prepareSpend',
          `send [{"addr":"${piratechainRecipient}","amount":"500000000"}] with a fee of 10000`
        ],
        signed: { signedTx: '', txid: FAKE_SEND_TXID }
      },
      spendInfo: {
        spendTargets: [
          { nativeAmount: '500000000', publicAddress: piratechainRecipient }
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
                assetId: FAKE_NATIVE_ASSET_ID,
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
                assetId: FAKE_NATIVE_ASSET_ID,
                nativeAmount: 500000000,
                recipient: fakeNativeAddresses.zanoRecipient
              },
              {
                assetId: FAKE_NATIVE_ASSET_ID,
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
