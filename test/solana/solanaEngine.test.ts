import { assert } from 'chai'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeFetchFunction,
  EdgeToken,
  EdgeTokenId,
  EdgeTokenMap,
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
  /** Every sync ratio the engine published */
  ratios: number[]
}

/** The JSON-RPC result a fake node gives for each method */
interface FakeAnswers {
  [method: string]: (() => Promise<unknown>) | undefined
}

/** A node that answers from `answers` and refuses every other method */
const makeNode =
  (answers: FakeAnswers): EdgeFetchFunction =>
  async (_url, init = {}) => {
    const answer = async (request: {
      id: unknown
      method: string
    }): Promise<unknown> => {
      const { id, method } = request
      const getResult = answers[method]
      return getResult == null
        ? { jsonrpc: '2.0', id, error: { code: -32005, message: 'Unhealthy' } }
        : { jsonrpc: '2.0', id, result: await getResult() }
    }
    const body = JSON.parse(String(init.body))
    const reply = Array.isArray(body)
      ? await Promise.all(body.map(answer))
      : await answer(body)
    return new Response(JSON.stringify(reply))
  }

const TOKEN_ID = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const TOKEN: EdgeToken = {
  currencyCode: 'USDC',
  denominations: [{ multiplier: '1000000', name: 'USDC' }],
  displayName: 'USD Coin',
  networkLocation: { contractAddress: TOKEN_ID }
}

const TOKEN_BALANCES = { context: { slot: 1 }, value: [] }
const BALANCE = { context: { slot: 1 }, value: 5000 }

/** A loaded engine whose requests all go to `fetch` */
async function makeEngine(
  fetch: EdgeFetchFunction,
  builtinTokens: EdgeTokenMap = {}
): Promise<TestEngine> {
  const io = { ...makeFakeIo(), fetch }
  const balances: string[] = []
  const ratios: number[] = []

  const callbacks: EdgeCurrencyEngineCallbacks = {
    onAddressChanged() {},
    onAddressesChecked() {},
    onBalanceChanged() {},
    onBlockHeightChanged() {},
    onNewTokens() {},
    onSeenTxCheckpoint() {},
    onStakingStatusChanged() {},
    onSubscribeAddresses() {},
    onSyncStatusChanged({ totalRatio }) {
      ratios.push(totalRatio)
    },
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
    enabledTokenIds: Object.keys(builtinTokens),
    log: fakeLog,
    userSettings: {},
    walletLocalDisklet: io.disklet,
    walletLocalEncryptedDisklet: io.disklet,
    walletSettings: {}
  }
  const env = makeFakeSolanaEnv({
    ...keyedSolanaEnv,
    builtinTokens,
    io
  })
  const walletInfo = {
    id: 'solana-wallet',
    type: 'wallet:solana',
    keys: { publicKey: WALLET_ADDRESS }
  }

  const tools = await makeCurrencyTools(env)
  const engine = new SolanaEngine(env, tools, walletInfo, engineOptions)
  await engine.loadEngine()
  balances.length = 0
  return { engine, balances, ratios }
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

  it('leaves history unfinished while no node lists transactions', async function () {
    const answers: FakeAnswers = {
      getBalance: async () => BALANCE,
      getTokenAccountsByOwner: async () => TOKEN_BALANCES
    }
    const { engine, ratios } = await makeEngine(makeNode(answers))
    await engine.tools.connectClient()

    await engine.queryTransactions()
    assert.deepEqual(ratios, [0.5])

    answers.getSignaturesForAddress = async () => []
    await engine.queryTransactions()
    assert.deepEqual(ratios, [0.5, 1])
  })

  it('leaves token history unfinished until a balance arrives', async function () {
    const answers: FakeAnswers = {
      getSignaturesForAddress: async () => []
    }
    const { engine } = await makeEngine(makeNode(answers), {
      [TOKEN_ID]: TOKEN
    })
    await engine.tools.connectClient()
    const finished: EdgeTokenId[] = []
    engine.syncTracker.updateHistoryRatio = (tokenId, ratio) => {
      if (ratio === 1) finished.push(tokenId)
    }

    await engine.queryTransactions()
    assert.notInclude(finished, TOKEN_ID)

    answers.getBalance = async () => BALANCE
    answers.getTokenAccountsByOwner = async () => TOKEN_BALANCES
    await engine.queryTransactions()
    assert.include(finished, TOKEN_ID)
  })
})
