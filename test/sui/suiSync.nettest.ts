import { Transaction } from '@mysten/sui/transactions'
import { assert } from 'chai'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeCurrencyPlugin,
  EdgeIo,
  EdgeTransaction,
  makeFakeIo
} from 'edge-core-js'
import { before, describe, it } from 'mocha'
import fetch from 'node-fetch'

import { snooze } from '../../src/common/utils'
import edgeCorePlugins from '../../src/index'
import { SuiEngine } from '../../src/sui/SuiEngine'
import { BALANCES_QUERY, cleanBalances } from '../../src/sui/suiGraphql'
import { fakeLog } from '../fake/fakeLog'

/**
 * A mainnet address with SUI and a short history. Its public key comes from
 * the signature of its transaction FXNxwLSKAkFN3YSqky9gfkWR5k6itY22UyQMmVk3GTay,
 * so the wallet is watch-only: no private key is needed to sync or to build
 * and dry-run a spend.
 */
const FIXTURE_ADDRESS =
  '0x3c6315c677f5a4929b2acf161d3c91ddf778d9dff33913556cd0c46b942354c4'
const FIXTURE_PUBLIC_KEY = '46gUm0wOs79lzdvCrB3OhF1nwY+OJfpD1v659IiKe8M='
/**
 * A mainnet address holding USDC and SUI,
 * 0xd08c22357a2b222be7cccc5bdcdbb07cdb5d3c517e53c9da884e3c1e8707fc14. Its
 * public key comes from the signature of its transaction
 * 5dD8Ko575XG7Ao4XH44PPj55kCp9ePCVsxAsnKiUaMcv.
 */
const USDC_HOLDER_PUBLIC_KEY = 'fPShuiVe87o/CbmBRwx3+AODhB/zglL/JrJzcjnU8XE='
const USDC_TYPE =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'
const USDC_ID =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7usdcUSDC'

const GRAPHQL_URL = 'https://graphql.mainnet.sui.io/graphql'

const fakeIo = makeFakeIo()
const io: EdgeIo = {
  ...fakeIo,
  fetch: fetch as unknown as EdgeIo['fetch'],
  fetchCors: fetch as unknown as EdgeIo['fetch']
}
const pluginOpts: EdgeCorePluginOptions = {
  infoPayload: {},
  initOptions: {},
  io,
  log: fakeLog,
  nativeIo: {},
  pluginDisklet: fakeIo.disklet
}

/** The SUI total the service reports, asked directly. */
const directSuiBalance = async (): Promise<string> => {
  const response = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      query: BALANCES_QUERY,
      operationName: 'suiBalances',
      variables: { owner: FIXTURE_ADDRESS, after: null }
    })
  })
  const { balances } = cleanBalances(await response.json())
  return (
    balances.find(({ coinType }) => coinType === '0x2::sui::SUI')
      ?.totalBalance ?? '0'
  )
}

interface Wallet {
  engine: SuiEngine
  syncRatios: number[]

  /** Every transaction `onTransactions` reported, in order. */
  reported: EdgeTransaction[]

  /** The variables of each `suiAddressTransactions` request, in order. */
  historyRequests: Array<{ [name: string]: unknown }>
}

interface OpenOptions {
  enabledTokenIds?: string[]
  disklet?: EdgeIo['disklet']

  /**
   * Opens with no `seenTxCheckpoint`, as a first sync does, so the engine
   * loads its stored transactions as it opens.
   */
  loadStored?: boolean
}

const openWallet = async (
  publicKey: string = FIXTURE_PUBLIC_KEY,
  opts: OpenOptions = {}
): Promise<Wallet> => {
  const {
    enabledTokenIds = [],
    disklet = makeFakeIo().disklet,
    loadStored = false
  } = opts
  const historyRequests: Array<{ [name: string]: unknown }> = []
  const recordingFetch = async (
    url: string,
    init?: { body?: unknown }
  ): Promise<unknown> => {
    const body = JSON.parse(String(init?.body ?? '{}'))
    if (body.operationName === 'suiAddressTransactions') {
      historyRequests.push(body.variables)
    }
    return await fetch(url, init as any)
  }
  const plugin: EdgeCurrencyPlugin = edgeCorePlugins.sui({
    ...pluginOpts,
    io: { ...io, fetch: recordingFetch as unknown as EdgeIo['fetch'] }
  })
  const syncRatios: number[] = []
  const reported: EdgeTransaction[] = []
  const noop = (): void => {}
  const callbacks: EdgeCurrencyEngineCallbacks = {
    onAddressChanged: noop,
    onAddressesChecked: noop,
    onBalanceChanged: noop,
    onBlockHeightChanged: noop,
    onNewTokens: noop,
    onSeenTxCheckpoint: noop,
    onStakingStatusChanged: noop,
    onSubscribeAddresses: noop,
    onSyncStatusChanged: status => syncRatios.push(status.totalRatio),
    onTokenBalanceChanged: noop,
    onTransactions: events =>
      reported.push(...events.map(event => event.transaction)),
    onTransactionsChanged: noop,
    onTxidsChanged: noop,
    onUnactivatedTokenIdsChanged: noop,
    onWcNewContractCall: noop
  }
  const engineOpts: EdgeCurrencyEngineOptions = {
    callbacks,
    customTokens: {},
    enabledTokenIds,
    log: fakeLog,
    seenTxCheckpoint: loadStored ? undefined : '0',
    userSettings: {},
    walletLocalDisklet: disklet,
    walletLocalEncryptedDisklet: disklet,
    walletSettings: {}
  }
  const engine = await plugin.makeCurrencyEngine(
    {
      id: 'sui-nettest',
      type: 'wallet:sui',
      keys: { publicKey }
    },
    engineOpts
  )
  return {
    engine: engine as SuiEngine,
    syncRatios,
    reported,
    historyRequests
  }
}

/** Starts the engine and waits for it to report a full sync. */
const syncWallet = async (wallet: Wallet, ms: number): Promise<void> => {
  await wallet.engine.startEngine()
  const deadline = Date.now() + ms
  while (!wallet.syncRatios.includes(1) && Date.now() < deadline) {
    await snooze(500)
  }
  await wallet.engine.killEngine()
  assert.include(wallet.syncRatios, 1, 'the wallet never reached 100%')
}

describe('Sui mainnet over GraphQL', function () {
  this.timeout(60000)

  let wallet: Wallet

  before(async function () {
    wallet = await openWallet()
  })

  it('balance: reads the SUI balance', async function () {
    const { engine, syncRatios } = wallet
    const expected = await directSuiBalance()

    await engine.queryBalance()

    assert.equal(engine.getBalance({ tokenId: null }), expected)
    // Balance done, history not started: half of the wallet's sync.
    assert.equal(syncRatios[syncRatios.length - 1], 0.5)
  })

  it('spend: builds and dry-runs a SUI send', async function () {
    const { engine } = wallet
    if (engine.getBalance({ tokenId: null }) === '0') {
      await engine.queryBalance()
    }
    const balance = engine.getBalance({ tokenId: null })
    assert.isTrue(BigInt(balance) > BigInt(20000000), `balance ${balance}`)

    const edgeTx = await engine.makeSpend({
      tokenId: null,
      spendTargets: [{ publicAddress: '0x5', nativeAmount: '1000' }]
    })
    const fee = BigInt(edgeTx.networkFee)
    assert.isTrue(fee > BigInt(0), `fee ${edgeTx.networkFee}`)
    assert.equal(edgeTx.nativeAmount, `-${String(BigInt(1000) + fee)}`)

    const { unsignedBase64 } = edgeTx.otherParams as { unsignedBase64: string }
    const data = Transaction.from(unsignedBase64).getData()
    assert.equal(data.sender, FIXTURE_ADDRESS)
    assert.isAbove(data.gasData.payment?.length ?? 0, 0)
    assert.isTrue(BigInt(data.gasData.budget ?? 0) >= fee)
    console.log(
      `    spend fee ${edgeTx.networkFee}, budget ${String(
        data.gasData.budget
      )}, gas coins ${String(
        data.gasData.payment?.map(ref => ref.objectId).join(',')
      )}`
    )
  })

  it('spend: refuses more than the wallet holds', async function () {
    const { engine } = wallet
    const balance = engine.getBalance({ tokenId: null })

    // Within the balance but not its fee: this one reaches the dry run.
    for (const nativeAmount of [
      String(BigInt(balance) - BigInt(1)),
      String(BigInt(balance) + BigInt(1))
    ]) {
      let error: unknown
      try {
        await engine.makeSpend({
          tokenId: null,
          spendTargets: [{ publicAddress: '0x5', nativeAmount }]
        })
      } catch (e) {
        error = e
      }
      assert.equal(
        (error as Error | undefined)?.name,
        'InsufficientFundsError',
        `spending ${nativeAmount} of ${balance}: ${String(error)}`
      )
    }
  })

  it('spend: builds and dry-runs a USDC send', async function () {
    const { engine } = await openWallet(USDC_HOLDER_PUBLIC_KEY, {
      enabledTokenIds: [USDC_ID]
    })
    await engine.queryBalance()
    const usdc = engine.getBalance({ tokenId: USDC_ID })
    assert.isTrue(BigInt(usdc) >= BigInt(1000), `USDC balance ${usdc}`)

    const edgeTx = await engine.makeSpend({
      tokenId: USDC_ID,
      spendTargets: [{ publicAddress: '0x5', nativeAmount: '1000' }]
    })
    assert.equal(edgeTx.nativeAmount, '-1000')
    assert.equal(edgeTx.networkFee, '0')
    assert.isTrue(BigInt(edgeTx.parentNetworkFee ?? '0') > BigInt(0))

    const { unsignedBase64 } = edgeTx.otherParams as { unsignedBase64: string }
    const data = Transaction.from(unsignedBase64).getData()
    const coinInputs = data.inputs.filter(
      input => input.Object?.ImmOrOwnedObject != null
    )
    assert.isAbove(coinInputs.length, 0)
    console.log(
      `    ${USDC_TYPE.split('::')[2]} spend fee ${String(
        edgeTx.parentNetworkFee
      )}, coin inputs ${coinInputs.length}`
    )
  })

  it('syncs: reaches 100% with full history, then re-syncs without duplicates', async function () {
    this.timeout(300000)
    const { disklet } = makeFakeIo()

    const first = await openWallet(FIXTURE_PUBLIC_KEY, { disklet })
    const expected = await directSuiBalance()
    await syncWallet(first, 120000)
    // Persist the history and its checkpoint for the second engine:
    await (
      first.engine as unknown as { saveWalletLoop: () => Promise<void> }
    ).saveWalletLoop()

    assert.equal(first.engine.getBalance({ tokenId: null }), expected)
    const txids = first.reported.map(tx => tx.txid)
    assert.isAtLeast(txids.length, 2)
    for (const tx of first.reported) {
      assert.isAbove(tx.blockHeight, 0, tx.txid)
      assert.isAbove(tx.date, 0, tx.txid)
      assert.match(tx.txid, /^[1-9A-HJ-NP-Za-km-z]{43,44}$/)
    }
    assert.deepEqual(first.historyRequests[0], {
      owner: FIXTURE_ADDRESS,
      after: null
    })
    const checkpoint = first.engine.otherData.historyCheckpoint
    assert.isString(checkpoint)
    console.log(
      `    ${
        txids.length
      } transactions, balance ${expected}, checkpoint ${String(checkpoint)}`
    )

    // A second engine on the same storage starts from the saved checkpoint:
    const second = await openWallet(FIXTURE_PUBLIC_KEY, {
      disklet,
      loadStored: true
    })
    assert.equal(second.engine.otherData.historyCheckpoint, checkpoint)
    await syncWallet(second, 120000)

    assert.deepEqual(second.historyRequests[0], {
      owner: FIXTURE_ADDRESS,
      after: null,
      afterCheckpoint: Number(checkpoint) - 1
    })
    // The transactions it read again are already stored, so none is added:
    const readAgain = second.reported.filter(tx => txids.includes(tx.txid))
    assert.deepEqual(
      readAgain.map(tx => tx.txid),
      []
    )
    const stored = (await second.engine.getTransactions({ tokenId: null })).map(
      tx => tx.txid
    )
    assert.equal(new Set(stored).size, stored.length)
    assert.includeMembers(stored, txids)
    console.log(
      `    re-sync asked after checkpoint ${Number(checkpoint) - 1}, stored ${
        stored.length
      } transactions, ${second.reported.length} new`
    )
  })
})
