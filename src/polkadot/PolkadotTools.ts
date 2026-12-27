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
  makePolkadotConnection,
  PolkadotConnection
} from './polkadotConnection'
import {
  asPolkapolkadotPrivateKeys,
  asSafePolkadotWalletInfo,
  PolkadotInfoPayload,
  PolkadotNetworkInfo
} from './polkadotTypes'

const { ed25519PairFromSeed, isAddress, mnemonicToMiniSecret, encodeAddress } =
  utilCrypto

/** How long a closed socket gets to open before it is replaced. */
const API_OPEN_WAIT_MILLISECONDS = 10000

/** How long an open socket gets to load the API before it is replaced. */
const API_LOAD_WAIT_MILLISECONDS = 60000

export class PolkadotTools implements EdgeCurrencyTools {
  io: EdgeIo
  log: EdgeLog
  builtinTokens: EdgeTokenMap
  currencyInfo: EdgeCurrencyInfo
  networkInfo: PolkadotNetworkInfo

  /**
   * The running engines, which share one node connection. The connection is
   * open for as long as this has members.
   */
  private readonly apiSubscribers = new Set<object>()
  private connection: PolkadotConnection | undefined

  /** Checks to run when `getApi` might start returning an API. */
  private readonly apiListeners = new Set<() => void>()

  apiLoadWaitMs: number = API_LOAD_WAIT_MILLISECONDS
  apiOpenWaitMs: number = API_OPEN_WAIT_MILLISECONDS

  constructor(env: PluginEnvironment<PolkadotNetworkInfo>) {
    const { builtinTokens, currencyInfo, io, log, networkInfo } = env
    this.builtinTokens = builtinTokens
    this.currencyInfo = currencyInfo
    this.io = io
    this.log = log
    this.networkInfo = networkInfo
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

  /**
   * Builds an API whose provider starts connecting at once, and reports why
   * it could not load.
   */
  makeApi(onLoadError: (error: unknown) => void): ApiPromise {
    const api = new ApiPromise({
      initWasm: false,
      provider: new WsProvider(this.networkInfo.rpcNodes[0])
    })
    api.isReadyOrError.catch(onLoadError)
    return api
  }

  /**
   * Adds an engine to the shared node connection, opening it for the first
   * one. Returns without waiting for the node to answer.
   */
  connectApi(subscriber: object): void {
    this.apiSubscribers.add(subscriber)
    this.connection ??= makePolkadotConnection({
      loadWaitMs: this.apiLoadWaitMs,
      log: this.log,
      makeApi: onLoadError => this.makeApi(onLoadError),
      onUsable: () => this.checkApiListeners(),
      openWaitMs: this.apiOpenWaitMs
    })
    this.checkApiListeners()
  }

  /**
   * Releases an engine. The last one out closes the connection, or stops
   * opening it, so that no socket stays open after a logout.
   */
  async disconnectApi(subscriber: object): Promise<void> {
    this.apiSubscribers.delete(subscriber)
    if (this.apiSubscribers.size > 0) return

    // Forget the connection before closing it,
    // so that a `connectApi` during the close opens a fresh one:
    const { connection } = this
    this.connection = undefined
    await connection?.close()
  }

  /**
   * Waits up to `waitMs` for a usable API, through any reconnect or restart.
   * Returns undefined if none arrives while the subscriber is connected.
   */
  async waitForApi(
    subscriber: object,
    waitMs: number
  ): Promise<ApiPromise | undefined> {
    let check = (): void => {}
    const usable = new Promise<ApiPromise>(resolve => {
      check = () => {
        if (!this.apiSubscribers.has(subscriber)) return
        const api = this.connection?.getApi()
        if (api != null) resolve(api)
      }
    })
    this.apiListeners.add(check)
    check()
    try {
      return await timeout(usable, waitMs)
    } catch {
      // `usable` never rejects, so this is the timeout:
      return undefined
    } finally {
      this.apiListeners.delete(check)
    }
  }

  /** Replaces an API that lost the node without its socket closing. */
  reportLostApi(api: ApiPromise, error: Error): void {
    this.connection?.reportLost(api, error)
  }

  private checkApiListeners(): void {
    for (const check of [...this.apiListeners]) check()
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
