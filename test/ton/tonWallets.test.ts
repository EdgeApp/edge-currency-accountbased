import { WalletContractV5R1 } from '@ton/ton'
import { assert } from 'chai'
import { describe, it } from 'mocha'

import { makeTonWallet } from '../../src/ton/tonWallets'

// The public key of an existing Edge wallet:
const publicKey = Buffer.from(
  'abbd2a1c784a6086850c172bcc7d56208e4dea0a51b9389ba21d174ff864c17a',
  'hex'
)

describe('makeTonWallet', function () {
  it('builds the v5r1 wallet released versions use', function () {
    const wallet = makeTonWallet('v5r1', publicKey)
    const released = WalletContractV5R1.create({ publicKey })

    assert.equal(
      wallet.address.toString({ bounceable: false }),
      'UQBMe4Uy8xsQfJbL62kft4YzCWj0YLxcmJTWvkwRKLuWAatE'
    )
    assert.isTrue(wallet.init.code.equals(released.init.code))
    assert.isTrue(wallet.init.data.equals(released.init.data))
  })

  it('builds the v4r2 wallet other wallets show', function () {
    // From MyTonWallet's compatibility vectors:
    const wallet = makeTonWallet(
      'v4r2',
      Buffer.from(
        'b6b02c67c0b8daeec37a26fa6e6d653e35aef662545524f8dfacd2989ffb3d7a',
        'hex'
      )
    )

    assert.equal(
      wallet.address.toRawString(),
      '0:494135bb376f4e436bf295644e9a62fbd7fe3ec86c2f3d835c92af2c07790d0a'
    )
  })
})
