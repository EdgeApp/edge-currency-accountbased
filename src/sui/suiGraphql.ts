import type { ObjectOwner, SuiMoveNormalizedType } from '@mysten/sui/client'
import {
  normalizeStructTag,
  normalizeSuiAddress,
  normalizeSuiObjectId,
  SUI_TYPE_ARG
} from '@mysten/sui/utils'
import {
  asArray,
  asBoolean,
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
import { base64 } from 'rfc4648'

import type { SuiBalanceChange, SuiHistoryTx } from './suiTypes'

/** The most balance changes the service returns for one transaction at once. */
const BALANCE_CHANGES_PER_PAGE = 50

const BALANCE_CHANGES_FIELDS = `
  pageInfo { hasNextPage endCursor }
  nodes { amount coinType { repr } owner { address } }
`

export const BALANCE_CHANGES_QUERY = `
  query suiBalanceChanges($digest: String!, $after: String) {
    transaction(digest: $digest) {
      effects {
        balanceChanges(first: ${BALANCE_CHANGES_PER_PAGE}, after: $after) {
          ${BALANCE_CHANGES_FIELDS}
        }
      }
    }
  }
`

/** The most rows the service returns in one page of a connection. */
const PAGE_SIZE = 50

const GAS_SUMMARY_FIELDS = `
  gasSummary {
    computationCost
    storageCost
    storageRebate
    nonRefundableStorageFee
  }
`

export const BALANCES_QUERY = `
  query suiBalances($owner: SuiAddress!, $after: String) {
    address(address: $owner) {
      balances(first: ${PAGE_SIZE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { coinType { repr } totalBalance }
      }
    }
  }
`

/** `$type` is the coin object type, `0x2::coin::Coin<coinType>`. */
export const COINS_QUERY = `
  query suiCoins($owner: SuiAddress!, $type: String!, $after: String) {
    address(address: $owner) {
      objects(first: ${PAGE_SIZE}, after: $after, filter: { type: $type }) {
        pageInfo { hasNextPage endCursor }
        nodes { address version digest contents { json } }
      }
    }
  }
`

/** `$keys` is `[{ address }]`, one per object id, for the latest versions. */
export const OBJECTS_QUERY = `
  query suiObjects($keys: [ObjectKey!]!) {
    multiGetObjects(keys: $keys) {
      address
      version
      digest
      owner {
        __typename
        ... on Shared { initialSharedVersion }
        ... on ConsensusAddressOwner { startVersion address { address } }
      }
    }
  }
`

export const GAS_PRICE_QUERY = `
  query suiGasPrice {
    epoch { referenceGasPrice }
  }
`

export const MOVE_FUNCTION_QUERY = `
  query suiMoveFunction(
    $package: SuiAddress!
    $module: String!
    $function: String!
  ) {
    package(address: $package) {
      module(name: $module) {
        function(name: $function) {
          parameters { signature }
        }
      }
    }
  }
`

/** `$bcs` is the base64 BCS `TransactionData`. */
export const SIMULATE_QUERY = `
  query suiSimulate($bcs: String!) {
    simulateTransaction(transaction: { bcs: { value: $bcs } }) {
      effects {
        status
        executionError { message }
        gasEffects { ${GAS_SUMMARY_FIELDS} }
      }
    }
  }
`

export const EXECUTE_MUTATION = `
  mutation suiExecute($bytes: Base64!, $signatures: [Base64!]!) {
    executeTransaction(transactionDataBcs: $bytes, signatures: $signatures) {
      effects { digest status executionError { message } }
    }
  }
`

/**
 * The transactions that touch `$owner`, oldest first. `$afterCheckpoint` is
 * exclusive, and the page cursor is only good within one sweep.
 */
export const ADDRESS_TRANSACTIONS_QUERY = `
  query suiAddressTransactions(
    $owner: SuiAddress!
    $after: String
    $afterCheckpoint: UInt53
  ) {
    transactions(
      first: ${PAGE_SIZE}
      after: $after
      filter: { affectedAddress: $owner, afterCheckpoint: $afterCheckpoint }
    ) {
      pageInfo { hasNextPage endCursor }
      nodes {
        digest
        sender { address }
        gasInput { gasSponsor { address } }
        transactionBcs
        signatures { signatureBytes }
        effects {
          timestamp
          checkpoint { sequenceNumber }
          gasEffects { ${GAS_SUMMARY_FIELDS} }
          balanceChanges(first: ${BALANCE_CHANGES_PER_PAGE}) {
            ${BALANCE_CHANGES_FIELDS}
          }
        }
      }
    }
  }
`

/**
 * The name a query document declares, which is sent as its `operationName`.
 * The service rejects an anonymous document sent with a name, and logs can
 * only tell operations apart by name, so every document here declares one.
 */
export const getOperationName = (query: string): string => {
  const match = /^\s*(?:query|mutation)\s+([_A-Za-z][_0-9A-Za-z]*)/.exec(query)
  if (match == null) throw new Error('Sui GraphQL query has no operation name')
  return match[1]
}

/** GraphQL sends `UInt53` as a JSON number and `BigInt` as a string. */
const asIntegerString: Cleaner<string> = raw => {
  const value = asEither(asString, asNumber)(raw)
  const out = typeof value === 'number' ? value.toFixed(0) : value
  if (!/^-?\d+$/.test(out)) throw new TypeError(`Expected an integer: ${out}`)
  return out
}

const asGraphqlBalanceChanges = asObject({
  pageInfo: asObject({
    hasNextPage: asBoolean,
    endCursor: asOptional(asEither(asString, asNull), null)
  }),
  nodes: asArray(
    asObject({
      amount: asIntegerString,
      coinType: asObject({ repr: asString }),
      // Null when the service cannot name an owner. No such row can belong to
      // the wallet, so the conversion below leaves it out.
      owner: asOptional(asEither(asObject({ address: asString }), asNull), null)
    })
  )
})
export type SuiGraphqlBalanceChanges = ReturnType<
  typeof asGraphqlBalanceChanges
>

/**
 * A transaction as `ADDRESS_TRANSACTIONS_QUERY` returns it, less its sender and gas owner.
 * Everything history sync reads is required, so a partial answer fails here instead of turning into a
 * transaction the wallet silently never shows.
 */
const asGraphqlTransaction = asObject({
  digest: asString,
  transactionBcs: asString,
  signatures: asArray(asObject({ signatureBytes: asString })),
  effects: asObject({
    timestamp: asString,
    checkpoint: asObject({ sequenceNumber: asIntegerString }),
    gasEffects: asObject({
      gasSummary: asObject({
        computationCost: asIntegerString,
        storageCost: asIntegerString,
        storageRebate: asIntegerString,
        nonRefundableStorageFee: asIntegerString
      })
    }),
    balanceChanges: asGraphqlBalanceChanges
  })
})
export type SuiGraphqlTransaction = ReturnType<typeof asGraphqlTransaction>

const asGraphqlErrors = asOptional(
  asEither(asArray(asObject({ message: asString })), asNull),
  null
)

const asGraphqlBalanceChangesResponse = asObject({
  errors: asGraphqlErrors,
  data: asOptional(
    asEither(
      asObject({
        transaction: asEither(
          asObject({
            effects: asObject({ balanceChanges: asGraphqlBalanceChanges })
          }),
          asNull
        )
      }),
      asNull
    ),
    null
  )
})

const throwGraphqlErrors = (
  errors: Array<{ message: string }> | null
): void => {
  if (errors == null || errors.length === 0) return
  throw new Error(
    `Sui GraphQL error: ${errors.map(error => error.message).join('; ')}`
  )
}

/** Reads a `BALANCE_CHANGES_QUERY` response for one transaction. */
export const cleanGraphqlBalanceChanges = (
  raw: unknown,
  digest: string
): SuiGraphqlBalanceChanges => {
  const { data, errors } = asGraphqlBalanceChangesResponse(raw)
  throwGraphqlErrors(errors)
  if (data?.transaction == null) {
    throw new Error(`Sui GraphQL has no transaction ${digest}`)
  }
  return data.transaction.effects.balanceChanges
}

const NATIVE_COIN_TYPE = normalizeStructTag(SUI_TYPE_ARG)

/**
 * GraphQL writes every address at full length, while JSON-RPC writes the
 * native coin as `0x2::sui::SUI`, which is the spelling the engine compares
 * against. Token coin types pass through: the token id derived from them is
 * the same at either length.
 */
const toRpcCoinType = (repr: string): string =>
  normalizeStructTag(repr) === NATIVE_COIN_TYPE ? SUI_TYPE_ARG : repr

export const toRpcBalanceChanges = (
  nodes: SuiGraphqlBalanceChanges['nodes']
): SuiBalanceChange[] => {
  const out: SuiBalanceChange[] = []
  for (const node of nodes) {
    if (node.owner == null) continue
    out.push({
      amount: node.amount,
      coinType: toRpcCoinType(node.coinType.repr),
      owner: { AddressOwner: node.owner.address }
    })
  }
  return out
}

const uleb128 = (value: number): number[] => {
  const out: number[] = []
  let rest = value
  while (rest >= 0x80) {
    out.push((rest % 0x80) + 0x80)
    rest = Math.floor(rest / 0x80)
  }
  out.push(rest)
  return out
}

/**
 * Rebuilds what JSON-RPC calls `rawTransaction`. GraphQL returns the
 * transaction data and its signatures separately, and JSON-RPC returns them
 * as one BCS `SenderSignedData`: a one-element vector holding the intent
 * (three zero bytes for a user transaction), the transaction data, and the
 * signatures as a vector of byte vectors.
 */
const toRawTransaction = (
  transactionBcs: string,
  signatures: Array<{ signatureBytes: string }>
): string => {
  const bytes: number[] = [1, 0, 0, 0, ...base64.parse(transactionBcs)]
  bytes.push(...uleb128(signatures.length))
  for (const { signatureBytes } of signatures) {
    const signature = base64.parse(signatureBytes)
    bytes.push(...uleb128(signature.length), ...signature)
  }
  return base64.stringify(bytes)
}

/**
 * Converts a GraphQL transaction into the JSON-RPC shape, so history sync
 * stores the same transaction whichever service supplied it. `balanceChanges`
 * is the transaction's full list, which the caller gathers when it runs past
 * the first page.
 */
export const toSuiHistoryTx = (
  tx: SuiGraphqlAddressTransaction,
  balanceChanges: SuiGraphqlBalanceChanges['nodes']
): SuiHistoryTx => {
  const { checkpoint, gasEffects, timestamp } = tx.effects

  const timestampMs = Date.parse(timestamp)
  if (Number.isNaN(timestampMs)) {
    throw new Error(
      `Sui GraphQL transaction ${tx.digest} has a bad timestamp: ${timestamp}`
    )
  }

  return {
    digest: tx.digest,
    sender: tx.sender,
    gasOwner: tx.gasOwner,
    checkpoint: checkpoint.sequenceNumber,
    timestampMs: timestampMs.toFixed(0),
    rawTransaction: toRawTransaction(tx.transactionBcs, tx.signatures),
    effects: { gasUsed: gasEffects.gasSummary },
    balanceChanges: toRpcBalanceChanges(balanceChanges)
  }
}

//
// Balances, coins, objects, gas price, Move functions, simulate, execute and
// address history.
//

const asPageInfo = asObject({
  hasNextPage: asBoolean,
  endCursor: asOptional(asEither(asString, asNull), null)
})

/** Where a paged result stands, as the next request needs it. */
export interface SuiGraphqlPage {
  hasNextPage: boolean
  endCursor: string | null
}

/**
 * Reads a response envelope. Throws on a GraphQL `errors` array and on a
 * response with no `data`, so every cleaner below sees the data or nothing.
 */
const cleanData = <T>(raw: unknown, asData: Cleaner<T>): T => {
  const { data, errors } = asObject({
    errors: asGraphqlErrors,
    data: asOptional(asUnknown)
  })(raw)
  throwGraphqlErrors(errors)
  if (data == null) throw new Error('Sui GraphQL returned no data')
  return asData(data)
}

const asGasSummary = asObject({
  computationCost: asIntegerString,
  storageCost: asIntegerString,
  storageRebate: asIntegerString,
  nonRefundableStorageFee: asIntegerString
})
export type SuiGraphqlGasSummary = ReturnType<typeof asGasSummary>

const asBalancesData = asObject({
  address: asEither(
    asNull,
    asObject({
      balances: asObject({
        pageInfo: asPageInfo,
        nodes: asArray(
          asObject({
            coinType: asObject({ repr: asString }),
            totalBalance: asIntegerString
          })
        )
      })
    })
  )
})

export interface SuiGraphqlBalances extends SuiGraphqlPage {
  balances: Array<{ coinType: string; totalBalance: string }>
}

/** Reads a `BALANCES_QUERY` page. SUI comes back as `0x2::sui::SUI`. */
export const cleanBalances = (raw: unknown): SuiGraphqlBalances => {
  const { address } = cleanData(raw, asBalancesData)
  if (address == null) throw new Error('Sui GraphQL returned no address')
  const { nodes, pageInfo } = address.balances
  return {
    balances: nodes.map(node => ({
      coinType: toRpcCoinType(node.coinType.repr),
      totalBalance: node.totalBalance
    })),
    hasNextPage: pageInfo.hasNextPage,
    endCursor: pageInfo.endCursor
  }
}

/** A coin object, as a transaction spends it. */
export interface SuiCoin {
  coinObjectId: string
  version: string
  digest: string
  balance: string
}

const asCoinsData = asObject({
  address: asEither(
    asNull,
    asObject({
      objects: asObject({
        pageInfo: asPageInfo,
        nodes: asArray(
          asObject({
            address: asString,
            version: asIntegerString,
            digest: asString,
            contents: asObject({
              json: asObject({ balance: asIntegerString })
            })
          })
        )
      })
    })
  )
})

export interface SuiGraphqlCoins extends SuiGraphqlPage {
  coins: SuiCoin[]
}

/** Reads a `COINS_QUERY` page. */
export const cleanCoins = (raw: unknown): SuiGraphqlCoins => {
  const { address } = cleanData(raw, asCoinsData)
  if (address == null) throw new Error('Sui GraphQL returned no address')
  const { nodes, pageInfo } = address.objects
  return {
    coins: nodes.map(node => ({
      coinObjectId: node.address,
      version: node.version,
      digest: node.digest,
      balance: node.contents.json.balance
    })),
    hasNextPage: pageInfo.hasNextPage,
    endCursor: pageInfo.endCursor
  }
}

/**
 * An object's owner. `kind` is the GraphQL `__typename`: `AddressOwner`,
 * `ObjectOwner`, `Immutable`, `Shared` or `ConsensusAddressOwner`.
 */
export interface SuiGraphqlOwner {
  kind: string
  initialSharedVersion?: string
  startVersion?: string
  address?: string
}

export interface SuiGraphqlObject {
  objectId: string
  version: string
  digest: string
  owner: SuiGraphqlOwner
}

const asOwner: Cleaner<SuiGraphqlOwner> = raw => {
  const clean = asObject({
    __typename: asString,
    initialSharedVersion: asOptional(asIntegerString),
    startVersion: asOptional(asIntegerString),
    address: asOptional(asObject({ address: asString }))
  })(raw)
  const { __typename: kind, initialSharedVersion, startVersion } = clean
  if (kind === 'Shared') {
    if (initialSharedVersion == null) {
      throw new TypeError('Shared owner has no initialSharedVersion')
    }
    return { kind, initialSharedVersion }
  }
  if (kind === 'ConsensusAddressOwner') {
    if (startVersion == null || clean.address == null) {
      throw new TypeError(
        'ConsensusAddressOwner has no startVersion or address'
      )
    }
    return { kind, startVersion, address: clean.address.address }
  }
  return { kind }
}

const asObjectsData = asObject({
  multiGetObjects: asArray(
    asEither(
      asNull,
      asObject({
        address: asString,
        version: asIntegerString,
        digest: asString,
        owner: asOwner
      })
    )
  )
})

/**
 * Reads an `OBJECTS_QUERY` response for `ids`, in the order asked, with null
 * for an id the service does not hold.
 */
export const cleanObjects = (
  raw: unknown,
  ids: string[]
): Array<SuiGraphqlObject | null> => {
  const { multiGetObjects } = cleanData(raw, asObjectsData)
  const byId = new Map<string, SuiGraphqlObject>()
  for (const row of multiGetObjects) {
    if (row == null) continue
    const { address, version, digest, owner } = row
    const objectId = normalizeSuiObjectId(address)
    byId.set(objectId, { objectId, version, digest, owner })
  }
  return ids.map(id => byId.get(normalizeSuiObjectId(id)) ?? null)
}

/**
 * The owner in the JSON-RPC shape the SDK's transaction resolver reads. It
 * only looks for `Shared` and `ConsensusAddressOwner`, taking the latter's
 * `start_version` as the object's initial shared version, and treats any
 * other owner as an owned object, which `'Immutable'` stands for here.
 */
export const toRpcOwner = (owner: SuiGraphqlOwner): ObjectOwner => {
  const { kind, address, initialSharedVersion, startVersion } = owner
  if (kind === 'Shared' && initialSharedVersion != null) {
    return { Shared: { initial_shared_version: initialSharedVersion } }
  }
  if (
    kind === 'ConsensusAddressOwner' &&
    startVersion != null &&
    address != null
  ) {
    return {
      ConsensusAddressOwner: { owner: address, start_version: startVersion }
    }
  }
  return 'Immutable'
}

const asGasPriceData = asObject({
  epoch: asEither(asNull, asObject({ referenceGasPrice: asIntegerString }))
})

/** Reads a `GAS_PRICE_QUERY` response as an integer string. */
export const cleanGasPrice = (raw: unknown): string => {
  const { epoch } = cleanData(raw, asGasPriceData)
  if (epoch == null) throw new Error('Sui GraphQL returned no epoch')
  return epoch.referenceGasPrice
}

/** A Move parameter type, as GraphQL writes it. */
export type SuiMoveSignatureBody =
  | string
  | { vector: SuiMoveSignatureBody }
  | {
      datatype: {
        package: string
        module: string
        type: string
        typeParameters: SuiMoveSignatureBody[]
      }
    }
  | { typeParameter: number }

export interface SuiMoveSignature {
  ref?: '&' | '&mut'
  body: SuiMoveSignatureBody
}

const asSignatureBody: Cleaner<SuiMoveSignatureBody> = raw =>
  asEither(
    asString,
    asObject({ vector: asSignatureBody }),
    asObject({
      datatype: asObject({
        package: asString,
        module: asString,
        type: asString,
        typeParameters: asArray(asSignatureBody)
      })
    }),
    asObject({ typeParameter: asNumber })
  )(raw)

const asSignature: Cleaner<SuiMoveSignature> = raw => {
  const { ref, body } = asObject({
    ref: asOptional(asEither(asValue('&', '&mut'), asNull)),
    body: asSignatureBody
  })(raw)
  return ref == null ? { body } : { ref, body }
}

const asMoveFunctionData = asObject({
  package: asEither(
    asNull,
    asObject({
      module: asEither(
        asNull,
        asObject({
          function: asEither(
            asNull,
            asObject({
              parameters: asArray(asObject({ signature: asSignature }))
            })
          )
        })
      )
    })
  )
})

/** Reads a `MOVE_FUNCTION_QUERY` response as the parameter signatures. */
export const cleanMoveFunction = (raw: unknown): SuiMoveSignature[] => {
  const data = cleanData(raw, asMoveFunctionData)
  const fn = data.package?.module?.function
  if (fn == null) throw new Error('Sui GraphQL has no such Move function')
  return fn.parameters.map(parameter => parameter.signature)
}

const PRIMITIVE_TYPES: { [name: string]: SuiMoveNormalizedType } = {
  address: 'Address',
  bool: 'Bool',
  signer: 'Signer',
  u8: 'U8',
  u16: 'U16',
  u32: 'U32',
  u64: 'U64',
  u128: 'U128',
  u256: 'U256'
}

/**
 * GraphQL writes a package at full length, but JSON-RPC wrote it without
 * leading zeros (`0x2`), and the SDK's resolver compares that exact string
 * when it looks for a `0x2::transfer::Receiving` argument.
 */
const toShortAddress = (address: string): string =>
  `0x${normalizeSuiAddress(address)
    .slice(2)
    .replace(/^0+(?=.)/, '')}`

const toNormalizedBody = (
  body: SuiMoveSignatureBody
): SuiMoveNormalizedType => {
  if (typeof body === 'string') {
    const out = PRIMITIVE_TYPES[body]
    if (out == null) throw new Error(`Unknown Sui Move type ${body}`)
    return out
  }
  if ('vector' in body) return { Vector: toNormalizedBody(body.vector) }
  if ('datatype' in body) {
    const { package: address, module, type, typeParameters } = body.datatype
    return {
      Struct: {
        address: toShortAddress(address),
        module,
        name: type,
        typeArguments: typeParameters.map(toNormalizedBody)
      }
    }
  }
  return { TypeParameter: body.typeParameter }
}

/**
 * Turns a GraphQL parameter signature into the JSON-RPC normalized type that
 * `getNormalizedMoveFunction` returns, which the SDK's resolver turns back
 * into a signature.
 */
export const toNormalizedMoveType = (
  signature: SuiMoveSignature
): SuiMoveNormalizedType => {
  const body = toNormalizedBody(signature.body)
  if (signature.ref === '&') return { Reference: body }
  if (signature.ref === '&mut') return { MutableReference: body }
  return body
}

const asExecutionError = asOptional(
  asEither(asNull, asObject({ message: asString })),
  null
)

const asSimulateData = asObject({
  simulateTransaction: asObject({
    effects: asObject({
      status: asValue('SUCCESS', 'FAILURE'),
      executionError: asExecutionError,
      gasEffects: asOptional(
        asEither(asNull, asObject({ gasSummary: asGasSummary })),
        null
      )
    })
  })
})

export interface SuiGraphqlSimulation {
  status: 'SUCCESS' | 'FAILURE'
  error: string | null
  gasUsed: SuiGraphqlGasSummary
}

const ZERO_GAS: SuiGraphqlGasSummary = {
  computationCost: '0',
  storageCost: '0',
  storageRebate: '0',
  nonRefundableStorageFee: '0'
}

/**
 * Reads a `SIMULATE_QUERY` response. A transaction the service cannot run at
 * all (a budget under the minimum, say) comes back as a GraphQL error, which
 * throws; one that runs and aborts is a `FAILURE` with its message.
 */
export const cleanSimulate = (raw: unknown): SuiGraphqlSimulation => {
  const { effects } = cleanData(raw, asSimulateData).simulateTransaction
  const { status, executionError, gasEffects } = effects
  if (gasEffects == null && status === 'SUCCESS') {
    throw new Error('Sui GraphQL simulation returned no gas')
  }
  return {
    status,
    error: executionError?.message ?? null,
    gasUsed: gasEffects?.gasSummary ?? ZERO_GAS
  }
}

const asExecuteData = asObject({
  executeTransaction: asObject({
    effects: asObject({
      digest: asString,
      status: asValue('SUCCESS', 'FAILURE'),
      executionError: asExecutionError
    })
  })
})

export interface SuiGraphqlExecution {
  digest: string
  status: 'SUCCESS' | 'FAILURE'
  error: string | null
}

/** Reads an `EXECUTE_MUTATION` response. */
export const cleanExecute = (raw: unknown): SuiGraphqlExecution => {
  const { effects } = cleanData(raw, asExecuteData).executeTransaction
  return {
    digest: effects.digest,
    status: effects.status,
    error: effects.executionError?.message ?? null
  }
}

/**
 * A row of `ADDRESS_TRANSACTIONS_QUERY`: a full transaction, its sender and
 * the address that paid its gas.
 */
export type SuiGraphqlAddressTransaction = SuiGraphqlTransaction & {
  /** Null for a system transaction. */
  sender: string | null
  /**
   * The gas sponsor, which the service names for every transaction a user
   * sends, sponsored or not. Null for a system transaction.
   */
  gasOwner: string | null
}

const asNullableAddress = asEither(asNull, asObject({ address: asString }))

const asSender = asObject({
  sender: asNullableAddress,
  gasInput: asEither(asNull, asObject({ gasSponsor: asNullableAddress }))
})

const asAddressTransactionsData = asObject({
  transactions: asObject({
    pageInfo: asPageInfo,
    // Rows are cleaned one by one below, so a bad one is named by digest.
    nodes: asArray(asUnknown)
  })
})

export interface SuiGraphqlAddressTransactions extends SuiGraphqlPage {
  transactions: SuiGraphqlAddressTransaction[]
}

/**
 * Reads an `ADDRESS_TRANSACTIONS_QUERY` page, in the order returned. Throws
 * when any row lacks what history sync reads, since the sweep moves past
 * every transaction it is handed.
 */
export const cleanAddressTransactions = (
  raw: unknown
): SuiGraphqlAddressTransactions => {
  const { transactions } = cleanData(raw, asAddressTransactionsData)
  return {
    transactions: transactions.nodes.map((row, index) => {
      try {
        const { sender, gasInput } = asSender(row)
        return {
          ...asGraphqlTransaction(row),
          sender: sender?.address ?? null,
          gasOwner: gasInput?.gasSponsor?.address ?? null
        }
      } catch (error: unknown) {
        const digest = asMaybe(asObject({ digest: asString }))(row)?.digest
        throw new Error(
          `Sui GraphQL transaction ${
            digest ?? `#${index}`
          } is incomplete: ${String(error)}`
        )
      }
    }),
    hasNextPage: transactions.pageInfo.hasNextPage,
    endCursor: transactions.pageInfo.endCursor
  }
}
