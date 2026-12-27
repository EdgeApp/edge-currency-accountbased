import { add } from 'biggystring'
import { EdgeFetchFunction } from 'edge-core-js/types'
import { CppBridge as MoneroBridge } from 'react-native-monero/lib/src/CppBridge'
import type { TransactionInfo as PiratechainTransaction } from 'react-native-pirate-wallet'
import type { NativeZanoModule } from 'react-native-zano'
import { CppBridge as ZanoBridge } from 'react-native-zano/lib/src/CppBridge'
import type { Subscriber } from 'yaob'
import type { Transaction as ZcashTransaction } from 'zcash-native'

import { MoneroEngine } from '../../src/monero/MoneroEngine'
import {
  EDGE_MONERO_LWS_SERVER,
  EDGE_MONERO_SERVER,
  MoneroIo
} from '../../src/monero/moneroTypes'
import { PiratechainEngine } from '../../src/piratechain/PiratechainEngine'
import {
  PiratechainEvents,
  PiratechainSynchronizer
} from '../../src/piratechain/piratechainIo'
import { ZanoEngine } from '../../src/zano/ZanoEngine'
import { ZcashEngine } from '../../src/zcash/ZcashEngine'
import { ZcashEvents, ZcashSynchronizer } from '../../src/zcash/zcashIo'
import {
  BIRTHDAY_HEIGHT,
  fakeNativeAddresses,
  makeFakeNativeIo
} from './fakeNativeIo'
import {
  FakeRequests,
  jsonResponse,
  makeFakeRequests,
  trackRequest
} from './fakeRequests'
import { FixtureEngine } from './makeFixtureEngine'

/** A transfer to or from the wallet, in the units of the chain's coin. */
export interface FakeNativeTransfer {
  /** What the recipient got. */
  amount: string
  blockHeight: number
  /** In seconds. */
  date: number
  /** What the sender paid. */
  fee: string
  isSend: boolean
  txid: string
}

/** One wallet, as its chain's native SDK sees it. */
export interface FakeNativeWallet {
  balance: string
  blockHeight: number
  /**
   * Records the SDK calls and the `io` requests that have no answer, and an
   * error in a script if the engine would swallow it. Most calls are not counted
   * as open, so `FakeNativeSync.sync` has to wait for all of its own work.
   */
  requests: FakeRequests
  /** The calls that open, close, delete or rescan the wallet, or that send. */
  sdkCalls: string[]
  /** Oldest first. */
  transfers: FakeNativeTransfer[]
}

/** The sync of an engine whose SDK is a fake. */
export interface FakeNativeSync {
  /** Kills the engine and waits for its sync to end. Throws if that failed. */
  close: () => Promise<void>
  /** Runs one pass, or delivers one round of the SDK's events. */
  sync: () => Promise<void>
}

const ZANO_WALLET_ID = 1

/** What the fake Pirate Chain SDK calls a transaction that it was asked to send. */
export const FAKE_SEND_TXID = '4'.repeat(64)

export function makeFakeNativeWallet(
  state: Pick<FakeNativeWallet, 'balance' | 'blockHeight' | 'transfers'>
): FakeNativeWallet {
  return { ...state, requests: makeFakeRequests(), sdkCalls: [] }
}

/** Notes the request, since an engine can swallow the error. */
function refuse(wallet: FakeNativeWallet, request: string): never {
  wallet.requests.unexpected.push(request)
  throw new Error(`The fake SDK has no answer for ${request}`)
}

/** The `fetch` of a chain whose plugin needs only its SDK. */
export function makeRefusingFetch(wallet: FakeNativeWallet): EdgeFetchFunction {
  return async uri => refuse(wallet, uri)
}

// ---------------------------------------------------------------------
// Monero
// ---------------------------------------------------------------------

/** Answers the two servers that the plugin asks without its SDK. */
export function makeFakeMoneroFetch(
  wallet: FakeNativeWallet
): EdgeFetchFunction {
  return async uri => {
    switch (uri) {
      case `${EDGE_MONERO_LWS_SERVER}/login`:
        return jsonResponse({ new_address: false, start_height: 1 })
      case `${EDGE_MONERO_SERVER}/json_rpc`:
        // A new wallet's birthday:
        return jsonResponse({ result: { count: BIRTHDAY_HEIGHT } })
    }
    return refuse(wallet, uri)
  }
}

export function connectFakeMonero(
  wallet: FakeNativeWallet,
  fixtureEngine: FixtureEngine
): FakeNativeSync {
  const engine = fixtureEngine.engine as MoneroEngine
  const { privateKeys } = fixtureEngine
  let isOpen = false

  const module: MoneroIo = {
    documentDirectory: '/fake',
    methodNames: [],
    on: () => () => {},
    async callMonero(name, args) {
      switch (name) {
        case 'closeWallet':
          wallet.sdkCalls.push(name)
          isOpen = false
          return ''
        case 'deleteWallet':
          wallet.sdkCalls.push(name)
          return ''
        case 'openWallet': {
          const restoreHeight = args[6]
          wallet.sdkCalls.push(`${name} from ${restoreHeight}`)
          isOpen = true
          return JSON.stringify(getStatus())
        }
        case 'setLwsApiKey':
        case 'setNymEnabled':
          return ''
      }
      if (isOpen) {
        switch (name) {
          case 'getAllTransactions': {
            const [, page, pageSize, sort] = args
            return await trackRequest(wallet.requests, name, () =>
              getPage(Number(page), Number(pageSize), sort)
            )
          }
          case 'getPendingTransactions':
            return JSON.stringify({ totalCount: 0, transactions: [] })
          case 'getWalletStatus':
            return JSON.stringify(getStatus())
        }
      }
      return refuse(wallet, name)
    }
  }
  engine.tools.cppBridge = new MoneroBridge(module)

  function getStatus(): object {
    return {
      balance: wallet.balance,
      networkHeight: wallet.blockHeight,
      refreshed: true,
      syncedHeight: wallet.blockHeight,
      unlockedBalance: wallet.balance
    }
  }

  function getPage(page: number, pageSize: number, sort: string): string {
    const transactions = wallet.transfers.map(transfer => ({
      amount: transfer.amount,
      blockHeight: transfer.blockHeight,
      direction: transfer.isSend ? 1 : 0,
      fee: transfer.fee,
      hash: transfer.txid,
      isFailed: false,
      isPending: false,
      paymentId: '',
      timestamp: transfer.date
    }))
    if (sort === 'desc') transactions.reverse()
    return JSON.stringify({
      totalCount: transactions.length,
      transactions: transactions.slice(page * pageSize, (page + 1) * pageSize)
    })
  }

  return {
    async close() {
      await engine.killEngine()
    },
    async sync() {
      await engine.syncNetwork({ privateKeys })
    }
  }
}

// ---------------------------------------------------------------------
// Pirate Chain
// ---------------------------------------------------------------------

/** Needs an engine that was made with `fakeSync`. */
export function connectFakePiratechain(
  wallet: FakeNativeWallet,
  fixtureEngine: FixtureEngine
): FakeNativeSync {
  const engine = fixtureEngine.engine as PiratechainEngine
  const { emit, on } = makeEmitter<PiratechainEvents>()
  const started = makeSignal()

  const synchronizer: PiratechainSynchronizer = {
    on,
    getBalance: async () => ({
      pending: '0',
      spendable: wallet.balance,
      total: wallet.balance
    }),
    getCurrentAddress: async () => refuse(wallet, 'getCurrentAddress'),
    getEndpointDiagnostics: async () => ({
      activeEndpoint: null,
      automaticFailover: false,
      configuredEndpoint: '',
      endpoints: [],
      walletId: ''
    }),
    getSpendability: async () => ({
      repairQueued: false,
      rescanRequired: false,
      spendable: true
    }),
    getTransactions: async () =>
      await trackRequest(wallet.requests, 'getTransactions', () =>
        wallet.transfers.map(makeTransaction)
      ),
    async prepareSpend() {
      wallet.sdkCalls.push('prepareSpend')
    },
    async rescan(fromHeight) {
      wallet.sdkCalls.push(`rescan from ${String(fromHeight)}`)
    },
    async send(outputs, fee) {
      wallet.sdkCalls.push(
        `send ${JSON.stringify(outputs)} with a fee of ${String(fee)}`
      )
      return FAKE_SEND_TXID
    },
    async start() {
      started.resolve()
    },
    async stop() {}
  }
  engine.makeSynchronizer = async () => synchronizer

  function makeTransaction(
    transfer: FakeNativeTransfer
  ): PiratechainTransaction {
    const { amount, blockHeight, date, fee, isSend, txid } = transfer
    return {
      // The SDK counts the fee in a send's amount:
      amount: isSend ? `-${add(amount, fee)}` : amount,
      confirmed: true,
      fee,
      height: blockHeight,
      memo: null,
      timestamp: date,
      txid
    }
  }

  return makeEventSync(fixtureEngine, started.promise, async () => {
    await emit('statusChanged', { name: 'SYNCED' })
    await emit('update', {
      lastDownloadedHeight: wallet.blockHeight,
      networkBlockHeight: wallet.blockHeight,
      progressPercent: 100
    })
  })
}

// ---------------------------------------------------------------------
// Zano
// ---------------------------------------------------------------------

export function connectFakeZano(
  wallet: FakeNativeWallet,
  fixtureEngine: FixtureEngine
): FakeNativeSync {
  const engine = fixtureEngine.engine as ZanoEngine
  const { privateKeys } = fixtureEngine
  const { nativeAssetId } = engine.networkInfo
  // Answers the calls that need no wallet:
  const keyModule = makeFakeNativeIo().nativeIo.zano as NativeZanoModule

  const files = new Set<string>()
  const jobs: unknown[] = []
  let isOpen = false

  const module: NativeZanoModule = {
    documentDirectory: '/fake',
    methodNames: [],
    async callZano(name, args) {
      switch (name) {
        case 'deleteWallet':
          wallet.sdkCalls.push(name)
          files.delete(args[0])
          return JSON.stringify({ result: { return_code: 'OK' } })
        case 'getCurrentTxFee':
          return await keyModule.callZano(name, args)
        case 'getVersion':
          return 'fake'
        case 'getWalletFiles':
          return JSON.stringify({ items: [...files] })
        case 'init':
          return JSON.stringify({ result: { return_code: 'OK' } })
        case 'isWalletExist': {
          const file = args[0].replace('/fake/wallets/', '')
          return files.has(file) ? '1' : '0'
        }
        case 'restore':
          wallet.sdkCalls.push(name)
          files.add(args[1])
          isOpen = true
          return JSON.stringify({
            result: {
              recovered: false,
              wallet_id: ZANO_WALLET_ID,
              wi: { address: fakeNativeAddresses.zano }
            }
          })
        case 'syncCall': {
          const [method] = args
          if (method === 'configure') return JSON.stringify({ status: 'OK' })
          if (method === 'run_wallet' && isOpen) {
            return JSON.stringify({ error_code: 'OK' })
          }
          return refuse(wallet, `syncCall ${method}`)
        }
        case 'tryPullResult':
          return JSON.stringify({
            result: jobs[Number(args[0])],
            status: 'delivered'
          })
      }
      if (isOpen) {
        switch (name) {
          case 'asyncCall': {
            const [method, , params] = args
            jobs.push(startJob(method, params))
            return JSON.stringify({ job_id: jobs.length - 1 })
          }
          case 'getWalletStatus':
            return JSON.stringify({
              // The daemon counts blocks, so it is one above the last height:
              current_daemon_height: wallet.blockHeight + 1,
              current_wallet_height: wallet.blockHeight,
              progress: 100,
              wallet_state: 2
            })
          case 'invoke':
            if (JSON.parse(args[1]).method === 'store') {
              return JSON.stringify({ result: {} })
            }
        }
      }
      return refuse(wallet, `${name} ${args.join(' ')}`)
    }
  }
  engine.tools.zano = new ZanoBridge(module)

  function startJob(name: string, json: string): unknown {
    if (name === 'close') {
      wallet.sdkCalls.push(name)
      isOpen = false
      return { return_code: 'OK' }
    }
    if (name !== 'invoke') return refuse(wallet, `asyncCall ${name}`)

    const { method, params } = JSON.parse(json)
    switch (method) {
      case 'assets_whitelist_get':
        // The SDK bridge would add each missing one, with a wait:
        return {
          local_whitelist: Object.keys(engine.allTokensMap).map(tokenId => ({
            asset_id: tokenId
          }))
        }
      case 'get_recent_txs_and_info3': {
        const { count, offset }: { count: number; offset: number } = params
        return {
          result: {
            last_item_index: wallet.transfers.length - 1,
            total_transfers: wallet.transfers.length,
            transfers: wallet.transfers
              .slice(offset, offset + count)
              .map(makeTransaction)
          }
        }
      }
      case 'getbalance':
        return {
          result: {
            balances: [
              {
                asset_info: { asset_id: nativeAssetId },
                total: Number(wallet.balance),
                unlocked: Number(wallet.balance)
              }
            ]
          }
        }
    }
    return refuse(wallet, `invoke ${json}`)
  }

  function makeTransaction(transfer: FakeNativeTransfer): object {
    const { amount, blockHeight, date, fee, isSend, txid } = transfer
    return {
      comment: '',
      employed_entries: {},
      fee: Number(fee),
      height: blockHeight,
      subtransfers_by_pid: [
        {
          payment_id: '',
          subtransfers: [
            {
              // The SDK counts the fee in what a send spent:
              amount: Number(isSend ? add(amount, fee) : amount),
              asset_id: nativeAssetId,
              is_income: !isSend
            }
          ]
        }
      ],
      timestamp: date,
      tx_hash: txid
    }
  }

  return {
    async close() {
      await engine.killEngine()
    },
    async sync() {
      await engine.syncNetwork({ privateKeys })
    }
  }
}

// ---------------------------------------------------------------------
// Zcash
// ---------------------------------------------------------------------

/** Needs an engine that was made with `fakeSync`. */
export function connectFakeZcash(
  wallet: FakeNativeWallet,
  fixtureEngine: FixtureEngine
): FakeNativeSync {
  const engine = fixtureEngine.engine as ZcashEngine
  const { emit, on } = makeEmitter<ZcashEvents>()
  const started = makeSignal()
  const alias = ''

  const synchronizer: ZcashSynchronizer = {
    on,
    broadcastTransfer: async () => refuse(wallet, 'broadcastTransfer'),
    createTransfer: async () => refuse(wallet, 'createTransfer'),
    deriveUnifiedAddress: async () => refuse(wallet, 'deriveUnifiedAddress'),
    proposeFulfillingPaymentURI: async () =>
      refuse(wallet, 'proposeFulfillingPaymentURI'),
    proposeOrchardToIronwoodMigration: async () =>
      refuse(wallet, 'proposeOrchardToIronwoodMigration'),
    proposeTransfer: async () => refuse(wallet, 'proposeTransfer'),
    async rescan() {
      wallet.sdkCalls.push('rescan')
    },
    shieldFunds: async () => refuse(wallet, 'shieldFunds'),
    stop: async () => '',
    async subscribe() {
      started.resolve()
    }
  }
  engine.makeSynchronizer = async () => synchronizer

  function makeTransaction(transfer: FakeNativeTransfer): ZcashTransaction {
    const { amount, blockHeight, date, fee, isSend, txid } = transfer
    return {
      blockTimeInSeconds: date,
      isExpired: false,
      isShielding: false,
      memos: [],
      minedHeight: blockHeight,
      rawTransactionId: txid,
      value: amount,
      // The SDK knows these only for the wallet's own sends:
      ...(isSend ? { fee, toAddress: fakeNativeAddresses.zcashRecipient } : {})
    }
  }

  return makeEventSync(fixtureEngine, started.promise, async () => {
    await emit('statusChanged', { alias, name: 'SYNCED' })
    await emit('balanceChanged', {
      availableZatoshi: wallet.balance,
      ironwoodAvailableZatoshi: '0',
      ironwoodTotalZatoshi: '0',
      orchardAvailableZatoshi: wallet.balance,
      orchardTotalZatoshi: wallet.balance,
      saplingAvailableZatoshi: '0',
      saplingTotalZatoshi: '0',
      totalZatoshi: wallet.balance,
      transparentAvailableZatoshi: '0',
      transparentTotalZatoshi: '0'
    })
    await emit('transactionsChanged', {
      transactions: wallet.transfers.map(makeTransaction)
    })
    await emit('update', {
      alias,
      networkBlockHeight: wallet.blockHeight,
      scanProgress: 100
    })
  })
}

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------

/**
 * The sync of an engine that gets events from a synchronizer. Its
 * `syncNetwork` returns only once the engine is killed, so this starts it
 * once, and `close` waits for it.
 */
function makeEventSync(
  fixtureEngine: FixtureEngine,
  started: Promise<void>,
  emitAll: () => Promise<void>
): FakeNativeSync {
  const engine = fixtureEngine.engine as PiratechainEngine | ZcashEngine
  const { privateKeys } = fixtureEngine
  let running: Promise<number> | undefined

  return {
    async close() {
      await engine.killEngine()
      await running
    },
    async sync() {
      if (running == null) running = engine.syncNetwork({ privateKeys })
      await Promise.race([started, running])
      await emitAll()
      // Throws if the engine's sync has failed since it started:
      await Promise.race([running, Promise.resolve()])
    }
  }
}

/** Like the emitter in `yaob`, but `emit` waits for the listeners. */
function makeEmitter<Events extends {}>(): {
  emit: <Name extends keyof Events>(
    name: Name,
    payload: Events[Name]
  ) => Promise<void>
  on: Subscriber<Events>
} {
  const listeners: Array<{
    callback: (payload: any) => unknown
    name: keyof Events
  }> = []
  return {
    async emit(name, payload) {
      for (const listener of listeners) {
        if (listener.name === name) await listener.callback(payload)
      }
    },
    on(name, callback) {
      const listener = { callback, name }
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index !== -1) listeners.splice(index, 1)
      }
    }
  }
}

function makeSignal(): { promise: Promise<void>; resolve: () => void } {
  let settle = (): void => {}
  const promise = new Promise<void>(resolve => {
    settle = resolve
  })
  return { promise, resolve: settle }
}
