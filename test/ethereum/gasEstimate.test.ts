import { add, div, lte, mul, sub } from 'biggystring'
import { assert } from 'chai'
import { EdgeSpendInfo, EdgeTransaction } from 'edge-core-js'
import { ethers } from 'ethers'
import { createServer, Server } from 'http'
import { after, before, beforeEach, describe, it } from 'mocha'
import { AddressInfo } from 'net'

import { hexToDecimal } from '../../src/common/utils'
import { makeGasEstimateEngine, USDC_TOKEN_ID } from './gasEstimateEngine'

const ROUTER = '0x1b6257ca00000000000000000000000000000000'
const REFUSAL = 'Unable to estimate gas limit: execution reverted'

/** A swap call: 0.002 ETH to a router, with call data */
const ETH_SWAP: EdgeSpendInfo = {
  tokenId: null,
  memos: [{ type: 'hex', value: 'ab'.repeat(200) }],
  spendTargets: [{ nativeAmount: '2000000000000000', publicAddress: ROUTER }]
}

/** Filecoin's one limit for any transfer, far above its nodes' estimates */
const FILECOIN = { plainGasLimit: '7569963', tokenGasLimit: '7569963' }

/** The test node's way to answer with HTTP 429 */
const RATE_LIMITED = {}

type EngineOpts = Parameters<typeof makeGasEstimateEngine>[1]

describe('EthereumEngine gas estimate', function () {
  let server: Server
  let rpcServer: string
  let code = '0x6080'
  /** A node's reply to `eth_estimateGas`, or undefined when it is down */
  let estimate: object | ((value: string) => object | undefined) = {}
  let methods: string[] = []
  let l1Gas = '5000'
  let nodeBalance = '0xde0b6b3a7640000' // 1 ETH

  before(async function () {
    server = createServer((request, response) => {
      let body = ''
      request.on('data', chunk => {
        body += String(chunk)
      })
      request.on('end', () => {
        const { id, method, params } = JSON.parse(body)
        methods.push(method)
        let reply: object | undefined = {
          result: { baseFeePerGas: '0x3b9aca00' }
        }
        if (method === 'eth_chainId') reply = { result: '0x1' }
        if (method === 'eth_getCode') reply = { result: code }
        if (method === 'eth_getBalance') reply = { result: nodeBalance }
        if (method === 'eth_call' && hexToDecimal(params[0].to) === '200') {
          // Arbitrum's node interface: the L1 gas, base fee and L1 base fee
          reply = {
            result: ethers.utils.defaultAbiCoder.encode(
              ['uint64', 'uint256', 'uint256'],
              [l1Gas, '20000000', '30000000']
            )
          }
        }
        if (method === 'eth_estimateGas') {
          reply =
            typeof estimate === 'function'
              ? estimate(params[0].value)
              : estimate
        }
        const status = reply === RATE_LIMITED ? 429 : reply == null ? 503 : 200
        response.writeHead(status, {
          'Content-Type': 'application/json'
        })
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
    methods = []
    l1Gas = '5000'
    nodeBalance = '0xde0b6b3a7640000'
  })

  async function gasLimit(
    spendInfo: EdgeSpendInfo,
    opts?: EngineOpts
  ): Promise<string> {
    const engine = await makeGasEstimateEngine([rpcServer], opts)
    const tx: EdgeTransaction = await engine.makeSpend(spendInfo)
    return tx.otherParams?.gas
  }

  async function refusal(
    spendInfo: EdgeSpendInfo,
    opts?: EngineOpts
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
    assert.strictEqual(
      await refusal(ETH_SWAP),
      'Unable to estimate gas limit. Please try again later'
    )
  })

  it('keeps the reason one node gives when the next node is down', async function () {
    let estimates = 0
    const revert = estimate as object
    estimate = () => (++estimates === 1 ? revert : undefined)
    const engine = await makeGasEstimateEngine([rpcServer, `${rpcServer}/2`])
    const error = await engine
      .makeSpend(ETH_SWAP)
      .catch((error: unknown) => error)
    assert.strictEqual(estimates, 2)
    assert.strictEqual((error as Error).message, REFUSAL)
  })

  /** Asks two nodes, which answer in the order of `replies` */
  async function twoNodeRefusal(
    replies: Array<object | undefined>
  ): Promise<string> {
    const unused = [...replies]
    estimate = () => unused.shift()
    const engine = await makeGasEstimateEngine([rpcServer, `${rpcServer}/2`])
    const message = await engine.makeSpend(ETH_SWAP).then(
      () => 'quoted',
      (error: unknown) => String(error)
    )
    assert.strictEqual(unused.length, 0)
    return message
  }

  it('keeps a revert when the next node is rate limited', async function () {
    const revert = estimate as object
    assert.strictEqual(
      await twoNodeRefusal([revert, RATE_LIMITED]),
      `Error: ${REFUSAL}`
    )
  })

  it('stops retrying rate-limited nodes once the call reverts', async function () {
    const revert = estimate as object
    assert.strictEqual(
      await twoNodeRefusal([RATE_LIMITED, RATE_LIMITED, revert, revert]),
      `Error: ${REFUSAL}`
    )
  })

  it('keeps a revert when the next node refuses to serve', async function () {
    const revert = estimate as object
    const unauthorized = { error: { code: -32000, message: 'Unauthorized' } }
    assert.strictEqual(
      await twoNodeRefusal([revert, unauthorized]),
      `Error: ${REFUSAL}`
    )
    const other = { error: { code: 3, message: 'execution reverted: other' } }
    assert.strictEqual(
      await twoNodeRefusal([revert, other]),
      `Error: ${REFUSAL}`
    )
  })

  it('tells a failed call from a failed service', async function () {
    const cases: Array<[number, string, boolean]> = [
      [3, 'message execution failed (exit=[33])', true],
      [-32003, 'EVM error: OutOfFunds', true],
      [-32000, 'insufficient funds for gas * price + value', true],
      [-32000, 'insufficient balance for transfer', true],
      [-32000, 'gas required exceeds allowance (1000)', true],
      [-32015, 'VM execution error.', true],
      [-32000, 'header not found', false],
      [-32000, 'Unauthorized: You must authenticate your request', false]
    ]
    for (const [code, message, isCallFailure] of cases) {
      estimate = { error: { code, message } }
      assert.strictEqual(
        await refusal(ETH_SWAP),
        isCallFailure
          ? `Unable to estimate gas limit: ${message}`
          : 'Unable to estimate gas limit. Please try again later'
      )
    }
  })

  it('treats a reply without an estimate as a failed estimate', async function () {
    estimate = {}
    assert.strictEqual(
      await refusal(ETH_SWAP),
      'Unable to estimate gas limit. Please try again later'
    )
    const tokenSend: EdgeSpendInfo = {
      tokenId: USDC_TOKEN_ID,
      spendTargets: [{ nativeAmount: '1000000', publicAddress: ROUTER }]
    }
    assert.strictEqual(await gasLimit(tokenSend), '300000')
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

  it('doubles the estimate when gas is free', async function () {
    estimate = { result: '0x186a0' }
    assert.strictEqual(await gasLimit(ETH_SWAP, { gasPrice: '0' }), '200000')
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

  it('keeps the default limit of a token send when nodes fail', async function () {
    const spendInfo: EdgeSpendInfo = {
      tokenId: USDC_TOKEN_ID,
      spendTargets: [{ nativeAmount: '1000000', publicAddress: ROUTER }]
    }
    assert.strictEqual(await gasLimit(spendInfo, FILECOIN), '7569963')
  })

  it('keeps the default limit of a call with a later nonce', async function () {
    const atNonce = (nonce: string): EdgeSpendInfo => ({
      ...ETH_SWAP,
      spendTargets: [{ ...ETH_SWAP.spendTargets[0], otherParams: { nonce } }]
    })
    assert.strictEqual(await gasLimit(atNonce('0x1')), '21000')
    assert.strictEqual(await refusal(atNonce('0x0')), REFUSAL)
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

  it('counts the L1 gas of an Arbitrum chain in the fee', async function () {
    estimate = { result: '0x186a0' } // 100,000
    const engine = await makeGasEstimateEngine([rpcServer], {
      arbitrumRollup: true
    })
    const coinSpend = await engine.makeSpend(ETH_SWAP)
    const { gas, gasPrice } = coinSpend.otherParams ?? {}
    assert.strictEqual(gas, '205000')
    assert.strictEqual(coinSpend.networkFee, mul(gas, hexToDecimal(gasPrice)))

    const tokenSpend = await engine.makeSpend({
      tokenId: USDC_TOKEN_ID,
      spendTargets: [{ nativeAmount: '1000000', publicAddress: ROUTER }]
    })
    assert.strictEqual(tokenSpend.otherParams?.gas, '205000')
    assert.strictEqual(
      tokenSpend.parentNetworkFee,
      mul('205000', hexToDecimal(tokenSpend.otherParams?.gasPrice))
    )
  })

  it('refuses an Arbitrum spend that cannot pay for its L1 gas', async function () {
    estimate = { result: '0x30d40' } // 200,000
    l1Gas = '200000'
    const gasPrice = '20000000'
    const engine = await makeGasEstimateEngine([rpcServer], {
      arbitrumRollup: true,
      gasPrice
    })
    // Leaves enough for twice the estimate, but not for the L1 gas as well:
    const nativeAmount = sub('1000000000000000000', mul('420000', gasPrice))
    const error = await engine
      .makeSpend({
        ...ETH_SWAP,
        spendTargets: [{ nativeAmount, publicAddress: ROUTER }]
      })
      .catch((error: unknown) => error)
    assert.strictEqual((error as Error).name, 'InsufficientFundsError')
  })

  describe('getMaxSpendable', function () {
    const REVERT = { error: { code: 3, message: 'execution reverted' } }
    const BALANCE = '1000000000000000000'
    const GAS_PRICE = '40000000001'

    function maxSwap(nativeAmount?: string): EdgeSpendInfo {
      return {
        ...ETH_SWAP,
        networkFeeOption: 'high',
        spendTargets: [{ nativeAmount, publicAddress: ROUTER }]
      }
    }

    /** The gas limit whose fee the max amount leaves in the wallet */
    async function reservedGas(spendInfo: EdgeSpendInfo): Promise<string> {
      const engine = await makeGasEstimateEngine([rpcServer])
      const maxAmount = await engine.getMaxSpendable(spendInfo)
      return div(sub(BALANCE, maxAmount), GAS_PRICE)
    }

    it('reserves the fee of a swap quoted for the whole balance', async function () {
      estimate = value =>
        hexToDecimal(value) === BALANCE ? { result: '0x30d40' } : REVERT // 200,000
      assert.strictEqual(await reservedGas(maxSwap()), '400000')
    })

    const CHAINS = {
      Ethereum: {},
      'an Arbitrum chain': { arbitrumRollup: true },
      'an OP-stack chain': { optimismRollup: true }
    }
    for (const [chain, opts] of Object.entries(CHAINS)) {
      it(`sends the max amount of a costlier second quote on ${chain}`, async function () {
        estimate = { result: '0x30d40' } // 200,000
        const engine = await makeGasEstimateEngine([rpcServer], opts)
        const maxAmount = await engine.getMaxSpendable(maxSwap())

        estimate = { result: '0x40d99' } // 265,625
        const tx = await engine.makeSpend(maxSwap(maxAmount))
        const { arbitrumL1Gas = '0', gas } = tx.otherParams ?? {}
        assert.strictEqual(sub(gas, arbitrumL1Gas), '400000')

        // Nodes refuse a transaction whose amount and gas exceed the balance:
        const cost = add(maxAmount, mul(gas, GAS_PRICE))
        assert.isTrue(lte(cost, BALANCE), `costs ${cost}`)
      })
    }

    for (const [chain, opts] of Object.entries(CHAINS)) {
      it(`refuses a second quote the reserve cannot pay for on ${chain}`, async function () {
        estimate = { result: '0x30d40' } // 200,000
        const engine = await makeGasEstimateEngine([rpcServer], opts)
        const maxAmount = await engine.getMaxSpendable(maxSwap())

        estimate = { result: '0x4e201' } // 320,001
        const error = await engine
          .makeSpend(maxSwap(maxAmount))
          .catch((error: unknown) => error)
        assert.strictEqual((error as Error).name, 'InsufficientFundsError')
      })
    }

    it('refuses a costlier OP-stack quote by the balance its node reports', async function () {
      estimate = { result: '0x30d40' } // 200,000
      const engine = await makeGasEstimateEngine([rpcServer], {
        optimismRollup: true
      })
      const maxAmount = await engine.getMaxSpendable(maxSwap())

      estimate = { result: '0x4e201' } // 320,001
      engine.walletLocalData.totalBalances[''] = mul(BALANCE, '2')
      const error = await engine
        .makeSpend(maxSwap(maxAmount))
        .catch((error: unknown) => error)
      assert.strictEqual((error as Error).name, 'InsufficientFundsError')
    })

    it('lowers an OP-stack max spend to the balance its node reports', async function () {
      estimate = { result: '0x30d40' } // 200,000
      const engine = await makeGasEstimateEngine([rpcServer], {
        optimismRollup: true
      })
      const maxAmount = await engine.getMaxSpendable(maxSwap())

      nodeBalance = '0xde0b6b3a7630000' // 65,536 wei less
      const tx = await engine.makeSpend(maxSwap(maxAmount))
      // The amount and fee leave 1 gwei of it:
      const spent = sub(hexToDecimal(nodeBalance), '1000000000')
      assert.strictEqual(tx.nativeAmount, `-${spent}`)
    })

    it('leaves room for the fee when a node refuses the whole balance', async function () {
      estimate = value =>
        hexToDecimal(value) === BALANCE ? REVERT : { result: '0x30d40' }
      assert.strictEqual(await reservedGas(maxSwap()), '400000')
      const count = (name: string): number =>
        methods.filter(method => method === name).length
      assert.strictEqual(count('eth_estimateGas'), 2)
      assert.strictEqual(count('eth_getCode'), 1)
    })

    it('refuses a swap that no estimate covers', async function () {
      estimate = value =>
        hexToDecimal(value) === BALANCE
          ? REVERT
          : { error: { code: 3, message: 'amount mismatch' } }
      const error = await reservedGas(maxSwap()).catch(
        (error: unknown) => error
      )
      assert.strictEqual((error as Error).message, REFUSAL)
    })

    it('answers for a swap behind a pending transaction', async function () {
      const reset = { txid: '' } as unknown as EdgeTransaction
      assert.strictEqual(
        await reservedGas({ ...maxSwap(), pendingTxs: [reset] }),
        '21000'
      )
    })

    it('reports a balance below the fee as insufficient funds', async function () {
      const engine = await makeGasEstimateEngine([rpcServer])
      engine.walletLocalData.totalBalances[''] = '1000'
      const error = await engine
        .getMaxSpendable(maxSwap())
        .catch((error: unknown) => error)
      assert.strictEqual((error as Error).name, 'InsufficientFundsError')
    })

    // A low gas price, as on Base, makes the other costs worth much gas:
    const OP_GAS = {
      'the L1 fee': { opts: {}, gas: '400000' },
      // Max leaves 1 gwei more on these chains, which pays for 50 gas:
      'the L1 fee and a precharge': {
        opts: { nativeSendPrechargeWei: '10000000000000' },
        gas: '400050'
      }
    }
    for (const [costs, { opts, gas }] of Object.entries(OP_GAS)) {
      it(`leaves room for ${costs} when a max spend is rebuilt`, async function () {
        estimate = { result: '0x30d40' } // 200,000
        const engine = await makeGasEstimateEngine([rpcServer], {
          gasPrice: '20000000',
          optimismRollup: true,
          ...opts
        })
        const maxAmount = await engine.getMaxSpendable(maxSwap())
        await engine.makeSpend(maxSwap(maxAmount))

        // The second spend no longer has the figures the max was based on:
        estimate = { result: '0x40d99' } // 265,625
        const tx = await engine.makeSpend(maxSwap(maxAmount))
        assert.strictEqual(tx.otherParams?.gas, gas)
      })
    }

    it('keeps the max figures of a spend while another max replaces them', async function () {
      estimate = { result: '0x30d40' } // 200,000
      const engine = await makeGasEstimateEngine([rpcServer], {
        optimismRollup: true
      })
      const maxAmount = await engine.getMaxSpendable(maxSwap())
      const spend = engine.makeSpend(maxSwap(maxAmount))
      const cache = engine as unknown as { lastMaxSpendable?: object }
      const other = {
        nativeAmount: '5',
        l1Fee: '5',
        gasPrice: '5',
        gasLimit: '5'
      }
      cache.lastMaxSpendable = other

      const tx = await spend
      assert.strictEqual(tx.networkFee, sub(BALANCE, maxAmount))
      assert.strictEqual(cache.lastMaxSpendable, other)
    })

    it('refuses an OP-stack max swap whose second quote reverts', async function () {
      estimate = { result: '0x30d40' } // 200,000
      const engine = await makeGasEstimateEngine([rpcServer], {
        optimismRollup: true
      })
      const maxAmount = await engine.getMaxSpendable(maxSwap())

      estimate = REVERT
      const error = await engine
        .makeSpend(maxSwap(maxAmount))
        .catch((error: unknown) => error)
      assert.strictEqual((error as Error).message, REFUSAL)
    })

    it('reserves exactly a plain transfer for a plain send', async function () {
      code = '0x'
      assert.strictEqual(
        await reservedGas({ ...maxSwap(), memos: [] }),
        '21000'
      )
    })
  })
})
