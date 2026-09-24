import { assert } from 'chai'
import { describe, it } from 'mocha'

import { FilfoxAdapter } from '../../../src/ethereum/networkAdapters/FilfoxAdapter'

const OWN_ADDRESS = `0x${'11'.repeat(20)}`

describe('FilfoxAdapter', function () {
  it('writes nothing from a scan the engine was stopped during', async function () {
    let answer = (): void => {}
    const waiting = new Promise<void>(resolve => {
      answer = resolve
    })
    const added: unknown[] = []
    const engine = {
      addTransaction: (...args: unknown[]) => added.push(args),
      enabledTokenIds: [],
      getFreshAddress: async () => ({ publicAddress: OWN_ADDRESS }),
      killCount: 0,
      sendTransactionEvents() {},
      syncTracker: { updateHistoryRatio() {} },
      walletLocalData: { blockHeight: 200, lastAddressQueryHeight: 0 }
    }
    const adapter = new FilfoxAdapter(engine as any, {
      type: 'filfox',
      servers: ['https://filfox.test']
    })
    const raw = adapter as any
    raw.makeFilfoxApi = () => ({
      getAccountTransfers: async () => {
        await waiting
        return { totalCount: 1, transfers: [{ height: 100, message: 'cid' }] }
      }
    })
    const params = { startBlock: 0, startDate: 0, tokenId: null }
    const stale = adapter.fetchTxs(params)
    await new Promise(resolve => setTimeout(resolve, 5))

    // The restart gets a scan of its own rather than the stopped one:
    ++engine.killCount
    raw.makeFilfoxApi = () => ({
      getAccountTransfers: async () => ({ totalCount: 0, transfers: [] })
    })
    answer()
    await stale
    assert.equal(engine.walletLocalData.lastAddressQueryHeight, 0)
    assert.deepEqual(added, [])

    await adapter.fetchTxs(params)
    assert.equal(engine.walletLocalData.lastAddressQueryHeight, 200)
  })
})
