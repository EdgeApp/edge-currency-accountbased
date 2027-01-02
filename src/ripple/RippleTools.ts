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

  /** The attempt or live connection that all wallets share. */
  connection?: RippleConnection

  /** Runs after a failed attempt. No attempt starts until it ends. */
  retryWait?: Promise<void>

  /** The failures logged since the last connection, to log each one once. */
  private readonly loggedFailures = new Set<string>()

  /**
   * The last client that connected, which may have closed since.
   * This is `undefined` until the first connection, whatever its type says.
   */
  rippleApi!: Client

  /** The engine starts that want a connection, whether or not there is one. */
  rippleApiSubscribers: { [subscriberId: string]: boolean }

  accountTrustLineCache: Map<string, Set<string>>
  makeClient: (server: string) => Client
  makeWallet: (keys: RipplePrivateKeys) => Wallet

  private readonly env: PluginEnvironment<XrpNetworkInfo>

  constructor(env: PluginEnvironment<XrpNetworkInfo>) {
    const { builtinTokens, currencyInfo, io, log } = env
    this.builtinTokens = builtinTokens
    this.currencyInfo = currencyInfo
    this.io = io
    this.log = log
    this.env = env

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
      // xrpl reconnects to its own server, even after that leaves the list.
      // It plans this right after `disconnected`, so wait before closing it.
      // The list can also change before the new socket opens:
      const leaveDroppedServer = (): void => {
        Promise.resolve()
          .then(async () => {
            if (this.networkInfo.rippledServers.includes(server)) return
            if (this.connection?.client !== client) return
            await this.reconnectApi(client)
          })
          // `joinConnection` logs a failure, and the engines try again:
          .catch(() => {})
      }
      client.on('disconnected', leaveDroppedServer)
      client.on('connected', leaveDroppedServer)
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

  /**
   * Read through `env` instead of copying in the constructor. The plugin
   * builds its tools before `updateInfoPayload` runs, so a copy taken there
   * would keep the built-in servers and ignore the info server.
   */
  get networkInfo(): XrpNetworkInfo {
    return this.env.networkInfo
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

  /** Subscribes one start of a wallet, and waits for the shared connection. */
  async connectApi(subscriberId: string): Promise<void> {
    this.rippleApiSubscribers[subscriberId] = true
    await this.joinConnection()
  }

  /**
   * Ends one subscription, and closes the connection after the last one.
   * This may only touch `rippleApiSubscribers` and `connection`, since
   * `test/common/failedStart.test.ts`, which arrives with the transaction
   * database work, calls it on an object that has only the first.
   */
  async disconnectApi(subscriberId: string): Promise<void> {
    // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
    delete this.rippleApiSubscribers[subscriberId]
    if (Object.keys(this.rippleApiSubscribers).length > 0) return

    const { connection } = this
    if (connection == null) return
    // Clear this before waiting, so a wallet that starts during the close
    // opens its own connection instead of joining the closed one:
    this.connection = undefined
    await closeRippleConnection(connection)
  }

  /**
   * Replaces the connection, if it still uses the client that failed.
   * Then waits for the shared attempt, starting one if needed and sitting out
   * the retry wait, and rejects if that attempt fails.
   * Does nothing without subscribers.
   */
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
   * The client of the shared connection, once the attempt under way finishes.
   * It may have closed since it connected. Gives `undefined` when there is no
   * attempt or it fails, and at once during the retry wait, even when the next
   * attempt is prepared, so callers never sit that wait out.
   */
  async waitForApi(): Promise<Client | undefined> {
    if (this.connection == null || this.retryWait != null) return
    return await this.connection.ready.catch(() => undefined)
  }

  /** Joins the shared attempt or connection, starting one if needed. */
  private async joinConnection(): Promise<void> {
    if (this.connection != null) {
      await this.connection.ready
      return
    }

    const connection = openRippleConnection({
      getServers: () => this.networkInfo.rippledServers,
      makeClient: this.makeClient,
      onServerError: (server, error: any) => {
        this.logFailure(
          `XRP server ${cleanServerUrl(
            server
          )} did not connect: ${safeErrorMessage(error)}`
        )
      },
      startAfter: this.retryWait
    })
    this.connection = connection

    // This runs before any wallet hears of the result:
    connection.ready.then(
      client => {
        if (this.connection !== connection) return
        this.rippleApi = client
        if (this.loggedFailures.size === 0) return
        this.loggedFailures.clear()
        this.log.warn(`Connected to XRP server ${cleanServerUrl(client.url)}`)
      },
      (error: any) => {
        if (this.connection !== connection) return
        this.connection = undefined
        this.retryWait = snooze(RETRY_WAIT_MS).then(() => {
          this.retryWait = undefined
        })
        this.logFailure(
          `Could not connect to an XRP server: ${safeErrorMessage(error)}`
        )
      }
    )
    await connection.ready
  }

  /** Logs a failure, unless a long outage only repeats it. */
  private logFailure(message: string): void {
    if (this.loggedFailures.has(message)) return
    this.loggedFailures.add(message)
    this.log.warn(message)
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
