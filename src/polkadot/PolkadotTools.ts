// Force asm.js crypto on RN to avoid WASM crash paths
import '@polkadot/wasm-crypto/initOnlyAsm'

import { ApiPromise, Keyring, WsProvider } from '@polkadot/api'
import * as utilCrypto from '@polkadot/util-crypto'
import { div } from 'biggystring'
import { entropyToMnemonic, validateMnemonic } from 'bip39'
import { Buffer } from 'buffer'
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
import { base16 } from 'rfc4648'

import { PluginEnvironment } from '../common/innerPlugin'
import { timeout } from '../common/promiseUtils'
import { asMaybeContractLocation, validateToken } from '../common/tokenHelpers'
import { encodeUriCommon, parseUriCommon } from '../common/uriHelpers'
import { getLegacyDenomination, isHex, mergeDeeply } from '../common/utils'
import {
  asPolkapolkadotPrivateKeys,
  asSafePolkadotWalletInfo,
  PolkadotInfoPayload,
  PolkadotNetworkInfo
} from './polkadotTypes'

const { ed25519PairFromSeed, isAddress, mnemonicToMiniSecret, encodeAddress } =
  utilCrypto

/** How long a closed connection gets to open before it is replaced. */
const API_OPEN_WAIT_MILLISECONDS = 10000

/** A node connection being opened, which `disconnectApi` can stop. */
export interface ApiAttempt {
  /** The API being tried right now, or the one the attempt opened. */
  api: ApiPromise | undefined
  stopped: boolean
}

export class PolkadotTools implements EdgeCurrencyTools {
  io: EdgeIo
  log: EdgeLog
  builtinTokens: EdgeTokenMap
  currencyInfo: EdgeCurrencyInfo
  networkInfo: PolkadotNetworkInfo

  // The SDK is wallet-agnostic and we need to track how many wallets are relying on it and disconnect if zero
  polkadotApi: ApiPromise | undefined

  /**
   * The engine starts using or waiting for the connection. Each start
   * brings its own object, because the tools outlive a logout, and the
   * engines of the next login have the same wallet ids.
   */
  polkadotApiSubscribers: Set<object>

  /**
   * The connection being created, shared by every `connectApi` call until
   * the last wallet disconnects, so that one node connection serves them all.
   */
  polkadotApiPromise: Promise<ApiPromise> | undefined
  private apiAttempt: ApiAttempt | undefined

  apiOpenWaitMs: number = API_OPEN_WAIT_MILLISECONDS

  constructor(env: PluginEnvironment<PolkadotNetworkInfo>) {
    const { builtinTokens, currencyInfo, io, log, networkInfo } = env
    this.builtinTokens = builtinTokens
    this.currencyInfo = currencyInfo
    this.io = io
    this.log = log
    this.networkInfo = networkInfo

    this.polkadotApiSubscribers = new Set()
  }

  async getDisplayPrivateKey(
    privateWalletInfo: EdgeWalletInfo
  ): Promise<string> {
    const { pluginId } = this.currencyInfo
    const keys = asPolkapolkadotPrivateKeys(pluginId)(privateWalletInfo.keys)
    return keys.mnemonic ?? keys.privateKey
  }

  async getDisplayPublicKey(publicWalletInfo: EdgeWalletInfo): Promise<string> {
    const { keys } = asSafePolkadotWalletInfo(publicWalletInfo)
    return keys.publicKey
  }

  async importPrivateKey(userInput: string): Promise<JsonObject> {
    const { pluginId } = this.currencyInfo
    if (validateMnemonic(userInput)) {
      const miniSecret = mnemonicToMiniSecret(userInput)
      const { secretKey } = ed25519PairFromSeed(miniSecret)
      return {
        [`${pluginId}Mnemonic`]: userInput,
        [`${pluginId}Key`]: base16.stringify(secretKey).toLowerCase()
      }
    } else if (isHex(userInput)) {
      const hex = userInput.replace(/^0x/i, '')
      // Validate hex is even and decodes, and derive a 32-byte seed
      const bytes = base16.parse(hex)
      if (bytes.length !== 32 && bytes.length !== 64)
        throw new Error('InvalidPrivateKey')
      const seed = bytes.length === 32 ? bytes : bytes.subarray(0, 32)
      const { secretKey } = ed25519PairFromSeed(seed)
      return { [`${pluginId}Key`]: base16.stringify(secretKey).toLowerCase() }
    } else {
      throw new Error('InvalidPrivateKey')
    }
  }

  async createPrivateKey(walletType: string): Promise<JsonObject> {
    if (walletType !== this.currencyInfo.walletType) {
      throw new Error('InvalidWalletType')
    }

    const entropy = Buffer.from(this.io.random(32))
    const mnemonic = entropyToMnemonic(entropy)
    return await this.importPrivateKey(mnemonic)
  }

  async derivePublicKey(walletInfo: EdgeWalletInfo): Promise<JsonObject> {
    const { pluginId } = this.currencyInfo
    const keyring = new Keyring({ ss58Format: this.networkInfo.ss58Format })

    const mnemonic = walletInfo.keys[`${pluginId}Mnemonic`]
    const privateKeyHex = walletInfo.keys[`${pluginId}Key`]

    if (typeof mnemonic === 'string') {
      const pair = keyring.addFromUri(mnemonic)
      return { publicKey: pair.address }
    }

    if (typeof privateKeyHex === 'string') {
      const hex = privateKeyHex.replace(/^0x/i, '').toLowerCase()
      const bytes = base16.parse(hex)
      const seed = bytes.length === 32 ? bytes : bytes.subarray(0, 32)
      const pair = keyring.addFromSeed(seed)
      return {
        publicKey: encodeAddress(pair.publicKey, this.networkInfo.ss58Format)
      }
    }

    throw new Error('InvalidWalletKeys')
  }

  async parseUri(
    uri: string,
    currencyCode?: string,
    customTokens?: EdgeMetaToken[]
  ): Promise<EdgeParsedUri> {
    const { pluginId } = this.currencyInfo
    const networks = { [pluginId]: true }

    const { parsedUri, edgeParsedUri } = await parseUriCommon({
      currencyInfo: this.currencyInfo,
      uri,
      networks,
      builtinTokens: this.builtinTokens,
      currencyCode: currencyCode ?? this.currencyInfo.currencyCode,
      customTokens,
      testPrivateKeys: this.importPrivateKey.bind(this)
    })

    if (edgeParsedUri.privateKeys != null) {
      return edgeParsedUri
    }
    const address = edgeParsedUri.publicAddress ?? ''

    if (!isAddress(address) || address.toLowerCase().startsWith('0x')) {
      throw new Error('InvalidPublicAddressError')
    }

    edgeParsedUri.uniqueIdentifier = parsedUri.query.memo ?? undefined
    return edgeParsedUri
  }

  async encodeUri(
    obj: EdgeEncodeUri,
    customTokens: EdgeMetaToken[] = []
  ): Promise<string> {
    const { pluginId } = this.currencyInfo
    const { nativeAmount, currencyCode, publicAddress } = obj

    if (!isAddress(publicAddress)) {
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
      amount = div(nativeAmount, denom.multiplier, 10)
    }
    const encodedUri = encodeUriCommon(obj, pluginId, amount)
    return encodedUri
  }

  /** Builds an API whose provider starts connecting at once. */
  makeApi(): ApiPromise {
    const api = new ApiPromise({
      initWasm: false,
      provider: new WsProvider(this.networkInfo.rpcNodes[0])
    })
    api.isReadyOrError.catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : 'socket error'
      this.log.warn(`Node connection failed: ${reason}`)
    })
    return api
  }

  /**
   * Opens a connection, replacing it each time its socket stays closed for
   * `apiOpenWaitMs`. The provider retries only when a socket closes, and on
   * iOS a socket to an unreachable node can fail without closing, so only a
   * new provider sees the node come back. Gives up once the attempt stops.
   */
  async createApi(
    attempt: ApiAttempt = { api: undefined, stopped: false }
  ): Promise<ApiPromise> {
    let api = this.makeApi()
    attempt.api = api
    while (true) {
      try {
        await timeout(api.isReady, this.apiOpenWaitMs)
        if (!attempt.stopped) return api
      } catch {
        if (attempt.stopped) break
        // A connected API is still loading, so give it more time:
        if (api.isConnected) continue
        attempt.api = undefined
        await api.disconnect()
        if (attempt.stopped) break
        api = this.makeApi()
        attempt.api = api
        continue
      }
      break
    }
    throw new Error('Stopped opening a node connection')
  }

  /**
   * Connects a subscriber to the shared node API. The subscriber counts
   * from the start, so that the connection stays wanted while it opens.
   */
  async connectApi(subscriber: object): Promise<ApiPromise> {
    this.polkadotApiSubscribers.add(subscriber)
    if (this.polkadotApiPromise == null) {
      const attempt: ApiAttempt = { api: undefined, stopped: false }
      this.apiAttempt = attempt
      this.polkadotApiPromise = this.createApi(attempt)
    }
    const promise = this.polkadotApiPromise

    let api: ApiPromise
    try {
      api = await promise
    } catch (error: unknown) {
      if (this.polkadotApiPromise === promise) {
        this.polkadotApiPromise = undefined
        this.apiAttempt = undefined
      }
      // The subscriber stays until `disconnectApi`, so a retry can follow:
      throw error
    }

    // The subscriber left while we waited, so it does not hold the API:
    if (!this.polkadotApiSubscribers.has(subscriber)) return api

    // The API closed before this subscriber resumed, so start over:
    if (this.polkadotApiPromise !== promise) {
      return await this.connectApi(subscriber)
    }

    this.polkadotApi = api
    return api
  }

  /**
   * Replaces a shared API whose socket stays down, then connects the
   * subscriber to the replacement, which opens once the node answers. A
   * subscriber holding an API that another one already replaced gets the
   * replacement.
   */
  async renewApi(stale: ApiPromise, subscriber: object): Promise<ApiPromise> {
    if (this.polkadotApi === stale) {
      this.polkadotApi = undefined
      this.polkadotApiPromise = undefined
      this.apiAttempt = undefined
      await stale.disconnect()
    }
    if (!this.polkadotApiSubscribers.has(subscriber)) {
      throw new Error('Disconnected while renewing the node connection')
    }
    return await this.connectApi(subscriber)
  }

  /**
   * Releases a subscriber. The last one out closes the connection, or
   * stops opening one, so that no socket stays open after a logout.
   */
  async disconnectApi(subscriber: object): Promise<void> {
    this.polkadotApiSubscribers.delete(subscriber)
    if (this.polkadotApiSubscribers.size > 0) return

    const attempt = this.apiAttempt
    const api = this.polkadotApi ?? attempt?.api
    if (attempt != null) {
      attempt.stopped = true
      attempt.api = undefined
    }

    // Forget the API before closing it,
    // so that a `connectApi` during the close creates a fresh one:
    this.polkadotApi = undefined
    this.polkadotApiPromise = undefined
    this.apiAttempt = undefined
    if (api != null) await api.disconnect()
  }

  async getTokenId(token: EdgeToken): Promise<string> {
    validateToken(token)
    const cleanLocation = asMaybeContractLocation(token.networkLocation)
    if (cleanLocation == null) {
      throw new Error('ErrorInvalidContractAddress')
    }
    return cleanLocation.contractAddress
  }
}

export async function makeCurrencyTools(
  env: PluginEnvironment<PolkadotNetworkInfo>
): Promise<PolkadotTools> {
  return new PolkadotTools(env)
}

export async function updateInfoPayload(
  env: PluginEnvironment<PolkadotNetworkInfo>,
  infoPayload: PolkadotInfoPayload
): Promise<void> {
  // In the future, other fields might not be "network info" fields
  const { ...networkInfo } = infoPayload

  // Update plugin NetworkInfo:
  env.networkInfo = mergeDeeply(env.networkInfo, networkInfo)
}

export { makeCurrencyEngine } from './PolkadotEngine'
