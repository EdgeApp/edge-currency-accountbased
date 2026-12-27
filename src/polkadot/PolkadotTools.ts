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

import { FailureLog, makeFailureLog } from '../common/failureLog'
import { PluginEnvironment } from '../common/innerPlugin'
import {
  LifecycleManager,
  makeLifecycleManager
} from '../common/lifecycleManager'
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

/** How long a node may take to accept a connection. */
const SOCKET_TIMEOUT_MILLISECONDS = 30000

/** Ends a connection attempt that no wallet needs any more. */
const abandonedError = new Error('Every Polkadot wallet stopped')

const { ed25519PairFromSeed, isAddress, mnemonicToMiniSecret, encodeAddress } =
  utilCrypto

export class PolkadotTools implements EdgeCurrencyTools {
  env: PluginEnvironment<PolkadotNetworkInfo>
  io: EdgeIo
  log: EdgeLog
  builtinTokens: EdgeTokenMap
  currencyInfo: EdgeCurrencyInfo
  networkInfo: PolkadotNetworkInfo

  /** The info server can replace the list in `env`, but not this one. */
  private readonly builtinRpcNodes: string[]

  // The SDK is wallet-agnostic and we need to track how many wallets are relying on it and disconnect if zero
  polkadotApiSubscribers: Set<string>
  protected socketTimeoutMs = SOCKET_TIMEOUT_MILLISECONDS
  private readonly connection: LifecycleManager<ApiPromise>
  private nextNodeIndex = 0

  /** Wallets retry for as long as an outage lasts, so say it once. */
  private readonly failureLog: FailureLog

  constructor(env: PluginEnvironment<PolkadotNetworkInfo>) {
    const { builtinTokens, currencyInfo, io, log, networkInfo } = env
    this.env = env
    this.log = log
    this.failureLog = makeFailureLog(log)
    this.builtinTokens = builtinTokens
    this.currencyInfo = currencyInfo
    this.io = io
    this.networkInfo = networkInfo
    this.builtinRpcNodes = networkInfo.rpcNodes

    this.polkadotApiSubscribers = new Set()
    this.connection = makeLifecycleManager({
      onStart: async signal => await this.openConnection(signal),
      onStop: async api => {
        await api.disconnect().catch((error: unknown) => {
          this.log.warn('Polkadot disconnect error:', describeError(error))
        })
      },
      onError: (error: unknown) => {
        if (error === abandonedError) return
        this.failureLog.report('Polkadot connection', describeError(error))
      }
    })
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
   * Joins the connection all wallets share, opening it if needed.
   * Returns undefined if no node can be reached. An outage logs why once.
   * The wallet keeps its share either way, so call `disconnectApi` once it
   * stops trying.
   */
  async connectApi(walletId: string): Promise<ApiPromise | undefined> {
    this.polkadotApiSubscribers.add(walletId)
    return await this.connection.get()
  }

  /**
   * Gives up a wallet's share of the connection.
   * The last wallet to leave closes it, even if it is still being opened.
   */
  async disconnectApi(walletId: string): Promise<void> {
    this.polkadotApiSubscribers.delete(walletId)
    if (this.polkadotApiSubscribers.size > 0) return
    this.connection.stop()
  }

  /**
   * Creates an SDK instance, which starts connecting right away.
   */
  protected makeApi(rpcNodes: string[]): ApiPromise {
    return new ApiPromise({
      initWasm: false,
      provider: new WsProvider(rpcNodes)
    })
  }

  /**
   * Tries each node in turn until one loads.
   */
  private async openConnection(signal: AbortSignal): Promise<ApiPromise> {
    // Every wallet can leave while we wait for an older connection to close:
    if (signal.aborted) throw abandonedError
    const aborted = new Promise<never>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(abandonedError))
    })
    // An abort between two attempts has nothing else listening for it:
    aborted.catch(() => undefined)

    const rpcNodes = this.getRpcNodes()
    const failures: string[] = []
    for (let i = 0; i < rpcNodes.length; ++i) {
      // Put this attempt's node first. The SDK moves down the list by itself
      // if the node drops us later:
      const start = this.nextNodeIndex % rpcNodes.length
      const api = this.makeApi([
        ...rpcNodes.slice(start),
        ...rpcNodes.slice(0, start)
      ])
      try {
        await Promise.race([this.waitForApi(api), aborted])
        this.failureLog.clear('Polkadot connection')
        return api
      } catch (error: unknown) {
        // This also ends the SDK's own endless reconnect attempts:
        await api.disconnect().catch((error: unknown) => {
          this.log.warn('Polkadot disconnect error:', describeError(error))
        })
        if (signal.aborted) throw abandonedError
        failures.push(`${rpcNodes[start]}: ${describeError(error)}`)
        this.nextNodeIndex = start + 1
      }
    }
    throw new Error(`No Polkadot node answered. ${failures.join(', ')}`)
  }

  /**
   * Picks the nodes to try. The info server can replace the built-in list
   * while the app runs. The SDK refuses a whole list if one address is not a
   * WebSocket, so leave those out.
   */
  private getRpcNodes(): string[] {
    const isUsable = (node: string): boolean => /^wss?:\/\//.test(node)
    const { rpcNodes } = this.env.networkInfo
    const latestNodes = rpcNodes.filter(isUsable)
    const ignoredNodes = rpcNodes.filter(node => !isUsable(node))

    const problems: string[] = []
    if (ignoredNodes.length > 0) {
      problems.push(`Ignoring non-WebSocket nodes: ${ignoredNodes.join(', ')}.`)
    }
    if (latestNodes.length === 0) {
      problems.push('No usable nodes, so using the built-in ones.')
    }
    if (problems.length > 0) {
      this.failureLog.report('Polkadot node list', problems.join(' '))
    } else {
      this.failureLog.clear('Polkadot node list')
    }

    return latestNodes.length > 0
      ? latestNodes
      : this.builtinRpcNodes.filter(isUsable)
  }

  /**
   * Waits for the SDK to load the chain's metadata.
   *
   * `ApiPromise.create` never settles if the node is unreachable, so this uses
   * `isReadyOrError`, which rejects if the socket or the first load fails.
   * Only opening the socket has a time limit here. The load is several
   * requests, which the SDK times out one by one, and is slow on some phones.
   */
  private async waitForApi(api: ApiPromise): Promise<void> {
    const connected = new Promise<void>(resolve => {
      api.once('connected', () => resolve())
    })
    await timeout(
      Promise.race([connected, api.isReadyOrError]),
      this.socketTimeoutMs,
      new Error('Timed out opening the socket')
    )
    await api.isReadyOrError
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

/**
 * A failed socket rejects with an event, which has no useful string form.
 */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : 'The socket failed'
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
