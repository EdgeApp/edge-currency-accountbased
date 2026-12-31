import { assert } from 'chai'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'

import { fetchFeesFromInfoServer } from '../../src/ethereum/fees/feeProviders'
import { currencyInfo as ftmCurrencyInfo } from '../../src/ethereum/info/fantomInfo'

// TODO: Loop for all plugins
describe(`FTM Network Fees`, function () {
  it('Validate Info Server Fees', async function () {
    // The request tries the second info server after 5 seconds, so one stalled
    // server must not use up the whole limit.
    this.timeout(15000)
    const fees = await fetchFeesFromInfoServer(fetch, ftmCurrencyInfo, {
      timeout: 5000
    })
    validateGasPrices(fees.default.gasPrice, true)
    // Info server should provide gas limit as well
    assert.equal(fees.default.gasLimit?.regularTransaction, '21000')
    assert.equal(fees.default.gasLimit?.tokenTransaction, '300000')
  })
})

// @ts-expect-error
// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
const validateGasPrices = (gasPrice, isInfoServer = false) => {
  const lowFee = parseInt(gasPrice.lowFee)
  const standardFeeLow = parseInt(gasPrice.standardFeeLow)
  const standardFeeHigh = parseInt(gasPrice.standardFeeHigh)
  const highFee = parseInt(gasPrice.highFee)
  const standardFeeLowAmount = parseInt(gasPrice.standardFeeLowAmount)
  const standardFeeHighAmount = parseInt(gasPrice.standardFeeHighAmount)

  // Check existence of required values
  assert.isNotNaN(gasPrice)
  assert.isNotNaN(lowFee)
  assert.isNotNaN(standardFeeLow)
  assert.isNotNaN(standardFeeHigh)
  assert.isNotNaN(highFee)

  // Check value ordering
  assert.isTrue(lowFee < standardFeeLow)
  assert.isTrue(standardFeeLow < standardFeeHigh)
  assert.isTrue(standardFeeHigh <= highFee)

  // Info server should fill out everything
  if (isInfoServer) {
    assert.isNotNaN(standardFeeLowAmount)
    assert.isNotNaN(standardFeeHighAmount)
    assert.isTrue(standardFeeLowAmount < standardFeeHighAmount)
  }
}
