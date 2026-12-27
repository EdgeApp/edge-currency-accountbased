import { assert } from 'chai'
import type { EdgeSpendInfo } from 'edge-core-js'
import { describe, it } from 'mocha'

import { decimalToHex } from '../../src/common/utils'
import { FakeNode, makeEvmTestEngine } from './evmTestEngine'

const WALLET = '0x0000000000000000000000000000000000000001'
const RECIPIENT = '0x0000000000000000000000000000000000000002'
const BALANCE = '1000000000000000000'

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
