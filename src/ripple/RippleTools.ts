import { div } from 'biggystring'
import { entropyToMnemonic, validateMnemonic } from 'bip39'
import {
  EdgeCurrencyInfo,
  EdgeCurrencyTools,
  EdgeEncodeUri,
  EdgeIo,
  EdgeLog,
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
import { makeMetaTokens, validateToken } from '../common/tokenHelpers'
import { encodeUriCommon, parseUriCommon } from '../common/uriHelpers'
import {
  cleanServerUrl,
  getLegacyDenomination,
  mergeDeeply,
  safeErrorMessage,
  snooze
} from '../common/utils'
import {
  closeRippleConnection,
  HANDSHAKE_LIMIT_MS,
  openRippleConnection,
  RippleConnection
} from './rippleConnection'
import {
  asRipplePrivateKeys,
  asSafeRippleWalletInfo,
  asXrpNetworkLocation,
  RipplePrivateKeys,
  XrpInfoPayload,
  XrpNetworkInfo
} from './rippleTypes'
import { makeTokenId } from './rippleUtils'

/** How long to wait after a failed attempt, whichever wallet asks. */
const RETRY_WAIT_MS = 10000

export class RippleTools implements EdgeCurrencyTools {
  builtinTokens: EdgeTokenMap
  currencyInfo: EdgeCurrencyInfo
  io: EdgeIo
  log: EdgeLog
  networkInfo: XrpNetworkInfo

  /** The attempt or live connection that all wallets share. */
  connection?: RippleConnection

  /** Runs after a failed attempt. No attempt starts until it ends. */
  retryWait?: Promise<void>

  /** The last client that connected, which may have closed since. */
  rippleApi!: Client

  /** The wallets that want a connection, whether or not there is one. */
  rippleApiSubscribers: { [walletId: string]: boolean }

  accountTrustLineCache: Map<string, Set<string>>
  makeClient: (server: string) => Client
  makeWallet: (keys: RipplePrivateKeys) => Wallet

  constructor(env: PluginEnvironment<XrpNetworkInfo>) {
    const { builtinTokens, currencyInfo, io, log, networkInfo } = env
    this.builtinTokens = builtinTokens
    this.currencyInfo = currencyInfo
    this.io = io
    this.log = log
    this.networkInfo = networkInfo

    this.rippleApiSubscribers = {}
    this.accountTrustLineCache = new Map()
    this.makeClient = (server: string) => {
      // For a URL that does not parse, xrpl fails but leaves its timer running:
      const { href } = new URL(server)
      const client = new Client(href, { connectionTimeout: HANDSHAKE_LIMIT_MS })
      // Without a listener, a failed automatic reconnect throws:
      client.on('error', (code: unknown, message: unknown) => {
        this.log.warn(
          `XRP server ${cleanServerUrl(server)}: ${String(code)} ${String(
            message
          )}`
        )
      })
      return client
    }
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

  /** Subscribes a wallet, and waits for the shared connection. */
  async connectApi(walletId: string): Promise<void> {
    this.rippleApiSubscribers[walletId] = true
    await this.joinConnection()
  }

  async disconnectApi(walletId: string): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete this.rippleApiSubscribers[walletId]
    if (Object.keys(this.rippleApiSubscribers).length > 0) return

    const { connection } = this
    if (connection == null) return
    this.connection = undefined
    await closeRippleConnection(connection)
  }

  /** Replaces the connection, if it still uses the client that failed. */
  async reconnectApi(failedApi: Client): Promise<void> {
    if (Object.keys(this.rippleApiSubscribers).length === 0) return

    const { connection } = this
    if (connection?.client != null && connection.client === failedApi) {
      this.connection = undefined
      closeRippleConnection(connection).catch(() => {})
    }
    await this.joinConnection()
  }

  /**
   * The connected client, once the attempt under way finishes.
   * Gives `undefined` when there is none, or when it fails.
   */
  async waitForApi(): Promise<Client | undefined> {
    if (this.connection == null || this.retryWait != null) return
    return await this.connection.ready.catch(() => undefined)
  }

  /** Joins the shared attempt or connection, starting one if needed. */
  private async joinConnection(): Promise<Client> {
    if (this.connection != null) return await this.connection.ready

    const connection = openRippleConnection({
      servers: this.networkInfo.rippledServers,
      makeClient: this.makeClient,
      startAfter: this.retryWait
    })
    this.connection = connection

    // This runs before any wallet hears of the result:
    connection.ready.then(
      client => {
        if (this.connection === connection) this.rippleApi = client
      },
      (error: any) => {
        if (this.connection !== connection) return
        this.connection = undefined
        this.retryWait = snooze(RETRY_WAIT_MS).then(() => {
          this.retryWait = undefined
        })
        this.log.warn(
          `Could not connect to an XRP server: ${safeErrorMessage(error)}`
        )
      }
    )
    return await connection.ready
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
