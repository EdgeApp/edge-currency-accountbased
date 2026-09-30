/**
 * Live contract tests for the Hyperliquid info API and the HyperEVM RPC
 * servers. They only read public data and need no keys.
 */
import { assert } from 'chai'
import { asArray } from 'cleaners'
import { EdgeCorePluginOptions, makeFakeIo } from 'edge-core-js'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { hypercore } from '../../src/hypercore/hypercoreInfo'
import { HyperCoreTools } from '../../src/hypercore/HyperCoreTools'
import {
  asAccountActivationGasDelta,
  asAllMids,
  asLedgerDelta,
  asLedgerUpdate,
  asPreTransferCheck,
  asUserFill
} from '../../src/hypercore/hypercoreTypes'
import { fakeLog } from '../fake/fakeLog'

const USDC_BRIDGE = '0x2000000000000000000000000000000000000000'

/** An account HyperEVM activated, which later traded and bridged. */
const ACTIVATED_ADDRESS = '0x5a69a60ca8a4d189855b33bd9f1bbe71095c1039'

describe('HyperCore live API', function () {
  this.timeout(30000)

  const fakeIo = makeFakeIo()
  const io: any = { ...fakeIo, fetch, fetchCors: fetch }
  const opts: EdgeCorePluginOptions = {
    infoPayload: {},
    initOptions: {},
    io,
    log: fakeLog,
    nativeIo: {},
    pluginDisklet: fakeIo.disklet
  }
  let tools: HyperCoreTools
  before(async function () {
    tools = (await hypercore(opts).makeCurrencyTools()) as HyperCoreTools
  })

  it('charges an activation fee only for a new account', async function () {
    const source = ACTIVATED_ADDRESS
    const check = async (
      user: string
    ): Promise<ReturnType<typeof asPreTransferCheck>> =>
      await tools.fetchInfo(
        { type: 'preTransferCheck', user, source },
        asPreTransferCheck
      )
    const randomHex = Array.from({ length: 40 }, () =>
      Math.floor(Math.random() * 16).toString(16)
    ).join('')
    assert.equal(Number((await check(`0x${randomHex}`)).fee), 1)
    assert.equal(Number((await check(USDC_BRIDGE)).fee), 0)
  })

  it('lists the tokens and pairs the wallet relies on', async function () {
    const { tokens, universe } = await tools.getSpotMeta()
    const { feeTokenIds, nativeToken } = tools.networkInfo
    const hype = tokens.find(token => token.index === nativeToken.index)
    assert.equal(hype?.tokenId, nativeToken.contractAddress)
    for (const tokenId of feeTokenIds) {
      const token = tokens.find(token => token.tokenId === `0x${tokenId}`)
      assert.equal(token?.evmContract?.evm_extra_wei_decimals, -2, tokenId)
    }
    // This pair prices bridge fees:
    const pair = universe.find(pair => pair.name === '@107')
    assert.deepEqual(pair?.tokens, [nativeToken.index, 0])
    const mids = await tools.fetchInfo({ type: 'allMids' }, asAllMids)
    assert.isAbove(Number(mids['@107']), 0)
  })

  it('reads the gas price and balance checker on HyperEVM', async function () {
    assert.match(await tools.fetchEvmGasPrice(), /^\d+$/)
    const [usdc, missing] = await tools.fetchEvmBalances(
      USDC_BRIDGE,
      [0, 999999]
    )
    assert.match(usdc.total, /^\d+$/)
    assert.equal(missing.total, '0')
  })

  it('reports a receive that paid its own activation fee', async function () {
    const updates = await tools.fetchInfo(
      {
        type: 'userNonFundingLedgerUpdates',
        user: ACTIVATED_ADDRESS,
        startTime: 1787662484041
      },
      asArray(asLedgerUpdate)
    )
    const [activation, transfer] = updates
    assert.equal(activation.hash, transfer.hash)
    assert.deepEqual(asAccountActivationGasDelta(activation.delta), {
      type: 'accountActivationGas',
      amount: '1.0',
      token: 'USDT0'
    })
    const delta = asLedgerDelta(transfer.delta)
    assert.equal(delta.type, 'spotTransfer')
  })

  it('reads trade fills in time order', async function () {
    const fills = await tools.fetchInfo(
      { type: 'userFillsByTime', user: ACTIVATED_ADDRESS, startTime: 0 },
      asArray(asUserFill)
    )
    assert.isAbove(fills.length, 0)
    for (let i = 1; i < fills.length; ++i) {
      assert.isAtLeast(fills[i].time, fills[i - 1].time)
    }
  })
})
