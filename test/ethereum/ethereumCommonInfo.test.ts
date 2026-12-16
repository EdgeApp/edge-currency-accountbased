import { assert } from 'chai'
import { describe, it } from 'mocha'

import {
  asEthereumInfoPayload,
  EthereumInfoPayload,
  EthereumNetworkInfo
} from '../../src/ethereum/ethereumTypes'
import { hasEvmTokenDetection } from '../../src/ethereum/info/ethereumCommonInfo'
import { NetworkAdapterConfig } from '../../src/ethereum/networkAdapters/networkAdapterTypes'

function makeNetworkInfo(
  networkAdapterConfigs: NetworkAdapterConfig[]
): EthereumNetworkInfo {
  // Only the adapter list matters to the helper:
  const networkInfo: Partial<EthereumNetworkInfo> = { networkAdapterConfigs }
  return networkInfo as EthereumNetworkInfo
}

describe('hasEvmTokenDetection', function () {
  it('accepts an RPC adapter with a balance-checker contract', function () {
    const networkInfo = makeNetworkInfo([
      { type: 'evmscan', servers: ['https://api.etherscan.io'] },
      {
        type: 'rpc',
        servers: ['https://rpc.example'],
        ethBalCheckerContract: '0xb1f8e55c7f64d203c1400b9d8555d050f94adf39'
      }
    ])
    assert.isTrue(hasEvmTokenDetection(networkInfo))
  })

  it('rejects an Alchemy adapter alone, which needs an API key', function () {
    const networkInfo = makeNetworkInfo([
      { type: 'rpc', servers: ['https://rpc.example'] },
      {
        type: 'alchemy',
        servers: ['https://eth-mainnet.g.alchemy.com/v2/{{alchemyApiKey}}']
      }
    ])
    assert.isFalse(hasEvmTokenDetection(networkInfo))
  })

  it('rejects RPC adapters without a balance-checker contract', function () {
    const networkInfo = makeNetworkInfo([
      { type: 'rpc', servers: ['https://rpc.example'] },
      { type: 'evmscan', servers: ['https://api.etherscan.io'] }
    ])
    assert.isFalse(hasEvmTokenDetection(networkInfo))
  })

  it('reads the adapters of an info payload over the built-in ones', function () {
    const checker: NetworkAdapterConfig = {
      type: 'rpc',
      servers: ['https://rpc.example'],
      ethBalCheckerContract: '0xb1f8e55c7f64d203c1400b9d8555d050f94adf39'
    }
    const plain: NetworkAdapterConfig = {
      type: 'rpc',
      servers: ['https://rpc.example']
    }
    const payload = (
      networkAdapterConfigs?: NetworkAdapterConfig[]
    ): EthereumInfoPayload => asEthereumInfoPayload({ networkAdapterConfigs })

    const networkInfo = makeNetworkInfo([checker])
    assert.isFalse(hasEvmTokenDetection(networkInfo, payload([plain])))
    assert.isTrue(hasEvmTokenDetection(networkInfo, payload()))
    assert.isTrue(
      hasEvmTokenDetection(makeNetworkInfo([plain]), payload([checker]))
    )
  })

  it('rejects an empty adapter list', function () {
    assert.isFalse(hasEvmTokenDetection(makeNetworkInfo([])))
  })
})
