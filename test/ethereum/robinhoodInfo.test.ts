import { assert } from 'chai'
import fs from 'fs'
import { describe, it } from 'mocha'
import path from 'path'

import {
  currencyInfo,
  networkInfo
} from '../../src/ethereum/info/robinhoodInfo'

describe('robinhoodInfo', function () {
  it('lists Etherscan between RPC and Blockscout', function () {
    const configs = networkInfo.networkAdapterConfigs
    assert.deepEqual(
      configs.map(config => config.type),
      ['alchemy', 'rpc', 'evmscan', 'blockscout']
    )

    const evmscan = configs[2]
    if (evmscan.type !== 'evmscan') throw new Error('Expected evmscan')
    assert.deepEqual(evmscan.servers, ['https://api.etherscan.io'])
    assert.strictEqual(evmscan.servesInternalTxs, true)

    const blockscout = configs[3]
    if (blockscout.type !== 'blockscout') {
      throw new Error('Expected blockscout')
    }
    assert.deepEqual(blockscout.servers, [
      'https://api.blockscout.com',
      'https://robinhoodchain.blockscout.com'
    ])
  })

  it('links the explorer to robin.etherscan.io', function () {
    assert.strictEqual(
      currencyInfo.addressExplorer,
      'https://robin.etherscan.io/address/%s'
    )
    assert.strictEqual(
      currencyInfo.transactionExplorer,
      'https://robin.etherscan.io/tx/%s'
    )
  })

  it('is the only chain that sets servesInternalTxs', function () {
    const infoDir = path.join(__dirname, '../../src/ethereum/info')
    const files = fs
      .readdirSync(infoDir)
      .filter(name => name.endsWith('.ts'))
      .filter(name =>
        // The property form, so a comment that names the flag does not count
        /\bservesInternalTxs\s*:/.test(
          fs.readFileSync(path.join(infoDir, name), 'utf8')
        )
      )
    assert.deepEqual(files, ['robinhoodInfo.ts'])
  })
})
