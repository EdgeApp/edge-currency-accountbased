import { fakeNativeAddresses } from '../fake/fakeNativeIo'
import {
  connectFakeMonero,
  connectFakePiratechain,
  connectFakeZano,
  connectFakeZcash,
  FakeNativeSync,
  FakeNativeWallet
} from '../fake/fakeNativeSync'
import { FixtureEngine } from '../fake/makeFixtureEngine'

// The chains of the engine tests that sit behind a native SDK.

export interface NativeFixture {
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

export const piratechainFixture: NativeFixture = {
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

export const zanoFixture: NativeFixture = {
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

export const nativeFixtures: NativeFixture[] = [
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
