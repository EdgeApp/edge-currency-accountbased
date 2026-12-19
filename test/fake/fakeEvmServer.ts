import { Address, NetworkPrefix } from '@zondax/izari-filecoin'
import { EdgeFetchFunction } from 'edge-core-js/types'
import { ethers } from 'ethers'

import ETH_BAL_CHECKER_ABI from '../../src/ethereum/abi/ETH_BAL_CHECKER_ABI.json'
import NODE_INTERFACE_ABI from '../../src/ethereum/abi/NODE_INTERFACE_ABI.json'
import {
  answerRequest,
  FakeRequests,
  jsonResponse,
  makeFakeRequests
} from './fakeRequests'

/** A coin or token transfer, in the units of its asset. */
export interface FakeEvmTransfer {
  blockNumber: number
  from: string
  hash: string
  timeStamp: number
  to: string
  /** The token's contract, for a token transfer. */
  contractAddress?: string
  value: string
}

/** The state of a chain, as every server of one engine answers it. */
export interface FakeEvmServer {
  /** The one wallet that the server knows. */
  address: string
  /** By lowercase contract address, or `ZERO_ADDRESS` for the chain's coin. */
  balances: { [contractAddress: string]: string }
  blockHeight: number
  fetch: EdgeFetchFunction
  requests: FakeRequests
  transfers: FakeEvmTransfer[]

  /**
   * Sends the requests of every `ethers` provider here, since they bypass
   * `io`. Returns the function that undoes it.
   */
  interceptEthers: () => () => void
}

export const ZERO_ADDRESS = ethers.constants.AddressZero

/** Both the gas price and the base fee are 1 gwei. */
const ONE_GWEI = '0x3b9aca00'
const GAS_PRICE = '1000000000'
const GAS_USED = '21000'

/** The parts of an OP-stack chain's L1 fee, by the oracle's method. */
const OPTIMISM_FEE_ORACLE: { [selector: string]: number } = {
  '0x519b4bd3': 1000000000, // l1BaseFee
  '0xf8206140': 1, // blobBaseFee
  '0xc5985918': 5000, // baseFeeScalar
  '0x68d5dca6': 800000 // blobBaseFeeScalar
}
/** The L1 fee that an OP-stack chain charged for each transaction. */
const OPTIMISM_L1_FEE = 100

/** The gas that Arbitrum adds to a transaction for its L1 data. */
const ARBITRUM_L1_GAS = 700

const ETHERSCAN_PAGE_LIMIT = 50

const balanceChecker = new ethers.utils.Interface(ETH_BAL_CHECKER_ABI)
const nodeInterface = new ethers.utils.Interface(NODE_INTERFACE_ABI)

/**
 * Answers the requests of one EVM engine: JSON-RPC, the Etherscan-style scan
 * API and Filfox. The fee services other than JSON-RPC answer 404, so fees
 * come from the 1 gwei above. A chain that has EIP-1559 but no
 * `baseFeeMultiplier`, such as Polygon, keeps the default price of its info
 * file instead.
 */
export function makeFakeEvmServer(chainId: number): FakeEvmServer {
  const server: FakeEvmServer = {
    address: '',
    balances: {},
    blockHeight: 0,
    requests: makeFakeRequests(),
    transfers: [],

    async fetch(uri, opts) {
      const { body, method } = opts ?? {}
      const request = `${uri} ${String(body ?? '')}`
      return await answerRequest(server.requests, request, () =>
        method === 'POST' && typeof body === 'string'
          ? answerPost(body)
          : answerGet(new URL(uri))
      )
    },

    interceptEthers() {
      const { prototype } = ethers.providers.JsonRpcProvider
      const originalSend = prototype.send
      prototype.send = async (method, params) =>
        await answerRequest(
          server.requests,
          `${method} ${JSON.stringify(params)}`,
          () => answerRpc(method, params)
        )
      return () => {
        prototype.send = originalSend
      }
    }
  }

  function answerPost(body: string): Response {
    const { id, method, params } = JSON.parse(body)
    const result = answerRpc(method, params)
    return jsonResponse({ id, jsonrpc: '2.0', result })
  }

  function answerGet(url: URL): Response {
    if (
      url.pathname.startsWith('/v1/networkFees/') ||
      url.hostname === 'gasstation.polygon.technology' ||
      url.searchParams.get('action') === 'gasoracle'
    ) {
      return new Response('', { status: 404 })
    }
    return jsonResponse(
      url.hostname === 'filfox.info' ? answerFilfox(url) : answerScan(url)
    )
  }

  /** Ends the script's answer. `answerRequest` then records the request. */
  function refuse(): never {
    throw new Error('Not in the script')
  }

  function isWallet(address: unknown): boolean {
    return (
      typeof address === 'string' &&
      address.toLowerCase() === server.address.toLowerCase()
    )
  }

  function answerRpc(method: string, params: any[]): unknown {
    switch (method) {
      case 'eth_blockNumber':
        return ethers.utils.hexValue(server.blockHeight)
      case 'eth_call':
        return answerCall(params[0])
      case 'eth_chainId':
        return ethers.utils.hexValue(chainId)
      case 'eth_estimateGas':
        return hasCode(params[0].to) ? '0xc350' : '0x5208'
      case 'eth_feeHistory':
        return {
          baseFeePerGas: [ONE_GWEI, ONE_GWEI],
          gasUsedRatio: [0.5],
          oldestBlock: ethers.utils.hexValue(server.blockHeight),
          reward: [['0x1', '0x2', '0x3']]
        }
      case 'eth_gasPrice':
        return ONE_GWEI
      case 'eth_getBalance':
        if (!isWallet(params[0])) return refuse()
        return ethers.utils.hexValue(
          ethers.BigNumber.from(server.balances[ZERO_ADDRESS])
        )
      case 'eth_getBlockByNumber':
        return { baseFeePerGas: ONE_GWEI }
      case 'eth_getCode':
        return hasCode(params[0]) ? '0x6080' : '0x'
      case 'eth_getTransactionCount': {
        if (!isWallet(params[0])) return refuse()
        // A token transfer and its gas are two transfers with one hash:
        const sent = server.transfers.filter(({ from }) => isWallet(from))
        return ethers.utils.hexValue(new Set(sent.map(tx => tx.hash)).size)
      }
      case 'eth_getTransactionReceipt':
        return {
          l1Fee: ethers.utils.hexValue(OPTIMISM_L1_FEE),
          transactionHash: params[0]
        }
    }
    return refuse()
  }

  function hasCode(address: string): boolean {
    return server.balances[address.toLowerCase()] != null
  }

  function answerCall(call: { data: string; to: string }): string {
    const selector = call.data.slice(0, 10)
    if (selector === balanceChecker.getSighash('balances')) {
      const [users, tokens]: string[][] = balanceChecker.decodeFunctionData(
        'balances',
        call.data
      ) as any
      if (users.length !== 1 || !isWallet(users[0])) return refuse()
      return balanceChecker.encodeFunctionResult('balances', [
        tokens.map(token => server.balances[token.toLowerCase()] ?? '0')
      ])
    }
    if (selector === nodeInterface.getSighash('gasEstimateL1Component')) {
      return nodeInterface.encodeFunctionResult('gasEstimateL1Component', [
        ARBITRUM_L1_GAS,
        GAS_PRICE,
        GAS_PRICE
      ])
    }
    const oracleValue = OPTIMISM_FEE_ORACLE[selector]
    if (oracleValue == null) return refuse()
    return ethers.utils.hexZeroPad(ethers.utils.hexlify(oracleValue), 32)
  }

  /** Etherscan's API, which Blockscout and most other explorers copy. */
  function answerScan(url: URL): unknown {
    const query = url.searchParams
    const chain = query.get('chainid')
    if (
      !isWallet(query.get('address')) ||
      (chain != null && chain !== String(chainId))
    ) {
      return refuse()
    }

    let rows: FakeEvmTransfer[]
    switch (query.get('action')) {
      case 'tokentx': {
        const contract = query.get('contractaddress')?.toLowerCase()
        rows = server.transfers.filter(
          ({ contractAddress }) => contractAddress?.toLowerCase() === contract
        )
        break
      }
      case 'txlist':
        rows = server.transfers.filter(
          ({ contractAddress }) => contractAddress == null
        )
        break
      case 'txlistinternal':
        rows = []
        break
      default:
        return refuse()
    }

    const startBlock = Number(query.get('startblock'))
    const offset = Number(query.get('offset') ?? ETHERSCAN_PAGE_LIMIT)
    const start = (Number(query.get('page')) - 1) * offset
    const result = rows
      .filter(({ blockNumber }) => blockNumber >= startBlock)
      .sort((a, b) => a.blockNumber - b.blockNumber)
      .slice(start, start + offset)
      .map(row => ({
        blockNumber: String(row.blockNumber),
        confirmations: String(server.blockHeight - row.blockNumber + 1),
        contractAddress: row.contractAddress ?? '',
        from: row.from,
        gas: GAS_USED,
        gasPrice: GAS_PRICE,
        gasUsed: GAS_USED,
        hash: row.hash,
        isError: '0',
        nonce: '0',
        timeStamp: String(row.timeStamp),
        to: row.to,
        tokenDecimal: '6',
        tokenName: 'Fake Token',
        tokenSymbol: 'FAKE',
        value: row.value
      }))
    return result.length === 0
      ? { message: 'No transactions found', result, status: '0' }
      : { message: 'OK', result, status: '1' }
  }

  /** Filecoin EVM's explorer, which lists transfers newest first. */
  function answerFilfox(url: URL): unknown {
    const [, , , resource, id, list] = url.pathname.split('/')
    if (resource === 'message') {
      const transfer = server.transfers.find(
        ({ hash }) => makeFilfoxCid(hash) === id
      )
      if (transfer != null) return makeFilfoxMessage(transfer)
    }
    if (resource === 'address' && isWallet(id) && list === 'transfers') {
      const pageSize = Number(url.searchParams.get('pageSize'))
      const start = Number(url.searchParams.get('page')) * pageSize
      const transfers = [...server.transfers]
        .sort((a, b) => b.blockNumber - a.blockNumber)
        .slice(start, start + pageSize)
        .map(({ blockNumber, from, hash, timeStamp, to, value }) => ({
          from,
          height: blockNumber,
          message: makeFilfoxCid(hash),
          timestamp: timeStamp,
          to,
          type: isWallet(from) ? 'send' : 'receive',
          value
        }))
      return { totalCount: server.transfers.length, transfers }
    }
    return refuse()
  }

  return server
}

function makeFilfoxMessage(transfer: FakeEvmTransfer): unknown {
  const { blockNumber, hash, timeStamp, value } = transfer
  const from = Address.fromEthAddress(
    NetworkPrefix.Mainnet,
    transfer.from
  ).toString()
  const to = Address.fromEthAddress(
    NetworkPrefix.Mainnet,
    transfer.to
  ).toString()
  const makeFee = (type: string, value: string): unknown => ({
    from,
    fromId: 'f01',
    to: 'f099',
    toId: 'f099',
    type,
    value
  })
  return {
    baseFee: '100',
    cid: makeFilfoxCid(hash),
    ethTransactionHash: hash,
    fee: {
      baseFeeBurn: '20000000000000',
      minerPenalty: '0',
      minerTip: '1000000000000',
      overEstimationBurn: '0',
      refund: '0'
    },
    from,
    gasFeeCap: GAS_PRICE,
    gasLimit: Number(GAS_USED),
    gasPremium: '1',
    height: blockNumber,
    receipt: { exitCode: 0, gasUsed: Number(GAS_USED), return: '' },
    timestamp: timeStamp,
    to,
    transfers: [
      makeFee('miner-fee', '1000000000000'),
      makeFee('burner-fee', '20000000000000')
    ],
    value
  }
}

/** Filfox names a message by its own id, not by the transaction's hash. */
function makeFilfoxCid(hash: string): string {
  return `bafy${hash.slice(2)}`
}
