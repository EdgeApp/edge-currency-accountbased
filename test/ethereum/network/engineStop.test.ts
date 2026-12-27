import { assert } from 'chai'
import type { EdgeFetchFunction } from 'edge-core-js'
import { describe, it } from 'mocha'

import { snooze } from '../../../src/common/utils'
import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { fakeResponse, makeEvmTestEngine } from '../evmTestEngine'

const WALLET = '0x0000000000000000000000000000000000000001'
const BALANCE = '1000000000000000000'

describe('Work that outlives an engine stop', function () {
  // Loading the inner plugin compiles it, which can outrun mocha's default:
  this.timeout(30000)

  const makeEngine = async (
    fetch: EdgeFetchFunction = async () => fakeResponse({}, 500),
    pluginId: 'ethereum' | 'filecoinfevm' | 'pulsechain' = 'ethereum'
  ): Promise<EthereumEngine> =>
    await makeEvmTestEngine({
      fetch,
      nativeBalance: BALANCE,
      pluginId,
      publicKey: WALLET
    })

  it('drops a balance that arrives late', async function () {
    const engine = await makeEngine()
    const { ethNetwork } = engine
    ethNetwork.check = async () => ({ tokenBal: new Map([[null, '5']]) })

    const pending = ethNetwork.acquireTokenBalances()
    ethNetwork.stop()
    await pending
    assert.strictEqual(engine.walletLocalData.totalBalances[''], BALANCE)

    await ethNetwork.acquireTokenBalances()
    assert.strictEqual(engine.walletLocalData.totalBalances[''], '5')
  })

  for (const isStopped of [false, true]) {
    it(`${
      isStopped ? 'skips' : 'runs'
    } polls whose timer is still waiting`, async function () {
      const { ethNetwork } = await makeEngine()
      const methods: string[] = []
      ethNetwork.check = async method => {
        methods.push(method)
        return {}
      }

      ethNetwork.start()
      if (isStopped) ethNetwork.stop()
      await snooze(50)
      ethNetwork.stop()
      assert.sameMembers(
        methods,
        isStopped ? [] : ['fetchBlockheight', 'fetchNonce']
      )
    })
  }

  it('stops retrying a checkpoint', async function () {
    const engine = await makeEngine()
    const { ethNetwork } = engine
    let syncs = 0
    ethNetwork.acquireUpdates = async () => {
      ++syncs
      ethNetwork.stop()
    }
    await engine.syncNetwork({
      subscribeParam: { address: WALLET, checkpoint: '5', needsSync: true }
    })
    assert.strictEqual(syncs, 1)
  })

  for (const [pluginId, reply] of [
    ['filecoinfevm', { totalCount: 0, transfers: [] }],
    ['pulsechain', { items: [], next_page_params: null }]
  ] as const) {
    it(`starts a new ${pluginId} history scan after a resync`, async function () {
      // Hold the replies of the first scan:
      let release = (): void => {}
      const held = new Promise<void>(resolve => {
        release = resolve
      })
      let isHolding = true
      let requests = 0
      const engine = await makeEngine(async () => {
        ++requests
        if (isHolding) await held
        return fakeResponse(reply)
      }, pluginId)
      engine.engineOn = true
      engine.walletLocalData.blockHeight = 100

      const adapter = engine.ethNetwork.networkAdapters.find(
        adapter =>
          adapter.config.type === 'filfox' ||
          adapter.config.type === 'pulsechain-scan'
      )
      if (adapter?.fetchTxs == null) throw new Error('No scan adapter')
      const params = { startBlock: 0, startDate: 0, tokenId: null }

      const oldScan = adapter.fetchTxs(params)
      const sharedScan = adapter.fetchTxs(params)
      await snooze(10)
      const oldRequests = requests
      engine.ethNetwork.stop()

      // The old scan finishes first and must not record its height:
      release()
      await Promise.all([oldScan, sharedScan])
      assert.strictEqual(engine.walletLocalData.lastAddressQueryHeight, 0)
      assert.strictEqual(requests, oldRequests)

      isHolding = false
      await adapter.fetchTxs(params)
      assert.isAbove(requests, oldRequests)
      if (pluginId === 'filecoinfevm') {
        assert.strictEqual(engine.walletLocalData.lastAddressQueryHeight, 100)
      }
    })
  }
})
