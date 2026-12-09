import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  currencyInfo,
  networkInfo
} from '../../src/ethereum/info/robinhoodInfo'

describe('Robinhood Chain info', function () {
  it('asks Etherscan for internal transactions ahead of Blockscout', function () {
    const types = networkInfo.networkAdapterConfigs.map(config => config.type)
    assert.deepEqual(types, ['alchemy', 'rpc', 'evmscan', 'blockscout'])

    const evmscan = networkInfo.networkAdapterConfigs[2]
    if (evmscan.type !== 'evmscan') throw new Error('Expected evmscan')
    assert.isTrue(evmscan.internalTxsSource)
    assert.deepEqual(evmscan.servers, ['https://api.etherscan.io'])
  })

  it('links to the Etherscan explorer', function () {
    assert.equal(
      currencyInfo.addressExplorer,
      'https://robin.etherscan.io/address/%s'
    )
    assert.equal(
      currencyInfo.transactionExplorer,
      'https://robin.etherscan.io/tx/%s'
    )
  })
})
