import { createFetchAdapter } from '@haverstack/axios-fetch-adapter'
import { Address } from '@ton/core'
import { TonClient } from '@ton/ton'
import { div } from 'biggystring'
import { validateMnemonic } from 'bip39'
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
import { asyncStaggeredRace } from '../common/promiseUtils'
import { asSafeCommonWalletInfo } from '../common/types'
import { encodeUriCommon, parseUriCommon } from '../common/uriHelpers'
import { getLegacyDenomination, mergeDeeply } from '../common/utils'
import { fetchDrpc as fetchDrpcRequest } from './tonDrpc'
import {
  bip39ToTonKey,
  getTonDisplayPhrase,
  getTonKeyPair,
  getTonPrivateKey,
  isTonMnemonic,
  makeTonMnemonic
} from './tonKeys'
import {
  asTonImportOptions,
  asTonInitOptions,
  asTonPrivateKeys,
  TonInfoPayload,
  TonInitOptions,
  TonNetworkInfo,
  TonPrivateKeys,
  wasTonPrivateKeys
} from './tonTypes'

export class TonTools implements EdgeCurrencyTools {
  io: EdgeIo
  builtinTokens: EdgeTokenMap
  currencyInfo: EdgeCurrencyInfo
  networkInfo: TonNetworkInfo
  initOptions: TonInitOptions
  log: EdgeLog

  fetchAdaptor: ReturnType<typeof createFetchAdapter>
  getTonCenterClients: () => TonClient[]

  constructor(env: PluginEnvironment<TonNetworkInfo>) {
    const { builtinTokens, currencyInfo, initOptions, io } = env
    this.io = io
    this.currencyInfo = currencyInfo
    this.builtinTokens = builtinTokens
    this.networkInfo = env.networkInfo
    this.initOptions = asTonInitOptions(initOptions)
    this.log = env.log

    // Barebones fetch adaptor to work specifically with the @ton/ton library
    this.fetchAdaptor = createFetchAdapter({
      fetch: async (
        input: RequestInfo | URL,
        init?: RequestInit | undefined
      ): Promise<Response> => {
        if (!(input instanceof Request)) throw new Error('Invalid input')

        const fetchHeaders: Record<string, string> = {}
        for (const [key, value] of input.headers.entries()) {
          fetchHeaders[key] = value
        }

        const res = await io.fetch(input.url, {
          headers: fetchHeaders,
          method: input.method,
          body: await input.arrayBuffer()
        })

        const out = {
          headers: res.headers,
          ok: res.ok,
          status: res.status,
          arrayBuffer: async () => await res.arrayBuffer(),
          json: async () => await res.json(),
          text: async () => await res.text()
        }

        return out as Response
      }
    })

    this.getTonCenterClients = () => {
      const apiKeys = [undefined, ...this.initOptions.tonCenterApiKeys]
      const clients = apiKeys.map(apiKey => {
        return new TonClient({
          apiKey,
          endpoint: this.networkInfo.tonCenterUrl,
          httpAdapter: this.fetchAdaptor
        })
      })
      return clients
    }
  }

  async fetchDrpc(path: string, body?: object): Promise<unknown> {
    const funcs: Array<() => Promise<unknown>> = [
      async () =>
        await fetchDrpcRequest(this.io, this.networkInfo.drpcUrl, path, body)
    ]

    const { drpcApiKey } = this.initOptions
    if (drpcApiKey != null && drpcApiKey !== '') {
      const paidBaseUrl = `https://lb.drpc.org/rest/${drpcApiKey}/ton`
      funcs.push(
        async () => await fetchDrpcRequest(this.io, paidBaseUrl, path, body)
      )
    }

    return await asyncStaggeredRace(funcs)
  }

  async getDisplayPrivateKey(
    privateWalletInfo: EdgeWalletInfo
  ): Promise<string> {
    const { pluginId } = this.currencyInfo
    const keys = asTonPrivateKeys(pluginId)(privateWalletInfo.keys)
    const privateKey = await getTonPrivateKey(keys)
    const details = `Private Key:\n${privateKey}\n\nVersion:\n${keys.walletContract}`

    const phrase = await getTonDisplayPhrase(keys)
    if (phrase == null) return details
    return `Seed Phrase:\n${phrase}\n\n${details}`
  }

  async getDisplayPublicKey(publicWalletInfo: EdgeWalletInfo): Promise<string> {
    const { keys } = asSafeCommonWalletInfo(publicWalletInfo)
    return keys.publicKey
  }

  async importPrivateKey(
    userInput: string,
    opts: JsonObject = {}
  ): Promise<JsonObject> {
    const { pluginId } = this.currencyInfo
    const { walletContract } = asTonImportOptions(opts)
    const input = userInput.trim()

    // A private key, as Edge and other wallets show it:
    if (/^[0-9a-fA-F]{64}$/.test(input)) {
      return wasTonPrivateKeys(pluginId)({
        key: input.toLowerCase(),
        walletContract
      })
    }

    // TON's own phrases, as Tonkeeper, Tonhub and MyTonWallet create them.
    // Other wallets also read these TON's way before trying BIP39:
    const phrase = input.toLowerCase().split(/\s+/).join(' ')
    if (await isTonMnemonic(phrase)) {
      const keys: TonPrivateKeys = { mnemonic: phrase, walletContract: 'v5r1' }

      // Released versions build a v5r1 wallet from any mnemonic,
      // so other contracts need the key layout:
      if (walletContract === 'v5r1') return wasTonPrivateKeys(pluginId)(keys)
      return wasTonPrivateKeys(pluginId)({
        key: await getTonPrivateKey(keys),
        recoveryPhrase: phrase,
        walletContract
      })
    }

    // BIP39 phrases, at the path Tonkeeper, MyTonWallet and Trust Wallet use:
    if (validateMnemonic(phrase)) {
      return wasTonPrivateKeys(pluginId)({
        key: await bip39ToTonKey(phrase),
        recoveryPhrase: phrase,
        walletContract
      })
    }

    throw new Error('Invalid mnemonic')
  }

  async createPrivateKey(walletType: string): Promise<JsonObject> {
    if (walletType !== this.currencyInfo.walletType) {
      throw new Error('InvalidWalletType')
    }

    const mnemonic = await makeTonMnemonic(bytes => this.io.random(bytes))
    return await this.importPrivateKey(mnemonic)
  }

  async derivePublicKey(walletInfo: EdgeWalletInfo): Promise<JsonObject> {
    if (walletInfo.type !== this.currencyInfo.walletType) {
      throw new Error('InvalidWalletType')
    }

    const keys = asTonPrivateKeys(this.currencyInfo.pluginId)(walletInfo.keys)
    const keyPair = await getTonKeyPair(keys)
    const publicKeyHex = base16.stringify(keyPair.publicKey)

    return { publicKey: publicKeyHex, walletContract: keys.walletContract }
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
      customTokens
    })

    let address = ''

    if (edgeParsedUri.publicAddress != null) {
      address = edgeParsedUri.publicAddress
    }

    if (!Address.isFriendly(address) && !Address.isRaw(address)) {
      throw new Error('InvalidPublicAddressError')
    }

    edgeParsedUri.uniqueIdentifier = parsedUri.query.memo
    return edgeParsedUri
  }

  async encodeUri(
    obj: EdgeEncodeUri,
    customTokens: EdgeMetaToken[] = []
  ): Promise<string> {
    const { pluginId } = this.currencyInfo
    const { nativeAmount, currencyCode, publicAddress } = obj

    if (!Address.isFriendly(publicAddress) && !Address.isRaw(publicAddress)) {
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
    const encodedUri = encodeUriCommon(obj, pluginId, amount)
    return encodedUri
  }

  async getTokenId(token: EdgeToken): Promise<string> {
    throw new Error('Method not implemented.')
  }
}

export async function makeCurrencyTools(
  env: PluginEnvironment<TonNetworkInfo>
): Promise<TonTools> {
  return new TonTools(env)
}

export async function updateInfoPayload(
  env: PluginEnvironment<TonNetworkInfo>,
  infoPayload: TonInfoPayload
): Promise<void> {
  // In the future, other fields might not be "network info" fields
  const { ...networkInfo } = infoPayload

  // Update plugin NetworkInfo:
  env.networkInfo = mergeDeeply(env.networkInfo, networkInfo)
}

export { makeCurrencyEngine } from './TonEngine'
