import { expect } from 'chai'
import { Disklet } from 'disklet'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeCurrencyInfo,
  EdgeTransaction,
  makeFakeIo,
  makeMemoryTxDatabase
} from 'edge-core-js'
import { describe, it } from 'mocha'
import type { TransactionInfo } from 'react-native-pirate-wallet'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { DATA_STORE_FILE, TRANSACTION_STORE_FILE } from '../../src/common/types'
import { PiratechainEngine } from '../../src/piratechain/PiratechainEngine'
import { PiratechainTools } from '../../src/piratechain/PiratechainTools'
import {
  PiratechainNetworkInfo,
  SafePiratechainWalletInfo
} from '../../src/piratechain/piratechainTypes'
import { fakeLog } from '../fake/fakeLog'
import { makeReadOnlyDisklet } from '../fake/fakeStorage'

/** The shape of an extended viewing key, which is the wallet's publicKey: */
const VIEWING_KEY = 'zxviews1qfakeextendedviewingkeyforthisunittestonly'

const currencyInfo = {
  currencyCode: 'ARRR',
  pluginId: 'piratechain',
  requiredConfirmations: 10,
  walletType: 'wallet:piratechain',
  denominations: [{ name: 'ARRR', multiplier: '100000000' }]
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

function makeIncomingTx(txid: string): TransactionInfo {
  return {
    txid,
    height: 4147000,
    timestamp: 1750000000,
    amount: '18200000',
    fee: '10000',
    memo: 'thanks',
    confirmed: true
  }
}

/** An incoming transaction as an earlier build stored it on disk: */
function makeLeakedTx(txid: string): EdgeTransaction {
  return {
    blockHeight: 4147000,
    currencyCode: 'ARRR',
    date: 1750000000,
    isSend: false,
    memos: [],
    nativeAmount: '18200000',
    networkFee: '10000',
    networkFees: [],
    otherParams: {},
    ourReceiveAddresses: [VIEWING_KEY],
    signedTx: '',
    tokenId: null,
    txid,
    walletId: 'wallet-1'
  }
}

async function makeEngine(storedTxs?: EdgeTransaction[]): Promise<{
  engine: PiratechainEngine
  disklet: Disklet
  readStore: () => Promise<string>
}> {
  const fakeIo = makeFakeIo()
  const txDatabase = await makeMemoryTxDatabase({
    walletId: 'wallet-1',
    pluginId: 'piratechain'
  })
  if (storedTxs != null) {
    await fakeIo.disklet.setText(
      TRANSACTION_STORE_FILE,
      JSON.stringify({ '': storedTxs })
    )
    await fakeIo.disklet.setText(
      DATA_STORE_FILE,
      JSON.stringify({ blockHeight: 4000100, publicKey: VIEWING_KEY })
    )
  }

  const opts: EdgeCurrencyEngineOptions = {
    callbacks,
    customTokens: {},
    enabledTokenIds: [],
    log: fakeLog,
    seenTxCheckpoint: '0',
    userSettings: {},
    legacyDisklet: makeReadOnlyDisklet(fakeIo.disklet),
    txDatabase,
    walletLocalEncryptedDisklet: fakeIo.disklet,
    walletSettings: {}
  }
  const env = {
    builtinTokens: {},
    currencyInfo,
    io: fakeIo,
    log: fakeLog,
    networkInfo: {}
  } as unknown as PluginEnvironment<PiratechainNetworkInfo>
  const walletInfo: SafePiratechainWalletInfo = {
    id: 'wallet-1',
    type: 'wallet:piratechain',
    keys: { publicKey: VIEWING_KEY, birthdayHeight: 4000000 }
  }

  const engine = new PiratechainEngine(
    env,
    {} as unknown as PiratechainTools,
    walletInfo,
    opts,
    async () => {
      throw new Error('No synchronizer in unit tests')
    }
  )
  await engine.loadEngine()

  return {
    engine,
    disklet: fakeIo.disklet,
    // The stored copy is the wallet's rows, which the files import into:
    readStore: async () =>
      JSON.stringify([
        await txDatabase.getTxs(),
        await txDatabase.findRows('txDetail', {})
      ])
  }
}

describe('PiratechainEngine receive addresses', function () {
  it('reports no receive address for an incoming transaction', async function () {
    const { engine } = await makeEngine()
    engine.processTransaction(makeIncomingTx('aa'.repeat(32)))

    const [tx] = await engine.getTransactions({ tokenId: null })
    expect(tx.isSend).equals(false)
    expect(tx.ourReceiveAddresses).deep.equals([])
    expect(JSON.stringify(tx)).not.includes(VIEWING_KEY)
  })

  it('leaves the viewing key an earlier build stored out of the rows', async function () {
    const txid = 'bb'.repeat(32)
    const { engine, readStore } = await makeEngine([makeLeakedTx(txid)])
    // From the import on, before anything loads or saves the history:
    const stored = await readStore()
    expect(stored).includes(txid)
    expect(stored).not.includes(VIEWING_KEY)

    const [tx] = await engine.getTransactions({ tokenId: null })
    expect(tx.txid).equals(txid)
    expect(tx.ourReceiveAddresses).deep.equals([])
  })

  it('deletes the files an earlier build leaked the key into', async function () {
    const txid = 'dd'.repeat(32)
    const { engine, disklet } = await makeEngine([makeLeakedTx(txid)])

    // The import moved it into rows, then the files went:
    const listing = await disklet.list('txEngineFolder')
    expect(Object.keys(listing)).not.includes(TRANSACTION_STORE_FILE)
    expect(Object.keys(listing)).not.includes(DATA_STORE_FILE)
    expect(engine.walletLocalData.blockHeight).equals(4000100)
    const [tx] = await engine.getTransactions({ tokenId: null })
    expect(tx.txid).equals(txid)
  })
})

describe('PiratechainEngine getFreshAddress', function () {
  const CACHED = 'pirate1cachedaddressfromanearlierengine'
  const CURRENT = 'pirate1currentaddressfromthesynchronizer'
  const SAPLING = 'zs1saplingaddressbeforeironwoodactivation'

  /**
   * Resolves the engine's synchronizer with one that counts address reads
   * and answers each read with the next address in the list, repeating the
   * last one.
   */
  function countReads(
    engine: PiratechainEngine,
    addresses: string[] = [CURRENT]
  ): () => number {
    let reads = 0
    ;(engine as any).synchronizerResolver({
      getCurrentAddress: async () => {
        const address = addresses[Math.min(reads, addresses.length - 1)]
        reads++
        return address
      }
    })
    return () => reads
  }

  it('refreshes a cached address once per engine start', async function () {
    const { engine } = await makeEngine()
    engine.otherData.cachedAddress = CACHED
    const reads = countReads(engine)

    const first = await engine.getFreshAddress()
    expect(first.publicAddress).equals(CACHED)
    await engine.synchronizerPromise
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(reads()).equals(1)

    for (let i = 0; i < 3; ++i) {
      const later = await engine.getFreshAddress()
      expect(later.publicAddress).equals(CURRENT)
    }
    expect(reads()).equals(1)
  })

  it('serves the cache after a first read with no cache', async function () {
    const { engine } = await makeEngine()
    const reads = countReads(engine)

    expect((await engine.getFreshAddress()).publicAddress).equals(CURRENT)
    expect((await engine.getFreshAddress()).publicAddress).equals(CURRENT)
    expect(reads()).equals(1)
  })

  it('re-reads a cached Sapling address until Ironwood arrives', async function () {
    const { engine } = await makeEngine()
    engine.otherData.cachedAddress = SAPLING
    const reads = countReads(engine, [SAPLING, SAPLING, CURRENT])

    expect((await engine.getFreshAddress()).publicAddress).equals(SAPLING)
    expect((await engine.getFreshAddress()).publicAddress).equals(SAPLING)
    expect((await engine.getFreshAddress()).publicAddress).equals(CURRENT)
    expect(reads()).equals(3)

    expect((await engine.getFreshAddress()).publicAddress).equals(CURRENT)
    expect(engine.otherData.cachedAddress).equals(CURRENT)
    expect(reads()).equals(3)
  })

  it('serves a cached Sapling address when the re-read fails', async function () {
    const { engine } = await makeEngine()
    engine.otherData.cachedAddress = SAPLING
    ;(engine as any).synchronizerResolver({
      getCurrentAddress: async () => {
        throw new Error('signing locked')
      }
    })

    expect((await engine.getFreshAddress()).publicAddress).equals(SAPLING)
    expect(engine.otherData.cachedAddress).equals(SAPLING)
  })
})

describe('PiratechainEngine log export', function () {
  it('leaves the viewing key out, and keeps it in the engine', async function () {
    const { engine } = await makeEngine()
    const dump = await engine.dumpData()
    expect(JSON.stringify(dump)).not.includes(VIEWING_KEY)
    expect(engine.walletLocalData.publicKey).equals(VIEWING_KEY)
  })
})

describe('PiratechainEngine resync', function () {
  it('reads the history again when the clear fails', async function () {
    const { engine } = await makeEngine()
    const raw = engine as any
    engine.engineOn = true
    engine.startRequested = true
    engine.startEngine = async () => {
      engine.engineOn = true
      engine.startRequested = true
    }
    engine.clearBlockchainCache = async () => {
      throw new Error('disk full')
    }
    let rescans = 0
    raw.synchronizerResolver({ rescan: async () => ++rescans })
    raw.processedTxHeights.set('aa', 4147000)
    raw.synchronizerStatus = 'SYNCED'

    let error: unknown
    await engine.resyncBlockchain().catch((e: unknown) => {
      error = e
    })
    await raw.synchronizerPromise
    expect(String(error)).includes('disk full')
    expect(raw.processedTxHeights.size).equals(0)
    expect(raw.synchronizerStatus).equals('SYNCING')
    expect(rescans).equals(1)
    expect(engine.engineOn).equals(true)
  })

  it('fails when the SDK refuses the rescan', async function () {
    const { engine } = await makeEngine()
    const raw = engine as any
    engine.engineOn = true
    engine.startRequested = true
    engine.startEngine = async () => {}
    engine.clearBlockchainCache = async () => {}
    raw.synchronizer = {
      rescan: async () => {
        throw new Error('no such wallet')
      }
    }
    let error: unknown
    await engine.resyncBlockchain().catch((e: unknown) => {
      error = e
    })
    expect(String(error)).includes('no such wallet')
    expect(raw.synchronizerStatus).equals('SYNCING')
  })

  it('goes on when the SDK is slow to answer the rescan', async function () {
    const { engine } = await makeEngine()
    const raw = engine as any
    engine.startEngine = async () => {}
    engine.clearBlockchainCache = async () => {}
    raw.rescanTimeout = 5
    let rescans = 0
    raw.synchronizer = {
      rescan: async () => {
        ++rescans
        await new Promise(() => {})
      }
    }
    await engine.resyncBlockchain()
    expect(rescans).equals(1)
    expect(raw.synchronizerStatus).equals('SYNCING')
  })

  it('stays off when the core stops the engine during the clear', async function () {
    const { engine } = await makeEngine()
    engine.engineOn = true
    engine.startRequested = true
    let starts = 0
    engine.startEngine = async () => {
      ++starts
    }
    engine.clearBlockchainCache = async () => {
      await engine.killEngine()
    }
    await engine.resyncBlockchain()
    expect(starts).equals(0)
  })
})
