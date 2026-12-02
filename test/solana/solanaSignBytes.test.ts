import { Keypair } from '@solana/web3.js'
import bs58 from 'bs58'
import { assert } from 'chai'
import { describe, it } from 'mocha'
import { base16 } from 'rfc4648'
import nacl from 'tweetnacl'

import { utf8 } from '../../src/common/utf8'
import { SolanaEngine } from '../../src/solana/SolanaEngine'
import { makeDfxLoginMessage } from '../dfxLogin'
import { expectRejection } from '../expectRejection'

const keypair = Keypair.fromSeed(new Uint8Array(32).fill(7))
const ADDRESS = keypair.publicKey.toBase58()
const PRIVATE_KEYS = { solanaKey: base16.stringify(keypair.secretKey) }
const MESSAGE = utf8.parse(`Sign in with ${ADDRESS}`)

// A login DFX's API accepted on prod, which DFX sent as a test vector:
const DFX_ADDRESS = 'HirwiQnZRAZPys7vSbMZHSYk6DYrzWJw8d8UiU3MVJFH'
const DFX_SIGNATURE =
  '5sXn5J5aYzwCQfcb5Thv8mxcCwFZ764bxjVHDQGwbV2jBAtK7TdtrzekvaP6aeWg3tNQKsfjfoAacRhsua467vd9'

/** Checks a base58 ed25519 signature over a DFX login message. */
function verifyDfxLogin(address: string, signature: string): boolean {
  return nacl.sign.detached.verify(
    utf8.parse(makeDfxLoginMessage(address)),
    bs58.decode(signature),
    bs58.decode(address)
  )
}

// Only the fields `signBytes` reads:
const engine = {
  base58PublicKey: ADDRESS,
  currencyInfo: { pluginId: 'solana' }
}

async function signBytes(
  bytes: Uint8Array,
  otherParams?: object
): Promise<string> {
  return await SolanaEngine.prototype.signBytes.call(
    engine as unknown as SolanaEngine,
    bytes,
    PRIVATE_KEYS,
    { otherParams }
  )
}

describe('SolanaEngine signBytes', function () {
  it('signs the bytes as a base58 ed25519 signature', async function () {
    const signature = await signBytes(MESSAGE)

    assert.match(signature, /^[1-9A-HJ-NP-Za-km-z]{87,88}$/)
    assert.isTrue(
      nacl.sign.detached.verify(
        MESSAGE,
        bs58.decode(signature),
        keypair.publicKey.toBytes()
      )
    )
  })

  it('signs a DFX login in the format DFX accepts', async function () {
    // DFX's own login passes the same check as Edge's:
    assert.isTrue(verifyDfxLogin(DFX_ADDRESS, DFX_SIGNATURE))

    const signature = await signBytes(utf8.parse(makeDfxLoginMessage(ADDRESS)))
    assert.isTrue(verifyDfxLogin(ADDRESS, signature))
  })

  it('signs for its own address', async function () {
    const signature = await signBytes(MESSAGE, { publicAddress: ADDRESS })
    assert.equal(signature, await signBytes(MESSAGE))
  })

  it('refuses another address', async function () {
    await expectRejection(
      signBytes(MESSAGE, { publicAddress: '11111111111111111111111111111111' }),
      'Error: Solana can only sign messages for the wallet address'
    )
  })

  it('refuses bytes that are not readable text', async function () {
    // A message header: one signature, no read-only accounts.
    await expectRejection(
      signBytes(Uint8Array.from([1, 0, 1, 2])),
      'Error: Only readable text messages can be signed'
    )
  })
})
