import { createHash } from 'crypto'
import { EdgeFetchFunction, EdgeFetchResponse } from 'edge-core-js/types'
import { ethers } from 'ethers'
import { createServer, IncomingMessage } from 'http'
import { AddressInfo, Socket } from 'net'

import ETH_BAL_CHECKER_ABI from '../../src/ethereum/abi/ETH_BAL_CHECKER_ABI.json'

/** What Etherscan answers for one row of an address's history. */
interface ScanRow {
  blockNumber: string
  confirmations: string
  contractAddress: string
  from: string
  gas: string
  gasPrice: string
  gasUsed: string
  hash: string
  nonce: string
  timeStamp: string
  to: string
  tokenDecimal: string
  tokenName: string
  tokenSymbol: string
  value: string
}

export interface ScanRequest {
  action: string
  address: string
  startBlock: number
}

/**
 * An EVM chain with a short history for whichever address asks: a receive and
 * a send of the native asset, and a receive of one token.
 */
export interface FakeEvmChain {
  /** The local server, for the clients that open connections themselves. */
  uri: string
  /** Stands in for the `fetch` a plugin is given. */
  fetch: EdgeFetchFunction
  /** Each history request, oldest first. */
  scans: ScanRequest[]
  /** Requests this chain has no answer for. A test expects none. */
  problems: string[]
  /** Makes every answer wait until the returned function is called. */
  hold: () => () => void
  /** Adds a native receive, and returns its txid. */
  addReceive: (address: string, blockNumber: number) => string
  close: () => Promise<void>
}

const SCAN_SERVER = 'https://api.etherscan.io'
const OTHER_ADDRESS = '0x00000000000000000000000000000000000000aa'
const BLOCK_HEIGHT = 5000

/** The txids of an address's history. */
export function fakeTxid(address: string, name: string): string {
  const hash = createHash('sha256').update(address.toLowerCase() + name)
  return `0x${hash.digest('hex')}`
}

export async function makeFakeEvmChain(opts: {
  tokenContract: string
  balanceChecker: string
}): Promise<FakeEvmChain> {
  const { balanceChecker, tokenContract } = opts
  const checker = new ethers.utils.Interface(ETH_BAL_CHECKER_ABI)
  const extraRows = new Map<string, ScanRow[]>()
  const scans: ScanRequest[] = []
  const problems: string[] = []
  let gate: Promise<void> = Promise.resolve()

  function makeRow(
    address: string,
    name: string,
    row: Partial<ScanRow> & { blockNumber: string }
  ): ScanRow {
    return {
      confirmations: '100',
      contractAddress: '',
      from: OTHER_ADDRESS,
      gas: '21000',
      gasPrice: '1000',
      gasUsed: '21000',
      hash: fakeTxid(address, name),
      nonce: '0',
      timeStamp: String(1700000000 + Number(row.blockNumber)),
      to: address,
      tokenDecimal: '18',
      tokenName: 'Token',
      tokenSymbol: 'TOKEN',
      value: '1000000000',
      ...row
    }
  }

  function getRows(action: string, address: string): ScanRow[] | undefined {
    switch (action) {
      case 'txlist':
        return [
          makeRow(address, 'receive', { blockNumber: '1000' }),
          makeRow(address, 'send', {
            blockNumber: '2000',
            from: address,
            to: OTHER_ADDRESS,
            value: '100'
          }),
          ...(extraRows.get(address.toLowerCase()) ?? [])
        ]
      case 'txlistinternal':
        return []
      case 'tokentx':
        return [
          makeRow(address, 'token', {
            blockNumber: '1500',
            contractAddress: tokenContract,
            value: '700'
          })
        ]
    }
  }

  function answerScan(url: URL): object | undefined {
    const { searchParams } = url
    const action = searchParams.get('action') ?? ''
    const address = searchParams.get('address') ?? ''
    const startBlock = Number(searchParams.get('startblock'))
    const rows = getRows(action, address)
    if (rows == null) return
    if (searchParams.get('page') !== '1') {
      return { status: '0', message: 'No transactions found', result: [] }
    }
    scans.push({ action, address: address.toLowerCase(), startBlock })
    return {
      status: '1',
      message: 'OK',
      result: rows.filter(row => Number(row.blockNumber) >= startBlock)
    }
  }

  function answerCall(to: string, data: string): string {
    // Any other contract is the rollup's gas oracle, which returns a number:
    if (to.toLowerCase() !== balanceChecker.toLowerCase()) {
      return ethers.utils.hexZeroPad('0x1', 32)
    }
    const { tokens } = checker.decodeFunctionData('balances', data)
    const balances = tokens.map((token: string) => {
      if (token === ethers.constants.AddressZero) return '900000000'
      return token.toLowerCase() === tokenContract.toLowerCase() ? '700' : '0'
    })
    return checker.encodeFunctionResult('balances', [balances])
  }

  function answerRpc(method: string, params: any[]): unknown {
    switch (method) {
      case 'eth_blockNumber':
        return ethers.utils.hexValue(BLOCK_HEIGHT)
      case 'eth_call':
        return answerCall(params[0].to, params[0].data)
      case 'eth_chainId':
        return '0xa'
      case 'eth_getBlockByNumber':
        return { baseFeePerGas: '0x64' }
      case 'eth_getTransactionCount':
        return '0x1'
      case 'eth_getTransactionReceipt':
        return { l1Fee: '0x64' }
    }
  }

  function answer(uri: string, method: string, body: string): Answer {
    const url = new URL(uri)
    if (method === 'POST' && url.origin === out.uri) {
      const { id, method, params } = JSON.parse(body)
      const result = answerRpc(method, params)
      if (result !== undefined) {
        return { status: 200, json: { jsonrpc: '2.0', id, result } }
      }
      problems.push(`${method} ${body}`)
      return { status: 500, json: {} }
    }
    if (url.origin === SCAN_SERVER) {
      const json = answerScan(url)
      if (json != null) return { status: 200, json }
    }
    // Nothing is what the info server has to say about this chain:
    if (/^\/v[12]\/(coreRollup|networkFees)/.test(url.pathname)) {
      return { status: 404, json: {} }
    }
    problems.push(`${method} ${uri}`)
    return { status: 500, json: {} }
  }

  const server = createServer((request, response) => {
    readBody(request)
      .then(async body => {
        await gate
        const { url = '/', method = 'GET' } = request
        const { status, json } = answer(`${out.uri}${url}`, method, body)
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(json))
      })
      .catch((error: unknown) => {
        problems.push(String(error))
        response.destroy()
      })
  })
  const sockets = new Set<Socket>()
  server.on('connection', socket => sockets.add(socket))
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as AddressInfo

  const out: FakeEvmChain = {
    uri: `http://127.0.0.1:${port}`,
    scans,
    problems,

    async fetch(uri, opts = {}) {
      await gate
      const { body = '', method = 'GET' } = opts
      const { status, json } = answer(uri, method, String(body))
      const response: unknown = new Response(JSON.stringify(json), { status })
      return response as EdgeFetchResponse
    },

    hold() {
      let release = (): void => {}
      gate = new Promise(resolve => {
        release = resolve
      })
      return release
    },

    addReceive(address, blockNumber) {
      const row = makeRow(address, `extra${blockNumber}`, {
        blockNumber: String(blockNumber)
      })
      const key = address.toLowerCase()
      extraRows.set(key, [...(extraRows.get(key) ?? []), row])
      return row.hash
    },

    async close() {
      const closed = new Promise<void>(resolve => server.close(() => resolve()))
      for (const socket of sockets) socket.destroy()
      await closed
    }
  }
  return out
}

interface Answer {
  status: number
  json: unknown
}

async function readBody(request: IncomingMessage): Promise<string> {
  let out = ''
  for await (const chunk of request) out += String(chunk)
  return out
}
