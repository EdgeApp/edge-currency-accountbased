import { div } from 'biggystring'
import { entropyToMnemonic, validateMnemonic } from 'bip39'
import {
  EdgeCurrencyInfo,
  EdgeCurrencyTools,
  EdgeEncodeUri,
  EdgeIo,
  EdgeMetaToken,
  EdgeParsedUri,
  EdgeToken,
  EdgeTokenMap,
  EdgeWalletInfo,
  JsonObject
} from 'edge-core-js/types'
import parse from 'url-parse'
import {
  Client,
  decodeSeed,
  isValidAddress,
  Wallet,
  xAddressToClassicAddress
} from 'xrpl'

import { PluginEnvironment } from '../common/innerPlugin'
import { asyncWaterfall } from '../common/promiseUtils'
import { makeMetaTokens, validateToken } from '../common/tokenHelpers'
import { encodeUriCommon, parseUriCommon } from '../common/uriHelpers'
import {
  getLegacyDenomination,
  mergeDeeply,
  safeErrorMessage
} from '../common/utils'
import {
  asRipplePrivateKeys,
  asSafeRippleWalletInfo,
  asXrpNetworkLocation,
  RipplePrivateKeys,
  XrpInfoPayload,
  XrpNetworkInfo
} from './rippleTypes'
import { makeTokenId } from './rippleUtils'

export class RippleTools implements EdgeCurrencyTools {
  builtinTokens: EdgeTokenMap
  currencyInfo: EdgeCurrencyInfo
  io: EdgeIo
  networkInfo: XrpNetworkInfo

  /** Resolves once the connection is open. A close replaces it. */
  rippleApiPromise: Promise<Client>
  rippleApiResolver!: (client: Client) => void
  rippleApi!: Client
  private rippleApiOpen = false
  /** The connect in progress, which every caller shares. */
  private rippleApiOpening: Promise<void> | undefined
  rippleApiSubscribers: { [walletId: string]: boolean }
  accountTrustLineCache: Map<string, Set<string>>
  makeWallet: (keys: RipplePrivateKeys) => Wallet

  constructor(env: PluginEnvironment<XrpNetworkInfo>) {
    const { builtinTokens, currencyInfo, io, networkInfo } = env
    this.builtinTokens = builtinTokens
    this.currencyInfo = currencyInfo
    this.io = io
    this.networkInfo = networkInfo

    this.rippleApiPromise = new Promise<Client>(resolve => {
      this.rippleApiResolver = resolve
    })
    this.rippleApiSubscribers = {}
    this.accountTrustLineCache = new Map()
    this.makeWallet = (privateKeys: RipplePrivateKeys) => {
      if ('rippleMnemonic' in privateKeys) {
        return Wallet.fromMnemonic(privateKeys.rippleMnemonic)
      } else {
        return Wallet.fromSeed(privateKeys.rippleKey)
      }
    }
  }

  async getDisplayPrivateKey(
    privateWalletInfo: EdgeWalletInfo
  ): Promise<string> {
    const keys = asRipplePrivateKeys(privateWalletInfo.keys)
    if ('rippleMnemonic' in keys) {
      return keys.rippleMnemonic
    } else {
      return keys.rippleKey
    }
  }

  async getDisplayPublicKey(publicWalletInfo: EdgeWalletInfo): Promise<string> {
    const { keys } = asSafeRippleWalletInfo(publicWalletInfo)
    return keys.publicKey
  }

  async connectApi(walletId: string): Promise<void> {
    this.rippleApiSubscribers[walletId] = true
    try {
      await this.openApi()
    } catch (error: unknown) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete this.rippleApiSubscribers[walletId]
      throw error
    }
  }

  async disconnectApi(walletId: string): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete this.rippleApiSubscribers[walletId]
    // One still opening closes itself if nobody uses it by then:
    if (this.rippleApiOpen && !this.hasSubscribers()) await this.closeApi()
  }

  /** The wallets stay subscribed when this fails, so a later call can work. */
  async reconnectApi(): Promise<void> {
    if (this.rippleApiOpen) await this.closeApi()
    if (this.hasSubscribers()) await this.openApi()
  }

  private hasSubscribers(): boolean {
    return Object.keys(this.rippleApiSubscribers).length > 0
  }

  private async openApi(): Promise<void> {
    if (this.rippleApiOpen) return
    this.rippleApiOpening ??= this.openClient().finally(() => {
      this.rippleApiOpening = undefined
    })
    await this.rippleApiOpening
    // Every wallet can have left during the connect:
    if (this.rippleApiOpen && !this.hasSubscribers()) await this.closeApi()
  }

  private async openClient(): Promise<void> {
    const funcs = this.networkInfo.rippledServers.map(server => async () => {
      const api = new Client(server)
      await api.connect()
      return api
    })
    this.rippleApi = await asyncWaterfall(funcs)
    this.rippleApiOpen = true
    this.rippleApiResolver(this.rippleApi)
  }

  private async closeApi(): Promise<void> {
    this.rippleApiOpen = false
    this.rippleApiPromise = new Promise<Client>(resolve => {
      this.rippleApiResolver = resolve
    })
    await this.rippleApi.disconnect()
  }

  async importPrivateKey(input: string): Promise<JsonObject> {
    try {
      if (validateMnemonic(input)) {
        // Try creating wallet
        Wallet.fromMnemonic(input, { mnemonicEncoding: 'bip39' })
        return {
          rippleMnemonic: input
        }
      } else {
        const privateKey = input.replace(/\s/g, '')
        // Try decoding seed
        decodeSeed(privateKey)
        return {
          rippleKey: privateKey
        }
      }
    } catch (e: any) {
      throw new Error(`Invalid private key: ${safeErrorMessage(e)}`)
    }
  }

  async createPrivateKey(walletType: string): Promise<Object> {
    if (walletType !== this.currencyInfo.walletType) {
      throw new Error('InvalidWalletType')
    }

    const entropy = Buffer.from(this.io.random(32))
    const mnemonic = entropyToMnemonic(entropy)
    return await this.importPrivateKey(mnemonic)
  }

  async derivePublicKey(walletInfo: EdgeWalletInfo): Promise<Object> {
    const type = walletInfo.type.replace('wallet:', '')
    if (type === 'ripple' || type === 'ripple-secp256k1') {
      const ripplePrivateKeys = asRipplePrivateKeys(walletInfo.keys)
      const wallet = this.makeWallet(ripplePrivateKeys)
      return { publicKey: wallet.classicAddress }
    } else {
      throw new Error('InvalidWalletType')
    }
  }

  async parseUri(uri: string): Promise<EdgeParsedUri> {
    const networks = {
      ripple: true,
      'xrp-ledger': true,
      xrp: true
    }
    const RIPPLE_DOT_COM_URI_PREFIX = 'https://ripple.com//send'

    try {
      const { classicAddress, tag } = xAddressToClassicAddress(uri)
      uri = `ripple:${classicAddress}?to=${classicAddress}${
        tag !== false ? `&dt=${tag}` : ''
      }`
    } catch (e: any) {
      //
    }

    // Handle special case of https://ripple.com//send?to= URIs
    if (uri.includes(RIPPLE_DOT_COM_URI_PREFIX)) {
      const parsedUri = parse(uri, {}, true)
      const addr = parsedUri.query.to
      if (addr != null) {
        uri = uri.replace(RIPPLE_DOT_COM_URI_PREFIX, `ripple:${addr}`)
      }
    }

    const { parsedUri, edgeParsedUri } = await parseUriCommon({
      currencyInfo: this.currencyInfo,
      uri,
      networks,
      builtinTokens: this.builtinTokens
    })
    const valid = isValidAddress(edgeParsedUri.publicAddress ?? '')
    if (!valid) {
      throw new Error('InvalidPublicAddressError')
    }

    edgeParsedUri.uniqueIdentifier = parsedUri.query.dt
    return edgeParsedUri
  }

  async encodeUri(
    obj: EdgeEncodeUri,
    customTokens: EdgeMetaToken[] = []
  ): Promise<string> {
    const valid = isValidAddress(obj.publicAddress)
    if (!valid) {
      throw new Error('InvalidPublicAddressError')
    }
    let amount
    if (typeof obj.nativeAmount === 'string') {
      const currencyCode: string = 'XRP'
      const nativeAmount: string = obj.nativeAmount
      const denom = getLegacyDenomination(
        currencyCode,
        this.currencyInfo,
        [...customTokens, ...makeMetaTokens(this.builtinTokens)],
        this.builtinTokens
      )
      if (denom == null) {
        throw new Error('InternalErrorInvalidCurrencyCode')
      }
      amount = div(nativeAmount, denom.multiplier, 6)
    }
    const encodedUri = encodeUriCommon(obj, 'ripple', amount)
    return encodedUri
  }

  // Token ID format is currencyCode-issuerAddress
  // issuer addresses can issue more than one token so we need
  // the currency code to make the token id unique
  async getTokenId(token: EdgeToken): Promise<string> {
    validateToken(token)
    const location = token?.networkLocation
    if (location == null) {
      throw new Error('ErrorInvalidNetworkLocation')
    }
    const asset = asXrpNetworkLocation(location)
    return makeTokenId(asset)
  }
}

export async function makeCurrencyTools(
  env: PluginEnvironment<XrpNetworkInfo>
): Promise<RippleTools> {
  return new RippleTools(env)
}

export async function updateInfoPayload(
  env: PluginEnvironment<XrpNetworkInfo>,
  infoPayload: XrpInfoPayload
): Promise<void> {
  // In the future, other fields might not be "network info" fields
  const { ...networkInfo } = infoPayload

  // Update plugin NetworkInfo:
  env.networkInfo = mergeDeeply(env.networkInfo, networkInfo)
}

export { makeCurrencyEngine } from './RippleEngine'
