import { mul, toFixed } from 'biggystring'
import {
  EdgeCurrencyInfo,
  EdgeCurrencyTools,
  EdgeEncodeUri,
  EdgeFetchFunction,
  EdgeIo,
  EdgeLog,
  EdgeMetaToken,
  EdgeParsedUri,
  EdgeTokenMap,
  EdgeWalletInfo,
  JsonObject
} from 'edge-core-js/types'
import type { WalletBackend } from 'react-native-monero'
import { CppBridge } from 'react-native-monero/lib/src/CppBridge'
import { base64 } from 'rfc4648'

import { PluginEnvironment } from '../common/innerPlugin'
import { parseUriCommon } from '../common/uriHelpers'
import {
  cleanServerUrl,
  getLegacyDenomination,
  makeEngineFetch,
  mergeDeeply
} from '../common/utils'
import {
  asGetBlockCountResponse,
  asMoneroKeyOptions,
  asMoneroPrivateKeys,
  asSafeMoneroWalletInfo,
  EDGE_MONERO_SERVER,
  MoneroIo,
  MoneroNetworkInfo
} from './moneroTypes'

interface NymCppBridge {
  setNymEnabled: (enabled: boolean, baseUrl: string) => Promise<void>
  resolveFetch: (
    requestId: string,
    status: number,
    bodyBase64: string
  ) => Promise<void>
  rejectFetch: (requestId: string, errorMessage: string) => Promise<void>
}

/** The server that an open wallet uses, and how. */
interface ServerClaim {
  backend: WalletBackend
  daemonAddress: string
  useNym: boolean
  /** True once another wallet had to wait for this one. */
  hasWaiter?: boolean
}

/**
 * Says if two wallets can be open together with a library that lacks
 * `hasWalletServers`: beside a wallet that uses Nym, a light wallet needs to
 * have the same server.
 */
function canShareLibrary(a: ServerClaim, b: ServerClaim): boolean {
  return (
    a.daemonAddress.replace(/\/$/, '') === b.daemonAddress.replace(/\/$/, '') ||
    !((a.useNym && b.backend === 'lws') || (b.useNym && a.backend === 'lws'))
  )
}

/**
 * Thrown when a Monero payment is requested with a standalone payment id (a
 * `tx_payment_id` URI parameter). Monero only delivers a payment id to the
 * recipient when it is embedded in an integrated address: long ids are ignored
 * by the receiving wallet and short ids cannot be sent on their own, so we
 * reject rather than sending to the bare address without it.
 */
class UnsupportedPaymentIdError extends Error {
  constructor() {
    super(
      'Monero no longer supports separate payment IDs. Ask the recipient for an integrated address.'
    )
    this.name = 'UnsupportedPaymentIdError'
    Object.setPrototypeOf(this, UnsupportedPaymentIdError.prototype)
  }
}

export class MoneroTools implements EdgeCurrencyTools {
  cppBridge: CppBridge
  moneroIo: MoneroIo
  io: EdgeIo
  engineFetch: EdgeFetchFunction
  log: EdgeLog
  builtinTokens: EdgeTokenMap
  currencyInfo: EdgeCurrencyInfo
  networkInfo: MoneroNetworkInfo
  private readonly serverClaims = new Set<ServerClaim>()
  private lightWalletQueue: Promise<void> = Promise.resolve()
  private nymFetchUsers = 0
  private unsubscribeNymFetch?: () => void

  constructor(env: PluginEnvironment<MoneroNetworkInfo>) {
    const { builtinTokens, currencyInfo, io, log, nativeIo, networkInfo } = env
    this.io = io
    this.engineFetch = makeEngineFetch(io)
    this.log = log
    this.currencyInfo = currencyInfo
    this.builtinTokens = builtinTokens
    this.networkInfo = networkInfo

    const moneroIo = nativeIo.monero as MoneroIo
    if (moneroIo == null) throw new Error('Need monero native IO')
    this.moneroIo = moneroIo
    this.cppBridge = new CppBridge(moneroIo)
    this.log.warn(
      `init: plugin created (network=${networkInfo.networkType} ` +
        `lws=${cleanServerUrl(networkInfo.edgeLwsServer)})`
    )
  }

  private get nymCppBridge(): NymCppBridge {
    return this.cppBridge as unknown as NymCppBridge
  }

  /**
   * Registers the server of a wallet before the wallet's first request.
   * Returns a function that ends the claim, to call once the wallet is closed.
   * It says if another wallet had to wait for this one.
   * Throws if the wallet has to wait for one that is open.
   */
  claimServer(claim: ServerClaim): () => boolean {
    if (!this.moneroIo.methodNames.includes('hasWalletServers')) {
      const blockers = [...this.serverClaims].filter(
        other => !canShareLibrary(claim, other)
      )
      for (const blocker of blockers) blocker.hasWaiter = true
      if (blockers.length > 0) {
        throw new Error(
          'Waiting for another Monero wallet to close: this version of the Monero library uses one server at a time with Nym'
        )
      }
    }

    // A copy, so each claim is its own entry:
    const entry: ServerClaim = { ...claim }
    this.serverClaims.add(entry)
    return () => {
      this.serverClaims.delete(entry)
      return entry.hasWaiter === true
    }
  }

  /**
   * Runs `open` when it is this light wallet's turn. The library holds one
   * setting at a time, so each light wallet sends its own right before it
   * opens, one wallet at a time, in the order of the calls.
   *
   * This is a queue and not `makeMutex`, which can run a call that arrives
   * during a release beside the next one that waits.
   */
  async openLightWallet(open: () => Promise<void>): Promise<void> {
    const opening = this.lightWalletQueue.then(open)
    // The next wallet gets its turn after a failure too:
    this.lightWalletQueue = opening.catch(() => {})
    await opening
  }

  async setupNymFetch(
    enabled: boolean,
    daemonAddress: string
  ): Promise<() => Promise<void>> {
    if (!enabled) {
      if (this.nymFetchUsers === 0) {
        await this.nymCppBridge.setNymEnabled(false, '')
      }
      return async () => {}
    }

    this.log.warn(
      `init: enabling nym proxy for ${cleanServerUrl(daemonAddress)} ` +
        `(users=${this.nymFetchUsers})`
    )

    if (this.unsubscribeNymFetch == null) {
      this.unsubscribeNymFetch = this.moneroIo.on('walletEvent', event => {
        if (event.eventName !== 'nymFetchRequest') return

        // The native layer reuses the walletId field as the request id for
        // this event type. A single shared listener prevents duplicate
        // fetches when multiple Monero engines are active.
        this.handleNymFetchRequest(event.walletId, event.data).catch(() => {
          // handleNymFetchRequest reports failures through rejectFetch.
        })
      })
    }

    this.nymFetchUsers += 1
    try {
      await this.nymCppBridge.setNymEnabled(
        true,
        daemonAddress.replace(/\/$/, '')
      )
    } catch (error: unknown) {
      this.log.warn(`init: FAILURE enabling nym proxy: ${String(error)}`)
      this.nymFetchUsers -= 1
      if (this.nymFetchUsers === 0 && this.unsubscribeNymFetch != null) {
        this.unsubscribeNymFetch()
        this.unsubscribeNymFetch = undefined
      }
      throw error
    }

    let released = false
    return async () => {
      if (released) return
      released = true

      if (this.nymFetchUsers > 0) this.nymFetchUsers -= 1
      if (this.nymFetchUsers === 0) {
        try {
          await this.nymCppBridge.setNymEnabled(false, '')
        } finally {
          // A wallet that starts during the call uses the same listener:
          if (this.nymFetchUsers === 0 && this.unsubscribeNymFetch != null) {
            this.unsubscribeNymFetch()
            this.unsubscribeNymFetch = undefined
          }
        }
      }
    }
  }

  private async handleNymFetchRequest(
    requestId: string,
    payloadJson: string
  ): Promise<void> {
    try {
      const payload = JSON.parse(payloadJson) as {
        url: string
        method: string
        headers: Record<string, string>
        bodyBase64: string
      }

      const bodyBytes = base64.parse(payload.bodyBase64)
      let body: ArrayBuffer | undefined
      if (bodyBytes.length > 0) {
        body = new ArrayBuffer(bodyBytes.length)
        new Uint8Array(body).set(bodyBytes)
      }

      const response = await this.io.fetch(payload.url, {
        method: payload.method,
        headers: payload.headers,
        body,
        privacy: 'nym'
      })

      const responseBytes = new Uint8Array(await response.arrayBuffer())
      await this.nymCppBridge.resolveFetch(
        requestId,
        response.status,
        responseBytes.length > 0 ? base64.stringify(responseBytes) : ''
      )
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      // A failed nym request stops the wallet from syncing at all, and the
      // native layer only sees the rejection, so log it on this side too:
      this.log.warn(`sync: FAILURE nym fetch ${requestId}: ${message}`)
      try {
        await this.nymCppBridge.rejectFetch(requestId, message)
      } catch (rejectError: unknown) {
        this.log.warn(`sync: FAILURE nym rejectFetch: ${String(rejectError)}`)
      }
    }
  }

  async getBlockCount(monerodUrl: string): Promise<number> {
    const url = `${monerodUrl.replace(/\/$/, '')}/json_rpc`
    const response = await this.engineFetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: '0',
        method: 'get_block_count'
      })
    })
    if (!response.ok) {
      const text = await response.text()
      throw new Error(`get_block_count failed ${response.status}: ${text}`)
    }
    const json = await response.json()
    const parsed = asGetBlockCountResponse(json)
    return parsed.result.count
  }

  async getDisplayPrivateKey(
    privateWalletInfo: EdgeWalletInfo
  ): Promise<string> {
    const { pluginId } = this.currencyInfo
    const { birthdayHeight, moneroKey } = asMoneroPrivateKeys(pluginId)(
      privateWalletInfo.keys
    )
    const birthdayHeightString =
      birthdayHeight != null
        ? `\n\nBirthday Height:\n${birthdayHeight.toString()}`
        : ''
    return `Seed Phrase:\n${moneroKey}${birthdayHeightString}`
  }

  async getDisplayPublicKey(publicWalletInfo: EdgeWalletInfo): Promise<string> {
    const { keys } = asSafeMoneroWalletInfo(publicWalletInfo)
    return keys.moneroViewKeyPrivate
  }

  async importPrivateKey(
    input: string,
    opts?: JsonObject
  ): Promise<JsonObject> {
    const { pluginId } = this.currencyInfo
    const { networkType } = this.networkInfo
    const mnemonic = input.trim()

    const keys = await this.cppBridge.seedAndKeysFromMnemonic(
      mnemonic,
      networkType
    )

    const { birthdayHeight } = asMoneroKeyOptions(opts)

    const currentNetworkHeight = await this.getBlockCount(EDGE_MONERO_SERVER)
    if (birthdayHeight > currentNetworkHeight) {
      throw new Error('InvalidBirthdayHeight') // must be less than current block height
    }

    return {
      [`${pluginId}Key`]: mnemonic,
      [`${pluginId}BirthdayHeight`]: birthdayHeight,
      [`${pluginId}SpendKeyPrivate`]: keys.secretSpendKey,
      [`${pluginId}SpendKeyPublic`]: keys.publicSpendKey
    }
  }

  async createPrivateKey(walletType: string): Promise<JsonObject> {
    if (walletType !== this.currencyInfo.walletType) {
      throw new Error('InvalidWalletType')
    }
    const { networkType } = this.networkInfo

    const generatedWallet = await this.cppBridge.generateWallet(networkType)

    const birthdayHeight = await this.getBlockCount(EDGE_MONERO_SERVER)

    return await this.importPrivateKey(generatedWallet.mnemonic, {
      birthdayHeight
    })
  }

  async derivePublicKey(walletInfo: EdgeWalletInfo): Promise<JsonObject> {
    if (walletInfo.type !== this.currencyInfo.walletType) {
      throw new Error('InvalidWalletType')
    }

    const { pluginId } = this.currencyInfo
    const { networkType } = this.networkInfo

    const moneroPrivateKeys = asMoneroPrivateKeys(pluginId)(walletInfo.keys)
    const { moneroKey } = moneroPrivateKeys

    const derivedKeys = await this.cppBridge.seedAndKeysFromMnemonic(
      moneroKey,
      networkType
    )

    return {
      moneroAddress: derivedKeys.address,
      moneroViewKeyPrivate: derivedKeys.secretViewKey,
      moneroViewKeyPublic: derivedKeys.publicViewKey,
      moneroSpendKeyPublic: derivedKeys.publicSpendKey
    }
  }

  async isValidAddress(address: string): Promise<boolean> {
    const { networkType } = this.networkInfo
    return await this.cppBridge.isValidAddress(address, networkType)
  }

  async parseUri(
    uri: string,
    currencyCode?: string,
    customTokens?: EdgeMetaToken[]
  ): Promise<EdgeParsedUri> {
    const { pluginId } = this.currencyInfo
    const { networkType } = this.networkInfo
    const networks = { [pluginId]: true, monero: true }

    if (uri.startsWith('monero:')) {
      try {
        const parsed = await this.cppBridge.parseUri(uri, networkType)

        const edgeParsedUri: EdgeParsedUri = {
          publicAddress: parsed.address
        }

        if (parsed.amount !== '0' && parsed.amount !== '') {
          edgeParsedUri.nativeAmount = parsed.amount
          edgeParsedUri.currencyCode = currencyCode ?? 'XMR'
        }

        // A non-empty paymentId means the URI carried a standalone
        // tx_payment_id; integrated addresses keep the id inside the address
        // itself. Reject rather than silently sending to the bare address
        // without it.
        if (parsed.paymentId !== '') {
          throw new UnsupportedPaymentIdError()
        }

        if (parsed.recipientName !== '' || parsed.txDescription !== '') {
          edgeParsedUri.metadata = {}
          if (parsed.recipientName !== '') {
            edgeParsedUri.metadata.name = parsed.recipientName
          }
          if (parsed.txDescription !== '') {
            edgeParsedUri.metadata.notes = parsed.txDescription
          }
        }

        return edgeParsedUri
      } catch (e) {
        // A standalone payment id is an intentional rejection, not a parse
        // failure, so surface it instead of retrying via the common parser:
        if (e instanceof UnsupportedPaymentIdError) throw e
        // Fall through to the common parser if native parsing fails:
        this.log.warn(
          `Native parseUri failed, using common parser: ${String(e)}`
        )
      }
    }

    const { parsedUri, edgeParsedUri } = await parseUriCommon({
      currencyInfo: this.currencyInfo,
      uri,
      networks,
      builtinTokens: this.builtinTokens,
      currencyCode: currencyCode ?? 'XMR',
      customTokens
    })

    const address = edgeParsedUri.publicAddress ?? ''

    const isValid = await this.isValidAddress(address)
    if (!isValid) {
      throw new Error('InvalidPublicAddressError')
    }

    const txAmount = parsedUri.query.tx_amount
    if (txAmount != null && edgeParsedUri.nativeAmount == null) {
      const denom = getLegacyDenomination(
        currencyCode ?? 'XMR',
        this.currencyInfo,
        customTokens ?? [],
        this.builtinTokens
      )
      if (denom != null) {
        let nativeAmount = mul(txAmount, denom.multiplier)
        nativeAmount = toFixed(nativeAmount, 0, 0)
        edgeParsedUri.nativeAmount = nativeAmount
        edgeParsedUri.currencyCode = currencyCode ?? 'XMR'
      }
    }

    // Reject a standalone tx_payment_id for the same reason as the native
    // branch above: Monero cannot deliver it without an integrated address.
    if (parsedUri.query.tx_payment_id != null) {
      throw new UnsupportedPaymentIdError()
    }

    const recipientName = parsedUri.query.recipient_name
    const txDescription = parsedUri.query.tx_description
    if (recipientName != null || txDescription != null) {
      edgeParsedUri.metadata = edgeParsedUri.metadata ?? {}
      if (recipientName != null) {
        edgeParsedUri.metadata.name = recipientName
      }
      if (txDescription != null) {
        edgeParsedUri.metadata.notes = txDescription
      }
    }

    return edgeParsedUri
  }

  async encodeUri(
    obj: EdgeEncodeUri,
    _customTokens: EdgeMetaToken[] = []
  ): Promise<string> {
    const { publicAddress, nativeAmount, label, message } = obj
    const { networkType } = this.networkInfo

    if (publicAddress == null) {
      throw new Error('InvalidPublicAddressError')
    }

    const isValid = await this.isValidAddress(publicAddress)
    if (!isValid) {
      throw new Error('InvalidPublicAddressError')
    }

    if (nativeAmount == null && label == null && message == null) {
      return publicAddress
    }

    const uri = await this.cppBridge.encodeUri(
      {
        address: publicAddress,
        amount: nativeAmount ?? '0',
        recipientName: label,
        txDescription: message
      },
      networkType
    )

    return uri
  }
}

export async function makeCurrencyTools(
  env: PluginEnvironment<MoneroNetworkInfo>
): Promise<MoneroTools> {
  return new MoneroTools(env)
}

export async function updateInfoPayload(
  env: PluginEnvironment<MoneroNetworkInfo>,
  infoPayload: JsonObject
): Promise<void> {
  const { ...networkInfo } = infoPayload
  env.networkInfo = mergeDeeply(env.networkInfo, networkInfo)
}

export { makeCurrencyEngine } from './MoneroEngine'
