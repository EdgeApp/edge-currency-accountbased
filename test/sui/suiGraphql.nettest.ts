/**
 * Live contract tests for the Sui GraphQL service the Sui plugin uses for
 * balances, history and sends (https://graphql.mainnet.sui.io/graphql).
 * No keys are needed, and every call is read-only or a dry run.
 *
 * Pins these odd-input catalog entries:
 * - Sui GraphQL: cursor error wording
 * - Sui: sending from an address holding 50 or more coin objects
 * - Sui GraphQL: long framework package addresses
 */
import { Transaction } from '@mysten/sui/transactions'
import { normalizeSuiAddress } from '@mysten/sui/utils'
import { assert } from 'chai'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeIo,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { SuiEngine } from '../../src/sui/SuiEngine'
import { SuiCursorError } from '../../src/sui/suiGraphql'
import { currencyInfo } from '../../src/sui/suiInfo'
import { SuiTools } from '../../src/sui/SuiTools'
import type { SuiNetworkInfo } from '../../src/sui/suiTypes'
import { fakeLog } from '../fake/fakeLog'

const URL = 'https://graphql.mainnet.sui.io/graphql'

/** An address with SUI and history going back to May 2023. */
const ACTIVE = normalizeSuiAddress(
  '0xcbdb52e6e2d25490b731f9960197a4410e7a73bb4191e76161f93d5252151878'
)

/** The zero address, which holds far more than 50 SUI coin objects. */
const COIN_HEAVY = normalizeSuiAddress('0x0')

const PUBLIC_KEY = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE='

const io: EdgeIo = {
  ...makeFakeIo(),
  fetch: fetch as unknown as EdgeIo['fetch'],
  fetchCors: fetch as unknown as EdgeIo['fetch']
}

const env = {
  builtinTokens: {},
  currencyInfo,
  initOptions: {},
  io,
  log: fakeLog,
  networkInfo: {
    network: 'mainnet',
    pluginMnemonicKeyName: 'suiMnemonic',
    totalSupply: '10000000000000000000',
    graphqlNodes: [URL],
    maxRequestsPerSecond: 10
  }
} as unknown as PluginEnvironment<SuiNetworkInfo>

const tools = new SuiTools(env)

const rejection = async (promise: Promise<unknown>): Promise<unknown> => {
  try {
    await promise
  } catch (error: unknown) {
    return error
  }
  throw new Error('Expected a rejection')
}

const makeEngine = async (): Promise<SuiEngine> => {
  const callbacks = new Proxy({}, { get: () => () => undefined })
  const engineOptions: EdgeCurrencyEngineOptions = {
    callbacks: callbacks as EdgeCurrencyEngineCallbacks,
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
    tools,
    { id: 'wallet-1', type: 'wallet:sui', keys: { publicKey: PUBLIC_KEY } },
    engineOptions
  )
  await engine.loadEngine()
  return engine
}

describe('Sui GraphQL live', function () {
  this.timeout(60000)

  it('reads balances with the native coin type shortened', async function () {
    const balances = await tools.fetchBalances(URL, ACTIVE)
    const coinTypes = balances.map(balance => balance.coinType)
    assert.include(coinTypes, '0x2::sui::SUI')
    for (const coinType of coinTypes) {
      assert.notMatch(coinType, /^0x0{63}2::/)
    }
  })

  it('reads nothing for an address the chain has never seen', async function () {
    const unseen = '0x' + 'e'.repeat(63) + '1'
    assert.deepEqual(await tools.fetchBalances(URL, unseen), [])
    const page = await tools.fetchTransactionPage(URL, unseen, null)
    assert.deepEqual(page.txs, [])
    assert.isFalse(page.pageInfo.hasNextPage)
  })

  it('reads a history page into stored transactions, oldest first', async function () {
    const { txs, pageInfo } = await tools.fetchTransactionPage(
      URL,
      ACTIVE,
      null
    )
    assert.lengthOf(txs, 50)
    assert.isTrue(pageInfo.hasNextPage)
    assert.isString(pageInfo.endCursor)

    const heights = txs.map(tx => Number(tx.checkpoint))
    assert.deepEqual(
      heights,
      [...heights].sort((a, b) => a - b)
    )
    const [first] = txs
    assert.isString(first.digest)
    assert.isAbove(Number(first.timestampMs), Date.parse('2023-05-01'))
    assert.isString(first.sender)
    assert.isString(first.gasOwner)
    for (const tx of txs) {
      for (const change of tx.balanceChanges ?? []) {
        assert.notMatch(change.coinType, /^0x0{63}2::/)
      }
    }
  })

  it('moves on from a page using its end cursor', async function () {
    const first = await tools.fetchTransactionPage(URL, ACTIVE, null)
    const second = await tools.fetchTransactionPage(
      URL,
      ACTIVE,
      first.pageInfo.endCursor
    )
    assert.isAbove(second.txs.length, 0)
    const firstDigests = new Set(first.txs.map(tx => tx.digest))
    for (const tx of second.txs) assert.isFalse(firstDigests.has(tx.digest))
  })

  it('reports a rejected history cursor as a cursor error', async function () {
    const error = await rejection(
      tools.fetchTransactionPage(URL, ACTIVE, 'not-a-cursor')
    )
    assert.instanceOf(error, SuiCursorError)
  })

  it('pages through the coins of a coin-heavy address', async function () {
    const first = await tools.fetchCoins(URL, COIN_HEAVY, '0x2::sui::SUI', null)
    assert.lengthOf(first.coins, 50)
    assert.isTrue(first.pageInfo.hasNextPage)
    const second = await tools.fetchCoins(
      URL,
      COIN_HEAVY,
      '0x2::sui::SUI',
      first.pageInfo.endCursor
    )
    assert.isAbove(second.coins.length, 0)
    assert.notEqual(second.coins[0].coinObjectId, first.coins[0].coinObjectId)
    for (const coin of [...first.coins, ...second.coins]) {
      assert.match(coin.balance, /^\d+$/)
    }
  })

  it('looks up 50 objects at once, as the SDK resolver asks', async function () {
    const { coins } = await tools.fetchCoins(
      URL,
      COIN_HEAVY,
      '0x2::sui::SUI',
      null
    )
    const ids = coins.map(coin => coin.coinObjectId)
    const rows = await tools.makeResolverClient(URL).multiGetObjects({ ids })
    assert.deepEqual(
      rows.map(row => row.data?.objectId),
      ids
    )
  })

  it('reads the public_receive signature with Receiving in short form', async function () {
    const fn = await tools.makeResolverClient(URL).getNormalizedMoveFunction({
      package: normalizeSuiAddress('0x2'),
      module: 'transfer',
      function: 'public_receive'
    })
    assert.deepEqual(fn.parameters[1], {
      Struct: {
        address: '0x2',
        module: 'transfer',
        name: 'Receiving',
        typeArguments: [{ TypeParameter: 0 }]
      }
    })
  })

  it('builds and simulates a send, quoting a positive fee', async function () {
    const engine = await makeEngine()
    const tx = new Transaction()
    tx.setSender(ACTIVE)
    const [coin] = tx.splitCoins(tx.gas, [1000])
    tx.transferObjects([coin], ACTIVE)

    const dryRun = await engine.buildAndDryRun(tx.serialize())
    assert.isNull(dryRun.executionError)
    assert.match(dryRun.networkFee, /^[1-9]\d*$/)
  })

  it('builds and simulates a send from a coin-heavy address', async function () {
    const engine = await makeEngine()
    const tx = new Transaction()
    tx.setSender(COIN_HEAVY)
    const [coin] = tx.splitCoins(tx.gas, [1000])
    tx.transferObjects([coin], COIN_HEAVY)

    const dryRun = await engine.buildAndDryRun(tx.serialize())
    assert.isNull(dryRun.executionError)
    assert.match(dryRun.networkFee, /^\d+$/)

    // The SDK pays with up to 50 coins and merges them, and the storage
    // rebate from that merge can outweigh the cost:
    const { gasSummary } = await tools.simulateTransaction(
      URL,
      dryRun.serialized
    )
    const net =
      Number(gasSummary.computationCost) +
      Number(gasSummary.storageCost) -
      Number(gasSummary.storageRebate)
    if (net < 0) assert.equal(dryRun.networkFee, '0')
  })

  it('reports a send the chain would abort, with its reason', async function () {
    const engine = await makeEngine()
    const tx = new Transaction()
    tx.setSender(ACTIVE)
    const [coin] = tx.splitCoins(tx.gas, ['900000000000000000'])
    tx.transferObjects([coin], ACTIVE)

    const dryRun = await engine.buildAndDryRun(tx.serialize())
    assert.match(String(dryRun.executionError), /insufficient coin balance/i)
  })
})
