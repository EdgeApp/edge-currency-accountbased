/**
 * Live contract tests for how a Sui send that outgrows the wallet's coins
 * fails (https://graphql.mainnet.sui.io/graphql). No keys are needed. Every
 * call is a read or a simulation: nothing is signed or broadcast.
 *
 * Pins this odd-input catalog entry:
 * - Sui GraphQL: a send larger than the coins fails in the dry run
 */
import { Transaction } from '@mysten/sui/transactions'
import { assert } from 'chai'
import { EdgeCurrencyEngineOptions, EdgeIo, makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import {
  makeSuiBuildClient,
  simulateTransaction
} from '../../src/sui/suiBuildClient'
import { SuiEngine } from '../../src/sui/SuiEngine'
import { currencyInfo } from '../../src/sui/suiInfo'
import { SuiTools } from '../../src/sui/SuiTools'
import type { SuiNetworkInfo } from '../../src/sui/suiTypes'
import { fakeEngineCallbacks } from '../fake/fakeEngineCallbacks'
import { fakeLog } from '../fake/fakeLog'

/** A public address that holds SUI coins. */
const ACTIVE =
  '0xcbdb52e6e2d25490b731f9960197a4410e7a73bb4191e76161f93d5252151878'

/** An address the chain has never seen, so it has no gas coins. */
const UNSEEN = '0x' + 'e'.repeat(63) + '1'

const RECIPIENT =
  '0x7ba661f0e68dcfa31c8c20f21d42bc0b973920ee79904bd5683c9259a9925fdf'

const PUBLIC_KEY = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE='

/** 1 billion SUI: more than any of these addresses holds. */
const TOO_MUCH = '1000000000000000000'

/**
 * An engine for `address` that believes it holds more than `TOO_MUCH`, as a
 * wallet does when part of its balance is not in coins.
 */
const makeEngine = async (address: string): Promise<SuiEngine> => {
  const io: EdgeIo = {
    ...makeFakeIo(),
    fetch: fetch as unknown as EdgeIo['fetch'],
    fetchCors: fetch as unknown as EdgeIo['fetch']
  }
  const networkInfo: SuiNetworkInfo = {
    network: 'mainnet',
    pluginMnemonicKeyName: 'suiMnemonic',
    totalSupply: '10000000000000000000',
    graphqlNodes: ['https://graphql.mainnet.sui.io/graphql'],
    maxRequestsPerSecond: 10
  }
  const env = {
    builtinTokens: {},
    currencyInfo,
    initOptions: {},
    io,
    log: fakeLog,
    networkInfo
  } as unknown as PluginEnvironment<SuiNetworkInfo>
  const engineOptions: EdgeCurrencyEngineOptions = {
    callbacks: fakeEngineCallbacks,
    customTokens: {},
    enabledTokenIds: [],
    log: fakeLog,
    seenTxCheckpoint: '0',
    userSettings: {},
    walletLocalDisklet: io.disklet,
    walletLocalEncryptedDisklet: io.disklet,
    walletSettings: {}
  }
  const engine = new SuiEngine(
    env,
    new SuiTools(env),
    { id: 'wallet-1', type: 'wallet:sui', keys: { publicKey: PUBLIC_KEY } },
    engineOptions
  )
  await engine.loadEngine()
  engine.suiAddress = address
  engine.updateBalance(null, '2000000000000000000')
  return engine
}

const rejectionOf = async (promise: Promise<unknown>): Promise<Error> => {
  const error = await promise.then(
    () => undefined,
    (error: unknown) => error
  )
  if (!(error instanceof Error)) throw new Error('Expected a rejection')
  return error
}

const makeTransfer = (
  engine: SuiEngine,
  amount: string,
  gasBudget?: number
): Transaction => {
  const tx = new Transaction()
  tx.setSender(engine.suiAddress)
  if (gasBudget != null) tx.setGasBudget(gasBudget)
  tx.transferObjects([tx.splitCoins(tx.gas, [amount])], RECIPIENT)
  return tx
}

/** Builds and simulates a transfer, returning the service's own error. */
const serviceError = async (
  engine: SuiEngine,
  tx: Transaction
): Promise<string> => {
  const error = await rejectionOf(
    engine.tools.withGraphqlNode(async call => {
      const serialized = await Transaction.from(tx).build({
        client: makeSuiBuildClient(call)
      })
      const simulation = await simulateTransaction(call, serialized)
      if (simulation.error != null) throw new Error(simulation.error)
    })
  )
  console.log(`    service error: ${error.message}`)
  return error.message
}

const spend = async (
  engine: SuiEngine,
  nativeAmount: string
): Promise<unknown> =>
  await engine.makeSpend({
    tokenId: null,
    spendTargets: [{ nativeAmount, publicAddress: RECIPIENT }]
  })

describe('Sui shortage live', function () {
  this.timeout(60000)

  it('builds a send the coins cover', async function () {
    const engine = await makeEngine(ACTIVE)
    const tx = (await spend(engine, '1000')) as { networkFee: string }
    assert.match(tx.networkFee, /^\d+$/)
  })

  it('reports a send larger than the coins as insufficient SUI', async function () {
    const engine = await makeEngine(ACTIVE)
    assert.match(
      await serviceError(engine, makeTransfer(engine, TOO_MUCH)),
      /Insufficient coin balance/i
    )

    const error = await rejectionOf(spend(engine, TOO_MUCH))
    assert.equal(error.name, 'InsufficientFundsError')
    assert.isNull((error as { tokenId?: string | null }).tokenId)
  })

  it('reports a gas budget larger than the gas coins as insufficient SUI', async function () {
    const engine = await makeEngine(ACTIVE)
    const tx = makeTransfer(engine, '1000', 49000000000)
    assert.match(
      await serviceError(engine, tx),
      /Balance of gas object .* is lower than the needed amount/i
    )

    const error = await rejectionOf(
      engine.buildAndDryRun(await tx.toJSON(), false)
    )
    assert.equal(error.name, 'InsufficientFundsError')
  })

  it('reports a send with no gas coins as insufficient SUI', async function () {
    const engine = await makeEngine(UNSEEN)
    assert.match(
      await serviceError(engine, makeTransfer(engine, '1000')),
      /No valid gas coins found/i
    )

    const error = await rejectionOf(spend(engine, '1000'))
    assert.equal(error.name, 'InsufficientFundsError')
    assert.isNull((error as { tokenId?: string | null }).tokenId)
  })
})
