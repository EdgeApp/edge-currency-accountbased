import { Horizon, Keypair, StrKey } from '@stellar/stellar-sdk'
import { add, div } from 'biggystring'
import { entropyToMnemonic, mnemonicToSeed, validateMnemonic } from 'bip39'
import * as ed25519 from 'ed25519-hd-key'
import {
  EdgeCurrencyInfo,
  EdgeCurrencyTools,
  EdgeDisplayKeyPart,
  EdgeEncodeUri,
  EdgeIo,
  EdgeMetaToken,
  EdgeParsedUri,
  EdgeTokenMap,
  EdgeWalletInfo
} from 'edge-core-js/types'
import { serialize } from 'uri-js'
import parse from 'url-parse'

import { makeKeyParts } from '../common/displayKeyParts'
import { PluginEnvironment } from '../common/innerPlugin'
import { makeMetaTokens } from '../common/tokenHelpers'
import { parseUriCommon } from '../common/uriHelpers'
import { getLegacyDenomination, mergeDeeply } from '../common/utils'
import { makeEdgeFetchAdapter } from './stellarHttp'
import {
  asSafeStellarWalletInfo,
  asStellarPrivateKeys,
  StellarInfoPayload,
  StellarNetworkInfo,
  StellarPrivateKeys
} from './stellarTypes'

const URI_PREFIX = 'web+stellar'

export class StellarTools implements EdgeCurrencyTools {
  builtinTokens: EdgeTokenMap
  currencyInfo: EdgeCurrencyInfo
  io: EdgeIo
  networkInfo: StellarNetworkInfo

  highestTxHeight: number = 0
  stellarApiServers: Horizon.Server[]

  constructor(env: PluginEnvironment<StellarNetworkInfo>) {
    const { builtinTokens, currencyInfo, io, networkInfo } = env
    this.builtinTokens = builtinTokens
    this.currencyInfo = currencyInfo
    this.io = io
    this.networkInfo = networkInfo

    // stellar-sdk v13 removed the global Network singleton; the network
    // passphrase is now passed per-transaction in StellarEngine's
    // TransactionBuilder options.
    this.stellarApiServers = []
    for (const server of this.networkInfo.stellarServers) {
      const horizon = new Horizon.Server(server)
      horizon.httpClient.defaults.adapter = makeEdgeFetchAdapter(this.io.fetch)
      this.stellarApiServers.push(horizon)
    }
  }

  async getDisplayPrivateKey(
    privateWalletInfo: EdgeWalletInfo
  ): Promise<string> {
    const keys = asStellarPrivateKeys(privateWalletInfo.keys)
    const mnemonicString =
      keys.stellarMnemonic != null ? `Mnemonic:\n${keys.stellarMnemonic}\n` : ''
    return `${mnemonicString}Secret key:\n${keys.stellarKey}`
  }

  async getDisplayPrivateKeyParts(
    privateWalletInfo: EdgeWalletInfo
  ): Promise<EdgeDisplayKeyPart[]> {
    const keys = asStellarPrivateKeys(privateWalletInfo.keys)
    return makeKeyParts([
      { name: 'mnemonic', value: keys.stellarMnemonic, secret: true },
      { name: 'privateKey', value: keys.stellarKey, secret: true }
    ])
  }

  async getDisplayPublicKey(publicWalletInfo: EdgeWalletInfo): Promise<string> {
    const { keys } = asSafeStellarWalletInfo(publicWalletInfo)
    return keys.publicKey
  }

  async getDisplayPublicKeyParts(
    publicWalletInfo: EdgeWalletInfo
  ): Promise<EdgeDisplayKeyPart[]> {
    const { keys } = asSafeStellarWalletInfo(publicWalletInfo)
    return makeKeyParts([
      { name: 'address', value: keys.publicKey, secret: false }
    ])
  }

  /**
   * Accepts accounts (G addresses) and muxed accounts (M addresses),
   * which add a routing ID to an account. Contract addresses (C and W)
   * can only receive through a token contract call, which we don't build.
   */
  checkAddress(address: string): boolean {
    return (
      StrKey.isValidEd25519PublicKey(address) ||
      StrKey.isValidMed25519PublicKey(address)
    )
  }

  async createPrivateKey(walletType: string): Promise<Object> {
    if (walletType !== this.currencyInfo.walletType) {
      throw new Error('InvalidWalletType')
    }

    const entropy = Buffer.from(this.io.random(32))
    const mnemonic = entropyToMnemonic(entropy)
    return await this.importPrivateKey(mnemonic)
  }

  async importPrivateKey(userInput: string): Promise<StellarPrivateKeys> {
    if (validateMnemonic(userInput)) {
      const seed = await mnemonicToSeed(userInput)
      const derivedSeed = ed25519.derivePath(
        "m/44'/148'/0'",
        seed.toString('hex')
      ).key
      const keypair = Keypair.fromRawEd25519Seed(Uint8Array.from(derivedSeed))

      return {
        stellarKey: keypair.secret(),
        stellarMnemonic: userInput
      }
    } else {
      userInput = userInput.replace(/ /g, '')
      Keypair.fromSecret(userInput)
      if (userInput.length !== 56) throw new Error('Private key wrong length')

      return {
        stellarKey: userInput,
        stellarMnemonic: undefined
      }
    }
  }

  async derivePublicKey(walletInfo: EdgeWalletInfo): Promise<Object> {
    if (walletInfo.type !== this.currencyInfo.walletType) {
      throw new Error('InvalidWalletType')
    }

    const keypair = Keypair.fromSecret(walletInfo.keys.stellarKey)
    return { publicKey: keypair.publicKey() }
  }

  async parseUri(uri: string): Promise<EdgeParsedUri> {
    const networks: Record<string, boolean> = {}
    networks[URI_PREFIX] = true
    const STELLAR_SEP007_PREFIX = `${URI_PREFIX}:pay`

    if (uri.includes(STELLAR_SEP007_PREFIX)) {
      const parsedUri = parse(uri, {}, true)
      const addr = parsedUri.query.destination
      if (addr != null) {
        uri = uri.replace(STELLAR_SEP007_PREFIX, `${URI_PREFIX}:${addr}`)
      }
    }

    const { parsedUri, edgeParsedUri } = await parseUriCommon({
      currencyInfo: this.currencyInfo,
      uri,
      networks,
      builtinTokens: this.builtinTokens
    })

    const valid = this.checkAddress(edgeParsedUri.publicAddress ?? '')
    if (!valid) {
      throw new Error('InvalidPublicAddressError')
    }

    if (parsedUri.query.msg != null) {
      edgeParsedUri.metadata = {
        notes: parsedUri.query.msg
      }
    }
    if (parsedUri.query.asset_code != null) {
      if (parsedUri.query.asset_code.toUpperCase() !== 'XLM') {
        throw new Error('ErrorInvalidCurrencyCode')
      }
    }
    if (parsedUri.query.memo_type != null) {
      if (parsedUri.query.memo_type !== 'MEMO_ID') {
        throw new Error('ErrorInvalidMemoType')
      }
    }

    // Pick either the memo or the destination tag as uniqueIdentifier
    const uniqueIdentifier = parsedUri.query.memo ?? parsedUri.query.dt
    if (uniqueIdentifier != null) {
      const m = add(uniqueIdentifier, '0')
      // Check if the memo is an integer
      if (m !== uniqueIdentifier) {
        throw new Error('ErrorInvalidMemoId')
      }
      edgeParsedUri.uniqueIdentifier = uniqueIdentifier
    }

    return edgeParsedUri
  }

  async encodeUri(
    obj: EdgeEncodeUri,
    customTokens: EdgeMetaToken[] = []
  ): Promise<string> {
    const valid = this.checkAddress(obj.publicAddress)
    if (!valid) {
      throw new Error('InvalidPublicAddressError')
    }
    let amount
    if (typeof obj.nativeAmount === 'string') {
      const currencyCode: string = 'XLM'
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
      amount = div(nativeAmount, denom.multiplier, 7)
    }
    // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions
    if (!amount && !obj.label && !obj.message) {
      return obj.publicAddress
    } else {
      let queryString: string = `destination=${obj.publicAddress}&`
      // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions
      if (amount) {
        queryString += 'amount=' + amount + '&'
      }
      // eslint-disable-next-line @typescript-eslint/strict-boolean-expressions, @typescript-eslint/prefer-nullish-coalescing
      if (obj.label || obj.message) {
        if (typeof obj.label === 'string') {
          queryString += 'label=' + obj.label + '&'
        }
        if (typeof obj.message === 'string') {
          queryString += 'msg=' + obj.message + '&'
        }
      }
      queryString = queryString.substr(0, queryString.length - 1)

      const serializeObj = {
        scheme: URI_PREFIX,
        path: 'pay',
        query: queryString
      }
      const url = serialize(serializeObj)
      return url
    }
  }
}

export async function makeCurrencyTools(
  env: PluginEnvironment<StellarNetworkInfo>
): Promise<StellarTools> {
  return new StellarTools(env)
}

export async function updateInfoPayload(
  env: PluginEnvironment<StellarNetworkInfo>,
  infoPayload: StellarInfoPayload
): Promise<void> {
  // In the future, other fields might not be "network info" fields
  const { ...networkInfo } = infoPayload

  // Update plugin NetworkInfo:
  env.networkInfo = mergeDeeply(env.networkInfo, networkInfo)
}

export { makeCurrencyEngine } from './StellarEngine'
