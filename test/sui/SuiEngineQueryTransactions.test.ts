import { normalizeSuiAddress } from '@mysten/sui/utils'
import { assert } from 'chai'
import { EdgeTokenMap, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import { DATA_STORE_FILE } from '../../src/common/types'
import { snooze } from '../../src/common/utils'
import { SuiEngine } from '../../src/sui/SuiEngine'
import type { SuiNetworkInfo } from '../../src/sui/suiTypes'
import {
  FAKE_ADDRESS,
  FAKE_GRAPHQL_URL,
  FAKE_GRAPHQL_URL_2,
  FakeGraphqlRoute,
  FakeSuiGraphql,
  makeFakeSuiEngine,
  makeFakeSuiGraphql
} from './fakeSuiGraphql'

const OTHER = normalizeSuiAddress('0xbeef')
const SUI_REPR =
  '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'

/** computation + storage - rebate = 2500 */
const GAS_SUMMARY = {
  computationCost: 1000,
  storageCost: 2000,
  storageRebate: 500,
  nonRefundableStorageFee: 5
}

/** The `networkFees` of a transaction whose gas the wallet paid. */
const SUI_FEE = [{ tokenId: null, nativeAmount: '2500' }]

const balanceChanges = (amounts: string[], hasNextPage = false): unknown => ({
  pageInfo: { hasNextPage, endCursor: 'MA==' },
  nodes: amounts.map(amount => ({
    amount,
    coinType: { repr: SUI_REPR },
    owner: { address: FAKE_ADDRESS }
  }))
})

const USDC_TYPE =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'
const USDC_ID =
  '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7usdcUSDC'
const builtinTokens: EdgeTokenMap = {
  [USDC_ID]: {
    currencyCode: 'USDC',
    denominations: [{ multiplier: '1000000', name: 'USDC' }],
    displayName: 'USD Coin',
    networkLocation: { contractAddress: USDC_TYPE }
  }
}

/** The wallet's balance changes, by coin type. */
const coinChanges = (changes: Array<[string, string]>): unknown => ({
  pageInfo: { hasNextPage: false, endCursor: null },
  nodes: changes.map(([repr, amount]) => ({
    amount,
    coinType: { repr },
    owner: { address: FAKE_ADDRESS }
  }))
})

/** One row of `suiAddressTransactions`. */
const txRow = (
  digest: string,
  checkpoint: number,
  sender: string | null = OTHER,
  changes: unknown = balanceChanges(['5']),
  gasOwner: string | null = sender
): unknown => ({
  digest,
  sender: sender == null ? null : { address: sender },
  gasInput: { gasSponsor: gasOwner == null ? null : { address: gasOwner } },
  transactionBcs: 'AAAA',
  signatures: [{ signatureBytes: 'AA==' }],
  effects: {
    timestamp: '2023-11-14T22:13:20.000Z',
    checkpoint: { sequenceNumber: checkpoint },
    gasEffects: { gasSummary: GAS_SUMMARY },
    balanceChanges: changes
  }
})

const txPage = (
  nodes: unknown[],
  endCursor: string | null = null
): unknown => ({
  data: {
    transactions: {
      pageInfo: { hasNextPage: endCursor != null, endCursor },
      nodes
    }
  }
})

interface Wallet {
  engine: SuiEngine
  fake: FakeSuiGraphql

  /** Every transaction `onTransactions` reported, in order. */
  reported: EdgeTransaction[]

  /** Every total sync ratio reported, in order. */
  ratios: number[]
}

const makeWallet = async (
  routes: { [name: string]: FakeGraphqlRoute },
  opts: {
    builtinTokens?: EdgeTokenMap
    byUrl?: { [url: string]: { [name: string]: FakeGraphqlRoute } }
    networkInfo?: Partial<SuiNetworkInfo>
    savedOtherData?: object
  } = {}
): Promise<Wallet> => {
  const fake = makeFakeSuiGraphql(routes, opts.byUrl)
  if (opts.savedOtherData != null) {
    await fake.io.disklet.setText(
      DATA_STORE_FILE,
      JSON.stringify({ otherData: opts.savedOtherData })
    )
  }
  const reported: EdgeTransaction[] = []
  const ratios: number[] = []
  const engine = await makeFakeSuiEngine(fake, {
    builtinTokens: opts.builtinTokens,
    enabledTokenIds: Object.keys(opts.builtinTokens ?? {}),
    networkInfo: opts.networkInfo,
    callbacks: {
      onSyncStatusChanged: status => ratios.push(status.totalRatio),
      onTransactions: events =>
        reported.push(...events.map(event => event.transaction))
    }
  })
  // Balances are done, so a finished history sweep completes the sync:
  engine.syncTracker.setBalanceRatios([null], 1)
  // On, so a pass runs, without the polling loops:
  engine.engineOn = true
  return { engine, fake, reported, ratios }
}

/** The variables of each `suiAddressTransactions` request, in order. */
const historyRequests = (
  fake: FakeSuiGraphql
): Array<{ [name: string]: unknown }> =>
  fake.calls
    .filter(call => call.operationName === 'suiAddressTransactions')
    .map(call => call.variables)

const txids = (txs: EdgeTransaction[]): string[] => txs.map(tx => tx.txid)

/** Runs `fn` with `shuffleArray` keeping its input order. */
async function withoutShuffle<T>(fn: () => Promise<T>): Promise<T> {
  const random = Math.random
  // `shuffleArray` swaps each element with itself when this is just under 1.
  Math.random = () => 0.999
  try {
    return await fn()
  } finally {
    Math.random = random
  }
}

describe('SuiEngine history sweep', function () {
  it('sweeps a new wallet from the beginning and completes the sync', async function () {
    const { engine, fake, reported, ratios } = await makeWallet({
      suiAddressTransactions: () =>
        txPage([txRow('a', 100, FAKE_ADDRESS), txRow('b', 101)])
    })

    await engine.queryTransactions()

    assert.deepEqual(historyRequests(fake), [
      { owner: FAKE_ADDRESS, after: null }
    ])
    assert.deepEqual(txids(reported), ['a', 'b'])
    assert.equal(reported[0].blockHeight, 100)
    assert.equal(reported[0].date, 1700000000)
    assert.equal(reported[0].networkFee, '2500')
    assert.equal(engine.otherData.historyCheckpoint, '101')
    assert.isTrue(engine.walletLocalDataDirty)
    assert.equal(ratios[ratios.length - 1], 1)
  })

  it('reads the saved checkpoint again without adding a transaction twice', async function () {
    let pass = 0
    const { engine, fake, reported } = await makeWallet({
      suiAddressTransactions: () => {
        pass += 1
        return pass === 1
          ? txPage([txRow('a', 100)])
          : txPage([txRow('a', 100), txRow('b', 100), txRow('c', 102)])
      }
    })

    await engine.queryTransactions()
    assert.equal(engine.otherData.historyCheckpoint, '100')
    await engine.queryTransactions()

    assert.deepEqual(historyRequests(fake), [
      { owner: FAKE_ADDRESS, after: null },
      { owner: FAKE_ADDRESS, after: null, afterCheckpoint: 99 }
    ])
    assert.deepEqual(txids(reported), ['a', 'b', 'c'])
    // The wallet stores each transaction once:
    assert.deepEqual(
      (await engine.getTransactions({ tokenId: null }))
        .map(tx => tx.txid)
        .sort((a, b) => a.localeCompare(b)),
      ['a', 'b', 'c']
    )
    assert.equal(engine.otherData.historyCheckpoint, '102')
  })

  it('does not report a stored transaction as new again after a reopen', async function () {
    let pass = 0
    const fake = makeFakeSuiGraphql({
      suiAddressTransactions: () => {
        pass += 1
        return pass === 1
          ? txPage([txRow('a', 100)])
          : txPage([txRow('a', 100), txRow('b', 101)])
      }
    })
    const open = async (
      events: Array<[string, boolean]>
    ): Promise<SuiEngine> => {
      const engine = await makeFakeSuiEngine(fake, {
        callbacks: {
          onTransactions: list =>
            events.push(
              ...list.map((event): [string, boolean] => [
                event.transaction.txid,
                event.isNew
              ])
            )
        }
      })
      engine.syncTracker.setBalanceRatios([null], 1)
      engine.engineOn = true
      return engine
    }

    // The first session stops partway, leaving 'a' stored at checkpoint 100:
    const firstEvents: Array<[string, boolean]> = []
    const first = await open(firstEvents)
    await first.queryTransactions()
    await first.killEngine()
    await (
      first as unknown as { saveWalletLoop: () => Promise<void> }
    ).saveWalletLoop()
    assert.deepEqual(firstEvents, [['a', true]])

    // The reopened wallet reads checkpoint 100 again:
    const secondEvents: Array<[string, boolean]> = []
    const second = await open(secondEvents)
    assert.equal(second.otherData.historyCheckpoint, '100')
    await second.queryTransactions()

    assert.deepEqual(historyRequests(fake)[1], {
      owner: FAKE_ADDRESS,
      after: null,
      afterCheckpoint: 99
    })
    assert.deepEqual(secondEvents, [['b', true]])
    assert.deepEqual(
      (await second.getTransactions({ tokenId: null }))
        .map(tx => tx.txid)
        .sort((a, b) => a.localeCompare(b)),
      ['a', 'b']
    )
  })

  it('asks from a checkpoint saved by an earlier session', async function () {
    const { engine, fake } = await makeWallet(
      { suiAddressTransactions: () => txPage([]) },
      { savedOtherData: { historyCheckpoint: '100' } }
    )

    await engine.queryTransactions()

    assert.deepEqual(historyRequests(fake), [
      { owner: FAKE_ADDRESS, after: null, afterCheckpoint: 99 }
    ])
    // An empty page leaves the checkpoint where it was:
    assert.equal(engine.otherData.historyCheckpoint, '100')
  })

  it('tells sends from receives by sender and gas owner', async function () {
    const { engine, reported, ratios } = await makeWallet({
      suiAddressTransactions: () =>
        txPage([
          txRow('send', 100, FAKE_ADDRESS, balanceChanges(['-12500'])),
          txRow('receive', 101, OTHER, balanceChanges(['5'])),
          txRow('system', 102, null, balanceChanges(['7'])),
          // Sent by the wallet, gas paid by another address:
          txRow(
            'sponsored',
            103,
            FAKE_ADDRESS,
            balanceChanges(['-10000']),
            OTHER
          ),
          // Sent by another address, gas paid by the wallet:
          txRow('sponsor', 104, OTHER, balanceChanges(['-2500']), FAKE_ADDRESS)
        ])
    })

    await engine.queryTransactions()

    assert.deepEqual(
      reported.map(tx => [
        tx.txid,
        tx.isSend,
        tx.nativeAmount,
        tx.networkFee,
        tx.networkFees,
        tx.ourReceiveAddresses
      ]),
      [
        // A SUI balance change already includes the gas its payer was charged,
        // and only the gas owner records the fee:
        ['send', true, '-12500', '2500', SUI_FEE, []],
        ['receive', false, '5', '0', [], [FAKE_ADDRESS]],
        ['system', false, '7', '0', [], [FAKE_ADDRESS]],
        ['sponsored', true, '-10000', '0', [], []],
        ['sponsor', true, '-2500', '2500', SUI_FEE, []]
      ]
    )
    assert.equal(engine.otherData.historyCheckpoint, '104')
    assert.equal(ratios[ratios.length - 1], 1)
  })

  it('puts a token row gas fee in parentNetworkFee and takes direction per coin', async function () {
    const { engine, reported } = await makeWallet(
      {
        suiAddressTransactions: () =>
          txPage([
            // A USDC send whose gas the wallet paid:
            txRow(
              'tokenSend',
              100,
              FAKE_ADDRESS,
              coinChanges([
                [SUI_REPR, '-2500'],
                [USDC_TYPE, '-2000000']
              ])
            ),
            // A swap the wallet signs, giving SUI for USDC:
            txRow(
              'swap',
              101,
              FAKE_ADDRESS,
              coinChanges([
                [SUI_REPR, '-1002500'],
                [USDC_TYPE, '3000000']
              ])
            ),
            // A swap the wallet signs, giving USDC for SUI:
            txRow(
              'swapBack',
              102,
              FAKE_ADDRESS,
              coinChanges([
                [SUI_REPR, '997500'],
                [USDC_TYPE, '-3000000']
              ])
            ),
            // A USDC receive from another address:
            txRow('tokenReceive', 103, OTHER, coinChanges([[USDC_TYPE, '7']]))
          ])
      },
      { builtinTokens }
    )

    await engine.queryTransactions()

    assert.deepEqual(
      reported.map(tx => [
        tx.txid,
        tx.tokenId,
        tx.isSend,
        tx.nativeAmount,
        tx.networkFee,
        tx.parentNetworkFee,
        tx.networkFees,
        tx.ourReceiveAddresses
      ]),
      [
        ['tokenSend', null, true, '-2500', '2500', undefined, SUI_FEE, []],
        ['tokenSend', USDC_ID, true, '-2000000', '0', '2500', SUI_FEE, []],
        ['swap', null, true, '-1002500', '2500', undefined, SUI_FEE, []],
        [
          'swap',
          USDC_ID,
          false,
          '3000000',
          '0',
          '2500',
          SUI_FEE,
          [FAKE_ADDRESS]
        ],
        [
          'swapBack',
          null,
          false,
          '997500',
          '2500',
          undefined,
          SUI_FEE,
          [FAKE_ADDRESS]
        ],
        ['swapBack', USDC_ID, true, '-3000000', '0', '2500', SUI_FEE, []],
        [
          'tokenReceive',
          USDC_ID,
          false,
          '7',
          '0',
          undefined,
          [],
          [FAKE_ADDRESS]
        ]
      ]
    )
  })

  it('follows the page cursor and saves the checkpoint after each page', async function () {
    const checkpoints: Array<string | undefined> = []
    const ref: { engine?: SuiEngine } = {}
    const wallet = await makeWallet({
      suiAddressTransactions: variables => {
        checkpoints.push(ref.engine?.otherData.historyCheckpoint)
        return variables.after == null
          ? txPage([txRow('a', 100), txRow('b', 101)], 'page2')
          : txPage([txRow('c', 105)])
      }
    })
    const { engine } = wallet
    ref.engine = engine

    await engine.queryTransactions()

    assert.deepEqual(historyRequests(wallet.fake), [
      { owner: FAKE_ADDRESS, after: null },
      { owner: FAKE_ADDRESS, after: 'page2' }
    ])
    // Saved after page one, before page two was asked for:
    assert.deepEqual(checkpoints, [undefined, '101'])
    assert.equal(engine.otherData.historyCheckpoint, '105')
    assert.deepEqual(txids(wallet.reported), ['a', 'b', 'c'])
  })

  it('keeps the first page when the second fails, and resumes from it', async function () {
    let failing = true
    const { engine, fake, reported, ratios } = await makeWallet({
      suiAddressTransactions: variables => {
        if (variables.after == null && variables.afterCheckpoint == null) {
          return txPage([txRow('a', 100), txRow('b', 101)], 'page2')
        }
        if (variables.after === 'page2' && failing) {
          throw new Error('Network request failed')
        }
        return txPage([txRow('b', 101), txRow('c', 102)])
      }
    })

    await engine.queryTransactions()

    assert.deepEqual(txids(reported), ['a', 'b'])
    assert.equal(engine.otherData.historyCheckpoint, '101')
    assert.isBelow(ratios[ratios.length - 1], 1)

    failing = false
    await engine.queryTransactions()

    assert.deepEqual(historyRequests(fake).slice(-1), [
      { owner: FAKE_ADDRESS, after: null, afterCheckpoint: 100 }
    ])
    assert.deepEqual(txids(reported), ['a', 'b', 'c'])
    assert.equal(engine.otherData.historyCheckpoint, '102')
    assert.equal(ratios[ratios.length - 1], 1)
  })

  it('gathers balance changes past the first page', async function () {
    const { engine, fake, reported } = await makeWallet({
      suiAddressTransactions: () =>
        txPage([txRow('a', 100, OTHER, balanceChanges(['5'], true))]),
      suiBalanceChanges: () => ({
        data: {
          transaction: {
            effects: { balanceChanges: balanceChanges(['7']) }
          }
        }
      })
    })

    await engine.queryTransactions()

    assert.deepEqual(fake.requests.slice(1), ['suiBalanceChanges a MA=='])
    assert.deepEqual(
      reported.map(tx => [tx.txid, tx.nativeAmount]),
      [['a', '12']]
    )
  })

  it('moves to the next node when one fails', async function () {
    const { engine, fake, reported, ratios } = await withoutShuffle(
      async () => {
        const wallet = await makeWallet(
          { suiAddressTransactions: () => txPage([txRow('a', 100)]) },
          {
            networkInfo: {
              graphqlNodes: [FAKE_GRAPHQL_URL, FAKE_GRAPHQL_URL_2]
            },
            byUrl: {
              [FAKE_GRAPHQL_URL]: {
                suiAddressTransactions: () => {
                  throw new Error('Network request failed')
                }
              }
            }
          }
        )
        await wallet.engine.queryTransactions()
        return wallet
      }
    )

    assert.deepEqual(
      fake.calls.map(call => call.url),
      [FAKE_GRAPHQL_URL, FAKE_GRAPHQL_URL_2]
    )
    assert.deepEqual(txids(reported), ['a'])
    assert.equal(engine.otherData.historyCheckpoint, '100')
    assert.equal(ratios[ratios.length - 1], 1)
  })

  it('sweeps from the beginning for a wallet saved with JSON-RPC cursors', async function () {
    const { engine, fake } = await makeWallet(
      { suiAddressTransactions: () => txPage([txRow('a', 100)]) },
      {
        savedOtherData: {
          latestTxidFrom: 'oldFromCursor',
          latestTxidTo: 'oldToCursor'
        }
      }
    )

    assert.deepEqual(engine.otherData, { historyCheckpoint: undefined })

    await engine.queryTransactions()

    assert.deepEqual(historyRequests(fake), [
      { owner: FAKE_ADDRESS, after: null }
    ])
    assert.equal(engine.otherData.historyCheckpoint, '100')
  })

  it('stops sweeping between pages once the engine is killed', async function () {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    const { engine, fake, ratios } = await makeWallet({
      suiAddressTransactions: async variables => {
        if (variables.after == null) {
          return txPage([txRow('a', 100)], 'page2')
        }
        if (variables.after === 'page2') {
          await gate
          return txPage([txRow('b', 101)], 'page3')
        }
        return txPage([txRow('c', 102)])
      }
    })

    const running = engine.queryTransactions()
    await snooze(10)
    let killed = false
    const kill = engine.killEngine().then(() => {
      killed = true
    })
    await snooze(10)
    // The page in flight is not cancelled:
    assert.isFalse(killed)

    release()
    await running
    await kill

    // No page past the one in flight, the checkpoint kept for the next sweep,
    // and history not marked synced:
    assert.deepEqual(historyRequests(fake), [
      { owner: FAKE_ADDRESS, after: null },
      { owner: FAKE_ADDRESS, after: 'page2' }
    ])
    assert.equal(engine.otherData.historyCheckpoint, '101')
    assert.isBelow(ratios[ratios.length - 1] ?? 0, 1)
  })

  it('waits for a running sweep on resync, then sweeps from the beginning', async function () {
    let release: () => void = () => {}
    const gate = new Promise<void>(resolve => {
      release = resolve
    })
    let pass = 0
    const { engine, fake } = await makeWallet({
      suiAddressTransactions: async () => {
        pass += 1
        if (pass === 1) await gate
        return txPage([txRow('a', 100)])
      },
      suiBalances: () => ({
        data: {
          address: {
            balances: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: []
            }
          }
        }
      })
    })

    const running = engine.queryTransactions()
    await snooze(10)
    let resynced = false
    const resync = engine.resyncBlockchain().then(() => {
      resynced = true
    })
    await snooze(10)
    // Still waiting on the sweep that started before the resync:
    assert.isFalse(resynced)

    release()
    await running
    await resync

    // The restarted engine sweeps again, with the checkpoint the running
    // sweep saved cleared:
    for (let i = 0; i < 100 && historyRequests(fake).length < 2; ++i) {
      await snooze(10)
    }
    await engine.killEngine()

    assert.deepEqual(historyRequests(fake), [
      { owner: FAKE_ADDRESS, after: null },
      { owner: FAKE_ADDRESS, after: null }
    ])
    assert.equal(engine.otherData.historyCheckpoint, '100')
  })
})
