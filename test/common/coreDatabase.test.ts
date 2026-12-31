import { expect } from 'chai'
import {
  addEdgeCorePlugins,
  EdgeAccount,
  EdgeContext,
  EdgeCorePluginOptions,
  EdgeCurrencyWallet,
  EdgeFakeContextOptions,
  EdgeFakeWorld,
  EdgeTokenId,
  lockEdgeCorePlugins,
  makeFakeEdgeWorld
} from 'edge-core-js'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'

import { optimism } from '../../src/ethereum/info/optimismInfo'
import { FakeEvmChain, fakeTxid, makeFakeEvmChain } from '../fake/fakeEvmChain'
import { installNetworkGuard } from '../fake/fakeNetworkGuard'

const PIN = '1234'
const TOKEN_ID = '4200000000000000000000000000000000000042'
const TOKEN_CONTRACT = `0x${TOKEN_ID}`
const BALANCE_CHECKER = '0xb1c568e9c3e6bdaf755a60c7418c269eb11524fc'

/**
 * The real Optimism engine in a real core account, so its transactions go
 * through the core's queue and database and come back through the wallet API.
 * `txStore.test.ts` and `resync.test.ts` cover the same store with no core.
 */
describe('an account-based engine in a core account', function () {
  this.timeout(30000)

  let chain: FakeEvmChain
  let guard: ReturnType<typeof installNetworkGuard>
  let world: EdgeFakeWorld

  before(async function () {
    guard = installNetworkGuard()
    chain = await makeFakeEvmChain({
      balanceChecker: BALANCE_CHECKER,
      tokenContract: TOKEN_CONTRACT
    })
    addEdgeCorePlugins({
      optimism: (opts: EdgeCorePluginOptions) =>
        optimism({
          ...opts,
          io: { ...opts.io, fetch: chain.fetch, fetchCors: chain.fetch },
          initOptions: { etherscanApiKey: 'fake' },
          infoPayload: {
            networkAdapterConfigs: [
              {
                type: 'rpc',
                servers: [chain.uri],
                ethBalCheckerContract: BALANCE_CHECKER
              },
              { type: 'evmscan', servers: ['https://api.etherscan.io'] }
            ]
          }
        })
    })
    lockEdgeCorePlugins()
  })

  after(async function () {
    await chain.close()
    guard.restore()
  })

  beforeEach(async function () {
    world = await makeFakeEdgeWorld([], { onLog() {} })
    chain.scans.length = 0
  })

  afterEach(async function () {
    await world.close()
    expect(guard.refused).deep.equals([])
    expect(chain.problems).deep.equals([])
  })

  /** Makes a context on the one device, as each run of the app does. */
  async function makeContext(): Promise<EdgeContext> {
    // The fake world passes `infoServer` through, though its type omits it:
    const opts: EdgeFakeContextOptions & { infoServer: string } = {
      apiKey: '',
      appId: '',
      device: 'phone',
      infoServer: chain.uri,
      plugins: { optimism: true }
    }
    return await world.makeEdgeContext(opts)
  }

  async function createAccount(): Promise<EdgeAccount> {
    const context = await makeContext()
    return await context.createAccount({ pin: PIN })
  }

  /** Logs in from a second run of the app. */
  async function loginAgain(rootLoginId: string): Promise<EdgeAccount> {
    const context = await makeContext()
    // By PIN, since the `scrypt-js` this repository pins cannot do passwords:
    return await context.loginWithPIN(rootLoginId, PIN, { useLoginId: true })
  }

  async function createWallet(account: EdgeAccount): Promise<{
    wallet: EdgeCurrencyWallet
    address: string
  }> {
    const wallet = await account.createCurrencyWallet('wallet:optimism', {
      enabledTokenIds: [TOKEN_ID]
    })
    const [{ publicAddress }] = await wallet.getAddresses({ tokenId: null })
    return { wallet, address: publicAddress }
  }

  async function readTxids(
    wallet: EdgeCurrencyWallet,
    tokenId: EdgeTokenId = null
  ): Promise<string[]> {
    const txs = await wallet.getTransactions({ tokenId })
    return txs.map(tx => tx.txid).sort((a, b) => a.localeCompare(b))
  }

  async function waitForTxids(
    wallet: EdgeCurrencyWallet,
    txids: string[],
    tokenId: EdgeTokenId = null
  ): Promise<void> {
    const expected = [...txids].sort((a, b) => a.localeCompare(b))
    let seen: string[] = []
    for (let i = 0; i < 500; ++i) {
      seen = await readTxids(wallet, tokenId)
      if (seen.join() === expected.join()) return
      await new Promise(resolve => setTimeout(resolve, 20))
    }
    expect(seen).deep.equals(expected)
  }

  const nativeTxids = (address: string): string[] => [
    fakeTxid(address, 'receive'),
    fakeTxid(address, 'send')
  ]

  async function readNote(
    wallet: EdgeCurrencyWallet,
    txid: string
  ): Promise<string | undefined> {
    const txs = await wallet.getTransactions({ tokenId: null })
    return txs.find(tx => tx.txid === txid)?.metadata?.notes
  }

  it('stores what the engine reports, with each token apart', async function () {
    const account = await createAccount()
    const { address, wallet } = await createWallet(account)
    await waitForTxids(wallet, nativeTxids(address))
    await waitForTxids(wallet, [fakeTxid(address, 'token')], TOKEN_ID)

    const [send] = (await wallet.getTransactions({ tokenId: null })).filter(
      tx => tx.isSend
    )
    // 100 sent, 21000 gas at 1000, and 100 to the rollup's base chain:
    expect(send.nativeAmount).equals('-21000200')
    expect(send.networkFee).equals('21000100')
    expect(send.blockHeight).equals(2000)
    const [token] = await wallet.getTransactions({ tokenId: TOKEN_ID })
    expect(token.nativeAmount).equals('700')
    await account.logout()
  })

  it('answers from the database after a new login', async function () {
    const account = await createAccount()
    const { rootLoginId } = account
    const { address, wallet } = await createWallet(account)
    await waitForTxids(wallet, nativeTxids(address))
    await waitForTxids(wallet, [fakeTxid(address, 'token')], TOKEN_ID)

    // The engine saves how far it has read every ten seconds, and each time
    // it starts. Without that save the next login would read it all again:
    await wallet.changePaused(true)
    await wallet.changePaused(false)
    await new Promise(resolve => setTimeout(resolve, 1000))
    await account.logout()

    const release = chain.hold()
    try {
      chain.scans.length = 0
      const next = await loginAgain(rootLoginId)
      const nextWallet = await next.waitForCurrencyWallet(wallet.id)
      expect(await readTxids(nextWallet)).has.members(nativeTxids(address))
      expect(await readTxids(nextWallet, TOKEN_ID)).deep.equals([
        fakeTxid(address, 'token')
      ])
      expect(chain.scans).deep.equals([])

      // It carries on from there, rather than asking for everything again:
      const added = chain.addReceive(address, 4990)
      release()
      await waitForTxids(nextWallet, [...nativeTxids(address), added])
      const native = chain.scans.filter(({ action }) => action === 'txlist')
      expect(native.length).greaterThan(0)
      for (const { startBlock } of native) expect(startBlock).greaterThan(2000)
      await next.logout()
    } finally {
      release()
    }
  })

  it('brings the history back after a resync, with its notes', async function () {
    const account = await createAccount()
    const { address, wallet } = await createWallet(account)
    const txids = nativeTxids(address)
    await waitForTxids(wallet, txids)
    await wallet.saveTxMetadata({
      txid: txids[0],
      tokenId: null,
      metadata: { notes: 'a note' }
    })

    // A transaction only the resync can find, since it is an old one:
    const added = chain.addReceive(address, 500)
    chain.scans.length = 0
    await wallet.resyncBlockchain()
    await waitForTxids(wallet, [...txids, added])
    expect(
      chain.scans.some(
        ({ action, startBlock }) => action === 'txlist' && startBlock === 0
      )
    ).equals(true)
    expect(await readNote(wallet, txids[0])).equals('a note')
    expect(await readNote(wallet, txids[1])).equals(undefined)
    await account.logout()
  })

  it('keeps two wallets of one plugin apart', async function () {
    const account = await createAccount()
    const first = await createWallet(account)
    const second = await createWallet(account)
    expect(first.address).not.equals(second.address)
    await waitForTxids(first.wallet, nativeTxids(first.address))
    await waitForTxids(second.wallet, nativeTxids(second.address))

    // One database holds both, and tells them apart:
    const { transactions } = await account.transactions.queryTxs({
      tokenIds: [null]
    })
    const found = transactions.map(tx => `${tx.walletId} ${tx.txid}`)
    expect(found).has.members([
      ...nativeTxids(first.address).map(txid => `${first.wallet.id} ${txid}`),
      ...nativeTxids(second.address).map(txid => `${second.wallet.id} ${txid}`)
    ])
    await account.logout()
  })
})
