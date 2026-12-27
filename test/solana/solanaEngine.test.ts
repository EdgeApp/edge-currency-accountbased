import { assert } from 'chai'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeFetchFunction,
  makeFakeIo
} from 'edge-core-js'
import { describe, it } from 'mocha'

import { SolanaEngine } from '../../src/solana/SolanaEngine'
import { makeCurrencyTools } from '../../src/solana/SolanaTools'
import { fakeLog } from '../fake/fakeLog'
import {
  FAKE_SOLANA_KEY,
  keyedSolanaEnv,
  makeFakeSolanaEnv
} from '../fake/fakeSolana'

const WALLET_ADDRESS = '4fYNw3dojWmQ4dXtSGE9epjRGy9pFSx62YypT7avPYvA'

interface TestEngine {
  engine: SolanaEngine
  /** Every native balance the engine published */
  balances: string[]
}

/** A loaded engine whose requests all go to `fetch` */
async function makeEngine(fetch: EdgeFetchFunction): Promise<TestEngine> {
  const io = { ...makeFakeIo(), fetch }
  const balances: string[] = []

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
    onTokenBalanceChanged(_tokenId, balance) {
      balances.push(balance)
    },
    onTransactions() {},
    onTransactionsChanged() {},
    onTxidsChanged() {},
    onUnactivatedTokenIdsChanged() {},
    onWcNewContractCall() {}
  }
  const engineOptions: EdgeCurrencyEngineOptions = {
    callbacks,
    customTokens: {},
    enabledTokenIds: [],
    log: fakeLog,
    userSettings: {},
    walletLocalDisklet: io.disklet,
    walletLocalEncryptedDisklet: io.disklet,
    walletSettings: {}
  }
  const env = makeFakeSolanaEnv({ ...keyedSolanaEnv, io })
  const walletInfo = {
    id: 'solana-wallet',
    type: 'wallet:solana',
    keys: { publicKey: WALLET_ADDRESS }
  }

  const tools = await makeCurrencyTools(env)
  const engine = new SolanaEngine(env, tools, walletInfo, engineOptions)
  await engine.loadEngine()
  balances.length = 0
  return { engine, balances }
}

describe('SolanaEngine', function () {
  it('keeps the API key of a node out of a failed request', async function () {
    const { engine } = await makeEngine(async url => {
      // Platform fetches quote the normalized URL, with a path slash:
      throw new Error(`Native fetch: ${new URL(url).href}`)
    })

    const error = await engine.fetchRpcBulk([]).then(
      () => assert.fail('fetchRpcBulk should reject'),
      (error: unknown) => error
    )

    assert.include(String(error), 'helius.test')
    assert.notInclude(String(error), FAKE_SOLANA_KEY)
  })
})
