import { assert } from 'chai'
import { EdgeSpendInfo, EdgeTransaction } from 'edge-core-js'
import { createServer, Server } from 'http'
import { after, before, beforeEach, describe, it } from 'mocha'
import { AddressInfo } from 'net'

import { makeGasEstimateEngine, USDC_TOKEN_ID } from './gasEstimateEngine'

const ROUTER = '0x1b6257cA00000000000000000000000000000000'
const REFUSAL = 'Unable to estimate gas limit. Please try again later'

/** A swap call: 0.002 ETH to a router, with call data */
const ETH_SWAP: EdgeSpendInfo = {
  tokenId: null,
  memos: [{ type: 'hex', value: 'ab'.repeat(200) }],
  spendTargets: [{ nativeAmount: '2000000000000000', publicAddress: ROUTER }]
}

/** Filecoin's plain transfer limit, far above what its nodes estimate */
const FILECOIN = { plainGasLimit: '7569963' }

describe('EthereumEngine.makeSpend gas estimate', function () {
  let server: Server
  let rpcServer: string
  let code = '0x6080'
  let estimate: object = {}

  before(async function () {
    server = createServer((request, response) => {
      let body = ''
      request.on('data', chunk => {
        body += String(chunk)
      })
      request.on('end', () => {
        const { id, method } = JSON.parse(body)
        let reply: object = { result: { baseFeePerGas: '0x3b9aca00' } }
        if (method === 'eth_getCode') reply = { result: code }
        if (method === 'eth_estimateGas') reply = estimate
        response.writeHead(200, { 'Content-Type': 'application/json' })
        response.end(JSON.stringify({ id, jsonrpc: '2.0', ...reply }))
      })
    })
    await new Promise<void>(resolve => {
      server.listen(0, '127.0.0.1', resolve)
    })
    const { port } = server.address() as AddressInfo
    rpcServer = `http://127.0.0.1:${port}`
  })

  after(function () {
    server.close()
  })

  beforeEach(function () {
    code = '0x6080'
    estimate = { error: { code: 3, message: 'execution reverted' } }
  })

  async function gasLimit(
    spendInfo: EdgeSpendInfo,
    opts?: { optimismRollup?: boolean; plainGasLimit?: string }
  ): Promise<string> {
    const engine = await makeGasEstimateEngine([rpcServer], opts)
    const tx: EdgeTransaction = await engine.makeSpend(spendInfo)
    return tx.otherParams?.gas
  }

  async function refusal(
    spendInfo: EdgeSpendInfo,
    opts?: { plainGasLimit?: string }
  ): Promise<string> {
    return await gasLimit(spendInfo, opts).then(
      gas => `quoted with a gas limit of ${gas}`,
      (error: unknown) => (error instanceof Error ? error.message : 'unknown')
    )
  }

  it('refuses a contract call whose estimate reverts', async function () {
    assert.strictEqual(await refusal(ETH_SWAP), REFUSAL)
  })

  it('refuses a contract call when the estimate is below the minimum', async function () {
    estimate = { result: '0x1' }
    assert.strictEqual(await refusal(ETH_SWAP), REFUSAL)
  })

  it('keeps a chain minimum that covers the estimate of a memo', async function () {
    code = '0x'
    estimate = { result: '0x235547' } // 2,315,591
    const spendInfo: EdgeSpendInfo = {
      ...ETH_SWAP,
      memos: [{ type: 'hex', value: '1234' }]
    }
    assert.strictEqual(await gasLimit(spendInfo, FILECOIN), '7569963')
  })

  it('refuses a reverting call on a chain with a higher minimum', async function () {
    assert.strictEqual(await refusal(ETH_SWAP, FILECOIN), REFUSAL)
  })

  it('doubles the estimate of a contract call', async function () {
    estimate = { result: '0x186a0' }
    assert.strictEqual(await gasLimit(ETH_SWAP), '200000')
  })

  it('keeps a gas limit the caller chose', async function () {
    const spendInfo: EdgeSpendInfo = {
      ...ETH_SWAP,
      networkFeeOption: 'custom',
      customNetworkFee: { gasLimit: '500000' }
    }
    assert.strictEqual(await gasLimit(spendInfo), '500000')
    // OP-stack chains estimate even when the caller set a limit:
    assert.strictEqual(
      await gasLimit(spendInfo, { optimismRollup: true }),
      '500000'
    )
  })

  it('keeps the default limit of a token swap behind an approval', async function () {
    const spendInfo: EdgeSpendInfo = {
      ...ETH_SWAP,
      tokenId: USDC_TOKEN_ID,
      spendTargets: [{ nativeAmount: '1000000', publicAddress: ROUTER }]
    }
    assert.strictEqual(await gasLimit(spendInfo), '300000')
  })

  it('keeps the default limit of a call behind a pending transaction', async function () {
    const reset = { txid: '' } as unknown as EdgeTransaction
    const spendInfo: EdgeSpendInfo = { ...ETH_SWAP, pendingTxs: [reset] }
    assert.strictEqual(await gasLimit(spendInfo), '21000')
  })

  it('keeps the default limit when the caller skips checks', async function () {
    assert.strictEqual(
      await gasLimit({ ...ETH_SWAP, skipChecks: true }),
      '21000'
    )
  })

  it('keeps the default limit of a send with empty call data', async function () {
    code = '0x'
    const spendInfo: EdgeSpendInfo = {
      ...ETH_SWAP,
      memos: [{ type: 'hex', value: '' }]
    }
    assert.strictEqual(await gasLimit(spendInfo), '21000')
  })

  it('reports an unaffordable call as insufficient funds', async function () {
    const spendInfo: EdgeSpendInfo = {
      ...ETH_SWAP,
      spendTargets: [
        { nativeAmount: '2000000000000000000', publicAddress: ROUTER }
      ]
    }
    const error = await gasLimit(spendInfo).catch((error: unknown) => error)
    assert.strictEqual((error as Error).name, 'InsufficientFundsError')
  })
})
