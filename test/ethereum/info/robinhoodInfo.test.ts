import { assert } from 'chai'
import { EdgeCurrencyInfo } from 'edge-core-js/types'
import { readdirSync } from 'fs'
import { describe, it } from 'mocha'
import { join } from 'path'

import { asEthereumInfoPayload } from '../../../src/ethereum/ethereumTypes'
import { currencyInfo } from '../../../src/ethereum/info/robinhoodInfo'

interface AdapterConfig {
  type: string
  internalTxsSource?: boolean
  servers?: string[]
}

function adapterConfigs(info: EdgeCurrencyInfo): AdapterConfig[] {
  const settings = info.defaultSettings as {
    otherSettings: { networkAdapterConfigs: AdapterConfig[] }
  }
  return settings.otherSettings.networkAdapterConfigs
}

describe('Robinhood Chain info', function () {
  it('asks Etherscan for internal transactions before Blockscout', function () {
    const types = adapterConfigs(currencyInfo).map(config => config.type)
    assert.deepEqual(types, ['alchemy', 'rpc', 'evmscan', 'blockscout'])

    const etherscan = adapterConfigs(currencyInfo)[2]
    assert.isTrue(etherscan.internalTxsSource)
    assert.deepEqual(etherscan.servers, ['https://api.etherscan.io'])
  })

  it('links to Etherscan', function () {
    assert.equal(
      currencyInfo.addressExplorer,
      'https://robin.etherscan.io/address/%s'
    )
    assert.equal(
      currencyInfo.transactionExplorer,
      'https://robin.etherscan.io/tx/%s'
    )
  })

  it('keeps the flag through an info-server payload', function () {
    const payload = asEthereumInfoPayload({
      networkAdapterConfigs: adapterConfigs(currencyInfo)
    })
    const flags = payload.networkAdapterConfigs?.map(
      config => config.internalTxsSource
    )
    assert.deepEqual(flags, [undefined, undefined, true, undefined])
  })

  it('is the only chain that sets internalTxsSource', async function () {
    const infoDir = join(__dirname, '../../../src/ethereum/info')
    const flagged: string[] = []
    for (const file of readdirSync(infoDir)) {
      if (!file.endsWith('Info.ts')) continue
      const exports: { currencyInfo?: EdgeCurrencyInfo } = await import(
        join(infoDir, file)
      )
      if (exports.currencyInfo?.defaultSettings == null) continue
      const configs = adapterConfigs(exports.currencyInfo)
      if (configs.some(config => config.internalTxsSource === true)) {
        flagged.push(exports.currencyInfo.pluginId)
      }
    }
    assert.deepEqual(flagged, ['robinhood'])
  })
})
