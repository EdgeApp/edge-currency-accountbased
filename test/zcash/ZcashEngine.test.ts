import { expect } from 'chai'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeCurrencyInfo,
  EdgeLog,
  EdgeSpendInfo,
  EdgeTransaction,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { ZcashEngine } from '../../src/zcash/ZcashEngine'
import { ZcashTools } from '../../src/zcash/ZcashTools'
import {
  SafeZcashWalletInfo,
  ZcashNetworkInfo
} from '../../src/zcash/zcashTypes'
import { fakeLog, makeRecordingLog } from '../fake/fakeLog'

const ADDRESS = 'u1fakeunifiedaddressforthisunittestonly'

const currencyInfo = {
  currencyCode: 'ZEC',
  pluginId: 'zcash',
  requiredConfirmations: 10,
  walletType: 'wallet:zcash',
  denominations: [{ name: 'ZEC', multiplier: '100000000' }]
} as unknown as EdgeCurrencyInfo

const callbacks: EdgeCurrencyEngineCallbacks = {
  onAddressChanged() {},
  onAddressesChecked() {},
  onBalanceChanged() {},
  onBlockHeightChanged() {},
  onNewTokens() {},
  onSeenTxCheckpoint() {},
  onStakingStatusChanged() {},
  onSubscribeAddresses() {},
  onSyncStatusChanged() {},
  onTokenBalanceChanged() {},
  onTransactions() {},
  onTransactionsChanged() {},
  onTxidsChanged() {},
  onUnactivatedTokenIdsChanged() {},
  onWcNewContractCall() {}
}

const spendInfo: EdgeSpendInfo = {
  tokenId: null,
  spendTargets: [{ publicAddress: ADDRESS, nativeAmount: '10000' }]
}

const migrationSpendInfo: EdgeSpendInfo = {
  ...spendInfo,
  otherParams: { ironwoodMigration: true }
}

const privateKeys = {
  zcashMnemonic: 'fake mnemonic',
  zcashBirthdayHeight: 2000000
}

/**
 * Builds an engine with a funded balance and a synchronizer whose methods
 * come from `synchronizer`. `syncComplete` is the engine's scan gate.
 */
async function makeEngine(
  synchronizer: object,
  syncComplete: boolean,
  log: EdgeLog = fakeLog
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
    networkInfo: { defaultNetworkFee: '10000' }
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
  ;(engine as any).synchronizerResolver(synchronizer)
  return engine
}

const proposal = { proposalBase64: 'cHJvcG9zYWw=', totalFee: '10000' }

/** Resolves to the error a promise rejects with, or fails if it resolves. */
async function rejection(promise: Promise<unknown>): Promise<Error> {
  return await promise.then(
    () => {
      throw new Error('Expected a rejection')
    },
    (error: Error) => error
  )
}

describe('ZcashEngine spend gate', function () {
  it('refuses makeSpend with PendingFundsError until the scan completes', async function () {
    let proposals = 0
    const { log, warnings } = makeRecordingLog()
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
    expect(warnings).includes('Spend refused: scan incomplete')
    expect(proposals).equals(0)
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

describe('ZcashEngine not-yet-spendable SDK errors', function () {
  it('maps a refused proposal to PendingFundsError', async function () {
    const { log, warnings } = makeRecordingLog()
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
    expect(warnings).includes(
      'Spend refused: not yet spendable: Error Sync incomplete: wallet is still scanning'
    )
  })

  it('maps a refused max-spendable proposal to PendingFundsError', async function () {
    const { log, warnings } = makeRecordingLog()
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
    expect(warnings).includes(
      'Spend refused: not yet spendable: Error shard store checkpoint not found at height 1'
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
    const { log, warnings } = makeRecordingLog()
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
    expect(warnings.some(line => line.startsWith('Spend refused'))).equals(
      false
    )
  })

  it('logs a refusal the SDK reports as a non-Error value', async function () {
    const { log, warnings } = makeRecordingLog()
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
    expect(warnings).includes(
      'Spend refused: not yet spendable: Error No sync data'
    )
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

  it('maps a refused migration max-spendable proposal to PendingFundsError', async function () {
    const engine = await makeEngine(
      {
        proposeOrchardToIronwoodMigration: async () => {
          throw new Error('Sync incomplete: wallet is still scanning')
        }
      },
      true
    )

    const error = await rejection(engine.getMaxSpendable(migrationSpendInfo))
    expect(error.name).equals('PendingFundsError')
  })

  it('maps a refused migration proposal to PendingFundsError', async function () {
    const engine = await makeEngine(
      {
        proposeOrchardToIronwoodMigration: async () => {
          throw new Error('No sync data')
        }
      },
      true
    )

    const error = await rejection(engine.makeSpend(migrationSpendInfo))
    expect(error.name).equals('PendingFundsError')
  })

  it('maps a refused migration broadcast to PendingFundsError', async function () {
    const engine = await makeEngine(
      {
        createTransfer: async () => ({
          errorMessage: 'shard store checkpoint not found at height 1'
        })
      },
      true
    )
    const tx = {
      otherParams: {
        proposalBase64: proposal.proposalBase64,
        ironwoodMigration: true
      }
    } as unknown as EdgeTransaction

    const error = await rejection(engine.broadcastTx(tx, { privateKeys }))
    expect(error.name).equals('PendingFundsError')
  })
})
