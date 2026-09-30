import {
  asArray,
  asBoolean,
  asCodec,
  asEither,
  asMaybe,
  asNull,
  asNumber,
  asObject,
  asOptional,
  asString,
  asUnknown,
  asValue,
  Cleaner
} from 'cleaners'

export interface HyperCoreNetworkInfo {
  /** Hyperliquid API base, serving both `/info` and `/exchange`. */
  apiServers: string[]

  /** HyperEVM JSON-RPC servers, used to reach the balance checker. */
  evmRpcServers: string[]

  /**
   * HyperEVM contract that batch-reads HyperCore spot balances through the
   * spot-balance precompile. The fallback when the info API is unreachable.
   */
  balanceCheckerContract: string

  /** The spot token that is the wallet's native currency (HYPE). */
  nativeToken: HyperCoreTokenLocation

  /**
   * Dollar tokens that can pay network fees, in the order the engine offers
   * them. They pay the one-time fee HyperCore charges the sender of the first
   * transfer to an account that does not exist yet, and the fee on moving
   * themselves to HyperEVM when the wallet has no HYPE for it.
   */
  feeTokenIds: string[]

  hyperliquidChain: 'Mainnet' | 'Testnet'

  /** The chain id user-signed actions carry in their EIP-712 domain. */
  signatureChainId: string

  /** Other EIP-712 chain ids swap providers sign their actions with. */
  providerSignatureChainIds: string[]
}

/**
 * Everything the API needs to name a spot token. `contractAddress` is the
 * token's 16-byte HyperCore token id, which is permanent, as are the name and
 * index assigned at deploy time.
 */
export interface HyperCoreTokenLocation {
  contractAddress: string
  name: string
  index: number
  /**
   * The network's decimals, for a token found in the spot token list. The user
   * can give a custom token other decimals. Built-in tokens use the network's.
   */
  weiDecimals?: number
}

export const asHyperCoreTokenLocation = asObject({
  contractAddress: asString,
  name: asString,
  index: asNumber
})

//
// Info Payload
//

export const asHyperCoreInfoPayload = asObject({
  apiServers: asOptional(asArray(asString)),
  evmRpcServers: asOptional(asArray(asString)),
  balanceCheckerContract: asOptional(asString)
})
export type HyperCoreInfoPayload = ReturnType<typeof asHyperCoreInfoPayload>

//
// Wallet data
//

export const asHyperCoreWalletOtherData = asObject({
  /** Time (ms) of the newest ledger update processed. */
  ledgerCursor: asMaybe(asNumber, 0),

  /** Time (ms) of the newest trade fill processed. */
  fillCursor: asMaybe(asNumber, 0),

  /**
   * The rows at each cursor, as JSON. History queries repeat them, so this
   * tells an idle poll from new activity.
   */
  newestRows: asMaybe(
    asObject({
      ledgerCursor: asOptional(asString),
      fillCursor: asOptional(asString)
    }),
    (): { ledgerCursor?: string; fillCursor?: string } => ({})
  ),

  /** The tokens history was read for up to those times. */
  historyTokenIds: asMaybe(asArray(asString), () => []),

  /**
   * Time (ms) of the newest ledger update we could not read. A send from
   * around then may be in the ledger without us knowing.
   */
  ledgerSkippedAt: asMaybe(asNumber, 0),

  /**
   * Sends whose ledger hash we do not know, keyed by nonce. History reuses these txids so the send is not listed
   * twice once its ledger entry arrives.
   */
  unresolvedNonces: asMaybe(asObject(asString), () => ({}))
})
export type HyperCoreWalletOtherData = ReturnType<
  typeof asHyperCoreWalletOtherData
>

//
// Keys
//

export interface HyperCorePrivateKeys {
  mnemonic?: string
  privateKey: string
}
export const asHyperCorePrivateKeys = (
  pluginId: string
): Cleaner<HyperCorePrivateKeys> => {
  const asMnemonic = asObject({
    [`${pluginId}Mnemonic`]: asOptional(asString),
    // Core only renames the hex key when it splits a HyperEVM wallet:
    hyperevmMnemonic: asOptional(asString)
  })
  const asKey = asObject({ [`${pluginId}Key`]: asString })

  return asCodec(
    raw => {
      const mnemonics = asMnemonic(raw)
      return {
        mnemonic:
          mnemonics[`${pluginId}Mnemonic`] ?? mnemonics.hyperevmMnemonic,
        privateKey: asKey(raw)[`${pluginId}Key`]
      }
    },
    clean => ({
      ...(clean.mnemonic != null
        ? { [`${pluginId}Mnemonic`]: clean.mnemonic }
        : {}),
      [`${pluginId}Key`]: clean.privateKey
    })
  )
}

/** The fields of a `sendAsset` typed-data request that `signMessage` checks. */
export const asSendAssetTypedData = asObject({
  domain: asObject({
    name: asString,
    chainId: asEither(asNumber, asString)
  }),
  message: asObject({
    hyperliquidChain: asString,
    destination: asString,
    sourceDex: asString,
    token: asString,
    amount: asString,
    fromSubAccount: asString,
    nonce: asEither(asNumber, asString)
  })
})

/** The `types` of an EIP-712 typed-data request. */
export const asTypedDataTypes = asObject(
  asArray(asObject({ name: asString, type: asString }))
)
export type TypedDataTypes = ReturnType<typeof asTypedDataTypes>

/**
 * The fields of a relay `NonceMapping` typed-data request that `signMessage`
 * checks.
 */
export const asNonceMappingTypedData = asObject({
  domain: asObject({
    name: asString,
    version: asString,
    chainId: asEither(asNumber, asString),
    verifyingContract: asString
  }),
  message: asObject({
    chainId: asString,
    wallet: asString,
    depositor: asString
  })
})

/** `signMessage` only signs EIP-712 typed data, passed as JSON. */
export const asHyperCoreSignMessageParams = asOptional(
  asObject({
    typedData: asOptional(asBoolean, false)
  }),
  { typedData: false }
)

//
// Info API
//

export const asSpotMeta = asObject({
  tokens: asArray(
    asObject({
      name: asString,
      index: asNumber,
      tokenId: asString,
      weiDecimals: asNumber,
      fullName: asOptional(asEither(asString, asNull)),
      /** The HyperEVM contract the token is linked to, if any. */
      evmContract: asOptional(
        asEither(
          asObject({
            address: asString,
            /** Decimals the contract has beyond `weiDecimals`. */
            evm_extra_wei_decimals: asNumber
          }),
          asNull
        )
      )
    })
  ),
  /** Trading pairs, as `[base, quote]` token indexes. */
  universe: asArray(
    asObject({
      name: asString,
      tokens: asArray(asNumber)
    })
  )
})
export type HyperCoreSpotMeta = ReturnType<typeof asSpotMeta>
export type HyperCoreSpotToken = HyperCoreSpotMeta['tokens'][number]

export const asSpotClearinghouseState = asObject({
  balances: asArray(
    asObject({
      coin: asString,
      token: asNumber,
      total: asString,
      hold: asString
    })
  )
})

/** What a transfer to an account would cost, and whether it is allowed. */
export const asPreTransferCheck = asObject({
  /** The activation fee in whole dollar-token units, zero if none applies. */
  fee: asString,
  isSanctioned: asBoolean
})

/** Mid prices by trading pair name. */
export const asAllMids = asObject(asString)

const asSpotTransferDelta = asObject({
  type: asValue('spotTransfer' as const),
  token: asString,
  amount: asString,
  user: asString,
  destination: asString,
  fee: asOptional(asString, '0'),
  nativeTokenFee: asOptional(asString, '0'),
  feeToken: asOptional(asString, ''),
  nonce: asOptional(asNumber)
})

/** `sendAsset`, which can move tokens between the spot and perp dexes. */
const asSendDelta = asObject({
  type: asValue('send' as const),
  token: asString,
  amount: asString,
  user: asString,
  destination: asString,
  sourceDex: asString,
  destinationDex: asString,
  fee: asOptional(asString, '0'),
  nativeTokenFee: asOptional(asString, '0'),
  feeToken: asOptional(asString, ''),
  nonce: asOptional(asNumber)
})

const asStakingTransferDelta = asObject({
  type: asValue('cStakingTransfer' as const),
  token: asString,
  amount: asString,
  isDeposit: asBoolean
})

/** Moves USDC between the spot and perp balances of one account. */
const asAccountClassTransferDelta = asObject({
  type: asValue('accountClassTransfer' as const),
  usdc: asString,
  toPerp: asBoolean
})

/** The initial distribution of a new token, or a claimed reward. */
const asDistributionDelta = asObject({
  type: asValue('spotGenesis' as const, 'rewardsClaim' as const),
  token: asString,
  amount: asString
})

export const asLedgerDelta = asEither(
  asSpotTransferDelta,
  asSendDelta,
  asDistributionDelta,
  asStakingTransferDelta,
  asAccountClassTransferDelta
)
export type HyperCoreLedgerDelta = ReturnType<typeof asLedgerDelta>

/**
 * The activation fee of an account first funded from HyperEVM. It comes out
 * of the received tokens, in an entry with the same hash as the transfer.
 */
export const asAccountActivationGasDelta = asObject({
  type: asValue('accountActivationGas' as const),
  token: asString,
  amount: asString
})

export const asLedgerUpdate = asObject({
  time: asNumber,
  hash: asString,
  delta: asUnknown
})
export type HyperCoreLedgerUpdate = ReturnType<typeof asLedgerUpdate>

export const asUserFill = asObject({
  /** A pair in the spot universe, such as `@107`, or the name of a perp. */
  coin: asString,
  px: asString,
  sz: asString,
  /** `B` buys the base token and `A` sells it. */
  side: asValue('A', 'B'),
  time: asNumber,
  hash: asString,
  tid: asNumber,
  /** Negative for a maker rebate. */
  fee: asString,
  feeToken: asString
})
export type HyperCoreUserFill = ReturnType<typeof asUserFill>

/** A page of ledger updates or fills, whose rows are cleaned one by one. */
export const asHistoryPage = asArray(asUnknown)

/** What can still identify a history row that does not match its cleaner. */
export const asHistoryRowLabel = asObject({
  hash: asMaybe(asString),
  tid: asMaybe(asNumber),
  time: asMaybe(asNumber)
})

//
// Exchange API
//

export const asExchangeResponse = asObject({
  status: asString,
  response: asUnknown
})

export const asHyperCoreSpotSendAction = asObject({
  type: asValue('spotSend' as const),
  hyperliquidChain: asString,
  signatureChainId: asString,
  destination: asString,
  token: asString,
  amount: asString,
  time: asNumber
})
export type HyperCoreSpotSendAction = ReturnType<
  typeof asHyperCoreSpotSendAction
>

export const asHyperCoreSendAssetAction = asObject({
  type: asValue('sendAsset' as const),
  hyperliquidChain: asString,
  signatureChainId: asString,
  destination: asString,
  sourceDex: asString,
  destinationDex: asString,
  token: asString,
  amount: asString,
  fromSubAccount: asString,
  nonce: asNumber
})
export type HyperCoreSendAssetAction = ReturnType<
  typeof asHyperCoreSendAssetAction
>

/**
 * Spend options a swap provider can set. A `destinationDex` turns the
 * transfer into a `sendAsset` from our spot balance into that dex of the
 * destination account (the perp dex is named by an empty string), which is
 * how bridges such as Relay take deposits.
 */
export const asHyperCoreSpendOtherParams = asObject({
  destinationDex: asOptional(asString)
})

/** What `makeSpend` leaves for `signTx`, which stamps the nonce. */
export const asHyperCoreUnsignedTx = asObject({
  destination: asString,
  token: asString,
  amount: asString,
  destinationDex: asOptional(asString)
})

export const asHyperCoreSignedTx = asObject({
  action: asEither(asHyperCoreSpotSendAction, asHyperCoreSendAssetAction),
  nonce: asNumber,
  signature: asObject({ r: asString, s: asString, v: asNumber })
})
export type HyperCoreSignedTx = ReturnType<typeof asHyperCoreSignedTx>
