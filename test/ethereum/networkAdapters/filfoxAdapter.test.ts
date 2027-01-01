import { Address } from '@zondax/izari-filecoin'
import { assert } from 'chai'
import { describe, it } from 'mocha'

import { FilfoxAdapter } from '../../../src/ethereum/networkAdapters/FilfoxAdapter'

const TOKEN_ID = 'eb466342c4d449bc9f53a865d5cb90586f405215'
const OWN_ADDRESS = `0x${'11'.repeat(20)}`

describe('FilfoxAdapter', function () {
  it('reports a token transfer under its token id', async function () {
    const f4 = (address: string): string =>
      Address.fromEthAddress('f' as any, address).toString()
    const transfer = {
      from: f4(`0x${'22'.repeat(20)}`),
      height: 100,
      message: 'cid',
      timestamp: 1717243200,
      to: f4(OWN_ADDRESS),
      token: f4(`0x${TOKEN_ID}`),
      value: '5'
    }
    const engine = {
      allTokensMap: {
        [TOKEN_ID]: {
          currencyCode: 'axlUSDC',
          networkLocation: { contractAddress: `0x${TOKEN_ID}` }
        }
      },
      enabledTokenIds: [TOKEN_ID],
      killCount: 0,
      getTokenInfo: () => undefined,
      walletId: 'wallet-1',
      walletLocalData: { lastAddressQueryHeight: 0 }
    }
    const adapter = new FilfoxAdapter(engine as any, {
      type: 'filfox',
      servers: ['https://filfox.test']
    })
    const raw = adapter as any
    raw.makeFilfoxApi = () => ({
      getAccountTokenTransfers: async () => ({
        totalCount: 1,
        transfers: [transfer]
      }),
      getMessageDetails: async () => ({ ethTransactionHash: '0xaa' })
    })

    const found: unknown[] = []
    await raw.scanTokenTransactionsFromFilfox(
      OWN_ADDRESS,
      0,
      0,
      (event: any) => {
        if (event.tx != null) found.push([event.tokenId, event.tx.tokenId])
      }
    )
    assert.deepEqual(found, [[TOKEN_ID, TOKEN_ID]])
  })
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
