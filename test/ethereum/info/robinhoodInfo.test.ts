import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  currencyInfo,
  networkInfo
} from '../../../src/ethereum/info/robinhoodInfo'

describe('Robinhood Chain info', function () {
  it('asks Etherscan before Blockscout', function () {
    assert.deepEqual(
      networkInfo.networkAdapterConfigs.map(config => config.type),
      ['alchemy', 'rpc', 'evmscan', 'blockscout']
    )
    const etherscan = networkInfo.networkAdapterConfigs[2]
    assert.deepEqual(etherscan, {
      type: 'evmscan',
      servers: ['https://api.etherscan.io'],
      internalTxsSupport: true
    })
  })

  it('links to Etherscan', function () {
    const address = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
    assert.equal(
      currencyInfo.addressExplorer.replace('%s', address),
      `https://robin.etherscan.io/address/${address}`
    )
    assert.equal(
      currencyInfo.transactionExplorer.replace('%s', '0xabc'),
      'https://robin.etherscan.io/tx/0xabc'
    )
  })
})
