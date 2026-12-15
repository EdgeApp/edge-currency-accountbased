import { assert } from 'chai'
import { describe, it } from 'mocha'

import { utf8 } from '../../src/common/utf8'
import { ZanoEngine } from '../../src/zano/ZanoEngine'
import { ZanoTools } from '../../src/zano/ZanoTools'
import { expectRejection } from '../expectRejection'
import { FAKE_ZANO_ADDRESS, makeFakeZanoEngine } from '../fake/fakeZanoEngine'

const SIGNATURE = 'ab'.repeat(64)
const MESSAGE = utf8.parse(`Sign in with ${FAKE_ZANO_ADDRESS}`)
const PRIVATE_KEYS = {
  zanoMnemonic: 'test mnemonic',
  zanoStoragePath: '/tmp/zano-test'
}

interface SignCall {
  walletId: number
  bytes: Uint8Array
}

async function makeEngine(calls: SignCall[]): Promise<ZanoEngine> {
  const tools = {
    zano: {
      async signBytes(walletId: number, bytes: Uint8Array) {
        calls.push({ walletId, bytes })
        return { sig: SIGNATURE, pkey: 'cd'.repeat(32) }
      }
    }
  } as unknown as ZanoTools
  const engine = await makeFakeZanoEngine({ tools })
  ;(engine as any).nativeId = { get: async () => 3 }
  return engine
}

describe('ZanoEngine signBytes', function () {
  it('signs with the open native wallet and returns the signature', async function () {
    const calls: SignCall[] = []
    const engine = await makeEngine(calls)

    const signature = await engine.signBytes(MESSAGE, PRIVATE_KEYS, {})

    assert.equal(signature, SIGNATURE)
    assert.deepEqual(calls, [{ walletId: 3, bytes: MESSAGE }])
  })

  it('signs for its own address', async function () {
    const calls: SignCall[] = []
    const engine = await makeEngine(calls)

    await engine.signBytes(MESSAGE, PRIVATE_KEYS, {
      otherParams: { publicAddress: FAKE_ZANO_ADDRESS }
    })

    assert.equal(calls.length, 1)
  })

  it('refuses another address', async function () {
    const calls: SignCall[] = []
    const engine = await makeEngine(calls)

    await expectRejection(
      engine.signBytes(MESSAGE, PRIVATE_KEYS, {
        otherParams: { publicAddress: 'ZxOtherAddress' }
      }),
      'Error: Zano can only sign messages for the wallet address'
    )
    assert.deepEqual(calls, [])
  })

  it('signs any bytes, since the wallet tags the hash it signs', async function () {
    const calls: SignCall[] = []
    const engine = await makeEngine(calls)
    const bytes = Uint8Array.from([0x61, 0x6c, 0x00])

    await engine.signBytes(bytes, PRIVATE_KEYS, {})

    assert.deepEqual(calls, [{ walletId: 3, bytes }])
  })

  it('fails when the native wallet cannot start', async function () {
    const calls: SignCall[] = []
    const engine = await makeEngine(calls)
    ;(engine as any).nativeId = { get: async () => undefined }

    await expectRejection(
      engine.signBytes(MESSAGE, PRIVATE_KEYS, {}),
      'Error: Wallet is not running'
    )
  })
})
