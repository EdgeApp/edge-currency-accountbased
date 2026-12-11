import { expect } from 'chai'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeLog,
  EdgeSpendInfo,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { ZcashEngine } from '../../src/zcash/ZcashEngine'
import { currencyInfo, networkInfo } from '../../src/zcash/zcashInfo'
import type { ZcashSynchronizer } from '../../src/zcash/zcashIo'
import { ZcashTools } from '../../src/zcash/ZcashTools'
import {
  SafeZcashWalletInfo,
  ZcashNetworkInfo
} from '../../src/zcash/zcashTypes'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { fakeLog, makeRecordingLog } from '../fake/fakeLog'

const ADDRESS = 'u1fakeunifiedaddressforthisunittestonly'

const spendInfo: EdgeSpendInfo = {
  tokenId: null,
  spendTargets: [{ publicAddress: ADDRESS, nativeAmount: '10000' }]
}

/**
 * Builds an engine with a funded balance and a synchronizer whose methods
 * come from `synchronizer`. `syncComplete` is the engine's scan gate.
 */
async function makeEngine(
  synchronizer: Partial<ZcashSynchronizer>,
  syncComplete: boolean,
  log: EdgeLog = fakeLog,
  callbacks: EdgeCurrencyEngineCallbacks = fakeEngineCallbacks
): Promise<ZcashEngine> {
  const fakeIo = makeFakeIo()
  const opts: EdgeCurrencyEngineOptions = {
    callbacks,
    customTokens: {},
    enabledTokenIds: [],
    log,
    seenTxCheckpoint: '0',
    userSettings: {},
    walletLocalDisklet: fakeIo.disklet,
    walletLocalEncryptedDisklet: fakeIo.disklet,
    walletSettings: {}
  }
  const env = {
    builtinTokens: {},
    currencyInfo,
    io: fakeIo,
    log: fakeLog,
    networkInfo
  } as unknown as PluginEnvironment<ZcashNetworkInfo>
  const walletInfo: SafeZcashWalletInfo = {
    id: 'wallet-1',
    type: 'wallet:zcash',
    keys: { publicKey: 'fake-viewing-key', birthdayHeight: 2000000 }
  }

  const engine = new ZcashEngine(
    env,
    {} as unknown as ZcashTools,
    walletInfo,
    opts,
    async () => {
      throw new Error('No synchronizer in unit tests')
    }
  )
  await engine.loadEngine()
  engine.updateBalance(null, '1000000')
  engine.availableZatoshi = '1000000'
  engine.syncComplete = syncComplete
  engine.synchronizerResolver(synchronizer as ZcashSynchronizer)
  return engine
}

const proposal = {
  proposalBase64: 'cHJvcG9zYWw=',
  totalFee: '10000',
  transactionCount: 1
}

/** Resolves to the error a promise rejects with, or fails if it resolves. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  return await promise.then(
    () => {
      throw new Error('Expected a rejection')
    },
    (error: unknown) => {
      if (error instanceof Error) return error
      throw new Error(`Rejected with a non-Error: ${String(error)}`)
    }
  )
}

describe('ZcashEngine spend gate', function () {
  it('refuses makeSpend with PendingFundsError until the scan completes', async function () {
    let proposals = 0
    const { log, infos } = makeRecordingLog()
    const engine = await makeEngine(
      {
        proposeTransfer: async () => {
          proposals++
          return proposal
        }
      },
      false,
      log
    )

    const error = await rejection(engine.makeSpend(spendInfo))
    expect(error.name).equals('PendingFundsError')
    // Empty, so the app shows its own localized copy:
    expect(error.message).equals('')
    expect(proposals).equals(0)

    // A repeat of the same refusal adds no second line, and the first spend
    // that goes through logs the end of it:
    await rejection(engine.makeSpend(spendInfo))
    engine.syncComplete = true
    await engine.makeSpend(spendInfo)
    expect(infos.filter(line => line.startsWith('Spend '))).deep.equals([
      'Spend refused: scan incomplete',
      'Spend allowed again'
    ])
  })

  it('refuses makeSpend with PendingFundsError while a resync has zeroed the balance', async function () {
    const engine = await makeEngine(
      { proposeTransfer: async () => proposal },
      false
    )
    engine.updateBalance(null, '0')
    engine.availableZatoshi = '0'

    const error = await rejection(engine.makeSpend(spendInfo))
    expect(error.name).equals('PendingFundsError')
  })

  it('refuses getMaxSpendable with PendingFundsError until the scan completes', async function () {
    const engine = await makeEngine({}, false)

    const error = await rejection(engine.getMaxSpendable(spendInfo))
    expect(error.name).equals('PendingFundsError')
  })

  it('logs each scan that refuses a spend, and when it ends', async function () {
    const { log, infos } = makeRecordingLog()
    const engine = await makeEngine({}, false, log)

    await rejection(engine.makeSpend(spendInfo))
    engine.sendSyncStatus({ totalRatio: 1 })
    await engine.killEngine()
    await rejection(engine.getMaxSpendable(spendInfo))
    expect(infos.filter(line => line.startsWith('Spend '))).deep.equals([
      'Spend refused: scan incomplete',
      'Spend allowed again',
      'Spend refused: scan incomplete'
    ])
  })

  it('reports the wallet as unsynced when a restart closes the gate', async function () {
    const ratios: number[] = []
    const engine = await makeEngine({}, false, fakeLog, {
      ...fakeEngineCallbacks,
      onSyncStatusChanged(status) {
        ratios.push(status.totalRatio)
      }
    })

    engine.sendSyncStatus({ totalRatio: 1 })
    await engine.killEngine()
    expect(ratios).deep.equals([1, 0])
    expect(engine.syncComplete).equals(false)
  })

  it('builds the spend once the scan completes', async function () {
    const engine = await makeEngine(
      { proposeTransfer: async () => proposal },
      true
    )

    const tx = await engine.makeSpend(spendInfo)
    expect(tx.networkFee).equals('10000')
    expect(tx.nativeAmount).equals('-20000')
  })
})
