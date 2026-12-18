import { EdgeCorePluginOptions } from 'edge-core-js/types'
import { AddressInfo, NativeZanoModule } from 'react-native-zano'

import { MoneroIo } from '../../src/monero/moneroTypes'
import {
  PiratechainIo,
  PiratechainSynchronizer
} from '../../src/piratechain/piratechainIo'
import { ZcashIo, ZcashSynchronizer } from '../../src/zcash/zcashIo'

/** The only addresses each fake validator accepts. */
export const fakeNativeAddresses = {
  monero:
    '44AFFq5kSiGBoZ4NMDwYtN18obc8AemS33DBLWs3H7otXft3XjrpDtQGv7SqSsaBYBb98uNbr2VBBEt7f2wfn3RVGQBEP3A',
  moneroRecipient: '4fakeMoneroRecipient',
  /** An Ironwood address. A Sapling one starts with `zs`. */
  piratechain: 'pirate1fakeironwoodaddress',
  piratechainRecipient: 'zs1fakesaplingrecipient',
  /** What `ZanoTools` derives from the fixed key in `makeFixtureEngine`. */
  zano: 'ZxBrHYZvcPUfd8p9EbCbZ9csCwwTAc3bkBm7vAF2Ba8p28xYjygtfvELbFQtF1iyDMZJMWwkj2ujuT9ai43akGLW19N7gig23',
  zanoRecipient:
    'ZxDgHwaagBpZRGEvdneBDY48ry2UeiEJb18ucvnw7pJRUWua9HaEX9sMaNz3rZEEfq83bpVFkWpXAe28kmXk48ck25DgV1ttB',
  zcashRecipient: 'u1fakerecipient',
  zcashTransparent: 't1fakeTransparent',
  zcashUnified: 'u1fakeunified'
}

/** One address check that a plugin sent to its native module. */
export interface FakeAddressCheck {
  address: string
  network?: string
  valid: boolean
}

export interface FakeNativeIo {
  /** Every address the fake validators were asked about, oldest first. */
  addressChecks: FakeAddressCheck[]
  nativeIo: EdgeCorePluginOptions['nativeIo']
}

const BIRTHDAY_HEIGHT = 3000000

async function rejectSynchronizer(): Promise<never> {
  throw new Error('Fixture tests never start a synchronizer')
}

/**
 * The `nativeIo` object for the four chains that sit behind a native module.
 * Tests that use it prove the plugin's handling of the module's answers,
 * not the SDK's own validation.
 */
export function makeFakeNativeIo(): FakeNativeIo {
  const addressChecks: FakeAddressCheck[] = []

  function checkAddress(
    accepted: string[],
    address: string,
    network?: string
  ): boolean {
    const valid = accepted.includes(address)
    addressChecks.push({ address, network, valid })
    return valid
  }

  const monero: MoneroIo = {
    documentDirectory: '/fake',
    methodNames: [],
    on: () => () => {},
    async callMonero(name, args) {
      switch (name) {
        case 'generateWallet':
          return JSON.stringify({
            mnemonic: 'fake monero mnemonic',
            publicSpendKey: 'fakePublicSpendKey',
            secretSpendKey: 'fakeSecretSpendKey'
          })
        case 'seedAndKeysFromMnemonic':
          return JSON.stringify({
            address: fakeNativeAddresses.monero,
            publicSpendKey: 'fakePublicSpendKey',
            publicViewKey: 'fakePublicViewKey',
            secretSpendKey: 'fakeSecretSpendKey',
            secretViewKey: 'fakeSecretViewKey'
          })
        case 'isValidAddress': {
          const [address, network] = args
          return String(
            checkAddress(
              [fakeNativeAddresses.monero, fakeNativeAddresses.moneroRecipient],
              address,
              network
            )
          )
        }
      }
      throw new Error(`Unexpected Monero call ${name}`)
    }
  }

  const zano: NativeZanoModule = {
    documentDirectory: '/fake',
    methodNames: [],
    async callZano(name, args) {
      if (name !== 'getAddressInfo') {
        throw new Error(`Unexpected Zano call ${name}`)
      }
      // The SDK calls an Ethereum address valid, and flags it as wrapped:
      const [address] = args
      const wrap = address.startsWith('0x')
      const accepted = wrap
        ? [address]
        : [fakeNativeAddresses.zano, fakeNativeAddresses.zanoRecipient]
      const info: AddressInfo = {
        auditable: false,
        payment_id: false,
        valid: checkAddress(accepted, address),
        wrap
      }
      return JSON.stringify(info)
    }
  }

  const piratechain: PiratechainIo = {
    deriveViewingKey: async () => 'fakeViewingKey',
    getLatestNetworkHeight: async () => BIRTHDAY_HEIGHT,
    isValidAddress: async address =>
      checkAddress(
        [
          fakeNativeAddresses.piratechain,
          fakeNativeAddresses.piratechainRecipient
        ],
        address
      ),
    makeSynchronizer: rejectSynchronizer
  }

  const zcash: ZcashIo = {
    Tools: {
      deriveViewingKey: async () => 'fakeViewingKey',
      getBirthdayHeight: async () => BIRTHDAY_HEIGHT,
      getIronwoodActivationHeight: async () => null,
      isValidAddress: async (address, network) =>
        checkAddress(
          [
            fakeNativeAddresses.zcashRecipient,
            fakeNativeAddresses.zcashTransparent,
            fakeNativeAddresses.zcashUnified
          ],
          address,
          network
        )
    },
    makeSynchronizer: rejectSynchronizer
  }

  return { addressChecks, nativeIo: { monero, piratechain, zano, zcash } }
}

const fakePiratechainSynchronizer: Pick<
  PiratechainSynchronizer,
  'getCurrentAddress' | 'getSpendability'
> = {
  getCurrentAddress: async () => fakeNativeAddresses.piratechain,
  getSpendability: async () => ({
    repairQueued: false,
    rescanRequired: false,
    spendable: true
  })
}

const fakeZcashSynchronizer: Pick<ZcashSynchronizer, 'deriveUnifiedAddress'> = {
  deriveUnifiedAddress: async () => ({
    saplingAddress: 'zs1fakeSapling',
    transparentAddress: fakeNativeAddresses.zcashTransparent,
    unifiedAddress: fakeNativeAddresses.zcashUnified
  })
}

/**
 * What the engines of these two chains read once a sync has started. Only the
 * methods that work without a sync are here.
 */
export const fakeSynchronizers = {
  piratechain:
    fakePiratechainSynchronizer as unknown as PiratechainSynchronizer,
  zcash: fakeZcashSynchronizer as unknown as ZcashSynchronizer
}
