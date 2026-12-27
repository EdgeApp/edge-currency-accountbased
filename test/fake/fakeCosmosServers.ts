import { fromHex } from '@cosmjs/encoding'
import { AuthInfo, TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { EdgeFetchFunction } from 'edge-core-js/types'
import { inspect } from 'util'

import { CosmosClients } from '../../src/cosmos/cosmosTypes'
import {
  answerRequest,
  FakeRequests,
  isEndlessRepeat,
  jsonResponse,
  makeFakeRequests,
  trackRequest
} from './fakeRequests'

/** A bank transfer, in the units of its denom. */
export interface FakeCosmosTransfer {
  amount: string
  blockHeight: number
  /** In seconds. */
  date: number
  denom: string
  /** What the sender paid, in the chain's coin. */
  fee: string
  from: string
  to: string
  /** Uppercase hex. */
  txid: string
}

/** The state of a chain, as every server of one engine answers it. */
export interface FakeCosmosServer {
  /** The one wallet that the server knows. */
  address: string
  /** By denom. */
  balances: { [denom: string]: string }
  blockHeight: number
  /** The main node, which `CosmosTools.connectClient` connects to. */
  clients: CosmosClients
  /** Answers the archive nodes, Midgard and the fee endpoints. */
  fetch: EdgeFetchFunction
  /** Midgard's next history requests, this many, fail. */
  historyFailures: number
  requests: FakeRequests
  transfers: FakeCosmosTransfer[]
}

export const ACCOUNT_NUMBER = 12

/** The module account that collects a chain's fees. */
const FEE_COLLECTOR = 'feeCollector'
const GAS_USED = 100000
const MIDGARD_LAST_PAGE = { actions: [], meta: { nextPageToken: '' } }
const MIDGARD_NEXT_PAGE = '169417139000000051'

/**
 * Answers the requests of one engine: the main node through its clients, and
 * the rest through `fetch`. `midgardAsset` is Midgard's name for the coin of a
 * chain that has a Midgard server.
 */
export function makeFakeCosmosServer(opts: {
  chainId: string
  midgardAsset?: string
  nativeDenom: string
}): FakeCosmosServer {
  const { chainId, midgardAsset, nativeDenom } = opts

  const server: FakeCosmosServer = {
    address: '',
    balances: {},
    blockHeight: 0,
    clients: makeClients(),
    historyFailures: 0,
    requests: makeFakeRequests(),
    transfers: [],

    async fetch(uri, opts) {
      if (isMidgard(uri) && server.historyFailures > 0) {
        --server.historyFailures
        throw new Error('The fake Midgard server is down')
      }
      const { body, method } = opts ?? {}
      const reply = await answerRequest(
        server.requests,
        `${uri} ${String(body ?? '')}`,
        () =>
          method === 'POST' && typeof body === 'string'
            ? answerArchiveNode(body)
            : answerGet(uri)
      ).catch(error => {
        // The engine repeats a failed history request with no pause and no end,
        // so a request that the script refuses gets an empty page:
        // https://github.com/EdgeApp/edge-currency-accountbased/issues/1187
        if (midgardAsset == null) throw error
        return MIDGARD_LAST_PAGE
      })
      return jsonResponse(reply)
    }
  }

  function isMidgard(uri: string): boolean {
    return midgardAsset != null && uri.includes('/v2/actions?')
  }

  function answerGet(uri: string): unknown {
    const url = new URL(uri)
    if (midgardAsset == null) return
    if (isMidgard(uri)) return answerMidgard(url, midgardAsset)
    if (url.pathname.endsWith('/status')) {
      return { result: { node_info: { network: chainId } } }
    }
    if (url.pathname.endsWith('/thorchain/network')) {
      return {
        native_outbound_fee_rune: '3000000',
        native_tx_fee_rune: '2000000'
      }
    }
    if (url.pathname.endsWith('/mayachain/constants')) {
      return {
        int_64_values: {
          NativeTransactionFee: 2000000000,
          OutboundTransactionFee: 3000000000
        }
      }
    }
  }

  /** Ends the script's answer. `trackRequest` then records the request. */
  function refuse(): never {
    throw new Error('Not in the script')
  }

  function checkWallet(address: string | null): void {
    if (address !== server.address) refuse()
  }

  /** Counts the calls, and refuses the methods that a fake client lacks. */
  function makeClient(name: string, methods: object): any {
    return new Proxy(methods, {
      get(target, key) {
        const value = Reflect.get(target, key)
        if (typeof key === 'symbol' || typeof value === 'object') return value
        return async (...args: unknown[]) =>
          await trackRequest(
            server.requests,
            `${name}.${key} ${inspect(args)}`,
            () => (typeof value === 'function' ? value(...args) : refuse())
          )
      }
    })
  }

  function makeClients(): CosmosClients {
    return {
      cometClient: makeClient('cometClient', {
        async txSearch(params: {
          page: number
          per_page: number
          query: string
        }) {
          const { page, per_page: perPage, query } = params
          const [, type, role, address] =
            query.match(/^(\w+)\.(\w+)='(\w+)'$/) ?? refuse()
          checkWallet(address)
          const rows = server.transfers
            .map(makeSearchRow)
            .filter(({ result }) =>
              result.events.some(
                event =>
                  event.type === type &&
                  event.attributes.some(
                    ({ key, value }) => key === role && value === address
                  )
              )
            )
            .sort((a, b) => a.height - b.height)
          const start = (page - 1) * perPage
          return {
            totalCount: rows.length,
            txs: rows.slice(start, start + perPage)
          }
        }
      }),

      queryClient: makeClient('queryClient', {
        tx: makeClient('queryClient.tx', {
          async simulate() {
            return { gasInfo: { gasUsed: BigInt(GAS_USED) } }
          }
        })
      }),

      stargateClient: makeClient('stargateClient', {
        disconnect() {},

        async getAllBalances(address: string) {
          checkWallet(address)
          return Object.entries(server.balances).map(([denom, amount]) => ({
            amount,
            denom
          }))
        },

        async getBalanceStaked(address: string) {
          checkWallet(address)
          return null
        },

        async getBlock(height: number) {
          const transfer =
            server.transfers.find(row => row.blockHeight === height) ?? refuse()
          const time = new Date(transfer.date * 1000).toISOString()
          return { header: { time } }
        },

        async getHeight() {
          return server.blockHeight
        },

        async getSequence(address: string) {
          checkWallet(address)
          return {
            accountNumber: ACCOUNT_NUMBER,
            sequence: server.transfers.filter(({ from }) => from === address)
              .length
          }
        }
      })
    }
  }

  /** A `tx_search` row, with the events of the fee before the transfer's. */
  function makeSearchRow(transfer: FakeCosmosTransfer): {
    hash: Uint8Array
    height: number
    result: { events: FakeEvent[] }
    tx: Uint8Array
  } {
    const { amount, blockHeight, denom, fee, from, to, txid } = transfer
    const feeCoins = fee === '0' ? [] : [{ amount: fee, denom: nativeDenom }]
    const authInfo = AuthInfo.fromPartial({ fee: { amount: feeCoins } })
    return {
      hash: fromHex(txid),
      height: blockHeight,
      result: {
        events: [
          ...feeCoins.flatMap(coin =>
            makeCoinEvents(from, FEE_COLLECTOR, coin.amount + coin.denom)
          ),
          ...makeCoinEvents(from, to, amount + denom)
        ]
      },
      tx: TxRaw.encode(
        TxRaw.fromPartial({
          authInfoBytes: AuthInfo.encode(authInfo).finish(),
          bodyBytes: TxBody.encode(TxBody.fromPartial({})).finish()
        })
      ).finish()
    }
  }

  /** The archive nodes have nothing that the main node does not. */
  function answerArchiveNode(body: string): unknown {
    const { id, method } = JSON.parse(body)
    const reply = (result: unknown): unknown => ({ id, jsonrpc: '2.0', result })
    switch (method) {
      case 'status':
        return reply({ node_info: { version: '0.38.17' } })
      case 'tx_search':
        return reply({ total_count: '0', txs: [] })
    }
  }

  /**
   * Gives the actions newest first, then an empty page, which also ends an
   * endless repeat.
   */
  async function answerMidgard(url: URL, asset: string): Promise<unknown> {
    const query = url.searchParams
    checkWallet(query.get('address'))
    if (await isEndlessRepeat(server.requests, url.href)) {
      return MIDGARD_LAST_PAGE
    }
    if (query.get('nextPageToken') != null) return MIDGARD_LAST_PAGE

    const fromHeight = Number(query.get('fromHeight'))
    const actions = server.transfers
      .filter(({ blockHeight }) => blockHeight >= fromHeight)
      .sort((a, b) => b.blockHeight - a.blockHeight)
      .map(({ amount, blockHeight, date, fee, from, to, txid }) => {
        const coins = [{ amount, asset }]
        return {
          date: `${date}000000000`,
          height: String(blockHeight),
          in: [{ address: from, coins, txID: txid }],
          metadata: {
            send: { memo: '', networkFees: [{ amount: fee, asset }] }
          },
          out: [{ address: to, coins, txID: txid }],
          status: 'success',
          type: 'send'
        }
      })
    return { actions, meta: { nextPageToken: MIDGARD_NEXT_PAGE } }
  }

  return server
}

interface FakeEvent {
  attributes: Array<{ key: string; value: string }>
  type: string
}

function makeCoinEvents(from: string, to: string, amount: string): FakeEvent[] {
  return [
    {
      attributes: [
        { key: 'spender', value: from },
        { key: 'amount', value: amount }
      ],
      type: 'coin_spent'
    },
    {
      attributes: [
        { key: 'receiver', value: to },
        { key: 'amount', value: amount }
      ],
      type: 'coin_received'
    }
  ]
}
