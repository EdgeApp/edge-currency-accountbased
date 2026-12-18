import { fromHex } from '@cosmjs/encoding'
import { AuthInfo, TxBody, TxRaw } from 'cosmjs-types/cosmos/tx/v1beta1/tx'
import { EdgeFetchFunction } from 'edge-core-js/types'

import { CosmosClients } from '../../src/cosmos/cosmosTypes'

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
  midgardFailures: number
  /** The history requests that Midgard has received. */
  midgardRequests: number
  transfers: FakeCosmosTransfer[]
  /** Every request that the server has no answer for. */
  unexpectedRequests: string[]
}

export const ACCOUNT_NUMBER = 12

/** The module account that collects a chain's fees. */
const FEE_COLLECTOR = 'feeCollector'
const GAS_USED = 100000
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
    midgardFailures: 0,
    midgardRequests: 0,
    transfers: [],
    unexpectedRequests: [],

    async fetch(uri, opts) {
      if (opts?.method === 'POST' && typeof opts.body === 'string') {
        const { id, method } = JSON.parse(opts.body)
        const result = answerArchiveNode(method, `${uri} ${opts.body}`)
        return jsonResponse({ id, jsonrpc: '2.0', result })
      }
      const url = new URL(uri)
      if (midgardAsset != null) {
        if (url.pathname.endsWith('/v2/actions')) {
          return jsonResponse(answerMidgard(url, midgardAsset))
        }
        if (url.pathname.endsWith('/status')) {
          return jsonResponse({ result: { node_info: { network: chainId } } })
        }
        if (url.pathname.endsWith('/thorchain/network')) {
          return jsonResponse({
            native_outbound_fee_rune: '3000000',
            native_tx_fee_rune: '2000000'
          })
        }
        if (url.pathname.endsWith('/mayachain/constants')) {
          return jsonResponse({
            int_64_values: {
              NativeTransactionFee: 2000000000,
              OutboundTransactionFee: 3000000000
            }
          })
        }
      }
      return refuse(uri)
    }
  }

  function refuse(request: string): never {
    server.unexpectedRequests.push(request)
    throw new Error(`The fake Cosmos server has no answer for ${request}`)
  }

  function checkWallet(address: string, request: string): void {
    if (address !== server.address) refuse(`${request} ${address}`)
  }

  /** Refuses the methods that a fake client does not have. */
  function makeClient(name: string, methods: object): any {
    return new Proxy(methods, {
      get(target, key) {
        if (typeof key === 'symbol' || key in target) {
          return Reflect.get(target, key)
        }
        return () => refuse(`${name}.${key}`)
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
            query.match(/^(\w+)\.(\w+)='(\w+)'$/) ?? refuse(`txSearch ${query}`)
          checkWallet(address, 'txSearch')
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
          checkWallet(address, 'getAllBalances')
          return Object.entries(server.balances).map(([denom, amount]) => ({
            amount,
            denom
          }))
        },

        async getBalanceStaked(address: string) {
          checkWallet(address, 'getBalanceStaked')
          return null
        },

        async getBlock(height: number) {
          const transfer =
            server.transfers.find(row => row.blockHeight === height) ??
            refuse(`getBlock ${height}`)
          const time = new Date(transfer.date * 1000).toISOString()
          return { header: { time } }
        },

        async getHeight() {
          return server.blockHeight
        },

        async getSequence(address: string) {
          checkWallet(address, 'getSequence')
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
  function answerArchiveNode(method: string, request: string): unknown {
    switch (method) {
      case 'status':
        return { node_info: { version: '0.38.17' } }
      case 'tx_search':
        return { total_count: '0', txs: [] }
    }
    return refuse(request)
  }

  /**
   * Gives the actions newest first, then an empty page. The engine repeats a
   * request that throws at once and forever, so an unexpected one gets the
   * empty page too.
   */
  function answerMidgard(url: URL, asset: string): unknown {
    ++server.midgardRequests
    if (server.midgardFailures > 0) {
      --server.midgardFailures
      throw new Error('The fake Midgard server is down')
    }

    const query = url.searchParams
    const lastPage = { actions: [], meta: { nextPageToken: '' } }
    if (query.get('address') !== server.address) {
      server.unexpectedRequests.push(url.href)
      return lastPage
    }
    if (query.get('nextPageToken') != null) return lastPage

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

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body))
}
