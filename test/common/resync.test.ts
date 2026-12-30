import { expect } from 'chai'
import { describe, it } from 'mocha'

import { makeStoreFixture } from './txStoreFixture'

describe('resyncBlockchain', function () {
  it('starts the engine again when the clear fails', async function () {
    const { engine } = await makeStoreFixture()
    const raw = engine as any
    raw.clearBlockchainCache = async () => {
      throw new Error('disk full')
    }
    await engine.startEngine()
    let error: unknown
    await engine.resyncBlockchain().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('disk full')
    expect(engine.engineOn).equals(true)
    await engine.killEngine()
  })
})
