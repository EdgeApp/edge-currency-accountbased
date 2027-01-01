import { Transactions } from '@fioprotocol/fiosdk/lib/transactions/Transactions'
import { ApiPromise } from '@polkadot/api'
import { ProviderInterface } from '@polkadot/rpc-provider/types'
import substrateMetadata from '@polkadot/types-support/metadata/static-substrate'
import assetHubMetadata from '@polkadot/types-support/metadata/v15/asset-hub-polkadot-hex'
import { bnToHex } from '@polkadot/util'
import { decodeAddress } from '@polkadot/util-crypto'
import algosdk from 'algosdk'
import { add, div, sub } from 'biggystring'
import { EdgeCurrencyTools, EdgeFetchFunction } from 'edge-core-js/types'
import { base16 } from 'rfc4648'
import { Client, unixTimeToRippleTime } from 'xrpl'

import { PolkadotTools } from '../../src/polkadot/PolkadotTools'
import { RippleTools } from '../../src/ripple/RippleTools'
import {
  answerRequest,
  FakeRequests,
  jsonResponse,
  makeFakeRequests
} from '../fake/fakeRequests'
import { getFixtureAddress } from '../plugin/fixtures'
import { FakeFetchTransfer } from './fetchCaseServers'

// Scripted servers for the chains whose client library opens connections of
// its own, outside of `io`. Each server answers in the format of the real one,
// with only the fields that the plugin or its library reads.
//
// `connect` replaces what opens the connections. For Algorand and FIO, that is
// a part of the library and the global `fetch`. For Liberland, Polkadot and the
// XRP Ledger, it is the plugin's own `tools.connectApi`, so that method never
// runs in these tests. Its replacement here keeps the same record of the client
// and its subscribers, and has to change when the plugin's does.

/** What a send on Algorand depends on. */
export interface FakeAlgorandState {
  /** The wallet's assets. None if missing. */
  assets?: FakeAlgorandAsset[]
  /** The network's fee for each byte. Zero, its usual fee, if missing. */
  feePerByte?: number
  /** What the wallet has to keep. 100000 if missing. */
  minBalance?: number
  /** The other wallet. The server does not know it if missing. */
  recipient?: { amount: number; assets: FakeAlgorandAsset[] }
}

interface FakeAlgorandAsset {
  amount: number
  'asset-id': number
}

/** The state of a chain, as every server of one engine answers it. */
export interface ClientCaseServer {
  /** Algorand only. */
  algorand?: FakeAlgorandState
  balance: string
  blockHeight: number
  /** Answers what the engine does request through `io.fetch`. */
  fetch: EdgeFetchFunction
  requests: FakeRequests
  /** Oldest first. */
  transfers: FakeFetchTransfer[]
}

export type ClientCasePluginId = keyof typeof chains

interface FakeChain {
  /** Answers `io.fetch`. Returns nothing for a request it does not know. */
  answer?: (server: ClientCaseServer, url: URL, body?: any) => unknown
  /** Sends the client library's requests to the server. Returns an undo. */
  connect: (server: ClientCaseServer, tools: EdgeCurrencyTools) => () => void
  /** Another wallet. */
  otherAddress: string
  /** The one wallet that the server knows. */
  walletAddress: string
}

// ---------------------------------------------------------------------
// Algorand
// ---------------------------------------------------------------------

const algorand: FakeChain = {
  walletAddress: getFixtureAddress('algorand'),
  // The address of 32 bytes of 7, made for these tests:
  otherAddress: 'A4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DQOBYHA4DVZ36IB4',

  connect(server) {
    // Every request of the library's clients goes through this one class, which
    // the library does not export:
    const httpClient = Object.getPrototypeOf(
      new algosdk.Algodv2('', 'http://localhost', '').c
    )
    const { delete: originalDelete, get, post } = httpClient

    async function answer(
      method: string,
      path: string,
      query?: AlgorandQuery
    ): Promise<{ body: unknown }> {
      const body = await answerRequest(
        server.requests,
        `${method} ${path}`,
        () => (method === 'GET' ? answerAlgorand(server, path, query) : null)
      )
      return { body }
    }
    Object.assign(httpClient, {
      delete: async (path: string) => await answer('DELETE', path),
      get: async (path: string, query?: AlgorandQuery) =>
        await answer('GET', path, query),
      post: async (path: string) => await answer('POST', path)
    })
    return () => {
      Object.assign(httpClient, { delete: originalDelete, get, post })
    }
  }
}

interface AlgorandQuery {
  [name: string]: any
}

function answerAlgorand(
  server: ClientCaseServer,
  path: string,
  query: AlgorandQuery = {}
): unknown {
  const { algorand: state = {}, balance, blockHeight, transfers } = server
  const { assets = [], feePerByte = 0, minBalance = 100000, recipient } = state
  const { otherAddress, walletAddress } = algorand

  switch (path) {
    case `/v2/accounts/${otherAddress}`:
      if (recipient == null) return
      return {
        ...recipient,
        'min-balance': 100000 * (1 + recipient.assets.length),
        round: blockHeight
      }
    case `/v2/accounts/${walletAddress}`:
      return {
        amount: Number(balance),
        assets,
        'min-balance': minBalance,
        round: blockHeight
      }
    case `/v2/accounts/${walletAddress}/transactions`:
      return {
        'current-round': blockHeight,
        transactions: transfers
          .filter(row => row.blockHeight >= query['min-round'])
          .reverse()
          .map(({ amount, blockHeight, date, fee, isSend, txid }) => ({
            'confirmed-round': blockHeight,
            fee: Number(fee),
            'first-valid': blockHeight - 10,
            id: txid,
            'payment-transaction': {
              amount: Number(amount),
              'close-amount': 0,
              receiver: isSend ? otherAddress : walletAddress
            },
            'round-time': date,
            sender: isSend ? walletAddress : otherAddress,
            'tx-type': 'pay'
          }))
      }
    case '/v2/transactions/params':
      return {
        fee: feePerByte,
        'genesis-hash': 'wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=',
        'genesis-id': 'mainnet-v1.0',
        'last-round': blockHeight,
        'min-fee': 1000
      }
  }
}

// ---------------------------------------------------------------------
// FIO
// ---------------------------------------------------------------------

/**
 * The binary ABI of a contract whose one action is `trnsfiopubky`, with the
 * fields that FIO's `fio.token` gives it: payee_public_key (string), amount
 * and max_fee (int64), actor (name) and tpid (string). It was made by
 * serializing that ABI as an `abi_def` with `@fioprotocol/fiojs`.
 */
const FIO_RAW_ABI =
  'DmVvc2lvOjphYmkvMS4wAAEMdHJuc2Zpb3B1Ymt5AAUQcGF5ZWVfcHVibGljX2tleQZzdHJpbmcGYW1vdW50BWludDY0B21heF9mZWUFaW50NjQFYWN0b3IEbmFtZQR0cGlkBnN0cmluZwHg4dGVuoXnzQx0cm5zZmlvcHVia3kAAAAAAA=='

/** The account names that FIO derives from the two wallets' keys. */
const FIO_ACTOR = 'fmkzbwm4nrbm'
const FIO_OTHER_ACTOR = '5kmx4qbqlpld'

const fio: FakeChain = {
  walletAddress: 'FIO6vSUxp4MstCqVXccgevosr6xkcp3pyiMvzuLyh5m892kpAQ8Re',
  otherAddress: 'FIO7bxrQUTbQ4mqcoefhWPz1aFieN4fA9RQAiozRz7FrUChHZ7Rb8',

  connect(server) {
    // The engine asks for its history with the global `fetch`:
    const { fetch } = globalThis
    globalThis.fetch = async (uri, opts) =>
      await answerFetch('fio', server, String(uri), opts?.body)

    // The SDK keeps every ABI it has seen for the whole process:
    const { abiMap } = Transactions
    Transactions.abiMap = new Map()

    return () => {
      globalThis.fetch = fetch
      Transactions.abiMap = abiMap
    }
  },

  answer(server, url, body) {
    const { balance, blockHeight, transfers } = server
    const { walletAddress } = fio

    switch (url.pathname) {
      case '/v1/chain/get_info':
        return {
          head_block_num: blockHeight,
          head_block_time: '2026-12-01T00:00:00.000',
          last_irreversible_block_num: blockHeight - 100
        }
      case '/v1/chain/get_block':
        return {
          block_num: body.block_num_or_id,
          ref_block_prefix: 1234
        }
      case '/v1/chain/get_raw_abi':
        return { abi: FIO_RAW_ABI, account_name: body.account_name }
      case '/v1/chain/get_fee':
        if (body.end_point !== 'transfer_tokens_pub_key') return
        return { fee: 2000000000 }
      case '/v1/chain/get_fio_addresses':
        if (body.fio_public_key !== walletAddress) return
        return { fio_addresses: [], more: 0 }
      case '/v1/chain/get_fio_balance':
        if (body.fio_public_key !== walletAddress) return
        return {
          available: Number(balance),
          balance: Number(balance),
          roe: '1.000000000000000',
          srps: 0,
          staked: 0
        }
      case '/v1/chain/get_fio_domains':
        if (body.fio_public_key !== walletAddress) return
        return { fio_domains: [], more: 0 }
      case '/v1/history/get_actions': {
        if (body.account_name !== FIO_ACTOR) return
        const actions = makeFioActions(transfers)
        const { offset, pos }: { offset: number; pos: number } = body
        // A position of -1 is the newest action:
        if (pos === -1) return { actions: actions.slice(-1) }
        return { actions: actions.slice(pos, pos + offset + 1) }
      }
    }
  }
}

/**
 * The history node lists a transfer once for the contract and once for each
 * account in it, and lists the payment of its fee.
 */
function makeFioActions(transfers: FakeFetchTransfer[]): unknown[] {
  const { otherAddress, walletAddress } = fio
  const actions: Array<{ [key: string]: unknown }> = []

  for (const transfer of transfers) {
    const { amount, blockHeight, date, fee, isSend, txid } = transfer
    const actor = isSend ? FIO_ACTOR : FIO_OTHER_ACTOR
    // The nodes leave out the time zone, which is UTC:
    const blockTime = new Date(date * 1000).toISOString().replace('Z', '')

    function addAction(receiver: string, name: string, data: unknown): void {
      actions.push({
        account_action_seq: actions.length,
        action_trace: {
          act: {
            account: 'fio.token',
            authorization: [{ actor, permission: 'active' }],
            data,
            hex_data: '',
            name
          },
          block_num: blockHeight,
          block_time: blockTime,
          producer_block_id: '',
          receiver,
          trx_id: txid
        },
        block_num: blockHeight,
        block_time: blockTime
      })
    }

    for (const receiver of ['fio.token', FIO_OTHER_ACTOR, FIO_ACTOR]) {
      addAction(receiver, 'trnsfiopubky', {
        actor,
        amount: Number(amount),
        max_fee: Number(fee),
        payee_public_key: isSend ? otherAddress : walletAddress,
        tpid: ''
      })
    }
    if (isSend) {
      addAction(actor, 'transfer', {
        from: actor,
        memo: 'FIO fee: transfer_tokens_pub_key',
        quantity: `${div(fee, '1000000000', 9)} FIO`,
        to: 'fio.treasury'
      })
    }
  }
  return actions
}

// ---------------------------------------------------------------------
// Polkadot and Liberland
// ---------------------------------------------------------------------

export const SUBSTRATE_GENESIS_HASH = `0x${'91'.repeat(32)}`

/** `System.Account`, the storage of every account's nonce and balance. */
const SUBSTRATE_ACCOUNT_STORAGE =
  '0x26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9'

interface FakeSubstrateRuntime {
  /** What `TransactionPaymentApi` gives. The engine takes a part off it. */
  feeEstimate: number
  metadata: `0x${string}`
  ss58Format: number
}

export const substrateRuntimes: {
  [pluginId in 'liberland' | 'polkadot']: FakeSubstrateRuntime
} = {
  liberland: {
    feeEstimate: 160000000,
    // No package has Liberland's metadata, so this is the one of a plain
    // Substrate node, whose call numbers can differ:
    metadata: substrateMetadata,
    ss58Format: 42
  },
  polkadot: {
    feeEstimate: 160000000,
    // The plugin connects to Asset Hub. The metadata starts at its magic
    // number, and the runtime API wraps it in a length:
    metadata: `0x${assetHubMetadata.slice(
      assetHubMetadata.indexOf('6d657461')
    )}`,
    ss58Format: 0
  }
}

export const SUBSTRATE_VERSION = {
  // The hash of "TransactionPaymentApi", which estimates fees:
  apis: [['0x37c8bb1350a9a2a8', 4]],
  authoringVersion: 0,
  implName: 'fake',
  implVersion: 0,
  specName: 'fake',
  specVersion: 1002000,
  stateVersion: 1,
  transactionVersion: 26
}

/** Connects the plugin's real `ApiPromise` to the server. */
function connectSubstrate(
  pluginId: 'liberland' | 'polkadot',
  server: ClientCaseServer,
  tools: EdgeCurrencyTools
): () => void {
  const polkadotTools = tools as PolkadotTools

  polkadotTools.connectApi = async walletId => {
    if (polkadotTools.polkadotApi == null) {
      const { metadata } = substrateRuntimes[pluginId]
      const { specVersion } = SUBSTRATE_VERSION
      polkadotTools.polkadotApi = await ApiPromise.create({
        initWasm: false,
        // Saves the client from asking for it:
        metadata: { [`${SUBSTRATE_GENESIS_HASH}-${specVersion}`]: metadata },
        noInitWarn: true,
        provider: makeSubstrateProvider(pluginId, server),
        throwOnConnect: true
      })
    }
    polkadotTools.polkadotApiSubscribers.add(walletId)
    return polkadotTools.polkadotApi
  }
  return () => {}
}

function makeSubstrateProvider(
  pluginId: 'liberland' | 'polkadot',
  server: ClientCaseServer
): ProviderInterface {
  const provider: ProviderInterface = {
    hasSubscriptions: true,
    isClonable: false,
    isConnected: true,
    clone: () => provider,
    async connect() {},
    async disconnect() {},

    // The client sees `isConnected`. A "connected" event would connect it twice.
    on: () => () => {},

    async send(method, params): Promise<any> {
      return await answerRequest(
        server.requests,
        `${method} ${JSON.stringify(params)}`,
        () => answerSubstrate(pluginId, server, method, params)
      )
    },

    async subscribe(type, method, params, callback) {
      return await answerRequest<number | undefined>(
        server.requests,
        `${method} ${JSON.stringify(params)}`,
        () => {
          switch (method) {
            case 'state_subscribeRuntimeVersion':
              // The runtime is never upgraded, so this sends nothing.
              return 1
            case 'state_subscribeStorage': {
              const [keys] = params as [string[]]
              const changes = answerSubstrateStorage(pluginId, server, keys)
              if (changes == null) return
              setImmediate(() => callback(null, changes))
              return 2
            }
          }
        }
      )
    },

    async unsubscribe() {
      return true
    }
  }
  return provider
}

function answerSubstrate(
  pluginId: 'liberland' | 'polkadot',
  server: ClientCaseServer,
  method: string,
  params: any[]
): unknown {
  const { blockHeight } = server
  const { feeEstimate } = substrateRuntimes[pluginId]
  const emptyHash = `0x${'00'.repeat(32)}`
  const header = {
    digest: { logs: [] },
    extrinsicsRoot: emptyHash,
    number: `0x${blockHeight.toString(16)}`,
    parentHash: emptyHash,
    stateRoot: emptyHash
  }

  switch (method) {
    case 'chain_getBlock':
      return { block: { extrinsics: [], header }, justifications: null }
    case 'chain_getBlockHash':
    case 'chain_getFinalizedHead':
      return SUBSTRATE_GENESIS_HASH
    case 'chain_getHeader':
      return header
    case 'rpc_methods':
      return { methods: [] }
    case 'state_call': {
      if (params[0] !== 'TransactionPaymentApi_query_info') return
      // A weight of two compact zeros, a class, and the fee:
      return `0x000000${encodeSubstrate(feeEstimate, 128)}`
    }
    case 'state_getRuntimeVersion':
      return SUBSTRATE_VERSION
    case 'state_queryStorageAt': {
      const changes = answerSubstrateStorage(pluginId, server, params[0])
      return changes == null ? undefined : [changes]
    }
    case 'system_chain':
      return pluginId
    case 'system_properties':
      return {}
  }
}

/** Answers for accounts only. No account exists except the wallet's. */
function answerSubstrateStorage(
  pluginId: 'liberland' | 'polkadot',
  server: ClientCaseServer,
  keys: string[]
): unknown {
  const { balance, transfers } = server
  if (!keys.every(key => key.startsWith(SUBSTRATE_ACCOUNT_STORAGE))) return

  const accountId = decodeAddress(chains[pluginId].walletAddress)
  const accountHex = base16.stringify(accountId).toLowerCase()
  const nonce = transfers.filter(({ isSend }) => isSend).length
  const account = [
    encodeSubstrate(nonce, 32),
    encodeSubstrate(0, 32), // Consumers
    encodeSubstrate(1, 32), // Providers
    encodeSubstrate(0, 32), // Sufficients
    encodeSubstrate(balance, 128), // Free
    encodeSubstrate(0, 128), // Reserved
    encodeSubstrate(0, 128), // Frozen
    encodeSubstrate(0, 128) // Flags
  ]
  return {
    block: SUBSTRATE_GENESIS_HASH,
    changes: keys.map(key => [
      key,
      key.endsWith(accountHex) ? `0x${account.join('')}` : null
    ])
  }
}

/** A little-endian integer in hex, with no prefix. */
function encodeSubstrate(value: number | string, bitLength: number): string {
  return bnToHex(BigInt(value), { bitLength, isLe: true }).slice(2)
}

const liberland: FakeChain = {
  walletAddress: getFixtureAddress('liberland'),
  otherAddress: '5CDvHBym6RLoxTdX9MS1acpaDbNxaFagqM5LpBiFGjWT6o1n',

  connect(server, tools) {
    return connectSubstrate('liberland', server, tools)
  },

  answer(server, url, body) {
    const { otherAddress, walletAddress } = liberland
    if (url.href !== 'https://archive.mainnet.liberland.org/') return
    if (body.variables.userId !== walletAddress) return
    const pageInfo = { endCursor: null, hasNextPage: false }

    switch (body.operationName) {
      case 'Merits':
        return { data: { merits: { nodes: [], pageInfo, totalCount: 0 } } }
      case 'Transfers': {
        const nodes = server.transfers.map(transfer => {
          const { amount, blockHeight, date, isSend, txid } = transfer
          const id = `${blockHeight}-5`
          return {
            block: {
              extrinsics: {
                // Every block starts by setting its time:
                nodes: [
                  {
                    events: { nodes: [{ id: `${blockHeight}-0` }] },
                    hash: `0x${'0'.repeat(64)}`
                  },
                  { events: { nodes: [{ id }] }, hash: txid }
                ]
              },
              number: String(blockHeight),
              // The server leaves out the time zone, which is UTC:
              timestamp: new Date(date * 1000).toISOString().replace('Z', '')
            },
            eventIndex: 5,
            fromId: isSend ? walletAddress : otherAddress,
            id,
            toId: isSend ? otherAddress : walletAddress,
            value: amount
          }
        })
        return {
          data: {
            transfers: {
              nodes: nodes.reverse(),
              pageInfo,
              totalCount: nodes.length
            }
          }
        }
      }
    }
  }
}

const polkadot: FakeChain = {
  walletAddress: getFixtureAddress('polkadot'),
  otherAddress: '1ADRXEpxCcHPze36zV1imej5DNcGZ8puqopyUhbppXyGuhP',

  connect(server, tools) {
    return connectSubstrate('polkadot', server, tools)
  },

  answer(server, url, body) {
    const { otherAddress, walletAddress } = polkadot
    if (url.pathname !== '/api/v2/scan/transfers') return
    if (body.address !== walletAddress) return

    // The wallet's whole history is on Asset Hub, not on the relay chain:
    const isAssetHub = url.host === 'assethub-polkadot.api.subscan.io'
    const transfers = isAssetHub ? [...server.transfers].reverse() : []
    const { page, row }: { page: number; row: number } = body
    const start = page * row
    return {
      code: 0,
      data: {
        count: transfers.length,
        transfers: transfers
          .slice(start, start + row)
          .map(({ amount, blockHeight, date, fee, isSend, txid }) => ({
            amount: div(amount, '10000000000', 10),
            block_num: blockHeight,
            block_timestamp: date,
            fee,
            from: isSend ? walletAddress : otherAddress,
            hash: txid,
            module: 'balances',
            success: true,
            to: isSend ? otherAddress : walletAddress
          }))
      },
      message: 'Success'
    }
  }
}

// ---------------------------------------------------------------------
// XRP Ledger
// ---------------------------------------------------------------------

const ripple: FakeChain = {
  walletAddress: getFixtureAddress('ripple'),
  otherAddress: 'rrrrrrrrrrrrrrrrrrrrrhoLvTp',

  connect(server, tools) {
    const rippleTools = tools as RippleTools

    rippleTools.connectApi = async walletId => {
      // This one is never connected. All of its methods send their requests
      // through `connection`:
      const client = new Client('wss://fake')
      Object.assign(client.connection, {
        async request(request: { command: string }) {
          const result = await answerRequest(
            server.requests,
            JSON.stringify(request),
            () => answerRipple(server, request)
          )
          return { result }
        }
      })
      rippleTools.rippleApi = client
      rippleTools.rippleApiResolver(client)
      rippleTools.rippleApiSubscribers[walletId] = true
    }
    return () => {}
  }
}

function answerRipple(
  server: ClientCaseServer,
  request: { [key: string]: any; command: string }
): unknown {
  const { balance, blockHeight, transfers } = server
  const { walletAddress } = ripple

  switch (request.command) {
    case 'fee':
      return { drops: { open_ledger_fee: '10' } }
    case 'server_info':
      return { info: { validated_ledger: { seq: blockHeight } } }
  }

  if (request.account !== walletAddress) return
  switch (request.command) {
    case 'account_info':
      return { account_data: { Balance: balance, Sequence: 7 } }
    case 'account_lines':
      return { lines: [] }
    case 'account_tx': {
      if (request.forward !== true) return
      const rows = makeRippleTransactions(transfers)
      return {
        transactions: rows.filter(
          ({ tx }) => tx.ledger_index >= request.ledger_index_min
        )
      }
    }
  }
}

/** Gives each transaction the change of both accounts' balances. */
function makeRippleTransactions(
  transfers: FakeFetchTransfer[]
): Array<{ meta: unknown; tx: { ledger_index: number } }> {
  const { otherAddress, walletAddress } = ripple
  let walletBalance = '0'
  let otherBalance = '50000000000000000'

  function makeNode(Account: string, before: string, after: string): unknown {
    return {
      ModifiedNode: {
        FinalFields: { Account, Balance: after },
        LedgerEntryType: 'AccountRoot',
        LedgerIndex: '',
        PreviousFields: { Balance: before }
      }
    }
  }

  return transfers.map(transfer => {
    const { amount, blockHeight, date, fee, isSend, txid } = transfer
    const oldWallet = walletBalance
    const oldOther = otherBalance
    if (isSend) {
      walletBalance = sub(walletBalance, add(amount, fee))
      otherBalance = add(otherBalance, amount)
    } else {
      walletBalance = add(walletBalance, amount)
      otherBalance = sub(otherBalance, add(amount, fee))
    }

    return {
      meta: {
        AffectedNodes: [
          makeNode(walletAddress, oldWallet, walletBalance),
          makeNode(otherAddress, oldOther, otherBalance)
        ],
        TransactionIndex: 0,
        TransactionResult: 'tesSUCCESS'
      },
      tx: {
        Account: isSend ? walletAddress : otherAddress,
        Amount: amount,
        Destination: isSend ? otherAddress : walletAddress,
        Fee: fee,
        TransactionType: 'Payment',
        date: unixTimeToRippleTime(date * 1000),
        hash: txid.toUpperCase(),
        ledger_index: blockHeight
      }
    }
  })
}

// ---------------------------------------------------------------------
// All chains
// ---------------------------------------------------------------------

const chains = { algorand, fio, liberland, polkadot, ripple }

export function getClientCaseAddresses(
  pluginId: ClientCasePluginId
): Pick<FakeChain, 'otherAddress' | 'walletAddress'> {
  return chains[pluginId]
}

export function makeClientCaseServer(
  pluginId: ClientCasePluginId,
  state: Pick<
    ClientCaseServer,
    'algorand' | 'balance' | 'blockHeight' | 'transfers'
  >
): ClientCaseServer {
  const server: ClientCaseServer = {
    ...state,
    requests: makeFakeRequests(),
    fetch: async (uri, opts) =>
      await answerFetch(pluginId, server, uri, opts?.body)
  }
  return server
}

/**
 * Sends the requests of the chain's client library to the server. Call the
 * result to undo it.
 */
export function connectClient(
  pluginId: ClientCasePluginId,
  server: ClientCaseServer,
  tools: EdgeCurrencyTools
): () => void {
  return chains[pluginId].connect(server, tools)
}

async function answerFetch(
  pluginId: ClientCasePluginId,
  server: ClientCaseServer,
  uri: string,
  bodyText: unknown
): Promise<Response> {
  const chain: FakeChain = chains[pluginId]
  const reply = await answerRequest(
    server.requests,
    `${uri} ${String(bodyText ?? '')}`,
    () => {
      const body = bodyText == null ? undefined : JSON.parse(String(bodyText))
      return chain.answer?.(server, new URL(uri), body)
    }
  )
  return jsonResponse(reply)
}
