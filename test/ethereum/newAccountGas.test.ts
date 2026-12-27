import { add, div, sub } from 'biggystring'
import { assert } from 'chai'
import type { EdgeFetchFunction, EdgeSpendInfo } from 'edge-core-js'
import { describe, it } from 'mocha'

import { decimalToHex } from '../../src/common/utils'
import type { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import { fakeResponse, makeEvmTestEngine } from './evmTestEngine'

const WALLET = '0x0000000000000000000000000000000000000001'
const RECIPIENT = '0x0000000000000000000000000000000000000002'
const BALANCE = '1000000000000000000'

// What two Sepolia nodes answer for one transfer that creates an account:
const ESTIMATE = decimalToHex('204600')
const HIGHER_ESTIMATE = decimalToHex('207391')
const NEW_ACCOUNT_LIMIT = '210000'
const FALLBACK_LIMIT = '300000'

type Method = 'eth_estimateGas' | 'eth_getBalance' | 'eth_getCode'

class FakeNode {
  calls: string[] = []
  /** Fails every estimate with HTTP 429 */
  isThrottled: boolean = false

  /**
   * What every server answers. A missing method gets a JSON-RPC error, and
   * null gets a successful reply with a null result.
   */
  replies: { [method in Method]?: string | null } = {
    eth_estimateGas: ESTIMATE,
    eth_getBalance: '0x0',
    eth_getCode: '0x'
  }

  fetch: EdgeFetchFunction = async (_uri, opts) => {
    if (typeof opts?.body !== 'string') throw new Error('Not an RPC call')
    const { id, method } = JSON.parse(opts.body)
    this.calls.push(method)
    const result =
      method === 'eth_getBlockByNumber'
        ? { baseFeePerGas: '0x3b9aca00' }
        : this.replies[method as Method]
    const reply =
      result === undefined
        ? { error: { code: -32000, message: 'no reply' } }
        : { result }
    const isRefused = this.isThrottled && method === 'eth_estimateGas'
    return fakeResponse({ id, jsonrpc: '2.0', ...reply }, isRefused ? 429 : 200)
  }
}

describe('Gas limit for a native transfer', function () {
  // Loading the inner plugin compiles it, which can outrun mocha's default:
  this.timeout(30000)

  const makeEngine = async (
    node: FakeNode,
    pluginId: 'ethereum' | 'ethereumclassic' | 'sepolia' = 'ethereum'
  ): Promise<EthereumEngine> =>
    await makeEvmTestEngine({
      fetch: node.fetch,
      nativeBalance: BALANCE,
      pluginId,
      publicKey: WALLET
    })

  const spendInfo = (nativeAmount: string, data?: string): EdgeSpendInfo => ({
    tokenId: null,
    spendTargets: [{ publicAddress: RECIPIENT, nativeAmount }],
    memos: data == null ? [] : [{ type: 'hex', value: data }]
  })

  /** Reads the gas limit `makeSpend` gives a native transfer */
  async function quotedGas(
    engine: EthereumEngine,
    nativeAmount: string = '1000',
    data?: string
  ): Promise<string | undefined> {
    const transaction = await engine.makeSpend(spendInfo(nativeAmount, data))
    return transaction.otherParams?.gas
  }

  it('keeps 21000 for an address that holds a balance', async function () {
    const node = new FakeNode()
    node.replies.eth_getBalance = '0x1'
    assert.strictEqual(await quotedGas(await makeEngine(node)), '21000')
    assert.notInclude(node.calls, 'eth_estimateGas')
  })

  for (const pluginId of ['ethereum', 'sepolia'] as const) {
    for (const estimate of [ESTIMATE, HIGHER_ESTIMATE]) {
      it(`rounds ${Number(
        estimate
      )} up for a new ${pluginId} address`, async function () {
        const node = new FakeNode()
        node.replies.eth_estimateGas = estimate
        const engine = await makeEngine(node, pluginId)
        assert.strictEqual(await quotedGas(engine), NEW_ACCOUNT_LIMIT)
      })
    }
  }

  it('keeps 21000 for a new address before the fork', async function () {
    const node = new FakeNode()
    node.replies.eth_estimateGas = decimalToHex('21000')
    assert.strictEqual(await quotedGas(await makeEngine(node)), '21000')
  })

  it('raises an estimate below the minimum to 21000', async function () {
    const node = new FakeNode()
    node.replies.eth_estimateGas = decimalToHex('15000')
    assert.strictEqual(await quotedGas(await makeEngine(node), '0'), '21000')
  })

  for (const failed of ['eth_getBalance', 'eth_getCode'] as const) {
    it(`estimates when ${failed} fails`, async function () {
      const node = new FakeNode()
      node.replies[failed] = undefined
      const engine = await makeEngine(node)
      assert.strictEqual(await quotedGas(engine), NEW_ACCOUNT_LIMIT)
      node.replies.eth_estimateGas = decimalToHex('21000')
      assert.strictEqual(await quotedGas(engine), '21000')
    })
  }

  it('covers a new account when the estimate fails', async function () {
    const node = new FakeNode()
    node.replies.eth_estimateGas = undefined
    assert.strictEqual(await quotedGas(await makeEngine(node)), FALLBACK_LIMIT)
  })

  it('covers a new account when every lookup fails', async function () {
    const node = new FakeNode()
    node.replies = {}
    assert.strictEqual(await quotedGas(await makeEngine(node)), FALLBACK_LIMIT)
  })

  it('counts a null result as a failed lookup', async function () {
    const node = new FakeNode()
    node.replies.eth_getBalance = null
    const engine = await makeEngine(node)
    assert.strictEqual(await quotedGas(engine), NEW_ACCOUNT_LIMIT)
    node.replies.eth_getCode = null
    assert.strictEqual(await quotedGas(engine), NEW_ACCOUNT_LIMIT)
    node.replies.eth_estimateGas = null
    assert.strictEqual(await quotedGas(engine), FALLBACK_LIMIT)
  })

  it('treats empty data as a plain transfer', async function () {
    const node = new FakeNode()
    node.replies.eth_getCode = undefined
    const engine = await makeEngine(node)
    assert.strictEqual(await quotedGas(engine, '1000', ''), NEW_ACCOUNT_LIMIT)
  })

  it('covers a new account for a transfer with data', async function () {
    const node = new FakeNode()
    node.replies.eth_estimateGas = decimalToHex('207423')
    const engine = await makeEngine(node)
    assert.strictEqual(
      await quotedGas(engine, '1000', '1234'),
      NEW_ACCOUNT_LIMIT
    )
    node.replies.eth_estimateGas = undefined
    assert.strictEqual(await quotedGas(engine, '1000', '1234'), FALLBACK_LIMIT)
  })

  it('raises a low estimate for a transfer with data', async function () {
    const node = new FakeNode()
    node.replies.eth_estimateGas = decimalToHex('15288')
    const engine = await makeEngine(node)
    assert.strictEqual(await quotedGas(engine, '0', '1234'), '21000')
  })

  // A failed estimate here usually means the call reverts, so a limit that
  // lets it run would only pay for the failure:
  for (const code of ['0x6001', undefined]) {
    it(`keeps 21000 when a call to ${
      code == null ? 'an unknown address' : 'a contract'
    } has no estimate`, async function () {
      const node = new FakeNode()
      node.replies.eth_getCode = code
      node.replies.eth_estimateGas = undefined
      const engine = await makeEngine(node)
      assert.strictEqual(await quotedGas(engine, '0', '1234'), '21000')
    })
  }

  it('doubles the estimate for a contract', async function () {
    const node = new FakeNode()
    node.replies.eth_getCode = '0x6001'
    node.replies.eth_estimateGas = decimalToHex('30000')
    assert.strictEqual(await quotedGas(await makeEngine(node)), '60000')
  })

  it('doubles the estimate for a call to an unknown address', async function () {
    const node = new FakeNode()
    node.replies.eth_estimateGas = decimalToHex('30000')
    const engine = await makeEngine(node)
    for (const code of [null, undefined]) {
      node.replies.eth_getCode = code
      assert.strictEqual(await quotedGas(engine, '0', '1234'), '60000')
    }
  })

  it('doubles the estimate for a null code on a chain without the charge', async function () {
    const node = new FakeNode()
    node.replies.eth_getCode = null
    node.replies.eth_estimateGas = decimalToHex('30000')
    const engine = await makeEngine(node, 'ethereumclassic')
    assert.strictEqual(await quotedGas(engine), '60000')
  })

  it('keeps 21000 on a chain without the charge', async function () {
    const node = new FakeNode()
    const engine = await makeEngine(node, 'ethereumclassic')
    assert.strictEqual(await quotedGas(engine), '21000')
    assert.notInclude(node.calls, 'eth_getBalance')
    assert.notInclude(node.calls, 'eth_estimateGas')
  })

  it('sends a max amount when nodes disagree on the estimate', async function () {
    const node = new FakeNode()
    const engine = await makeEngine(node)
    const max = await engine.getMaxSpendable(spendInfo('0'))
    node.replies.eth_estimateGas = HIGHER_ESTIMATE
    assert.strictEqual(await quotedGas(engine, max), NEW_ACCOUNT_LIMIT)
  })

  it('sends a max amount with data when nodes disagree', async function () {
    const node = new FakeNode()
    const engine = await makeEngine(node)
    const max = await engine.getMaxSpendable(spendInfo('0', '1234'))
    node.replies.eth_estimateGas = HIGHER_ESTIMATE
    assert.strictEqual(await quotedGas(engine, max, '1234'), NEW_ACCOUNT_LIMIT)
  })

  it('sends a max amount to a known address when a lookup fails', async function () {
    const node = new FakeNode()
    node.replies.eth_getBalance = '0x1'
    node.replies.eth_estimateGas = decimalToHex('21000')
    const engine = await makeEngine(node)
    const max = await engine.getMaxSpendable(spendInfo('0'))
    node.replies.eth_getCode = undefined
    assert.strictEqual(await quotedGas(engine, max), '21000')
  })

  async function spendError(
    engine: EthereumEngine,
    nativeAmount: string
  ): Promise<Error> {
    const error: unknown = await quotedGas(engine, nativeAmount).then(
      () => undefined,
      error => error
    )
    assert.instanceOf(error, Error)
    return error
  }

  it('blames the estimate when only the second one fails for a max amount', async function () {
    const node = new FakeNode()
    const engine = await makeEngine(node)
    const max = await engine.getMaxSpendable(spendInfo('0'))
    node.replies.eth_estimateGas = undefined
    const error = await spendError(engine, max)
    assert.notStrictEqual(error.name, 'InsufficientFundsError')
    assert.include(error.message, 'Unable to estimate gas limit')
  })

  it('blames the estimate when it fails for a max amount', async function () {
    const node = new FakeNode()
    const engine = await makeEngine(node)

    // The gas price follows the balance, so price the fee of the 210,000 limit
    // from a balance close to it:
    const balance = '10000000000000000'
    engine.walletLocalData.totalBalances[''] = balance
    const max = await engine.getMaxSpendable(spendInfo('0'))
    const fee = sub(balance, max)
    node.replies.eth_estimateGas = undefined

    // Enough for the 210,000 limit but not for the fallback, then too little
    // for any transfer:
    for (const [balance, isEstimateError] of [
      [add(fee, '1'), true],
      [div(fee, '20'), false]
    ] as const) {
      engine.walletLocalData.totalBalances[''] = balance
      const error: unknown = await engine
        .getMaxSpendable(spendInfo('0'))
        .catch((error: unknown) => error)
      assert.instanceOf(error, Error)
      assert.strictEqual(
        error.message.includes('Unable to estimate gas limit'),
        isEstimateError
      )
      assert.strictEqual(
        error.name === 'InsufficientFundsError',
        !isEstimateError
      )
    }
  })

  it('stops waiting when servers throttle the estimate', async function () {
    const node = new FakeNode()
    node.isThrottled = true
    assert.strictEqual(await quotedGas(await makeEngine(node)), FALLBACK_LIMIT)
  })

  it('blames the balance for an amount no estimate would fit', async function () {
    const node = new FakeNode()
    const engine = await makeEngine(node)
    for (const estimate of [ESTIMATE, undefined]) {
      node.replies.eth_estimateGas = estimate
      const error = await spendError(engine, BALANCE)
      assert.strictEqual(error.name, 'InsufficientFundsError')
    }
  })
})

describe('Gas limit for a BAT transfer', function () {
  // Loading the inner plugin compiles it, which can outrun mocha's default:
  this.timeout(30000)

  it('follows the estimate for the recipient', async function () {
    const tokenId = '0d8775f648430679a709e98d2b0cb6250d2887ef'
    const node = new FakeNode()
    node.replies.eth_getCode = '0x6001'
    const engine = await makeEvmTestEngine({
      fetch: node.fetch,
      nativeBalance: BALANCE,
      pluginId: 'ethereum',
      publicKey: WALLET
    })
    await engine.changeEnabledTokenIds([tokenId])
    engine.walletLocalData.totalBalances[tokenId] = BALANCE

    const spendInfo: EdgeSpendInfo = {
      tokenId,
      spendTargets: [{ publicAddress: RECIPIENT, nativeAmount: '1' }]
    }

    // A first-time holder, measured on Sepolia, which already charges the
    // EIP-2780 prices, then a recipient that already holds BAT:
    let fee = '0'
    for (const estimate of [142191, 35000]) {
      node.replies.eth_estimateGas = decimalToHex(estimate.toString())
      const transaction = await engine.makeSpend(spendInfo)
      assert.strictEqual(
        transaction.otherParams?.gas,
        (2 * estimate).toString()
      )
      fee = transaction.parentNetworkFee ?? '0'
    }

    // This balance pays for the last transfer but not for the fallback limit:
    engine.walletLocalData.totalBalances[''] = fee
    node.replies.eth_estimateGas = undefined
    const error: unknown = await engine
      .makeSpend(spendInfo)
      .catch((error: unknown) => error)
    assert.instanceOf(error, Error)
    assert.include(error.message, 'Unable to estimate gas limit')
  })
})

describe('Max amount on an OP-stack chain', function () {
  // Loading the inner plugin compiles it, which can outrun mocha's default:
  this.timeout(30000)

  it('gives overlapping sends of a max amount the same fee', async function () {
    const node = new FakeNode()
    node.replies.eth_estimateGas = decimalToHex('21000')
    node.replies.eth_getBalance = decimalToHex(BALANCE)
    const engine = await makeEvmTestEngine({
      fetch: node.fetch,
      nativeBalance: BALANCE,
      pluginId: 'base',
      publicKey: WALLET
    })
    const spendInfo = (nativeAmount: string): EdgeSpendInfo => ({
      tokenId: null,
      spendTargets: [{ publicAddress: RECIPIENT, nativeAmount }]
    })
    const max = await engine.getMaxSpendable(spendInfo('0'))

    // Hold the second call's base fee lookup until the first call is done:
    const { getBaseFeePerGas } = engine.ethNetwork
    let lookups = 0
    engine.ethNetwork.getBaseFeePerGas = async () => {
      if (++lookups === 2) await first
      return await getBaseFeePerGas()
    }
    const first = engine.makeSpend(spendInfo(max))
    const second = engine.makeSpend(spendInfo(max))

    assert.strictEqual((await second).networkFee, (await first).networkFee)
  })
})
