import { div, mul } from 'biggystring'
import { asMaybe } from 'cleaners'
import {
  EdgeCurrencyInfo,
  EdgeFetchFunction,
  EdgeLog,
  JsonObject
} from 'edge-core-js/types'
import parse from 'url-parse'

import { fetchInfo } from '../../common/network'
import { hexToDecimal, pickRandom } from '../../common/utils'
import {
  GAS_PRICE_SANITY_CHECK,
  OPTIMAL_FEE_HIGH_MULTIPLIER,
  WEI_MULTIPLIER
} from '../ethereumConsts'
import { asEvmGasStation } from '../ethereumSchema'
import {
  asEthereumFees,
  asEvmScanGasResponseResult,
  asRpcResultString,
  EthereumBaseMultiplier,
  EthereumFees,
  EthereumInitOptions,
  EthereumNetworkInfo,
  EvmScanGasResponse
} from '../ethereumTypes'
import { calculateFeeForPriority } from '../feeAlgorithms/ethFeeHistory'
import { EvmScanAdapterConfig } from '../networkAdapters/EvmScanAdapter'
import {
  isBlockscoutProHost,
  isEtherscanHost,
  makeEvmScanUrl
} from '../networkAdapters/evmScanUrl'
import { RpcAdapterConfig } from '../networkAdapters/RpcAdapter'
import { describeFeeError } from './describeFeeError'

export const printFees = (log: EdgeLog, fees: EthereumBaseMultiplier): void => {
  const keys = Object.keys(fees)
  const feeLines: string[] = []
  for (const key of keys) {
    // @ts-expect-error
    const value = fees[key]
    if (typeof value === 'string')
      feeLines.push(`  ${key}: ${div(value, '1000000000', 18)} gwei`)
  }
  if (feeLines.length > 0) {
    log(feeLines.join('\n'))
  }
}

/** A source of gas prices, and its name for the log. */
export interface FeeProvider {
  name: string
  getFees: () => Promise<EthereumBaseMultiplier | undefined>
}
interface FeeProviderMap {
  infoFeeProvider: () => Promise<EthereumFees>
  externalFeeProviders: FeeProvider[]
}

export const FeeProviders = (
  fetch: EdgeFetchFunction,
  currencyInfo: EdgeCurrencyInfo,
  initOptions: EthereumInitOptions,
  log: EdgeLog,
  networkInfo: EthereumNetworkInfo
): FeeProviderMap => {
  // The names are literals, since a minified build renames the functions:
  const providers = [
    { name: 'FeeHistory', fetchFees: fetchFeesFromFeeHistory },
    { name: 'EvmScan', fetchFees: fetchFeesFromEvmScan },
    { name: 'EvmGasStation', fetchFees: fetchFeesFromEvmGasStation },
    { name: 'RPC', fetchFees: fetchFeesFromRpc }
  ]

  return {
    infoFeeProvider: async () =>
      await fetchFeesFromInfoServer(fetch, currencyInfo),
    externalFeeProviders: providers.map(({ name, fetchFees }) => ({
      name,
      getFees: async () =>
        await fetchFees(fetch, currencyInfo, initOptions, log, networkInfo)
    }))
  }
}

export const fetchFeesFromFeeHistory = async (
  fetch: EdgeFetchFunction,
  currencyInfo: EdgeCurrencyInfo,
  initOptions: EthereumInitOptions,
  log: EdgeLog,
  networkInfo: EthereumNetworkInfo
): Promise<EthereumBaseMultiplier | undefined> => {
  const { feeAlgorithm } = networkInfo
  if (feeAlgorithm?.type !== 'eth_feeHistory') return

  // Require EIP1559 to be enabled (the algorithm only works for EIP1559 chains
  // currently). TODO: Add support for non-EIP1559 chains (simply omit priority
  // fee calculations).
  if (networkInfo.supportsEIP1559 !== true) return

  const rpcConfig = networkInfo.networkAdapterConfigs.find(
    (config): config is RpcAdapterConfig => config.type === 'rpc'
  )
  if (rpcConfig == null) return

  try {
    // Calculate fees for each priority level using percentile-based approach
    const [lowResult, standardResult, highResult] = await Promise.all([
      calculateFeeForPriority(
        10,
        fetch,
        rpcConfig.servers,
        log,
        feeAlgorithm.blocksToAnalyze
      ),
      calculateFeeForPriority(
        50,
        fetch,
        rpcConfig.servers,
        log,
        feeAlgorithm.blocksToAnalyze
      ),
      calculateFeeForPriority(
        90,
        fetch,
        rpcConfig.servers,
        log,
        feeAlgorithm.blocksToAnalyze
      )
    ])

    const out = {
      lowFee: lowResult.maxFeePerGas,
      standardFeeLow: standardResult.maxFeePerGas,
      standardFeeHigh: standardResult.maxFeePerGas,
      highFee: highResult.maxFeePerGas
    }

    log(`fetchFeesFromFeeHistory: ${currencyInfo.pluginId}`)
    printFees(log, out)
    return out
  } catch (error) {
    log.warn(
      `fetchFeesFromFeeHistory failed: ${describeFeeError(error, initOptions)}`
    )
  }
}

export const fetchFeesFromRpc = async (
  fetch: EdgeFetchFunction,
  currencyInfo: EdgeCurrencyInfo,
  _initOptions: EthereumInitOptions,
  log: EdgeLog,
  networkInfo: EthereumNetworkInfo
): Promise<EthereumBaseMultiplier | undefined> => {
  const { networkAdapterConfigs, supportsEIP1559 = false } = networkInfo
  if (supportsEIP1559) return

  const rpcConfig = networkAdapterConfigs.find(
    (config): config is RpcAdapterConfig => config.type === 'rpc'
  )
  if (rpcConfig == null) return
  const rpcServers = rpcConfig.servers

  const server = pickRandom(rpcServers, 1)[0]

  const opts = {
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json'
    },
    method: 'POST',
    body: JSON.stringify({
      method: 'eth_gasPrice',
      params: [],
      id: 1,
      jsonrpc: '2.0'
    })
  }

  const fetchResponse = await fetch(server, opts)
  if (!fetchResponse.ok) {
    const text = await fetchResponse.text()
    throw new Error(
      `fetchFeesFromRpc fetch error: ${fetchResponse.status} from ${
        parse(server).hostname
      }: ${text}`
    )
  }

  const json = await fetchResponse.json()
  const rpcGasResponse = asMaybe(asRpcResultString)(json)

  if (rpcGasResponse == null) {
    throw new Error(
      `fetchFeesFromRpc ${
        parse(server).hostname
      } returned invalid json: ${JSON.stringify(json)}`
    )
  }

  const { result } = rpcGasResponse
  const gasPrice = hexToDecimal(result)

  const out = {
    lowFee: mul(gasPrice, '1'),
    standardFeeLow: mul(gasPrice, '1.06'),
    standardFeeHigh: mul(gasPrice, '1.12'),
    highFee: mul(gasPrice, '1.25')
  }
  log(`fetchFeesFromRpc: ${currencyInfo.pluginId}`)
  printFees(log, out)
  return out
}

// This method is deprecated for ETH and other chains that hard forked to EIP 1559
export const fetchFeesFromEvmScan = async (
  fetch: EdgeFetchFunction,
  currencyInfo: EdgeCurrencyInfo,
  initOptions: EthereumInitOptions,
  log: EdgeLog,
  networkInfo: EthereumNetworkInfo
): Promise<EthereumBaseMultiplier | undefined> => {
  const { networkAdapterConfigs } = networkInfo

  const evmScanConfig = networkAdapterConfigs.find(
    (config): config is EvmScanAdapterConfig =>
      config.type === 'evmscan' && config.gastrackerSupport === true
  )
  if (evmScanConfig == null) return

  // Only a server that issued one of the app's scan keys is asked: every
  // other gastracker host would either receive a key it did not issue or
  // answer a keyless request with an error.
  const keyedServers = (evmScanConfig.servers ?? []).filter(
    server => isEtherscanHost(server) || isBlockscoutProHost(server)
  )
  if (keyedServers.length === 0) return

  const server = pickRandom(keyedServers, 1)[0]
  const scanApiKey = getEvmScanApiKey(initOptions, server)
  if (scanApiKey == null) return

  const apiKey = `&apikey=${
    Array.isArray(scanApiKey) ? pickRandom(scanApiKey, 1)[0] : scanApiKey
  }`
  const url = makeEvmScanUrl(
    server,
    '?module=gastracker&action=gasoracle',
    networkInfo.chainParams.chainId
  )

  const fetchResponse = await fetch(`${url}${apiKey}`)
  if (!fetchResponse.ok) {
    throw new Error(
      `EvmScan fetch error: ${fetchResponse.status} from ${
        parse(server).hostname
      }`
    )
  }

  const esGasResponse: EvmScanGasResponse = await fetchResponse.json()
  const isRateLimited = esGasResponse.message.includes('NOTOK')
  const isValid = esGasResponse != null && !isRateLimited

  if (!isValid) {
    // Etherscan refuses with `NOTOK` and puts its reason in `result`:
    const { message, result } = esGasResponse
    const reason = typeof result === 'string' ? `: ${result}` : ''
    throw new Error(
      `fetchFeesFromEvmScan unrecognized response message: ${message}${reason}`
    )
  }

  const { SafeGasPrice, ProposeGasPrice, FastGasPrice } =
    asEvmScanGasResponseResult(esGasResponse.result)
  const newSafeLow = parseFloat(SafeGasPrice)
  let newAverage = parseFloat(ProposeGasPrice)
  let newFast = parseFloat(FastGasPrice)

  // Correct inconsistencies, convert values
  if (newAverage <= newSafeLow) newAverage = newSafeLow + 1
  if (newFast <= newAverage) newFast = newAverage + 1

  const lowFee = `${newSafeLow * WEI_MULTIPLIER}`
  const standardFeeLow = `${((newSafeLow + newAverage) / 2) * WEI_MULTIPLIER}`
  const standardFeeHigh = `${newFast * WEI_MULTIPLIER}`
  const highFee = `${(newFast * WEI_MULTIPLIER) / OPTIMAL_FEE_HIGH_MULTIPLIER}`

  const out = { lowFee, standardFeeLow, standardFeeHigh, highFee }
  log(`fetchFeesFromEvmScan: ${currencyInfo.pluginId}`)
  printFees(log, out)
  return out
}

export const fetchFeesFromEvmGasStation = async (
  fetch: EdgeFetchFunction,
  currencyInfo: EdgeCurrencyInfo,
  initOptions: EthereumInitOptions,
  log: EdgeLog,
  networkInfo: EthereumNetworkInfo
): Promise<EthereumBaseMultiplier | undefined> => {
  const { evmGasStationUrl } = networkInfo
  if (evmGasStationUrl == null) return

  // The key is optional. A gas station that answers without one stays this
  // chain's live fee source when the app supplies no key.
  const gasStationApiKey =
    getGasStationApiKey(initOptions, currencyInfo, log) ?? ''
  const apiKeyParams =
    gasStationApiKey !== '' ? `?api-key=${gasStationApiKey}` : ''
  const result = await fetch(`${evmGasStationUrl}${apiKeyParams}`)
  if (!result.ok) {
    throw new Error(
      `EvmGasStation fetch error: ${result.status} from ${
        parse(evmGasStationUrl).hostname
      }`
    )
  }
  const jsonObj = await result.json()

  const fees = asEvmGasStation(currencyInfo.pluginId, jsonObj)

  // Sanity checks
  if (fees.safeLow <= 0 || fees.safeLow > GAS_PRICE_SANITY_CHECK) {
    throw new Error('Invalid safeLow value from Gas Station')
  }
  if (fees.average < 1 || fees.average > GAS_PRICE_SANITY_CHECK) {
    throw new Error('Invalid average value from Gas Station')
  }
  if (fees.fast < 1 || fees.fast > GAS_PRICE_SANITY_CHECK) {
    throw new Error('Invalid fastest value from Gas Station')
  }
  if (fees.fastest < 1 || fees.fastest > GAS_PRICE_SANITY_CHECK) {
    throw new Error('Invalid fastest value from Gas Station')
  }

  // Correct inconsistencies, set gas prices
  if (fees.average <= fees.safeLow) fees.average = fees.safeLow + 1
  if (fees.fast <= fees.average) fees.fast = fees.average + 1
  if (fees.fastest <= fees.fast) fees.fastest = fees.fast + 1

  let lowFee = fees.safeLow
  let standardFeeLow = fees.fast
  let standardFeeHigh = ((fees.fast + fees.fastest) * 0.5 + fees.fastest) * 0.5
  let highFee = standardFeeHigh > fees.fastest ? standardFeeHigh : fees.fastest

  lowFee = Math.round(lowFee) * WEI_MULTIPLIER
  standardFeeLow = Math.round(standardFeeLow) * WEI_MULTIPLIER
  standardFeeHigh = Math.round(standardFeeHigh) * WEI_MULTIPLIER
  highFee = Math.round(highFee) * WEI_MULTIPLIER

  const out = {
    lowFee: lowFee.toString(),
    standardFeeLow: standardFeeLow.toString(),
    standardFeeHigh: standardFeeHigh.toString(),
    highFee: highFee.toString()
  }
  log(`fetchFeesFromEvmGasStation: ${currencyInfo.pluginId}`)
  printFees(log, out)
  return out
}

export const fetchFeesFromInfoServer = async (
  fetch: EdgeFetchFunction,
  { pluginId }: EdgeCurrencyInfo,
  opts: { timeout?: number } = {}
): Promise<EthereumFees> => {
  const result = await fetchInfo(
    `v1/networkFees/${pluginId}`,
    undefined,
    opts.timeout,
    fetch
  )
  if (!result.ok) {
    throw new Error(`Info server fetch error: ${result.status}`)
  }
  const json = await result.json()
  return asEthereumFees(json)
}

/**
 * The scan API key for `serverUrl`, or `undefined` when no key belongs to it.
 *
 * A key goes only to the host that issued it: `etherscanApiKey` to Etherscan
 * and `blockscoutApiKey` to Blockscout's hosted API. Every other scan server
 * (Routescan, a chain's own explorer, a self-hosted Blockscout) gets no key,
 * since sending one hands a credential to a third party. The app's
 * `env.json` schema fills an unset key with an empty string or an empty list
 * rather than leaving it out, so all three shapes mean no key.
 */
export const getEvmScanApiKey = (
  initOptions: JsonObject,
  serverUrl: string
): string | string[] | undefined => {
  if (isEtherscanHost(serverUrl)) {
    const etherscanApiKey = asScanApiKey(initOptions.etherscanApiKey)
    if (etherscanApiKey == null)
      throw new Error(`Missing etherscanApiKey for etherscan.io`)
    return etherscanApiKey
  }

  // Blockscout's hosted API has its own key, never `evmScanApiKey`: that
  // option holds a chain's Etherscan keys and one is picked at random per
  // request, so a key for this host mixed in there would be skipped on most
  // calls. A missing key leaves the request unauthenticated, which the host
  // answers 402; `BlockscoutAdapter` drops the server rather than let that
  // happen.
  if (isBlockscoutProHost(serverUrl)) {
    return asScanApiKey(initOptions.blockscoutApiKey)
  }
}

/** A configured scan key, or `undefined` for an unset, empty or bad one. */
const asScanApiKey = (value: unknown): string | string[] | undefined => {
  if (typeof value === 'string') return value === '' ? undefined : value
  if (!Array.isArray(value)) return
  const keys = value.filter(
    (key): key is string => typeof key === 'string' && key !== ''
  )
  return keys.length > 0 ? keys : undefined
}

// Backwards compatibility with deprecated ethgasstation api keys
export const getGasStationApiKey = (
  initOptions: JsonObject,
  info: EdgeCurrencyInfo,
  log: EdgeLog
): string | undefined => {
  const { gasStationApiKey, ethGasStationApiKey } = initOptions
  if (gasStationApiKey != null) return gasStationApiKey
  const { currencyCode } = info
  if (currencyCode === 'ETH' && ethGasStationApiKey != null) {
    log.warn(
      "INIT OPTION 'ethGasStationApiKey' IS DEPRECATED. USE 'gasStationApiKey' INSTEAD"
    )
    return ethGasStationApiKey
  }
}
