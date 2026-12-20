/**
 * Live contract test: a transfer that creates an account costs more than
 * 21,000 gas on a chain running EIP-2780, and the engine's limit covers it.
 *
 * Service: the Sepolia JSON-RPC servers in sepoliaInfo.ts (eth_getCode,
 * eth_getBalance, eth_estimateGas). Read-only, nothing is signed or sent.
 * Env vars: none.
 * Catalog: "Nodes disagree on one gas estimate". A failing new-address case
 * means the estimates left the 200,001 to 210,000 range, or no server
 * answered and the engine used its 300,000 fallback.
 */
import { assert } from 'chai'
import { ethers } from 'ethers'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { makeEvmTestEngine } from './evmTestEngine'

// Public addresses that hold Sepolia ETH and have no code. Nodes refuse to
// estimate a transfer from an address that cannot pay for it.
const FUNDED_SENDER = '0x6Cc9397c3B38739daCbfaA68EaD5F5D77Ba5F455'
const FUNDED_RECIPIENT = '0x000000000000000000000000000000000000dEaD'

describe('Sepolia gas limit for a native transfer', function () {
  // Several configured servers never answer, and each can hold a call for 5s:
  this.timeout(120000)

  async function quotedGas(publicAddress: string): Promise<string | undefined> {
    const engine = await makeEvmTestEngine({
      fetch,
      nativeBalance: '1000000000000000000',
      pluginId: 'sepolia',
      publicKey: FUNDED_SENDER
    })
    const transaction = await engine.makeSpend({
      tokenId: null,
      spendTargets: [{ publicAddress, nativeAmount: '1' }]
    })
    return transaction.otherParams?.gas
  }

  it('keeps 21000 for an address that holds ETH', async function () {
    assert.strictEqual(await quotedGas(FUNDED_RECIPIENT), '21000')
  })

  it('covers account creation for a new address', async function () {
    const newAddress = ethers.utils.getAddress(
      ethers.utils.hexlify(ethers.utils.randomBytes(20))
    )
    assert.strictEqual(await quotedGas(newAddress), '210000')
  })
})
