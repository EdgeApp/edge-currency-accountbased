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
})
