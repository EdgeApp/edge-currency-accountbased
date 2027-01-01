import { Executable } from '@hashgraph/sdk'
import {
  Address,
  beginCell,
  Dictionary,
  loadMessage,
  Message,
  storeMessage,
  storeTransaction,
  Transaction as TonTransaction
} from '@ton/core'
import { add, div, sub } from 'biggystring'
import { EdgeCurrencyEngine, EdgeFetchFunction } from 'edge-core-js/types'
import { base16, base64 } from 'rfc4648'

import { FilecoinEngine } from '../../src/filecoin/FilecoinEngine'
import {
  ADDRESS_TRANSACTIONS_QUERY,
  BALANCES_QUERY,
  COINS_QUERY,
  REFERENCE_GAS_PRICE_QUERY,
  SIMULATE_QUERY
} from '../../src/sui/suiGraphql'
import { base58ToHexAddress } from '../../src/tron/tronUtils'
import {
  answerRequest,
  FakeRequests,
  isEndlessRepeat,
  jsonResponse,
  makeFakeRequests,
  trackRequest
} from '../fake/fakeRequests'
import { getFixtureAddress } from '../plugin/fixtures'

// Scripted servers for the chains whose engines sync through `io.fetch`, as do
// the spends that the tests make. Each server answers in the format of the real
// one, with only the fields that the plugin or its library reads.
//
// Filecoin's `makeSpend` and `broadcastTx`, and Hedera's `broadcastTx`, use
// clients of their own. `refuseClients` refuses all of their requests, and
// `answerFilecoinRpc` answers those of Filecoin's `makeSpend`. Its
// `getMaxSpendable` sends the same requests as `makeSpend`.

/** A transfer to or from the wallet, in the units of its asset. */
export interface FakeFetchTransfer {
  /** What the recipient got. */
  amount: string
  blockHeight: number
  /** In seconds. */
  date: number
  /** What the sender paid, in the chain's coin. */
  fee: string
  isSend: boolean
  /** True for a transfer of `SOLANA_TOKEN_ID`. Only Solana has these. */
  isToken?: boolean
  /** TON ignores it, since its ids are hashes of the transaction. */
  txid: string
  /** Hedera only: the nanoseconds of `date`. Zero if missing. */
  validStartNanos?: number
}

interface FakeFilecoinGas {
  feeCap: string
  limit: number
  premium: string
}

/** The state of a chain, as every server of one engine answers it. */
export interface FetchCaseServer {
  balance: string
  blockHeight: number
  /**
   * TON only: the state that the server always reports for the wallet's
   * contract. `active` if missing. It refuses every send while this is
   * `uninitialized`, and a send does not change it.
   */
  contractState?: 'active' | 'uninitialized'
  fetch: EdgeFetchFunction
  /**
   * Filecoin only: the gas values that `answerFilecoinRpc` gives for a message.
   * `limit` is for an empty one. `usualFilecoinGas` if missing.
   */
  filecoinGas?: FakeFilecoinGas
  /** The next history requests of Hedera or TON, this many, fail. */
  historyFailures: number
  /**
   * Hedera's engine asks once for the balance of an undefined account after a
   * resync. True if the server has to expect that.
   */
  isResyncing: boolean
  requests: FakeRequests
  /** TON only: every message that the engine sent, as base64. */
  sentMessages: string[]
  tokenBalance: string
  /** Oldest first. */
  transfers: FakeFetchTransfer[]
}

export type FetchCasePluginId = keyof typeof chains

interface FakeChain {
  /** Returns nothing for a request that it does not know. */
  answer: (server: FetchCaseServer, url: URL, body?: any) => unknown
  /**
   * The reply to a request that `answer` does not know, on a chain whose engine
   * repeats a failed history request with no pause and no end:
   * https://github.com/EdgeApp/edge-currency-accountbased/issues/1187
   */
  lastPage?: unknown
  /** Another wallet. */
  otherAddress: string
  /** The one wallet that the server knows. */
  walletAddress: string
}

// ---------------------------------------------------------------------
// Cardano
// ---------------------------------------------------------------------

const cardano: FakeChain = {
  walletAddress: getFixtureAddress('cardano'),
  otherAddress: 'addr1fakeOtherWallet',

  answer(server, url, body) {
    const { balance, blockHeight, transfers } = server
    const { walletAddress } = cardano

    switch (url.pathname) {
      case '/api/v1/tip':
        return [{ abs_slot: 140000000, block_no: blockHeight, epoch_no: 540 }]
      case '/api/v1/epoch_params':
        if (url.search !== '?_epoch_no=540') return
        return [
          {
            coins_per_utxo_size: '4310',
            epoch_no: 540,
            key_deposit: '2000000',
            max_tx_size: 16384,
            max_val_size: 5000,
            min_fee_a: 44,
            min_fee_b: 155381,
            pool_deposit: '500000000'
          }
        ]
      case '/api/v1/address_info': {
        if (body._addresses[0] !== walletAddress) return
        const { unspent } = replayCardano(transfers)
        return [{ balance, utxo_set: unspent }]
      }
      case '/api/v1/address_txs':
        if (body._addresses[0] !== walletAddress) return
        return transfers
          .filter(row => row.blockHeight >= body._after_block_height)
          .reverse()
          .map(row => ({ block_height: row.blockHeight, tx_hash: row.txid }))
      case '/api/v1/tx_info': {
        const { transactions } = replayCardano(transfers)
        return transactions.filter(row => body._tx_hashes.includes(row.tx_hash))
      }
    }
  }
}

interface CardanoUtxo {
  asset_list: unknown[]
  tx_hash: string
  tx_index: number
  value: string
}

/** Each send spends every earlier output, and gets the change. */
function replayCardano(transfers: FakeFetchTransfer[]): {
  transactions: Array<{ [key: string]: unknown; tx_hash: string }>
  unspent: CardanoUtxo[]
} {
  const { otherAddress, walletAddress } = cardano
  const makeRow = (bech32: string, value: string): unknown => ({
    payment_addr: { bech32 },
    value
  })

  let unspent: CardanoUtxo[] = []
  const transactions = transfers.map(transfer => {
    const { amount, blockHeight, date, fee, isSend, txid } = transfer
    const inputs = isSend
      ? unspent.map(({ value }) => makeRow(walletAddress, value))
      : [makeRow(otherAddress, add(amount, fee))]
    const outputs = [makeRow(isSend ? otherAddress : walletAddress, amount)]

    let value = amount
    if (isSend) {
      const spent = unspent.reduce((sum, row) => add(sum, row.value), '0')
      value = sub(sub(spent, amount), fee)
      outputs.push(makeRow(walletAddress, value))
      unspent = []
    }
    unspent.push({
      asset_list: [],
      tx_hash: txid,
      tx_index: outputs.length - 1,
      value
    })

    return {
      block_height: blockHeight,
      fee,
      inputs,
      outputs,
      tx_hash: txid,
      tx_timestamp: date
    }
  })
  return { transactions, unspent }
}

// ---------------------------------------------------------------------
// Filecoin
// ---------------------------------------------------------------------

const filecoin: FakeChain = {
  walletAddress: getFixtureAddress('filecoin'),
  // The address of 20 bytes of 7, made for these tests:
  otherAddress: 'f1a4dqobyha4dqobyha4dqobyha4dqobyhl65pnyi',

  answer(server, url, body) {
    const { balance, blockHeight, transfers } = server
    const { otherAddress, walletAddress } = filecoin

    if (body?.method === 'Filecoin.ChainHead') {
      return { id: body.id, jsonrpc: '2.0', result: { Height: blockHeight } }
    }

    const rows = transfers.map(transfer => ({
      ...transfer,
      from: transfer.isSend ? walletAddress : otherAddress,
      to: transfer.isSend ? otherAddress : walletAddress
    }))
    switch (url.pathname) {
      case `/api/v1/address/${walletAddress}`:
        return { address: walletAddress, balance }
      case `/api/v1/address/${walletAddress}/transfers`: {
        const page = Number(url.searchParams.get('page'))
        const pageSize = Number(url.searchParams.get('pageSize'))
        return {
          totalCount: rows.length,
          transfers: rows
            .reverse()
            .slice(page * pageSize, (page + 1) * pageSize)
            .map(({ amount, blockHeight, date, from, to, txid }) => ({
              from,
              height: blockHeight,
              message: txid,
              timestamp: date,
              to,
              type: 'send',
              value: amount
            }))
        }
      }
    }

    const row = rows.find(({ txid }) =>
      url.pathname.endsWith(`/message/${txid}`)
    )
    if (row == null) return
    const { amount, date, fee, from, to, txid } = row
    const makeTransfer = (to: string, type: string, value: string): unknown => {
      return { from, fromId: 'f01', to, toId: 'f02', type, value }
    }
    return {
      baseFee: '100',
      cid: txid,
      ethTransactionHash: '',
      fee: {
        baseFeeBurn: '4000',
        minerPenalty: '0',
        minerTip: sub(fee, '4000'),
        overEstimationBurn: '0',
        refund: '0'
      },
      from,
      gasFeeCap: '100',
      gasLimit: 100,
      gasPremium: '100',
      height: row.blockHeight,
      receipt: { exitCode: 0, gasUsed: 100, return: '' },
      timestamp: date,
      to,
      transfers: [
        makeTransfer('f0miner', 'miner-fee', sub(fee, '4000')),
        makeTransfer('f099', 'burner-fee', '4000'),
        makeTransfer(to, 'transfer', amount)
      ],
      value: amount
    }
  }
}

// ---------------------------------------------------------------------
// Hedera
// ---------------------------------------------------------------------

/** The wallet's key, in the DER format that the plugin asks with. */
export const HEDERA_PUBLIC_KEY =
  '302a300506032b65700321000d0fd2a29e48b145f4a3dbfd78e37b0dfa353045858f69bbb67e786c1422e72f'

const hedera: FakeChain = {
  walletAddress: '0.0.1234',
  otherAddress: '0.0.5678',

  answer(server, url) {
    const { balance, transfers } = server
    const { otherAddress, walletAddress } = hedera
    const query = url.searchParams

    switch (url.pathname) {
      case '/api/v1/accounts': {
        if (query.get('account.publickey') !== HEDERA_PUBLIC_KEY) return
        // The mirror node gives the key without its DER prefix:
        const key = HEDERA_PUBLIC_KEY.slice(-64)
        return { accounts: [{ account: walletAddress, key: { key } }] }
      }
      case '/api/v1/balances':
        // After a resync, the engine asks once before it knows its account:
        if (server.isResyncing && query.get('account.id') === 'undefined') {
          server.isResyncing = false
          return { balances: [] }
        }
        if (query.get('account.id') !== walletAddress) return
        return {
          balances: [{ account: walletAddress, balance: Number(balance) }]
        }
      case '/api/v1/transactions': {
        if (query.get('account.id') !== walletAddress) return
        const failure = failHistory(server)
        if (failure != null) return failure

        const [after, until] = query
          .getAll('timestamp')
          .map(text => Number(text.replace(/^(gt|lte):/, '')))
        const rows = transfers.filter(
          ({ date }) => date > after && date <= until
        )
        return {
          transactions: rows.map(row => {
            const { amount, date, fee, isSend, txid, validStartNanos = 0 } = row
            const nanos = String(validStartNanos).padStart(9, '0')
            const sender = isSend ? walletAddress : otherAddress
            return {
              charged_tx_fee: Number(fee),
              consensus_timestamp: `${date}.999999999`,
              memo_base64: '',
              name: 'CRYPTOTRANSFER',
              result: 'SUCCESS',
              transaction_hash: base64.stringify(base16.parse(txid)),
              transaction_id: `${sender}-${date}-${nanos}`,
              transfers: [
                { account: sender, amount: -Number(add(amount, fee)) },
                {
                  account: isSend ? otherAddress : walletAddress,
                  amount: Number(amount)
                },
                { account: '0.0.98', amount: Number(fee) }
              ],
              valid_start_timestamp: `${date}.${nanos}`
            }
          })
        }
      }
    }
  }
}

// ---------------------------------------------------------------------
// Solana
// ---------------------------------------------------------------------

/** USDC. */
export const SOLANA_TOKEN_ID = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'

const SOLANA_SYSTEM_PROGRAM = '11111111111111111111111111111111'
const SOLANA_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
const SOLANA_TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
/** The accounts that hold the two wallets' tokens. */
const SOLANA_TOKEN_ACCOUNT = 'HJzd6Be9xMnhTarHogcDAMjHXEUs1CdLPhd2vMGbc8FL'
const SOLANA_OTHER_TOKEN_ACCOUNT =
  'CWE8jPTUYhdCTZYWPTe1o5DFqfdjzWKc9WKz6rSjQUdG'

/** What an account has before a transfer. Only the difference is read. */
const SOLANA_OLD_BALANCE = 50000000000

const solana: FakeChain = {
  walletAddress: getFixtureAddress('solana'),
  otherAddress: 'kshrEkxuc7zPAvLxvabxoERKxK6BfariPcjBoiHvM7B',

  answer(server, url, body) {
    if (!Array.isArray(body)) return answerSolana(server, body)
    const replies = body.map(call => answerSolana(server, call))
    return replies.includes(undefined) ? undefined : replies
  }
}

function answerSolana(
  server: FetchCaseServer,
  call: { id: unknown; method: string; params: any[] }
): unknown {
  const { balance, blockHeight, tokenBalance, transfers } = server
  const { id, method, params } = call
  const reply = (result: unknown): unknown => ({ id, jsonrpc: '2.0', result })
  const context = { slot: blockHeight }

  switch (method) {
    case 'getBalance':
      if (params[0] !== solana.walletAddress) return
      return reply({ context, value: Number(balance) })

    case 'getSignaturesForAddress': {
      const [address, { until }] = params
      const rows = transfers
        .filter(row => makeSolanaTransaction(row).accountKeys.includes(address))
        .reverse()
      const end = rows.findIndex(({ txid }) => txid === until)
      return reply(
        rows
          .slice(0, end === -1 ? undefined : end)
          .map(({ blockHeight, date, txid }) => ({
            blockTime: date,
            err: null,
            memo: null,
            signature: txid,
            slot: blockHeight
          }))
      )
    }

    case 'getTokenAccountsByOwner': {
      const [owner, { programId }] = params
      if (owner !== solana.walletAddress) return
      if (programId === SOLANA_TOKEN_2022_PROGRAM) {
        return reply({ context, value: [] })
      }
      if (programId !== SOLANA_TOKEN_PROGRAM) return
      const info = {
        mint: SOLANA_TOKEN_ID,
        tokenAmount: { amount: tokenBalance }
      }
      return reply({
        context,
        value: [{ account: { data: { parsed: { info } } } }]
      })
    }

    case 'getTransaction': {
      const transfer = transfers.find(({ txid }) => txid === params[0])
      if (transfer == null) return
      const { accountKeys, meta } = makeSolanaTransaction(transfer)
      return reply({
        blockTime: transfer.date,
        meta,
        slot: transfer.blockHeight,
        transaction: {
          message: {
            accountKeys,
            header: {
              numReadonlySignedAccounts: 0,
              numReadonlyUnsignedAccounts: 1,
              numRequiredSignatures: 1
            },
            instructions: [],
            recentBlockhash: SOLANA_SYSTEM_PROGRAM
          },
          signatures: [transfer.txid]
        },
        version: 'legacy'
      })
    }
  }
}

/** The first account signs, and pays the fee. The last one is the program. */
function makeSolanaTransaction(transfer: FakeFetchTransfer): {
  accountKeys: string[]
  meta: unknown
} {
  const { amount, isSend, isToken = false } = transfer
  const { otherAddress, walletAddress } = solana
  const wallets = [walletAddress, otherAddress]
  const tokenAccounts = [SOLANA_TOKEN_ACCOUNT, SOLANA_OTHER_TOKEN_ACCOUNT]
  if (!isSend) {
    wallets.reverse()
    tokenAccounts.reverse()
  }
  const fee = Number(transfer.fee)
  const old = SOLANA_OLD_BALANCE
  const makeMeta = (
    postBalances: number[],
    preTokenBalances: unknown[],
    postTokenBalances: unknown[]
  ): unknown => ({
    err: null,
    fee,
    postBalances,
    postTokenBalances,
    preBalances: postBalances.map(() => old),
    preTokenBalances
  })

  if (!isToken) {
    const value = Number(amount)
    return {
      accountKeys: [...wallets, SOLANA_SYSTEM_PROGRAM],
      meta: makeMeta([old - value - fee, old + value, old], [], [])
    }
  }

  const makeTokenBalance = (index: number, amount: string): unknown => ({
    accountIndex: index + 1,
    mint: SOLANA_TOKEN_ID,
    owner: wallets[index],
    uiTokenAmount: { amount, decimals: 6, uiAmount: null }
  })
  const oldTokens = old.toString()
  return {
    accountKeys: [wallets[0], ...tokenAccounts, SOLANA_TOKEN_PROGRAM],
    meta: makeMeta(
      [old - fee, old, old, old],
      [makeTokenBalance(0, oldTokens), makeTokenBalance(1, oldTokens)],
      [
        makeTokenBalance(0, sub(oldTokens, amount)),
        makeTokenBalance(1, add(oldTokens, amount))
      ]
    )
  }
}

// ---------------------------------------------------------------------
// Stellar
// ---------------------------------------------------------------------

const stellar: FakeChain = {
  walletAddress: getFixtureAddress('stellar'),
  otherAddress: 'GAJZR5RMNUNEK7CRXJVEWXZ5XUXWT7FJGILCDDOITF7EC26RPWJ4UVOE',

  answer(server, url) {
    const { balance, blockHeight, transfers } = server
    const { otherAddress, walletAddress } = stellar
    const query = url.searchParams

    switch (url.pathname) {
      case '/fee_stats':
        return { last_ledger_base_fee: '100', ledger_capacity_usage: '0.5' }
      case '/ledgers':
        if (query.get('order') !== 'desc') return
        return { _embedded: { records: [{ sequence: blockHeight }] } }
      case `/accounts/${walletAddress}`:
        return {
          account_id: walletAddress,
          balances: [{ asset_type: 'native', balance: toLumens(balance) }],
          sequence: '280502140848308224'
        }
      case `/accounts/${walletAddress}/payments`: {
        const cursor = Number(query.get('cursor'))
        const rows = transfers.filter(row => row.blockHeight > cursor)
        const nextUrl = new URL(url)
        if (rows.length > 0) {
          const { blockHeight } = rows[rows.length - 1]
          nextUrl.searchParams.set('cursor', blockHeight.toString())
        }
        return {
          _embedded: {
            records: rows.map(row => ({
              _links: { transaction: { href: `/transactions/${row.txid}` } },
              amount: toLumens(row.amount),
              asset_type: 'native',
              created_at: new Date(row.date * 1000).toISOString(),
              from: row.isSend ? walletAddress : otherAddress,
              paging_token: row.blockHeight.toString(),
              to: row.isSend ? otherAddress : walletAddress,
              transaction: {
                _links: { ledger: { href: `/ledgers/${row.blockHeight}` } },
                fee_charged: row.fee,
                ledger: row.blockHeight,
                memo_type: 'none'
              },
              transaction_hash: row.txid,
              type: 'payment'
            }))
          },
          _links: { next: { href: nextUrl.href } }
        }
      }
    }
  }
}

function toLumens(stroops: string): string {
  return div(stroops, '10000000', 7)
}

// ---------------------------------------------------------------------
// Sui
// ---------------------------------------------------------------------

const SUI_COIN_TYPE =
  '0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI'

/** The one coin of the wallet, which pays for its sends. */
export const SUI_COIN = {
  digest: '2WbsXjQJuKV2xc3du8GXwhCzch9gppCe89rb65c3nqZm',
  objectId:
    '0x1111111111111111111111111111111111111111111111111111111111111111',
  version: '12'
}

const sui: FakeChain = {
  walletAddress: getFixtureAddress('sui'),
  otherAddress:
    '0x7ba661f0e68dcfa31c8c20f21d42bc0b973920ee79904bd5683c9259a9925fdf',

  answer(server, url, body) {
    const { balance, transfers } = server
    const { otherAddress, walletAddress } = sui
    const { query, variables } = body
    if (variables.owner != null && variables.owner !== walletAddress) return
    const lastPage = { endCursor: null, hasNextPage: false }

    switch (query) {
      case ADDRESS_TRANSACTIONS_QUERY: {
        const start = Number(variables.after ?? 0)
        const rows = transfers.slice(start)
        return {
          data: {
            transactions: {
              nodes: rows.map(row => {
                const { amount, blockHeight, date, fee, isSend, txid } = row
                const makeChange = (
                  address: string,
                  amount: string
                ): unknown => ({
                  amount,
                  coinType: { repr: SUI_COIN_TYPE },
                  owner: { address }
                })
                const sender = isSend ? walletAddress : otherAddress
                const recipient = isSend ? otherAddress : walletAddress
                return {
                  digest: txid,
                  effects: {
                    balanceChanges: {
                      nodes: [
                        makeChange(sender, `-${add(amount, fee)}`),
                        makeChange(recipient, amount)
                      ],
                      pageInfo: lastPage
                    },
                    checkpoint: { sequenceNumber: blockHeight },
                    gasEffects: {
                      gasSummary: {
                        computationCost: fee,
                        nonRefundableStorageFee: '5',
                        storageCost: '2000',
                        storageRebate: '2000'
                      }
                    },
                    timestamp: new Date(date * 1000).toISOString()
                  },
                  sender: { address: sender },
                  signatures: [{ signatureBytes: 'AA==' }],
                  transactionBcs: 'AAAA'
                }
              }),
              pageInfo: {
                endCursor: rows.length > 0 ? String(transfers.length) : null,
                hasNextPage: false
              }
            }
          }
        }
      }

      case BALANCES_QUERY: {
        const nodes = [
          { coinType: { repr: SUI_COIN_TYPE }, totalBalance: balance }
        ]
        return {
          data: { address: { balances: { nodes, pageInfo: lastPage } } }
        }
      }

      case COINS_QUERY: {
        const { digest, objectId: address, version } = SUI_COIN
        const contents = { json: { balance } }
        const nodes = [{ address, contents, digest, version }]
        return { data: { address: { objects: { nodes, pageInfo: lastPage } } } }
      }

      case REFERENCE_GAS_PRICE_QUERY:
        return { data: { epoch: { referenceGasPrice: '750' } } }

      case SIMULATE_QUERY: {
        const gasSummary = {
          computationCost: 750000,
          nonRefundableStorageFee: 9880,
          storageCost: 1976000,
          storageRebate: 978120
        }
        const effects = {
          executionError: null,
          gasEffects: { gasSummary },
          status: 'SUCCESS'
        }
        return { data: { simulateTransaction: { effects } } }
      }
    }
  }
}

// ---------------------------------------------------------------------
// Tezos
// ---------------------------------------------------------------------

/** The block that a new operation names as its branch. */
export const TEZOS_BLOCK_HASH =
  'BLockGenesisGenesisGenesisGenesisGenesisf79b5d1CoW2'
export const TEZOS_PUBLIC_KEY =
  'edpktvPJxMQ8YKhF73cQrDb937z5CczANdkUsyqeghG7yqgdGwXosE'

const TEZOS_PROTOCOL = 'PsQuebecnLByd3JwTiGadoG4nGWi3HYiLXUjkibeFV8dCFeVMUg'

const tezos: FakeChain = {
  walletAddress: getFixtureAddress('tezos'),
  otherAddress: 'tz1TC6ETpRC1awG3Sq226TgMx4wHbJRTzod6',

  answer(server, url) {
    const { balance, blockHeight, transfers } = server
    const { otherAddress, walletAddress } = tezos

    switch (url.pathname) {
      case `/v1/accounts/${walletAddress}`:
        return { numTransactions: transfers.length }
      case `/v1/accounts/${walletAddress}/operations`:
        if (url.search !== '?type=transaction') return
        return [...transfers].reverse().map(row => ({
          allocationFee: 0,
          amount: Number(row.amount),
          bakerFee: Number(row.fee),
          hash: row.txid,
          level: row.blockHeight,
          sender: { address: row.isSend ? walletAddress : otherAddress },
          status: 'applied',
          target: { address: row.isSend ? otherAddress : walletAddress },
          timestamp: new Date(row.date * 1000).toISOString()
        }))
    }

    // The RPC nodes have different path prefixes:
    const [, rpcPath] = url.pathname.match(/\/chains\/main\/(.*)$/) ?? []
    const contract = `blocks/head/context/contracts/${walletAddress}`
    switch (rpcPath) {
      case 'blocks/head/context/constants':
        return {
          cost_per_byte: '250',
          hard_gas_limit_per_block: '1733333',
          hard_gas_limit_per_operation: '1040000',
          hard_storage_limit_per_operation: '60000'
        }
      case `${contract}/balance`:
        return balance
      case `${contract}/manager_key`:
        return TEZOS_PUBLIC_KEY
      case contract:
        return { balance, counter: '7' }
      case 'blocks/head/header':
      case 'blocks/head~2/header':
        return {
          chain_id: 'NetXdQprcVkpaWU',
          hash: TEZOS_BLOCK_HASH,
          level: blockHeight,
          protocol: TEZOS_PROTOCOL
        }
      case 'blocks/head/protocols':
        return { next_protocol: TEZOS_PROTOCOL, protocol: TEZOS_PROTOCOL }
    }
  }
}

// ---------------------------------------------------------------------
// TON
// ---------------------------------------------------------------------

const ton: FakeChain = {
  walletAddress: getFixtureAddress('ton'),
  otherAddress: 'EQCD39VS5jcptHL8vMjEXrzGaRcCVYto7HUn4bpAOg8xqB2N',
  lastPage: { ok: true, result: [] },

  async answer(server, url, body) {
    const { balance, contractState = 'active', transfers } = server
    const wallet = Address.parse(ton.walletAddress)

    switch (url.pathname) {
      case '/api/v2/estimateFee':
        if (body.address !== wallet.toRawString()) return
        return {
          ok: true,
          result: {
            source_fees: {
              fwd_fee: 400000,
              gas_fee: 3000000,
              in_fwd_fee: 1000000,
              storage_fee: 200
            }
          }
        }
      case '/api/v2/getAddressInformation':
        if (url.searchParams.get('address') !== wallet.toRawString()) return
        return { ok: true, result: { balance, state: contractState } }
      case '/api/v2/runGetMethod': {
        if (body.address !== wallet.toRawString()) return
        if (body.method !== 'seqno') return
        if (contractState === 'uninitialized') {
          return { ok: true, result: { exit_code: -13, stack: [] } }
        }
        const seqno = transfers.filter(({ isSend }) => isSend).length
        const stack = [['num', `0x${seqno.toString(16)}`]]
        return { ok: true, result: { exit_code: 0, stack } }
      }
      case '/api/v2/sendBoc':
        server.sentMessages.push(body.boc)
        // After a first send, the engine would wait for the new contract:
        return contractState === 'uninitialized'
          ? { ok: false, error: 'Refused by the test' }
          : { ok: true, result: { '@type': 'ok' } }
      case '/api/v2/jsonRPC': {
        if (body.method !== 'getTransactions') return
        const { address, lt } = body.params
        if (address !== wallet.toString()) return
        const failure = failHistory(server)
        if (failure != null) return failure
        const request = `${url.href} ${JSON.stringify(body)}`
        if (await isEndlessRepeat(server.requests, request)) return ton.lastPage

        const rows = transfers
          .map(makeTonTransaction)
          .filter(row => lt == null || row.lt <= BigInt(lt))
          .reverse()
        return {
          ok: true,
          result: rows.map(row => {
            const cell = beginCell().store(storeTransaction(row)).endCell()
            return {
              data: base64.stringify(cell.toBoc()),
              fee: '0',
              other_fee: '0',
              out_msgs: [],
              storage_fee: '0',
              transaction_id: {
                hash: base64.stringify(cell.hash()),
                lt: row.lt.toString()
              },
              utime: row.now
            }
          })
        }
      }
    }
  }
}

/** The wallet contract's transaction, which starts with an incoming message. */
function makeTonTransaction(transfer: FakeFetchTransfer): TonTransaction {
  const { amount, blockHeight, date, fee, isSend } = transfer
  const other = Address.parse(ton.otherAddress)
  const wallet = Address.parse(ton.walletAddress)
  const lt = BigInt(blockHeight) * BigInt(1000000)
  const zero = BigInt(0)

  const transferMessage: Message = {
    body: beginCell().endCell(),
    info: {
      bounce: false,
      bounced: false,
      createdAt: date,
      createdLt: lt,
      dest: isSend ? other : wallet,
      forwardFee: zero,
      ihrDisabled: true,
      ihrFee: zero,
      src: isSend ? wallet : other,
      type: 'internal',
      value: { coins: BigInt(amount) }
    }
  }
  const outMessages: TonTransaction['outMessages'] = Dictionary.empty(
    Dictionary.Keys.Uint(15),
    {
      parse: slice => loadMessage(slice.loadRef().beginParse()),
      serialize: (message, builder) =>
        builder.storeRef(beginCell().store(storeMessage(message)))
    }
  )
  if (isSend) outMessages.set(0, transferMessage)

  const raw = beginCell().endCell()
  return {
    address: BigInt(`0x${base16.stringify(wallet.hash)}`),
    description: {
      aborted: false,
      computePhase: { reason: 'no-gas', type: 'skipped' },
      creditFirst: false,
      destroyed: false,
      type: 'generic'
    },
    endStatus: 'active',
    hash: () => raw.hash(),
    inMessage: isSend
      ? {
          body: beginCell().storeUint(blockHeight, 32).endCell(),
          info: { dest: wallet, importFee: zero, type: 'external-in' }
        }
      : transferMessage,
    lt,
    now: date,
    oldStatus: 'active',
    outMessages,
    outMessagesCount: outMessages.size,
    prevTransactionHash: zero,
    prevTransactionLt: zero,
    raw,
    stateUpdate: { newHash: Buffer.alloc(32), oldHash: Buffer.alloc(32) },
    totalFees: { coins: BigInt(fee) }
  }
}

// ---------------------------------------------------------------------
// Tron
// ---------------------------------------------------------------------

const tron: FakeChain = {
  walletAddress: getFixtureAddress('tron'),
  otherAddress: 'TN8RtFXeQZyFHGmH1iiSRm5r4CRz1yWkCf',

  answer(server, url, body) {
    const { balance, blockHeight, transfers } = server
    const walletHex = base58ToHexAddress(tron.walletAddress)
    const otherHex = base58ToHexAddress(tron.otherAddress)

    const account = `/v1/accounts/${tron.walletAddress}`
    const minTimestamp = Number(url.searchParams.get('min_timestamp'))
    switch (url.pathname) {
      case `${account}/transactions/`:
        return {
          data: transfers
            .filter(({ date }) => date * 1000 >= minTimestamp)
            .map(row => ({
              block_timestamp: row.date * 1000,
              blockNumber: row.blockHeight,
              raw_data: {
                contract: [
                  {
                    parameter: {
                      value: {
                        amount: Number(row.amount),
                        owner_address: row.isSend ? walletHex : otherHex,
                        to_address: row.isSend ? otherHex : walletHex
                      }
                    },
                    type: 'TransferContract'
                  }
                ]
              },
              ret: [{ contractRet: 'SUCCESS', fee: Number(row.fee) }],
              txID: row.txid
            })),
          meta: { page_size: 200 },
          success: true
        }
      case `${account}/transactions/trc20`:
        return { data: [], meta: { page_size: 0 }, success: true }
    }

    // The nodes have different path prefixes:
    const [, method] = url.pathname.match(/\/wallet\/(\w+)$/) ?? []
    switch (method) {
      case 'getaccount':
        if (body.address !== walletHex) return
        return {
          account_resource: {},
          balance: Number(balance),
          frozenV2: [{}, { type: 'ENERGY' }, { type: 'TRON_POWER' }]
        }
      case 'getaccountresource':
        if (body.address !== walletHex) return
        return { freeNetLimit: 600 }
      case 'getchainparameters':
        return { chainParameter: [] }
      case 'getnowblock':
        return {
          block_header: {
            raw_data: { number: blockHeight, timestamp: 1720000000000 }
          },
          blockID: blockHeight.toString(16).padStart(64, '0')
        }
      case 'triggerconstantcontract': {
        // Every token's balance is zero. The request and the reply are ABI
        // words: the second list in the request holds the tokens.
        if (body.owner_address !== walletHex) return
        if (body.function_selector !== 'balances(address[],address[])') return
        const words: string[] = body.parameter.match(/.{64}/g)
        const listStart = parseInt(words[1], 16) / 32
        const count = words[listStart]
        const offset = '20'.padStart(64, '0')
        const zeros = '0'.repeat(64 * parseInt(count, 16))
        return { constant_result: [offset + count + zeros] }
      }
    }
  }
}

// ---------------------------------------------------------------------
// All chains
// ---------------------------------------------------------------------

const chains = {
  cardano,
  filecoin,
  hedera,
  solana,
  stellar,
  sui,
  tezos,
  ton,
  tron
}

export function getFetchCaseAddresses(
  pluginId: FetchCasePluginId
): Pick<FakeChain, 'otherAddress' | 'walletAddress'> {
  return chains[pluginId]
}

/** Answers every request that one engine makes through `io.fetch`. */
export function makeFetchCaseServer(
  pluginId: FetchCasePluginId,
  state: Pick<
    FetchCaseServer,
    'balance' | 'blockHeight' | 'contractState' | 'tokenBalance' | 'transfers'
  >
): FetchCaseServer {
  const { answer, lastPage } = chains[pluginId]
  const server: FetchCaseServer = {
    ...state,
    historyFailures: 0,
    isResyncing: false,
    requests: makeFakeRequests(),
    sentMessages: [],

    async fetch(uri, opts) {
      const bodyText = readBody(opts?.body)
      const reply = await answerRequest(
        server.requests,
        `${uri} ${bodyText}`,
        () => {
          const body = bodyText === '' ? undefined : JSON.parse(bodyText)
          return answer(server, new URL(uri), body)
        }
      ).catch(error => {
        if (lastPage == null) throw error
        return lastPage
      })
      return reply instanceof Response ? reply : jsonResponse(reply)
    }
  }
  return server
}

/**
 * Records and refuses each request of the clients that bypass `io`. Returns the
 * function that undoes it.
 */
export function refuseClients(
  engine: EdgeCurrencyEngine,
  requests: FakeRequests
): () => void {
  async function refuse(request: string): Promise<never> {
    return await trackRequest(requests, request, () => {
      throw new Error('Not in the script')
    })
  }

  if (engine instanceof FilecoinEngine) {
    setFilecoinAdapter(
      engine,
      async ({ data }) => await refuse(`filRpc ${data}`)
    )
  }

  // Every request of Hedera's SDK is an `Executable`:
  const { execute } = Executable.prototype
  Executable.prototype.execute = async function () {
    return await refuse(`Hedera ${this.constructor.name}`)
  }
  return () => {
    Executable.prototype.execute = execute
  }
}

const usualFilecoinGas: FakeFilecoinGas = {
  feeCap: '200000',
  limit: 1000000,
  premium: '100000'
}

/**
 * Answers what Filecoin's `makeSpend` and `getMaxSpendable` ask the engine's own
 * client for: the wallet's nonce and the gas of a message. Any other request is
 * refused.
 */
export function answerFilecoinRpc(
  engine: FilecoinEngine,
  server: FetchCaseServer
): void {
  const { walletAddress } = filecoin

  function answer(method: string, params: any[]): unknown {
    switch (method) {
      case 'Filecoin.MpoolGetNonce':
        return params[0] === walletAddress ? 7 : undefined
      case 'Filecoin.GasEstimateMessageGas': {
        const [message] = params
        const { From, To, Value }: { [field: string]: string } = message
        if (From !== walletAddress) return
        // A longer message takes more gas, as on the network:
        const length = To.length + Value.length
        const { feeCap, limit, premium } =
          server.filecoinGas ?? usualFilecoinGas
        return {
          ...message,
          GasFeeCap: feeCap,
          GasLimit: limit + 1000 * length,
          GasPremium: premium
        }
      }
    }
  }

  setFilecoinAdapter(engine, async config => {
    const result = await answerRequest(
      server.requests,
      `filRpc ${config.data}`,
      () => {
        const { method, params } = JSON.parse(config.data)
        return answer(method, params)
      }
    )
    return {
      config,
      data: { id: 1, jsonrpc: '2.0', result },
      headers: {},
      status: 200,
      statusText: 'OK'
    }
  })
}

/** Replaces what sends the requests of the engine's own Filecoin client. */
function setFilecoinAdapter(
  engine: FilecoinEngine,
  adapter: (config: { data: string }) => Promise<unknown>
): void {
  // Every method of the client sends with this `axios` instance:
  const { defaults } = Reflect.get(engine.filRpc, 'fetcher')
  defaults.adapter = adapter
}

function readBody(body: unknown): string {
  if (body == null) return ''
  // TON's client sends its JSON as bytes:
  if (body instanceof ArrayBuffer) return new TextDecoder().decode(body)
  return String(body)
}

/** Fails a history request if the test asks for that. */
function failHistory(server: FetchCaseServer): Response | undefined {
  if (server.historyFailures === 0) return
  --server.historyFailures
  return new Response('Too many requests', { status: 429 })
}
