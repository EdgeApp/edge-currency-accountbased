import { assert } from 'chai'
import { describe, it } from 'mocha'
import TronWeb from 'tronweb'

import { utf8 } from '../../src/common/utf8'
import { TronEngine } from '../../src/tron/TronEngine'
import { makeDfxLoginMessage } from '../dfxLogin'
import { expectRejection } from '../expectRejection'

const PRIVATE_KEY =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const ADDRESS = 'TZ1EafTG8FRtE6ef3H2dhaucDdjv36fzPY'
const MESSAGE = `Sign in with ${ADDRESS}`

// A login DFX's API accepted on prod, which DFX sent as a test vector:
const DFX_ADDRESS = 'TCS55r7TEkmc3BLMC7GqtQeFRqZj21kN11'
const DFX_SIGNATURE =
  '0x0fba7092b19f09ebea60b59ab666d9f9842f5c1ee2986c6770c4124f776b917405e8a7e8d068aef82e9cae471acd1401f70ff0db80f59ed8e78237be7da337551c'

/** Checks a TIP-191 (signMessageV2) signature over a DFX login message. */
function verifyDfxLogin(address: string, signature: string): boolean {
  const message = makeDfxLoginMessage(address)
  return (TronWeb as any).Trx.verifyMessageV2(message, signature) === address
}

// Only the fields `signBytes` reads:
const engine = { walletLocalData: { publicKey: ADDRESS } }

async function signBytes(
  bytes: Uint8Array,
  otherParams?: object
): Promise<string> {
  return await TronEngine.prototype.signBytes.call(
    engine as unknown as TronEngine,
    bytes,
    { tronKey: PRIVATE_KEY },
    { otherParams }
  )
}

describe('TronEngine signBytes', function () {
  it("signs a message TronWeb's verifyMessageV2 accepts", async function () {
    const signature = await signBytes(utf8.parse(MESSAGE))

    assert.match(signature, /^0x[0-9a-f]{130}$/)
    assert.equal(
      (TronWeb as any).Trx.verifyMessageV2(MESSAGE, signature),
      ADDRESS
    )
  })

  it('signs a DFX login in the format DFX accepts', async function () {
    // DFX's own login passes the same check as Edge's:
    assert.isTrue(verifyDfxLogin(DFX_ADDRESS, DFX_SIGNATURE))

    const signature = await signBytes(utf8.parse(makeDfxLoginMessage(ADDRESS)))
    assert.isTrue(verifyDfxLogin(ADDRESS, signature))
  })

  it('signs any bytes, since the message prefix separates it from transactions', async function () {
    const bytes = Uint8Array.from([0, 1, 0xff])
    const signature = await signBytes(bytes)

    assert.equal(
      (TronWeb as any).Trx.verifyMessageV2(bytes, signature),
      ADDRESS
    )
  })

  it('refuses another address', async function () {
    await expectRejection(
      signBytes(utf8.parse(MESSAGE), {
        publicAddress: 'TN8RtFXeQZyFHGmH1iiSRm5r4CRz1yWkCf'
      }),
      'Error: Tron can only sign messages for the wallet address'
    )
  })
})
