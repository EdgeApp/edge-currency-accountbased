/**
 * Live checks against Mysten's public Sui GraphQL service,
 * https://graphql.mainnet.sui.io/graphql. No keys or env vars are needed.
 *
 * Every case is read-only or simulate-only: nothing here signs or spends.
 * The execute case posts bytes that cannot deserialize, so the service
 * refuses them before any execution.
 *
 * Odd-input catalog entries pinned:
 * - "Sui GraphQL: long framework package addresses"
 * - "Sui: sending from an address holding 50 or more coin objects"
 */
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519'
import { Transaction } from '@mysten/sui/transactions'
import { normalizeStructTag } from '@mysten/sui/utils'
import { gt, gte } from 'biggystring'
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
import {
  cleanGraphqlExecution,
  EXECUTE_MUTATION,
  SuiCursorRejectedError
} from '../../src/sui/suiGraphql'
import { currencyInfo } from '../../src/sui/suiInfo'
import { SuiTools } from '../../src/sui/SuiTools'
import type { SuiNetworkInfo } from '../../src/sui/suiTypes'
import { fakeLog } from '../fake/fakeLog'

const URL = 'https://graphql.mainnet.sui.io/graphql'

const networkInfo: SuiNetworkInfo = {
  network: 'mainnet',
  pluginMnemonicKeyName: 'suiMnemonic',
  totalSupply: '10000000000000000000',
  graphqlNodes: [URL],
  maxRequestsPerSecond: 10
}

/** Holds most of its SUI as address balance and has over 10000 transactions. */
const BUSY_ADDRESS =
  '0x1d4465048ebaa6eac8aaa71a0733e6b28ae003e8c35d4bb4f1f68f83106f2208'

/** The zero address: well over 50 SUI coin objects. */
const COIN_HEAVY_ADDRESS =
  '0x0000000000000000000000000000000000000000000000000000000000000000'

const LONG_SUI =
  '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'

const io: EdgeIo = {
  ...makeFakeIo(),
  fetch: fetch as unknown as EdgeIo['fetch']
}

const env = {
  builtinTokens: {},
  currencyInfo,
  initOptions: {},
  io,
  log: fakeLog,
  networkInfo
} as unknown as PluginEnvironment<SuiNetworkInfo>

const callbacks = new Proxy(
  {},
  { get: () => () => undefined }
) as EdgeCurrencyEngineCallbacks

/** An engine for a fresh random key, so its address has never been used. */
async function makeEngine(tools: SuiTools): Promise<SuiEngine> {
  const publicKey = new Ed25519Keypair().getPublicKey().toBase64()
  const engineOptions: EdgeCurrencyEngineOptions = {
    callbacks,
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
    { id: 'nettest', type: 'wallet:sui', keys: { publicKey } },
    engineOptions
  )
  await engine.loadEngine()
  return engine
}

describe('Sui GraphQL nettest', function () {
  this.timeout(60000)
  const tools = new SuiTools(env)

  it('reads balances with the native coin type shortened', async function () {
    const balances = await tools.fetchBalances(URL, BUSY_ADDRESS)

    const types = balances.map(balance => balance.coinType)
    assert.include(types, '0x2::sui::SUI')
    assert.notInclude(types, LONG_SUI)

    const sui = balances.find(balance => balance.coinType === '0x2::sui::SUI')
    if (sui == null) throw new Error('No SUI row')
    // Most of this address's SUI sits outside coin objects:
    assert.isTrue(gt(sui.totalBalance, sui.coinBalance))
    assert.isTrue(gt(sui.coinBalance, '0'))
  })

  it('reads a history page into stored transactions', async function () {
    const first = await tools.fetchTransactionPage(URL, BUSY_ADDRESS, undefined)
    assert.isTrue(first.hasNextPage)
    assert.isString(first.endCursor)
    assert.lengthOf(first.nodes, 50)

    const second = await tools.fetchTransactionPage(
      URL,
      BUSY_ADDRESS,
      first.endCursor ?? undefined
    )
    assert.isAbove(second.nodes.length, 0)
    assert.notEqual(second.endCursor, first.endCursor)

    // The cursor continues forward with no overlap:
    const firstDigests = new Set(first.nodes.map(tx => tx.digest))
    for (const tx of second.nodes) assert.isFalse(firstDigests.has(tx.digest))
    const lastFirst = Number(first.nodes[first.nodes.length - 1].checkpoint)
    assert.isAtLeast(Number(second.nodes[0].checkpoint), lastFirst)

    for (const tx of [...first.nodes, ...second.nodes]) {
      assert.match(tx.timestampMs ?? '', /^\d+$/)
      assert.isNotNull(tx.effects)

      // The rebuilt raw transaction is one SenderSignedData holding a user
      // intent, and carries the sender. SDK 1.45.2 cannot decode newer
      // expiration variants, so this checks bytes rather than parsing:
      const raw = Buffer.from(tx.rawTransaction ?? '', 'base64')
      assert.deepEqual([...raw.subarray(0, 4)], [1, 0, 0, 0])
      if (tx.sender != null) {
        const sender = Buffer.from(tx.sender.slice(2), 'hex')
        assert.isAbove(raw.indexOf(sender), 3)
      }

      for (const change of tx.balanceChanges ?? []) {
        assert.notEqual(change.coinType, LONG_SUI)
        if (normalizeStructTag(change.coinType) === LONG_SUI) {
          assert.equal(change.coinType, '0x2::sui::SUI')
        }
      }
    }
    assert.isTrue(
      [...first.nodes, ...second.nodes].some(tx => tx.sender === BUSY_ADDRESS),
      'Expected at least one send among the first 100 transactions'
    )
  })

  it('reads an empty account', async function () {
    const engine = await makeEngine(tools)

    const balances = await tools.fetchBalances(URL, engine.suiAddress)
    assert.deepEqual(balances, [])

    const page = await tools.fetchTransactionPage(
      URL,
      engine.suiAddress,
      undefined
    )
    assert.deepEqual(page.nodes, [])
    assert.isFalse(page.hasNextPage)
    assert.isString(page.endCursor)

    // The engine finishes its sweep and reads a zero balance:
    assert.isTrue(await engine.queryTransactionsInner())
    assert.equal(engine.otherData.txCursor, page.endCursor)
    await engine.queryBalance()
    assert.equal(engine.getBalance({ tokenId: null }), '0')
  })

  it('rejects a malformed cursor', async function () {
    for (const after of ['AAAA', 'bad!']) {
      try {
        await tools.fetchTransactionPage(URL, BUSY_ADDRESS, after)
        assert.fail(`Expected cursor ${after} to be rejected`)
      } catch (error: unknown) {
        assert.instanceOf(error, SuiCursorRejectedError)
      }
    }
  })

  it('validates the execute mutation', async function () {
    const response = await fetch(URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        query: EXECUTE_MUTATION,
        variables: { bytes: 'AAAA', signatures: ['AAAA'] }
      })
    })
    const reply = (await response.json()) as {
      errors?: Array<{ message: string; extensions?: { code?: string } }>
    }

    // The service refuses the bytes, not the query:
    assert.isAbove(reply.errors?.length ?? 0, 0)
    for (const error of reply.errors ?? []) {
      assert.notEqual(error.extensions?.code, 'GRAPHQL_VALIDATION_FAILED')
    }
    assert.throws(() => cleanGraphqlExecution(reply))
  })

  it('builds and simulates a send from a coin-heavy address', async function () {
    const engine = await makeEngine(tools)
    const tx = new Transaction()
    const [coin] = tx.splitCoins(tx.gas, [1000])
    tx.transferObjects([coin], COIN_HEAVY_ADDRESS)
    tx.setSender(COIN_HEAVY_ADDRESS)

    const { serialized, networkFee } = await engine.buildAndDryRun(
      await tx.toJSON()
    )

    // Paying with 50 coins merges them, and the storage rebate outweighs the
    // costs (live 2026-12-07: 100000 + 1976000 - 49395060). The quote floors
    // at zero instead of going negative:
    assert.equal(networkFee, '0')
    const built = Transaction.from(serialized).getData()
    assert.lengthOf(built.gasData.payment ?? [], 50)
  })

  it('resolves shared objects and a move call', async function () {
    const engine = await makeEngine(tools)
    const tx = new Transaction()
    tx.moveCall({
      target: '0x2::clock::timestamp_ms',
      arguments: [tx.object('0x6')]
    })
    tx.setSender(COIN_HEAVY_ADDRESS)

    const { serialized, networkFee } = await engine.buildAndDryRun(
      await tx.toJSON()
    )

    assert.isTrue(gte(networkFee, '0'))
    const [input] = Transaction.from(serialized).getData().inputs
    const shared = input.Object?.SharedObject
    if (shared == null) throw new Error('The clock is not a shared input')
    assert.equal(String(shared.initialSharedVersion), '1')
    assert.isFalse(shared.mutable)
  })
})
