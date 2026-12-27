import { expect } from 'chai'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeLog,
  EdgeSpendInfo,
  EdgeTransaction,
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

const migrationSpendInfo: EdgeSpendInfo = {
  ...spendInfo,
  otherParams: { ironwoodMigration: true }
}

const migrationTx = {
  otherParams: { proposalBase64: 'cHJvcG9zYWw=', ironwoodMigration: true }
} as unknown as EdgeTransaction

const privateKeys = {
  zcashMnemonic: 'fake mnemonic',
  zcashBirthdayHeight: 2000000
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

/**
 * What zcash-native 0.2.0 rejects with when it cannot plan a migration yet:
 * the wallet error without its reason, wrapped on iOS.
 */
const PLAN_REFUSALS = {
  android: 'Wallet error.',
  ios: 'zcash_native.ZcashError.Internal(message: "Wallet error.")'
}

describe('ZcashEngine not-yet-spendable SDK errors', function () {
  it('maps a refused proposal to PendingFundsError', async function () {
    const { log, infos } = makeRecordingLog()
    const engine = await makeEngine(
      {
        proposeTransfer: async () => {
          throw new Error('Sync incomplete: wallet is still scanning')
        }
      },
      true,
      log
    )

    const error = await rejection(engine.makeSpend(spendInfo))
    expect(error.name).equals('PendingFundsError')
    expect(error.message).equals('')
    expect(infos).includes(
      'Spend refused: not yet spendable: Sync incomplete: wallet is still scanning'
    )
  })

  it('maps a refused max-spendable proposal to PendingFundsError', async function () {
    const { log, infos } = makeRecordingLog()
    const engine = await makeEngine(
      {
        proposeTransfer: async () => {
          throw new Error('shard store checkpoint not found at height 1')
        }
      },
      true,
      log
    )

    const error = await rejection(engine.getMaxSpendable(spendInfo))
    expect(error.name).equals('PendingFundsError')
    expect(error.message).equals('')
    expect(infos).includes(
      'Spend refused: not yet spendable: shard store checkpoint not found at height 1'
    )
  })

  it('still parses the fee from an insufficient-balance proposal', async function () {
    const engine = await makeEngine(
      {
        proposeTransfer: async () => {
          throw new Error(
            'Insufficient balance (have 1000000, need 1010000 including fee)'
          )
        }
      },
      true
    )

    expect(await engine.getMaxSpendable(spendInfo)).equals('990000')
  })

  it('leaves other proposal errors unchanged', async function () {
    const { log, infos } = makeRecordingLog()
    const engine = await makeEngine(
      {
        proposeTransfer: async () => {
          throw new Error('Invalid address')
        }
      },
      true,
      log
    )

    const error = await rejection(engine.makeSpend(spendInfo))
    expect(error.name).equals('Error')
    expect(error.message).equals('Invalid address')
    expect(infos.some(line => line.startsWith('Spend refused'))).equals(false)
  })

  it('logs a refusal the SDK reports as a non-Error value', async function () {
    const { log, infos } = makeRecordingLog()
    const engine = await makeEngine(
      {
        proposeTransfer: async () =>
          // The SDK rejects with a bare string here, so the test does too:
          // eslint-disable-next-line prefer-promise-reject-errors
          await Promise.reject('No sync data')
      },
      true,
      log
    )

    const error = await rejection(engine.makeSpend(spendInfo))
    expect(error.name).equals('PendingFundsError')
    expect(infos).includes('Spend refused: not yet spendable: No sync data')
  })

  it('maps a refused signature to PendingFundsError', async function () {
    const engine = await makeEngine(
      {
        createTransfer: async () => ({ errorMessage: 'No sync data' })
      },
      true
    )
    const tx = {
      otherParams: { proposalBase64: proposal.proposalBase64 }
    } as unknown as EdgeTransaction

    const error = await rejection(engine.signTx(tx, privateKeys))
    expect(error.name).equals('PendingFundsError')
    expect(error.message).equals('')
  })

  it('maps a refused payment URI proposal to PendingFundsError', async function () {
    const engine = await makeEngine(
      {
        proposeFulfillingPaymentURI: async () => {
          throw new Error('Must scan blocks first')
        }
      },
      true
    )

    const error = await rejection(
      engine.makeSpend({
        ...spendInfo,
        otherParams: { zip321Uri: `zcash:${ADDRESS}?amount=0.0001` }
      })
    )
    expect(error.name).equals('PendingFundsError')
    expect(error.message).equals('')
  })

  it('leaves a bare wallet error on an ordinary spend unchanged', async function () {
    const engine = await makeEngine(
      {
        proposeTransfer: async () => {
          throw new Error(PLAN_REFUSALS.android)
        }
      },
      true
    )

    const error = await rejection(engine.makeSpend(spendInfo))
    expect(error.name).equals('Error')
    expect(error.message).equals(PLAN_REFUSALS.android)
  })

  for (const [platform, refusal] of Object.entries(PLAN_REFUSALS)) {
    it(`maps a refused migration proposal to PendingFundsError (${platform})`, async function () {
      const engine = await makeEngine(
        {
          proposeOrchardToIronwoodMigration: async () => {
            throw new Error(refusal)
          }
        },
        true
      )

      for (const promise of [
        engine.getMaxSpendable(migrationSpendInfo),
        engine.makeSpend(migrationSpendInfo)
      ]) {
        const error = await rejection(promise)
        expect(error.name).equals('PendingFundsError')
        expect(error.message).equals('')
      }
    })

    it(`maps a refused migration broadcast to PendingFundsError (${platform})`, async function () {
      const { log, infos, warnings } = makeRecordingLog()
      const engine = await makeEngine(
        { createTransfer: async () => ({ errorMessage: refusal }) },
        true,
        log
      )

      const error = await rejection(
        engine.broadcastTx(migrationTx, { privateKeys })
      )
      expect(error.name).equals('PendingFundsError')
      // Waiting is all it needs, so it is no warning:
      expect(infos).includes(`Spend refused: not yet spendable: ${refusal}`)
      expect(warnings.filter(line => line.includes('broadcastTx'))).deep.equals(
        []
      )
    })
  }

  it('maps a migration refusal that names its reason to PendingFundsError', async function () {
    const engine = await makeEngine(
      {
        createTransfer: async () => ({
          errorMessage:
            'Wallet error.: shard store checkpoint not found at height 1'
        })
      },
      true
    )

    const error = await rejection(
      engine.broadcastTx(migrationTx, { privateKeys })
    )
    expect(error.name).equals('PendingFundsError')
  })

  it('leaves other migration errors unchanged', async function () {
    const message = 'Wallet error.: Failed to scan transaction'
    const engine = await makeEngine(
      { createTransfer: async () => ({ errorMessage: message }) },
      true
    )

    const error = await rejection(
      engine.broadcastTx(migrationTx, { privateKeys })
    )
    expect(error.name).equals('Error')
    expect(error.message).equals(message)
  })
})

describe('ZcashEngine max spendable', function () {
  it('reads the fee from an insufficient-balance error with other numbers in it', async function () {
    const engine = await makeEngine(
      {
        proposeTransfer: async () => {
          throw new Error(
            'zcash_native.ZcashError.rust0045("Error while sending funds: Insufficient balance (have 1000000, need 1010000 including fee)")'
          )
        }
      },
      true
    )
    expect(await engine.getMaxSpendable(spendInfo)).equals('990000')
  })

  it('passes on an error that names no fee', async function () {
    const failure = new Error('Invalid recipient address')
    const engine = await makeEngine(
      {
        proposeTransfer: async () => {
          throw failure
        }
      },
      true
    )
    expect(await rejection(engine.getMaxSpendable(spendInfo))).equals(failure)
  })

  it('names the missing address when there is no spend target', async function () {
    const engine = await makeEngine({}, true)
    const noTargets: EdgeSpendInfo = { tokenId: null, spendTargets: [] }
    for (const promise of [
      engine.getMaxSpendable(noTargets),
      engine.makeSpend(noTargets)
    ]) {
      const { message } = await rejection(promise)
      expect(message).equals('makeSpend Missing publicAddress')
    }
  })
})

describe('ZcashEngine logs', function () {
  it('keeps the payment URI out of the log', async function () {
    const { log, infos, warnings } = makeRecordingLog()
    const engine = await makeEngine(
      { proposeFulfillingPaymentURI: async () => proposal },
      true,
      log
    )
    await engine.makeSpend({
      ...spendInfo,
      otherParams: { zip321Uri: `zcash:${ADDRESS}?amount=0.0001&memo=c2VjcmV0` }
    })
    const lines = [...infos, ...warnings]
    expect(lines).to.include('[ZEC propose] Using the payment URI')
    expect(lines.filter(line => line.includes('memo='))).deep.equals([])
  })

  it('logs the fee of a proposal, without the proposal itself', async function () {
    const { log, infos, warnings } = makeRecordingLog()
    const engine = await makeEngine(
      { proposeTransfer: async () => proposal },
      true,
      log
    )
    await engine.makeSpend(spendInfo)
    const lines = [...infos, ...warnings]
    expect(lines).to.include('[ZEC propose] Proposal ready, fee 10000')
    expect(
      lines.filter(
        line =>
          line.includes('proposalBase64') ||
          line.includes(proposal.proposalBase64)
      )
    ).deep.equals([])
  })

  it('logs a broadcast by its txid, without the signed transaction', async function () {
    const { log, infos, warnings } = makeRecordingLog()
    const engine = await makeEngine(
      { broadcastTransfer: async txid => txid },
      true,
      log
    )
    const signedTx = {
      txid: 'fake-txid',
      signedTx: 'fake-signed-tx',
      otherParams: {}
    } as unknown as EdgeTransaction
    await engine.broadcastTx(signedTx)
    expect(infos).to.include('SUCCESS broadcastTx fake-txid')
    expect(
      [...infos, ...warnings].filter(line => line.includes('fake-signed-tx'))
    ).deep.equals([])
  })

  it('names the transaction whose broadcast failed', async function () {
    const { log, warnings } = makeRecordingLog()
    const engine = await makeEngine(
      {
        broadcastTransfer: async () => {
          throw new Error('Server refused')
        }
      },
      true,
      log
    )
    const signedTx = {
      txid: 'fake-txid',
      signedTx: 'fake-signed-tx',
      otherParams: {}
    } as unknown as EdgeTransaction
    const error = await rejection(engine.broadcastTx(signedTx))
    expect(error.message).equals('Server refused')
    expect(
      warnings.filter(line => line.includes('broadcastTx fake-txid failed'))
    ).has.length(1)
  })

  it('saves a sent transaction, logging only its txid', async function () {
    const { log, infos, warnings } = makeRecordingLog()
    const saved: string[] = []
    const engine = await makeEngine({}, true, log, {
      ...fakeEngineCallbacks,
      onTransactions(events) {
        saved.push(...events.map(event => event.transaction.txid))
      }
    })
    await engine.saveTx({
      blockHeight: 0,
      currencyCode: 'ZEC',
      date: 1,
      isSend: true,
      memos: [],
      nativeAmount: '-20000',
      networkFee: '10000',
      networkFees: [],
      ourReceiveAddresses: [],
      signedTx: 'fake-signed-tx',
      spendTargets: [
        {
          currencyCode: 'ZEC',
          memo: undefined,
          nativeAmount: '10000',
          publicAddress: ADDRESS,
          uniqueIdentifier: undefined
        }
      ],
      tokenId: null,
      txid: 'fake-txid',
      walletId: 'wallet-1'
    })
    expect(saved).deep.equals(['fake-txid'])
    const lines = [...infos, ...warnings]
    expect(lines).to.include('saveTx fake-txid')
    expect(
      lines.filter(
        line => line.includes('fake-signed-tx') || line.includes(ADDRESS)
      )
    ).deep.equals([])
  })
})
