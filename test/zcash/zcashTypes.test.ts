import { expect } from 'chai'
import { describe, it } from 'mocha'

import { asZcashWalletOtherData } from '../../src/zcash/zcashTypes'

const unified = { addressType: 'unifiedAddress', publicAddress: 'u1test' }
const sapling = { addressType: 'saplingAddress', publicAddress: 'zs1test' }
const transparent = {
  addressType: 'transparentAddress',
  publicAddress: 't1test'
}

describe('asZcashWalletOtherData', function () {
  it('keeps a unified and transparent address cache', function () {
    const otherData = asZcashWalletOtherData({
      cachedAddresses: [unified, transparent]
    })
    expect(otherData.cachedAddresses).deep.equals([unified, transparent])
  })

  it('drops the Sapling entry from a cache written before NU8', function () {
    const otherData = asZcashWalletOtherData({
      cachedAddresses: [unified, sapling, transparent]
    })
    expect(otherData.cachedAddresses).deep.equals([unified, transparent])
  })

  it('discards a cache in neither shape', function () {
    const otherData = asZcashWalletOtherData({
      cachedAddresses: [transparent, unified]
    })
    expect(otherData.cachedAddresses).equals(undefined)
  })
})
