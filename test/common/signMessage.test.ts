import {
  Keypair,
  PublicKey,
  SystemProgram,
  TransactionMessage
} from '@solana/web3.js'
import { assert } from 'chai'
import { describe, it } from 'mocha'

import { asSignableText, checkSignAddress } from '../../src/common/signMessage'
import { utf8 } from '../../src/common/utf8'

const REJECTION = 'Only readable text messages can be signed'

// DFX's login message, which these engines must sign:
const DFX_MESSAGE =
  'By_signing_this_message,_you_confirm_that_you_are_the_sole_owner_of_the_provided_Blockchain_address._Your_ID:_7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV'

function makeTransferMessage(version: 'legacy' | 0): Uint8Array {
  const payer = Keypair.fromSeed(new Uint8Array(32).fill(1)).publicKey
  const message = new TransactionMessage({
    payerKey: payer,
    recentBlockhash: new PublicKey(new Uint8Array(32).fill(2)).toBase58(),
    instructions: [
      SystemProgram.transfer({
        fromPubkey: payer,
        toPubkey: new PublicKey(new Uint8Array(32).fill(3)),
        lamports: 1000
      })
    ]
  })
  return version === 'legacy'
    ? message.compileToLegacyMessage().serialize()
    : message.compileToV0Message().serialize()
}

describe('asSignableText', function () {
  it('accepts a login message', function () {
    assert.equal(asSignableText(utf8.parse(DFX_MESSAGE)), DFX_MESSAGE)
  })

  it('accepts tabs, line breaks and non-ASCII text', function () {
    const text = 'Sign in\r\n\tto Édge 🚀'
    assert.equal(asSignableText(utf8.parse(text)), text)
  })

  it('rejects a legacy Solana transaction message', function () {
    assert.throws(
      () => asSignableText(makeTransferMessage('legacy')),
      REJECTION
    )
  })

  it('rejects a v0 Solana transaction message', function () {
    assert.throws(() => asSignableText(makeTransferMessage(0)), REJECTION)
  })

  it('rejects control characters', function () {
    for (const byte of [0x00, 0x01, 0x1b, 0x7f]) {
      assert.throws(
        () => asSignableText(Uint8Array.from([0x41, byte, 0x42])),
        REJECTION
      )
    }
    // U+0085, a C1 control, as UTF-8:
    assert.throws(
      () => asSignableText(Uint8Array.from([0xc2, 0x85])),
      REJECTION
    )
  })

  it('rejects malformed UTF-8', function () {
    // A bare continuation byte, an overlong NUL, and an encoded surrogate:
    for (const bytes of [[0x80], [0xc0, 0x80], [0xed, 0xa0, 0x80]]) {
      assert.throws(() => asSignableText(Uint8Array.from(bytes)), REJECTION)
    }
  })
})

describe('checkSignAddress', function () {
  it('allows the wallet address or no address', function () {
    checkSignAddress({}, 'addr', 'Test')
    checkSignAddress({ otherParams: {} }, 'addr', 'Test')
    checkSignAddress({ otherParams: { publicAddress: 'addr' } }, 'addr', 'Test')
  })

  it('rejects another address', function () {
    assert.throws(
      () =>
        checkSignAddress(
          { otherParams: { publicAddress: 'other' } },
          'addr',
          'Test'
        ),
      'Test can only sign messages for the wallet address'
    )
  })
})
