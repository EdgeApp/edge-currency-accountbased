import { assert } from 'chai'
import { EdgeTokenId, EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import {
  EthereumNetwork,
  EthereumNetworkUpdate
} from '../../../src/ethereum/EthereumNetwork'
import {
  EvmScanAdapter,
  EvmScanAdapterConfig
} from '../../../src/ethereum/networkAdapters/EvmScanAdapter'
import {
  NetworkAdapter,
  RateLimitError
} from '../../../src/ethereum/networkAdapters/networkAdapterTypes'
import { currencyInfoFixture } from '../network/currencyInfoFixture'

type EngineFetch = EthereumEngine['engineFetch']

const ourAddress = '0x3e339531147f9bbf5438a0357e59da4caaead2ef'
const contractAddress = '0x7a250d5630b4cf539739df2c5dacb4c659f2488d'
const txid =
  '0x9d2f2b8a1e6b1f6c0c1a6f3e4d5c6b7a8f9e0d1c2b3a4f5e6d7c8b9a0f1e2d3c'

// The shape Etherscan V2 answers `txlistinternal` with:
const internalRow = {
  blockNumber: '1200345',
  timeStamp: '1790000000',
  hash: txid,
  from: contractAddress,
  to: ourAddress,
  value: '250000000000000000',
  contractAddress: '',
  input: '',
  type: 'call',
  gas: '2300',
  gasUsed: '0',
  traceId: '0_1',
  isError: '0',
  errCode: ''
}

// What Etherscan V2 answered for chain 4663 without a paid plan (2026-12-04):
const notOkReply = {
  status: '0',
  message: 'NOTOK',
  result:
    'Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage. https://etherscan.io/apis'
}

interface FakeEngineOptions {
  disableEvmScanInternal?: boolean
}

function makeAdapter(
  engineFetch: EngineFetch,
  config: Partial<EvmScanAdapterConfig> = {},
  options: FakeEngineOptions = {}
): { adapter: EvmScanAdapter; errors: string[] } {
  const errors: string[] = []
  const engine = {
    allTokensMap: {},
    currencyInfo: currencyInfoFixture,
    engineFetch,
    error(message: string) {
      errors.push(message)
    },
    initOptions: { etherscanApiKey: 'test-api-key' },
    log: Object.assign(() => undefined, { warn: () => undefined }),
    networkInfo: {
      chainParams: { chainId: 4663 },
      disableEvmScanInternal: options.disableEvmScanInternal
    },
    walletId: 'w',
    walletLocalData: { publicKey: ourAddress },
    warn: () => undefined
  } as unknown as EthereumEngine
  const adapter = new EvmScanAdapter(engine, {
    type: 'evmscan',
    servers: ['https://api.etherscan.io'],
    ...config
  })
  return { adapter, errors }
}

/** Answers the first page of `txlistinternal` with `rows`, then nothing. */
function internalTxsFetch(rows: unknown[]): {
  engineFetch: EngineFetch
  urls: string[]
} {
  const urls: string[] = []
  const engineFetch: EngineFetch = async (url: string) => {
    urls.push(url)
    const isFirstPage = url.includes('&page=1&')
    return fakeResponse(
      isFirstPage && rows.length > 0
        ? { status: '1', message: 'OK', result: rows }
        : { status: '0', message: 'No internal transactions found', result: [] }
    )
  }
  return { engineFetch, urls }
}

function notOkFetch(): { engineFetch: EngineFetch; urls: string[] } {
  const urls: string[] = []
  const engineFetch: EngineFetch = async (url: string) => {
    urls.push(url)
    return fakeResponse(notOkReply)
  }
  return { engineFetch, urls }
}

describe('EvmScanAdapter fetchInternalTxs', function () {
  it('serves txlistinternal alone for an internalTxsSource config', async function () {
    const { engineFetch, urls } = internalTxsFetch([internalRow])
    const { adapter } = makeAdapter(engineFetch, { internalTxsSource: true })
    if (adapter.fetchInternalTxs == null) throw new Error('No method')

    const update = await adapter.fetchInternalTxs({
      startBlock: 1200000,
      startDate: 0,
      tokenId: null
    })

    assert.isTrue(urls.every(url => url.includes('action=txlistinternal')))
    assert.isTrue(urls.every(url => url.includes('chainid=4663')))
    const tuple = update.tokenTxs?.get(null)
    if (tuple == null) throw new Error('No native tuple')
    assert.isTrue(tuple.includesInternal)
    assert.equal(tuple.blockHeight, 1200000)
    assert.lengthOf(tuple.edgeTransactions, 1)
    assert.equal(tuple.edgeTransactions[0].nativeAmount, internalRow.value)
    assert.equal(update.blockHeight, 1200345)
    assert.equal(update.server, 'https://api.etherscan.io')
  })

  it('stays out of the merge without the flag', function () {
    const { engineFetch } = internalTxsFetch([])
    const { adapter } = makeAdapter(engineFetch)
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('stays out of the merge on a network that skips txlistinternal', function () {
    const { engineFetch } = internalTxsFetch([])
    const { adapter } = makeAdapter(
      engineFetch,
      { internalTxsSource: true },
      { disableEvmScanInternal: true }
    )
    assert.isNull(adapter.fetchInternalTxs)
  })

  it('stays out of the merge with no server to ask', function () {
    const { engineFetch } = internalTxsFetch([])
    const { adapter } = makeAdapter(engineFetch, {
      internalTxsSource: true,
      servers: []
    })
    assert.isNull(adapter.fetchInternalTxs)
  })
})

describe('EvmScanAdapter on a chain the key cannot reach', function () {
  const params = { startBlock: 0, startDate: 0, tokenId: null }
  const calls: Array<[string, (adapter: EvmScanAdapter) => Promise<unknown>]> =
    [
      [
        'fetchInternalTxs',
        async adapter => await adapter.fetchInternalTxs?.(params)
      ],
      ['fetchBlockheight', async adapter => await adapter.fetchBlockheight?.()],
      ['fetchNonce', async adapter => await adapter.fetchNonce()],
      [
        'fetchTokenBalance',
        async adapter => await adapter.fetchTokenBalance(null)
      ],
      ['fetchTxs', async adapter => await adapter.fetchTxs?.(params)],
      [
        'broadcast',
        async adapter =>
          await adapter.broadcast(makeTx({ signedTx: '0x02f8', txid: '0x01' }))
      ]
    ]

  for (const [name, call] of calls) {
    it(`fails ${name} at once, without a rate-limit retry`, async function () {
      const { engineFetch, urls } = notOkFetch()
      const { adapter } = makeAdapter(engineFetch, { internalTxsSource: true })

      const error = await rejectionOf(call(adapter))

      assert.notInstanceOf(error, RateLimitError)
      assert.lengthOf(urls, 1)
    })
  }
})

describe('EthereumNetwork internal-tx merge past a failed Etherscan', function () {
  it('takes the internal rows from the next source', async function () {
    const { network, added, syncedTokenIds } = makeFakeNetwork()

    const externalRow = makeTx({ nativeAmount: '-1000', networkFee: '21' })
    const internalSourceRow = makeTx({ nativeAmount: '250', networkFee: '0' })

    const { adapter: etherscan } = makeAdapter(notOkFetch().engineFetch, {
      internalTxsSource: true
    })
    network.networkAdapters = [
      {
        fetchInternalTxs: null,
        fetchTxs: async () => makeUpdate([externalRow], false, 'alchemy')
      },
      etherscan,
      {
        fetchInternalTxs: async () =>
          makeUpdate([internalSourceRow], true, 'blockscout'),
        fetchTxs: null
      }
    ] as unknown as NetworkAdapter[]

    await network.acquireTxs(null)

    assert.lengthOf(added, 1)
    assert.equal(added[0].nativeAmount, '-750')
    assert.deepEqual(syncedTokenIds, [[null]])
  })
})

function makeFakeNetwork(): {
  network: EthereumNetwork
  added: EdgeTransaction[]
  syncedTokenIds: EdgeTokenId[][]
} {
  const added: EdgeTransaction[] = []
  const syncedTokenIds: EdgeTokenId[][] = []
  const engine = {
    addTransaction(tokenId: EdgeTokenId, tx: EdgeTransaction) {
      added.push(tx)
    },
    allTokensMap: {},
    currencyEngineCallbacks: { onNewTokens() {} },
    currencyInfo: { pluginId: 'robinhood' },
    lightMode: false,
    log: Object.assign(() => {}, { warn: () => {} }),
    networkInfo: {
      addressQueryLookbackBlocks: 1250,
      networkAdapterConfigs: []
    },
    sendTransactionEvents() {},
    syncComplete: false,
    syncTracker: {
      setHistoryRatios(tokenIds: EdgeTokenId[]) {
        syncedTokenIds.push(tokenIds)
      }
    },
    transactionList: {},
    txIdMap: {},
    updateBlockHeight() {},
    walletInfo: { id: 'w' },
    walletLocalData: {
      blockHeight: 1200400,
      highestTxBlockHeight: 0,
      lastTransactionDate: {},
      lastTransactionQueryHeight: {}
    },
    walletLocalDataDirty: false,
    warn: () => {}
  }
  const network = new EthereumNetwork(engine as unknown as EthereumEngine)
  return { network, added, syncedTokenIds }
}

function makeUpdate(
  edgeTransactions: EdgeTransaction[],
  includesInternal: boolean,
  server: string
): EthereumNetworkUpdate {
  return {
    tokenTxs: new Map([
      [null, { blockHeight: 0, edgeTransactions, includesInternal }]
    ]),
    blockHeight: 1200345,
    server
  }
}

function makeTx(overrides: Partial<EdgeTransaction> = {}): EdgeTransaction {
  return {
    blockHeight: 1200345,
    currencyCode: 'ETH',
    date: 1790000000,
    isSend: false,
    memos: [],
    nativeAmount: '0',
    networkFee: '0',
    networkFees: [],
    ourReceiveAddresses: [],
    signedTx: '',
    tokenId: null,
    txid,
    walletId: 'w',
    ...overrides
  }
}

function fakeResponse(json: unknown): Awaited<ReturnType<EngineFetch>> {
  return { json: async () => json, ok: true } as unknown as Awaited<
    ReturnType<EngineFetch>
  >
}

async function rejectionOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise
  } catch (error: unknown) {
    if (error instanceof Error) return error
    throw error
  }
  throw new Error('Expected the request to reject')
}
