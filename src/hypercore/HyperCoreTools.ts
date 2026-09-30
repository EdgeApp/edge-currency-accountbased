import { div } from 'biggystring'
import { entropyToMnemonic, validateMnemonic } from 'bip39'
import { Buffer } from 'buffer'
import {
  asEither,
  asMaybe,
  asNumber,
  asObject,
  asString,
  Cleaner
} from 'cleaners'
import {
  EdgeCurrencyInfo,
  EdgeCurrencyTools,
  EdgeEncodeUri,
  EdgeGetTokenDetailsFilter,
  EdgeIo,
  EdgeMetaToken,
  EdgeParsedUri,
  EdgeToken,
  EdgeTokenMap,
  EdgeWalletInfo,
  JsonObject
} from 'edge-core-js/types'
import EthereumUtil from 'ethereumjs-util'
import { ethers } from 'ethers'

import { evmMnemonicToHex } from '../common/evmMnemonic'
import { PluginEnvironment } from '../common/innerPlugin'
import { asyncWaterfall, timeout } from '../common/promiseUtils'
import { validateToken } from '../common/tokenHelpers'
import { asSafeCommonWalletInfo } from '../common/types'
import { encodeUriCommon, parseUriCommon } from '../common/uriHelpers'
import {
  getLegacyDenomination,
  hexToDecimal,
  mergeDeeply,
  shuffleArray
} from '../common/utils'
import {
  asHyperCorePrivateKeys,
  asHyperCoreTokenLocation,
  asSpotMeta,
  HyperCoreInfoPayload,
  HyperCoreNetworkInfo,
  HyperCoreSpotMeta,
  HyperCoreSpotToken,
  HyperCoreTokenLocation
} from './hypercoreTypes'

const REQUEST_TIMEOUT_MS = 10000

/** Error replies can be whole web pages. */
const MAX_ERROR_LENGTH = 200

/** HyperCore wallets derive their keys on the Ethereum path. */
const HD_PATH_COIN_TYPE = 60

/** Token deployments are rare, so the token list is refreshed hourly. */
const SPOT_META_TTL_MS = 60 * 60 * 1000

/** How soon a token missing from the list may trigger another refresh. */
const SPOT_META_RETRY_MS = 5 * 60 * 1000

const BALANCE_CHECKER_ABI = [
  'function balances(address[] users, uint64[] tokens) view returns (uint256[] totals, uint256[] holds)'
]

export interface HyperCoreSpotBalance {
  index: number
  total: string
  hold: string
}

interface HttpReply {
  ok: boolean
  status: number
  text: string
}

export class HyperCoreTools implements EdgeCurrencyTools {
  io: EdgeIo
  builtinTokens: EdgeTokenMap
  currencyInfo: EdgeCurrencyInfo
  initOptions: JsonObject

  private readonly env: PluginEnvironment<HyperCoreNetworkInfo>
  private spotMeta?: { date: number; meta: Promise<HyperCoreSpotMeta> }
  private readonly checker = new ethers.utils.Interface(BALANCE_CHECKER_ABI)

  constructor(env: PluginEnvironment<HyperCoreNetworkInfo>) {
    const { builtinTokens, currencyInfo, initOptions, io } = env
    this.env = env
    this.io = io
    this.currencyInfo = currencyInfo
    this.builtinTokens = builtinTokens
    this.initOptions = initOptions
  }

  /**
   * Read through `env`, since `updateInfoPayload` replaces the network info
   * after the tools are constructed.
   */
  get networkInfo(): HyperCoreNetworkInfo {
    return this.env.networkInfo
  }

  //
  // Network
  //

  /** The time limit covers the body too, which can stall by itself. */
  private async post(url: string, body: unknown): Promise<HttpReply> {
    const request = async (): Promise<HttpReply> => {
      const response = await this.io.fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
      const { ok, status } = response
      return { ok, status, text: await response.text() }
    }
    return await timeout(
      request(),
      REQUEST_TIMEOUT_MS,
      new Error(`HyperCore request timed out: ${url}`)
    )
  }

  private async postJson(url: string, body: unknown): Promise<unknown> {
    const { ok, status, text } = await this.post(url, body)
    if (!ok) {
      throw new Error(
        `HyperCore ${url} ${status}: ${text.slice(0, MAX_ERROR_LENGTH)}`
      )
    }
    return JSON.parse(text)
  }

  async fetchInfo<T>(body: JsonObject, cleaner: Cleaner<T>): Promise<T> {
    const { apiServers } = this.networkInfo
    if (apiServers.length === 0) {
      throw new Error('No HyperCore API servers configured')
    }
    return await asyncWaterfall(
      shuffleArray([...apiServers]).map(
        server => async () =>
          cleaner(await this.postJson(`${server}/info`, body))
      )
    )
  }

  /**
   * Submits a signed action. Not retried on other servers: an action is only
   * valid once per nonce, and the first server's error is the useful one.
   * An HTTP refusal comes back as an `err` reply, the same as a refusal in a
   * successful response. Any error thrown here leaves the outcome unknown.
   */
  async postExchange(body: JsonObject): Promise<unknown> {
    const [server] = this.networkInfo.apiServers
    if (server == null) throw new Error('No HyperCore API servers configured')
    const reply = await this.post(`${server}/exchange`, body)
    const { ok, status } = reply
    if (ok) return JSON.parse(reply.text)
    const text = `${status} ${reply.text.slice(0, MAX_ERROR_LENGTH)}`
    // A gateway sends 408 when it gave up on a request it did pass on:
    if (status >= 400 && status < 500 && status !== 408) {
      return { status: 'err', response: text }
    }
    throw new Error(`HyperCore ${server}/exchange ${text}`)
  }

  /** Asks the HyperEVM RPC servers until one answers. */
  private async callEvm<T>(
    method: string,
    params: unknown[],
    parse: (result: string) => T
  ): Promise<T> {
    const { evmRpcServers } = this.networkInfo
    if (evmRpcServers.length === 0) {
      throw new Error('No HyperEVM RPC servers configured')
    }
    return await asyncWaterfall(
      shuffleArray([...evmRpcServers]).map(server => async () => {
        const reply = asRpcReply(
          await this.postJson(server, { jsonrpc: '2.0', id: 1, method, params })
        )
        if ('error' in reply) {
          const { code, message } = reply.error
          throw new Error(`HyperEVM ${method} error ${code}: ${message}`)
        }
        return parse(reply.result)
      })
    )
  }

  /** HyperEVM gas price in wei. */
  async fetchEvmGasPrice(): Promise<string> {
    return await this.callEvm('eth_gasPrice', [], hexToDecimal)
  }

  /**
   * Reads spot balances through the HyperEVM balance checker. HyperCore
   * returns zero for token indexes that do not exist.
   */
  async fetchEvmBalances(
    user: string,
    indexes: number[]
  ): Promise<HyperCoreSpotBalance[]> {
    const data = this.checker.encodeFunctionData('balances', [[user], indexes])
    return await this.callEvm(
      'eth_call',
      [{ to: this.networkInfo.balanceCheckerContract, data }, 'latest'],
      result => {
        const [totals, holds] = this.checker.decodeFunctionResult(
          'balances',
          result
        )
        return indexes.map((index, i) => ({
          index,
          total: totals[i].toString(),
          hold: holds[i].toString()
        }))
      }
    )
  }

  //
  // Tokens
  //

  async getSpotMeta(maxAgeMs = SPOT_META_TTL_MS): Promise<HyperCoreSpotMeta> {
    const now = Date.now()
    if (this.spotMeta == null || now - this.spotMeta.date > maxAgeMs) {
      const meta = this.fetchInfo({ type: 'spotMeta' }, asSpotMeta)
      this.spotMeta = { date: now, meta }
      // Drop a failed fetch so the next caller retries:
      meta.catch(() => {
        if (this.spotMeta?.meta === meta) this.spotMeta = undefined
      })
    }
    return await this.spotMeta.meta
  }

  /**
   * Finds how the API names a token. Built-in tokens carry this in their
   * network location; custom tokens only have a token id, so they are looked
   * up in the spot token list. Returns nothing if the list lacks the token,
   * and throws if the list could not be read.
   */
  async getTokenLocation(
    token: EdgeToken | undefined
  ): Promise<HyperCoreTokenLocation | undefined> {
    if (token == null) return this.networkInfo.nativeToken
    const location = asMaybe(asHyperCoreTokenLocation)(token.networkLocation)
    if (location != null) return location

    const tokenId = normalizeTokenId(
      asObject({ contractAddress: asString })(token.networkLocation)
        .contractAddress
    )
    const find = (meta: HyperCoreSpotMeta): HyperCoreSpotToken | undefined =>
      meta.tokens.find(t => normalizeTokenId(t.tokenId) === tokenId)
    const spotToken =
      find(await this.getSpotMeta()) ??
      find(await this.getSpotMeta(SPOT_META_RETRY_MS))
    if (spotToken == null) return
    return {
      contractAddress: spotToken.tokenId,
      name: spotToken.name,
      index: spotToken.index,
      weiDecimals: spotToken.weiDecimals
    }
  }

  async getTokenDetails(
    filter: EdgeGetTokenDetailsFilter
  ): Promise<EdgeToken[]> {
    const { contractAddress } = filter
    if (contractAddress == null || !isTokenId(contractAddress)) return []
    const tokenId = normalizeTokenId(contractAddress)
    if (this.isNativeTokenId(tokenId)) return []
    const meta = await this.getSpotMeta()
    const spotToken = meta.tokens.find(
      t => normalizeTokenId(t.tokenId) === tokenId
    )
    if (spotToken == null) return []
    return [
      {
        currencyCode: spotToken.name,
        denominations: [
          {
            multiplier: '1' + '0'.repeat(spotToken.weiDecimals),
            name: spotToken.name
          }
        ],
        displayName: spotToken.fullName ?? spotToken.name,
        // The app edits these fields as text, so leave the numeric index out.
        // `getTokenLocation` finds the rest by token id.
        networkLocation: { contractAddress: spotToken.tokenId }
      }
    ]
  }

  async getTokenId(token: EdgeToken): Promise<string> {
    validateToken(token)
    const { contractAddress } = asObject({ contractAddress: asString })(
      token.networkLocation
    )
    if (!isTokenId(contractAddress)) {
      throw new Error('ErrorInvalidContractAddress')
    }
    const tokenId = normalizeTokenId(contractAddress)
    if (this.isNativeTokenId(tokenId)) {
      throw new Error('ErrorInvalidContractAddress')
    }
    return tokenId
  }

  /** HYPE has a token id too, but the wallet holds it as its own currency. */
  private isNativeTokenId(tokenId: string): boolean {
    const { nativeToken } = this.networkInfo
    return normalizeTokenId(nativeToken.contractAddress) === tokenId
  }

  //
  // Keys
  //

  async getDisplayPrivateKey(
    privateWalletInfo: EdgeWalletInfo
  ): Promise<string> {
    const { pluginId } = this.currencyInfo
    const keys = asHyperCorePrivateKeys(pluginId)(privateWalletInfo.keys)
    return keys.mnemonic ?? keys.privateKey
  }

  async getDisplayPublicKey(publicWalletInfo: EdgeWalletInfo): Promise<string> {
    const { keys } = asSafeCommonWalletInfo(publicWalletInfo)
    return keys.publicKey
  }

  /**
   * Accepts a mnemonic or a raw secp256k1 key. HyperCore accounts are
   * Ethereum addresses, so keys exported from an EVM wallet import as-is and
   * mnemonics use the Ethereum derivation path.
   */
  async importPrivateKey(input: string): Promise<JsonObject> {
    const { pluginId } = this.currencyInfo
    const trimmed = input.trim()

    if (/^(0x)?[0-9a-fA-F]{64}$/.test(trimmed)) {
      const keyBuffer = Buffer.from(trimmed.replace(/^0x/, ''), 'hex')
      if (!EthereumUtil.isValidPrivate(keyBuffer)) {
        throw new Error('Invalid private key')
      }
      return { [`${pluginId}Key`]: keyBuffer.toString('hex') }
    }

    if (!validateMnemonic(trimmed)) throw new Error('Invalid input')
    return {
      [`${pluginId}Mnemonic`]: trimmed,
      [`${pluginId}Key`]: evmMnemonicToHex(trimmed, HD_PATH_COIN_TYPE)
    }
  }

  async createPrivateKey(walletType: string): Promise<JsonObject> {
    if (walletType !== this.currencyInfo.walletType) {
      throw new Error('InvalidWalletType')
    }
    const entropy = Buffer.from(this.io.random(32))
    return await this.importPrivateKey(entropyToMnemonic(entropy))
  }

  async derivePublicKey(walletInfo: EdgeWalletInfo): Promise<JsonObject> {
    if (walletInfo.type !== this.currencyInfo.walletType) {
      throw new Error('InvalidWalletType')
    }
    const { pluginId } = this.currencyInfo
    const keys = asHyperCorePrivateKeys(pluginId)(walletInfo.keys)
    const keyBuffer = Buffer.from(keys.privateKey.replace(/^0x/, ''), 'hex')
    if (!EthereumUtil.isValidPrivate(keyBuffer)) {
      throw new Error('Invalid private key')
    }
    const address = EthereumUtil.toChecksumAddress(
      `0x${EthereumUtil.privateToAddress(keyBuffer).toString('hex')}`
    )
    return { publicKey: address }
  }

  /**
   * HyperCore and HyperEVM are one chain with one key per address, so a
   * HyperEVM wallet split from this one controls the same account.
   */
  getSplittableTypes(walletInfo: EdgeWalletInfo): string[] {
    return ['wallet:hyperevm']
  }

  //
  // URIs
  //

  async parseUri(
    uri: string,
    currencyCode?: string,
    customTokens?: EdgeMetaToken[]
  ): Promise<EdgeParsedUri> {
    const { pluginId } = this.currencyInfo
    const { edgeParsedUri } = await parseUriCommon({
      currencyInfo: this.currencyInfo,
      uri,
      networks: { [pluginId]: true },
      builtinTokens: this.builtinTokens,
      currencyCode: currencyCode ?? this.currencyInfo.currencyCode,
      customTokens,
      testPrivateKeys: this.importPrivateKey.bind(this)
    })

    if (edgeParsedUri.privateKeys != null) return edgeParsedUri

    const address = edgeParsedUri.publicAddress ?? ''
    if (!ethers.utils.isAddress(address)) {
      throw new Error('InvalidPublicAddressError')
    }
    edgeParsedUri.publicAddress = ethers.utils.getAddress(address)
    return edgeParsedUri
  }

  async encodeUri(
    obj: EdgeEncodeUri,
    customTokens: EdgeMetaToken[] = []
  ): Promise<string> {
    const { pluginId } = this.currencyInfo
    const { nativeAmount, currencyCode, publicAddress } = obj

    if (!ethers.utils.isAddress(publicAddress)) {
      throw new Error('InvalidPublicAddressError')
    }

    let amount
    if (typeof nativeAmount === 'string') {
      const denom = getLegacyDenomination(
        currencyCode ?? this.currencyInfo.currencyCode,
        this.currencyInfo,
        customTokens,
        this.builtinTokens
      )
      if (denom == null) {
        throw new Error('InternalErrorInvalidCurrencyCode')
      }
      amount = div(nativeAmount, denom.multiplier, 18)
    }
    return encodeUriCommon(obj, pluginId, amount)
  }
}

const asRpcReply = asEither(
  asObject({ result: asString }),
  asObject({ error: asObject({ code: asNumber, message: asString }) })
)

/** HyperCore token ids are 16 bytes of hex. */
export const isTokenId = (raw: string): boolean =>
  /^(0x)?[0-9a-fA-F]{32}$/.test(raw)

/** Edge token ids are the HyperCore token id, lowercase, without the 0x. */
export const normalizeTokenId = (raw: string): string =>
  raw.replace(/^0x/i, '').toLowerCase()

export async function makeCurrencyTools(
  env: PluginEnvironment<HyperCoreNetworkInfo>
): Promise<HyperCoreTools> {
  return new HyperCoreTools(env)
}

export async function updateInfoPayload(
  env: PluginEnvironment<HyperCoreNetworkInfo>,
  infoPayload: HyperCoreInfoPayload
): Promise<void> {
  env.networkInfo = mergeDeeply(env.networkInfo, infoPayload)
}

export { makeCurrencyEngine } from './HyperCoreEngine'
