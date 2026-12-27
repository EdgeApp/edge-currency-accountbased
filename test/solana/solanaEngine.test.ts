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

/** A promise the test settles by hand */
const makeGate = (): { opened: Promise<void>; open: () => void } => {
  let open = (): void => {}
  const opened = new Promise<void>(resolve => {
    open = resolve
  })
  return { opened, open }
}

const TOKEN_ID = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const TOKEN: EdgeToken = {
  currencyCode: 'USDC',
  denominations: [{ multiplier: '1000000', name: 'USDC' }],
  displayName: 'USD Coin',
  networkLocation: { contractAddress: TOKEN_ID }
}

const TOKEN_BALANCES = { context: { slot: 1 }, value: [] }
// Moves the history cursor without adding a row:
const FAILED_TRANSACTION = {
  slot: 1,
  blockTime: 1,
  transaction: {
    signatures: ['2'.repeat(87)],
    message: {
      accountKeys: [WALLET_ADDRESS],
      header: {
        numRequiredSignatures: 1,
        numReadonlySignedAccounts: 0,
        numReadonlyUnsignedAccounts: 0
      },
      instructions: [],
      recentBlockhash: WALLET_ADDRESS
    }
  },
  meta: {
    err: 'AccountInUse',
    fee: 5000,
    preBalances: [5000],
    postBalances: [0]
  }
}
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

  it('says which node refused which request and why', async function () {
    const { engine } = await makeEngine(
      async url =>
        new Response(`Too many requests to ${url} ${'.'.repeat(1000)}`, {
          status: 429
        })
    )

    const error = await engine
      .fetchRpcBulk([
        { method: 'getBalance', params: [] },
        { method: 'getTokenAccountsByOwner', params: [] }
      ])
      .then(
        () => assert.fail('fetchRpcBulk should reject'),
        (error: unknown) => String(error)
      )

    assert.include(
      error,
      'fetchRpcBulk getBalance, getTokenAccountsByOwner failed at https://helius.test: HTTP 429: Too many requests to helius.test '
    )
    assert.notInclude(error, FAKE_SOLANA_KEY)
    assert.isBelow(error.length, 550)
  })

  it('keeps the API key out of a long reply that quotes it late', async function () {
    const { engine } = await makeEngine(
      async url =>
        // The cut falls inside the URL:
        new Response(`${'.'.repeat(170)}${url}${'.'.repeat(1000)}`, {
          status: 403
        })
    )

    const error = await engine
      .fetchRpcBulk([{ method: 'getBalance', params: [] }])
      .then(
        () => assert.fail('fetchRpcBulk should reject'),
        (error: unknown) => String(error)
      )

    assert.include(error, 'helius.test')
    assert.notInclude(error, FAKE_SOLANA_KEY.slice(0, 6))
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

  it('drops a balance that arrives after the engine stopped', async function () {
    const gate = makeGate()
    const { engine, balances } = await makeEngine(
      makeNode({
        getBalance: async () => {
          await gate.opened
          return BALANCE
        },
        getTokenAccountsByOwner: async () => TOKEN_BALANCES
      })
    )
    await engine.tools.connectClient()

    const pass = engine.queryBalance()
    await engine.killEngine()
    gate.open()
    await pass
    assert.deepEqual(balances, [])

    await engine.queryBalance()
    assert.deepEqual(balances, ['5000'])
  })

  it('drops history that arrives after the engine stopped', async function () {
    const asked = makeGate()
    const gate = makeGate()
    const signature = '2'.repeat(87)
    let signatureQueries = 0
    let transactionQueries = 0
    const { engine, ratios } = await makeEngine(
      makeNode({
        getBalance: async () => BALANCE,
        getTokenAccountsByOwner: async () => TOKEN_BALANCES,
        getSignaturesForAddress: async () => {
          ++signatureQueries
          return [{ signature, slot: 1, err: null, memo: null, blockTime: 1 }]
        },
        getTransaction: async () => {
          ++transactionQueries
          asked.open()
          await gate.opened
          return FAILED_TRANSACTION
        }
      })
    )
    await engine.tools.connectClient()

    const pass = engine.queryTransactions()
    await asked.opened
    await engine.killEngine()
    gate.open()
    await pass
    assert.deepEqual(engine.otherData.newestTxid, {})
    assert.deepEqual(ratios, [0.5])

    // The pass stops asking once the engine has:
    assert.equal(signatureQueries, 1)
    assert.equal(transactionQueries, 1)

    // The next pass starts over and gets as far as the same transaction:
    await engine.tools.connectClient()
    await engine.queryTransactions()
    assert.deepEqual(engine.otherData.newestTxid, { '': signature })
    assert.equal(ratios[ratios.length - 1], 1)
  })
})
