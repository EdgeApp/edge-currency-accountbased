import type { BalanceChange, GasCostSummary } from '@mysten/sui/client'
import {
  normalizeStructTag,
  normalizeSuiAddress,
  SUI_TYPE_ARG
} from '@mysten/sui/utils'
import { add } from 'biggystring'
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

import type { SuiHistoryTx } from './suiTypes'

/**
 * Digests per `multiGetTransactions` request. The service takes 200 keys but
 * caps the request body at 5000 bytes, which 50 digests stay well inside. A
 * JSON-RPC page holds at most 50 transactions, so one page is one request.
 */
export const GRAPHQL_TRANSACTIONS_PER_REQUEST = 50

/** The most balance changes the service returns for one transaction at once. */
const BALANCE_CHANGES_PER_PAGE = 50

const BALANCE_CHANGES_FIELDS = `
  pageInfo { hasNextPage endCursor }
  nodes { amount coinType { repr } owner { address } }
`

/** The most nodes the service returns in one page of any connection. */
export const GRAPHQL_PAGE_SIZE = 50

/** The transaction fields history sync reads, parsed by `asGraphqlTransaction`. */
const TRANSACTION_FIELDS = `
  digest
  transactionBcs
  signatures { signatureBytes }
  effects {
    timestamp
    checkpoint { sequenceNumber }
    gasEffects {
      gasSummary {
        computationCost
        storageCost
        storageRebate
        nonRefundableStorageFee
      }
    }
    balanceChanges(first: ${BALANCE_CHANGES_PER_PAGE}) {
      ${BALANCE_CHANGES_FIELDS}
    }
  }
`

export const TRANSACTIONS_QUERY = `
  query ($keys: [String!]!) {
    multiGetTransactions(keys: $keys) {
      ${TRANSACTION_FIELDS}
    }
  }
`

/**
 * One page of every transaction that involved an address, oldest first.
 * `AFFECTED` covers the address as sender, sponsor, or owner of an object the
 * transaction touched, so one walk finds both sends and receives.
 */
export const TRANSACTION_PAGE_QUERY = `
  query ($address: SuiAddress!, $after: String) {
    address(address: $address) {
      transactions(first: ${GRAPHQL_PAGE_SIZE}, after: $after, relation: AFFECTED) {
        pageInfo { hasNextPage endCursor }
        nodes {
          sender { address }
          ${TRANSACTION_FIELDS}
        }
      }
    }
  }
`

export const BALANCES_QUERY = `
  query ($address: SuiAddress!, $after: String) {
    address(address: $address) {
      balances(first: ${GRAPHQL_PAGE_SIZE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { coinType { repr } totalBalance coinBalance addressBalance }
      }
    }
  }
`

export const COINS_QUERY = `
  query ($address: SuiAddress!, $type: String!, $first: Int, $after: String) {
    address(address: $address) {
      objects(first: $first, after: $after, filter: { type: $type }) {
        pageInfo { hasNextPage endCursor }
        nodes {
          address
          version
          digest
          contents { json }
          previousTransaction { digest }
        }
      }
    }
  }
`

export const OBJECTS_QUERY = `
  query ($keys: [ObjectKey!]!) {
    multiGetObjects(keys: $keys) {
      address
      version
      digest
      owner {
        __typename
        ... on AddressOwner { address { address } }
        ... on ObjectOwner { address { address } }
        ... on Shared { initialSharedVersion }
        ... on ConsensusAddressOwner { startVersion address { address } }
      }
    }
  }
`

export const MOVE_FUNCTION_QUERY = `
  query ($package: SuiAddress!, $module: String!, $function: String!) {
    object(address: $package) {
      asMovePackage {
        module(name: $module) {
          function(name: $function) {
            isEntry
            visibility
            typeParameters { constraints }
            parameters { signature }
            return { signature }
          }
        }
      }
    }
  }
`

export const GAS_PRICE_QUERY = `
  query {
    epoch { referenceGasPrice }
  }
`

export const SIMULATE_QUERY = `
  query ($bytes: String!) {
    simulateTransaction(transaction: { bcs: { value: $bytes } }) {
      effects {
        status
        executionError { message }
        gasEffects {
          gasSummary {
            computationCost
            storageCost
            storageRebate
            nonRefundableStorageFee
          }
        }
      }
    }
  }
`

/** `ExecutionResult` has no field besides `effects`; rejections come as `errors`. */
export const EXECUTE_MUTATION = `
  mutation ($bytes: String!, $signatures: [String!]!) {
    executeTransaction(transactionDataBcs: $bytes, signatures: $signatures) {
      effects { digest status executionError { message } }
    }
  }
`

export const BALANCE_CHANGES_QUERY = `
  query ($digest: String!, $after: String) {
    transaction(digest: $digest) {
      effects {
        balanceChanges(first: ${BALANCE_CHANGES_PER_PAGE}, after: $after) {
          ${BALANCE_CHANGES_FIELDS}
        }
      }
    }
  }
`

/** GraphQL sends `UInt53` as a JSON number and `BigInt` as a string. */
const asIntegerString: Cleaner<string> = raw => {
  const value = asEither(asString, asNumber)(raw)
  const out = typeof value === 'number' ? value.toFixed(0) : value
  if (!/^-?\d+$/.test(out)) throw new TypeError(`Expected an integer: ${out}`)
  return out
}

/**
 * Accepts null or a missing value as null. Unlike `asEither(cleaner, asNull)`,
 * a value that fails `cleaner` reports the cleaner's own error.
 */
export const asNullable =
  <T>(cleaner: Cleaner<T>): Cleaner<T | null> =>
  raw =>
    raw == null ? null : cleaner(raw)

const asPageInfo = asObject({
  hasNextPage: asBoolean,
  endCursor: asNullable(asString)
})

const asGasSummary = asObject<GasCostSummary>({
  computationCost: asIntegerString,
  storageCost: asIntegerString,
  storageRebate: asIntegerString,
  nonRefundableStorageFee: asIntegerString
})

const asGraphqlBalanceChanges = asObject({
  pageInfo: asPageInfo,
  nodes: asArray(
    asObject({
      amount: asIntegerString,
      coinType: asObject({ repr: asString }),
      // Null when the service cannot name an owner. No such row can belong to
      // the wallet, so the conversion below leaves it out.
      owner: asNullable(asObject({ address: asString }))
    })
  )
})
export type SuiGraphqlBalanceChanges = ReturnType<
  typeof asGraphqlBalanceChanges
>

/**
 * A transaction as `TRANSACTIONS_QUERY` returns it. Everything history sync
 * reads is required, so a partial answer fails here instead of turning into a
 * transaction the wallet silently never shows.
 */
const asGraphqlTransaction = asObject({
  digest: asString,
  transactionBcs: asString,
  signatures: asArray(asObject({ signatureBytes: asString })),
  effects: asObject({
    timestamp: asString,
    checkpoint: asObject({ sequenceNumber: asIntegerString }),
    gasEffects: asObject({ gasSummary: asGasSummary }),
    balanceChanges: asGraphqlBalanceChanges
  })
})
export type SuiGraphqlTransaction = ReturnType<typeof asGraphqlTransaction>

const asGraphqlErrors = asOptional(
  asEither(
    asArray(
      asObject({
        message: asString,
        path: asOptional(asArray(asEither(asString, asNumber)))
      })
    ),
    asNull
  ),
  null
)

const asGraphqlReply = asObject({
  errors: asGraphqlErrors,
  data: asOptional(asUnknown)
})

const asGraphqlTransactionsResponse = asObject({
  errors: asGraphqlErrors,
  data: asOptional(
    asEither(
      asObject({
        // The service answers null for a digest it does not hold. The row
        // cleaner runs later, per transaction, so one bad row is reported by
        // its digest.
        multiGetTransactions: asArray(raw => raw)
      }),
      asNull
    ),
    null
  )
})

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

/**
 * Reads a `TRANSACTIONS_QUERY` response for `digests`, in the order asked.
 * Throws when any of them is missing or incomplete: the caller advances its
 * history cursor past every transaction it is handed, so a gap has to stop
 * the sweep, not pass through it.
 */
export const cleanGraphqlTransactions = (
  raw: unknown,
  digests: string[]
): SuiGraphqlTransaction[] => {
  const { data, errors } = asGraphqlTransactionsResponse(raw)
  throwGraphqlErrors(errors)

  const byDigest = new Map<string, unknown>()
  for (const row of data?.multiGetTransactions ?? []) {
    const clean = asMaybe(asObject({ digest: asString }))(row)
    if (clean != null) byDigest.set(clean.digest, row)
  }

  return digests.map(digest => {
    const row = byDigest.get(digest)
    if (row == null) {
      throw new Error(`Sui GraphQL has no transaction ${digest}`)
    }
    try {
      return asGraphqlTransaction(row)
    } catch (error: unknown) {
      throw new Error(
        `Sui GraphQL transaction ${digest} is incomplete: ${String(error)}`
      )
    }
  })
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

/**
 * Reads a GraphQL reply. Any `errors` throw before `data` is read, so an
 * HTTP 200 error body never passes as an empty answer.
 */
const cleanGraphqlData = <T>(raw: unknown, asData: Cleaner<T>): T => {
  const { data, errors } = asGraphqlReply(raw)
  throwGraphqlErrors(errors)
  if (data == null) throw new Error('Sui GraphQL reply has no data')
  return asData(data)
}

const NATIVE_COIN_TYPE = normalizeStructTag(SUI_TYPE_ARG)

/**
 * GraphQL writes every address at full length, while JSON-RPC writes the
 * native coin as `0x2::sui::SUI`, which is the spelling the engine compares
 * against. Token coin types pass through: the token id derived from them is
 * the same at either length.
 */
export const toRpcCoinType = (repr: string): string =>
  normalizeStructTag(repr) === NATIVE_COIN_TYPE ? SUI_TYPE_ARG : repr

export const toRpcBalanceChanges = (
  nodes: SuiGraphqlBalanceChanges['nodes']
): BalanceChange[] => {
  const out: BalanceChange[] = []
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
  tx: SuiGraphqlTransaction,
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
    checkpoint: checkpoint.sequenceNumber,
    timestampMs: timestampMs.toFixed(0),
    rawTransaction: toRawTransaction(tx.transactionBcs, tx.signatures),
    effects: { gasUsed: gasEffects.gasSummary },
    balanceChanges: toRpcBalanceChanges(balanceChanges)
  }
}

/** One page of a GraphQL connection. */
export interface SuiGraphqlPage<T> {
  nodes: T[]
  hasNextPage: boolean
  endCursor: string | null
}

//
// Balances
//

export interface SuiGraphqlBalance {
  /** JSON-RPC spelling: the native coin is `0x2::sui::SUI`. */
  coinType: string

  /** Everything the address owns of this coin type. */
  totalBalance: string

  /**
   * The part held in coin objects. The rest sits in the address balance,
   * which this SDK cannot spend or pay gas from.
   */
  coinBalance: string
}

const asNullableIntegerString = asNullable(asIntegerString)

const asBalancesData = asObject({
  address: asEither(
    asObject({
      balances: asObject({
        pageInfo: asPageInfo,
        nodes: asArray(
          asObject({
            coinType: asObject({ repr: asString }),
            totalBalance: asNullableIntegerString,
            coinBalance: asNullableIntegerString,
            addressBalance: asNullableIntegerString
          })
        )
      })
    }),
    asNull
  )
})

/**
 * Reads a `BALANCES_QUERY` page. The schema makes all three amounts
 * nullable, so a missing one is rebuilt from the others: the total is coin
 * plus address balance, and an unknown coin balance reads as the total,
 * leaving the dry run to catch an amount the coins cannot cover.
 */
export const cleanGraphqlBalances = (
  raw: unknown
): SuiGraphqlPage<SuiGraphqlBalance> => {
  const { address } = cleanGraphqlData(raw, asBalancesData)
  if (address == null) throw new Error('Sui GraphQL has no address balances')

  const { pageInfo, nodes } = address.balances
  return {
    hasNextPage: pageInfo.hasNextPage,
    endCursor: pageInfo.endCursor,
    nodes: nodes.map(node => {
      const addressBalance = node.addressBalance ?? '0'
      const totalBalance =
        node.totalBalance ?? add(node.coinBalance ?? '0', addressBalance)
      return {
        coinType: toRpcCoinType(node.coinType.repr),
        totalBalance,
        coinBalance: node.coinBalance ?? totalBalance
      }
    })
  }
}

//
// Transaction history
//

/**
 * The service rejected the `after` cursor the request carried. The caller
 * walks history again from the start instead of failing every poll.
 */
export class SuiCursorRejectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SuiCursorRejectedError'
  }
}

export interface SuiGraphqlPageTransaction extends SuiGraphqlTransaction {
  /** Null for system transactions, which no address signs. */
  sender: string | null
}

const asGraphqlPageTransaction = asObject({
  ...asGraphqlTransaction.shape,
  sender: asEither(asObject({ address: asString }), asNull)
})

const asTransactionPageData = asObject({
  address: asEither(
    asObject({
      transactions: asObject({
        pageInfo: asPageInfo,
        // Each row is cleaned on its own below, so a bad one is reported by
        // its digest.
        nodes: asArray(asUnknown)
      })
    }),
    asNull
  )
})

const CURSOR_ERROR_TEXT = /cursor|base64/i

/**
 * A rejected cursor leaves `address` unanswered, with an error on the
 * `address.transactions` path. Other errors can sit on that path too, so the
 * message is the second check.
 */
const isCursorRejection = (raw: unknown): boolean => {
  const { data, errors } = asGraphqlReply(raw)
  const answered = asMaybe(asObject({ address: asObject({}) }))(data)
  if (answered != null || errors == null) return false
  return errors.some(
    error =>
      error.path?.[0] === 'address' &&
      error.path?.[1] === 'transactions' &&
      CURSOR_ERROR_TEXT.test(error.message)
  )
}

/**
 * Reads a `TRANSACTION_PAGE_QUERY` page. `after` is the cursor the request
 * carried, so a rejection of it throws `SuiCursorRejectedError`.
 */
export const cleanGraphqlTransactionPage = (
  raw: unknown,
  after: string | undefined
): SuiGraphqlPage<SuiGraphqlPageTransaction> => {
  if (after != null && isCursorRejection(raw)) {
    const { errors } = asGraphqlReply(raw)
    throw new SuiCursorRejectedError(
      `Sui GraphQL rejected cursor: ${(errors ?? [])
        .map(error => error.message)
        .join('; ')}`
    )
  }

  const { address } = cleanGraphqlData(raw, asTransactionPageData)
  if (address == null) throw new Error('Sui GraphQL has no address history')

  const { pageInfo, nodes } = address.transactions
  return {
    hasNextPage: pageInfo.hasNextPage,
    endCursor: pageInfo.endCursor,
    nodes: nodes.map(row => {
      try {
        const { sender, ...tx } = asGraphqlPageTransaction(row)
        return { ...tx, sender: sender?.address ?? null }
      } catch (error: unknown) {
        const digest = asMaybe(asObject({ digest: asString }))(row)?.digest
        throw new Error(
          `Sui GraphQL transaction ${
            digest ?? '(no digest)'
          } is incomplete: ${String(error)}`
        )
      }
    })
  }
}

//
// Coins
//

export interface SuiGraphqlCoin {
  coinObjectId: string
  version: string
  digest: string
  balance: string
  previousTransaction: string
}

const asCoinsData = asObject({
  address: asEither(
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
            }),
            previousTransaction: asObject({ digest: asString })
          })
        )
      })
    }),
    asNull
  )
})

/** Reads a `COINS_QUERY` page. */
export const cleanGraphqlCoinsPage = (
  raw: unknown
): SuiGraphqlPage<SuiGraphqlCoin> => {
  const { address } = cleanGraphqlData(raw, asCoinsData)
  if (address == null) throw new Error('Sui GraphQL has no address coins')

  const { pageInfo, nodes } = address.objects
  return {
    hasNextPage: pageInfo.hasNextPage,
    endCursor: pageInfo.endCursor,
    nodes: nodes.map(node => ({
      coinObjectId: node.address,
      version: node.version,
      digest: node.digest,
      balance: node.contents.json.balance,
      previousTransaction: node.previousTransaction.digest
    }))
  }
}

//
// Objects
//

export type SuiGraphqlOwner =
  | { kind: 'AddressOwner'; address: string }
  | { kind: 'ObjectOwner'; address: string }
  | { kind: 'Shared'; initialSharedVersion: string }
  | { kind: 'ConsensusAddressOwner'; startVersion: string; address: string }
  | { kind: 'Immutable' }

const asNestedAddress = asObject({
  address: asObject({ address: asString })
})

const asGraphqlOwner: Cleaner<SuiGraphqlOwner> = raw => {
  const { __typename: typename } = asObject({ __typename: asString })(raw)
  switch (typename) {
    case 'AddressOwner':
    case 'ObjectOwner':
      return { kind: typename, address: asNestedAddress(raw).address.address }
    case 'Shared': {
      const { initialSharedVersion } = asObject({
        initialSharedVersion: asIntegerString
      })(raw)
      return { kind: 'Shared', initialSharedVersion }
    }
    case 'ConsensusAddressOwner': {
      const { startVersion, address } = asObject({
        ...asNestedAddress.shape,
        startVersion: asIntegerString
      })(raw)
      return {
        kind: 'ConsensusAddressOwner',
        startVersion,
        address: address.address
      }
    }
    case 'Immutable':
      return { kind: 'Immutable' }
  }
  throw new TypeError(`Unknown Sui object owner: ${typename}`)
}

export interface SuiGraphqlObject {
  address: string
  version: string
  digest: string
  owner: SuiGraphqlOwner | null
}

const asGraphqlObject = asObject({
  address: asString,
  version: asIntegerString,
  digest: asString,
  owner: asNullable(asGraphqlOwner)
})

const asObjectsData = asObject({
  // A missing object is null.
  multiGetObjects: asArray(asNullable(asGraphqlObject))
})

/**
 * Reads an `OBJECTS_QUERY` reply as one entry per id, in the order asked,
 * with null for an object the service does not hold. Rows are matched by
 * address, since the reply writes every address at full length.
 */
export const cleanGraphqlObjects = (
  raw: unknown,
  ids: string[]
): Array<SuiGraphqlObject | null> => {
  const { multiGetObjects } = cleanGraphqlData(raw, asObjectsData)
  const byAddress = new Map<string, SuiGraphqlObject>()
  for (const row of multiGetObjects) {
    if (row != null) byAddress.set(normalizeSuiAddress(row.address), row)
  }
  return ids.map(id => byAddress.get(normalizeSuiAddress(id)) ?? null)
}

//
// Move functions
//

export type SuiGraphqlTypeBody =
  | string
  | { vector: SuiGraphqlTypeBody }
  | {
      datatype: {
        package: string
        module: string
        type: string
        typeParameters: SuiGraphqlTypeBody[]
      }
    }
  | { typeParameter: number }

export interface SuiGraphqlTypeSignature {
  /** Absent for a parameter passed by value. */
  ref?: '&' | '&mut'
  body: SuiGraphqlTypeBody
}

const asGraphqlTypeBody: Cleaner<SuiGraphqlTypeBody> = raw => {
  if (typeof raw === 'string') return raw
  const { vector, datatype, typeParameter } = asObject({
    vector: asOptional(asUnknown),
    datatype: asOptional(asUnknown),
    typeParameter: asOptional(asNumber)
  })(raw)
  if (vector != null) return { vector: asGraphqlTypeBody(vector) }
  if (datatype != null) {
    return {
      datatype: asObject({
        package: asString,
        module: asString,
        type: asString,
        typeParameters: asArray(asGraphqlTypeBody)
      })(datatype)
    }
  }
  if (typeParameter != null) return { typeParameter }
  throw new TypeError('Unknown Sui Move type')
}

const asGraphqlTypeSignature: Cleaner<SuiGraphqlTypeSignature> = raw => {
  const { ref, body } = asObject({
    ref: asOptional(asEither(asValue('&', '&mut'), asNull)),
    body: asGraphqlTypeBody
  })(raw)
  return ref == null ? { body } : { ref, body }
}

const asSignatures = asArray(asObject({ signature: asGraphqlTypeSignature }))

export interface SuiGraphqlMoveFunction {
  isEntry: boolean
  visibility: string
  typeParameters: Array<{ constraints: string[] }>
  parameters: SuiGraphqlTypeSignature[]
  return: SuiGraphqlTypeSignature[]
}

const asMoveFunctionData = asObject({
  object: asEither(
    asObject({
      asMovePackage: asEither(
        asObject({
          module: asEither(
            asObject({
              function: asEither(
                asObject({
                  isEntry: asBoolean,
                  visibility: asString,
                  typeParameters: asArray(
                    asObject({ constraints: asArray(asString) })
                  ),
                  parameters: asSignatures,
                  return: asSignatures
                }),
                asNull
              )
            }),
            asNull
          )
        }),
        asNull
      )
    }),
    asNull
  )
})

/**
 * Reads a `MOVE_FUNCTION_QUERY` reply for `target`, written as
 * `package::module::function`.
 */
export const cleanGraphqlMoveFunction = (
  raw: unknown,
  target: string
): SuiGraphqlMoveFunction => {
  const { object } = cleanGraphqlData(raw, asMoveFunctionData)
  const found = object?.asMovePackage?.module?.function
  if (found == null) {
    throw new Error(`Sui GraphQL has no Move function ${target}`)
  }
  return {
    isEntry: found.isEntry,
    visibility: found.visibility,
    typeParameters: found.typeParameters,
    parameters: found.parameters.map(param => param.signature),
    return: found.return.map(param => param.signature)
  }
}

//
// Gas price, simulation, execution
//

const asGasPriceData = asObject({
  epoch: asEither(asObject({ referenceGasPrice: asIntegerString }), asNull)
})

/** Reads a `GAS_PRICE_QUERY` reply. */
export const cleanGraphqlGasPrice = (raw: unknown): string => {
  const { epoch } = cleanGraphqlData(raw, asGasPriceData)
  if (epoch == null) throw new Error('Sui GraphQL has no epoch')
  return epoch.referenceGasPrice
}

const asExecutionStatus = asValue('SUCCESS', 'FAILURE')
const asExecutionError = asNullable(asObject({ message: asString }))

export interface SuiGraphqlSimulation {
  status: 'SUCCESS' | 'FAILURE'
  error?: string
  gasSummary: GasCostSummary
}

const asSimulationData = asObject({
  simulateTransaction: asObject({
    effects: asEither(
      asObject({
        status: asExecutionStatus,
        executionError: asExecutionError,
        gasEffects: asObject({ gasSummary: asGasSummary })
      }),
      asNull
    )
  })
})

/** Reads a `SIMULATE_QUERY` reply. */
export const cleanGraphqlSimulation = (raw: unknown): SuiGraphqlSimulation => {
  const { effects } = cleanGraphqlData(
    raw,
    asSimulationData
  ).simulateTransaction
  if (effects == null) throw new Error('Sui GraphQL simulation has no effects')
  return {
    status: effects.status,
    error: effects.executionError?.message,
    gasSummary: effects.gasEffects.gasSummary
  }
}

export interface SuiGraphqlExecution {
  digest: string
  status: 'SUCCESS' | 'FAILURE'
  error?: string

  /** Messages the service sent alongside effects, for logging. */
  errors: string[]
}

const asExecutionData = asObject({
  executeTransaction: asObject({
    effects: asObject({
      digest: asString,
      status: asExecutionStatus,
      executionError: asExecutionError
    })
  })
})

/**
 * Reads an `EXECUTE_MUTATION` reply. Effects win over `errors`: a reply that
 * carries both describes a transaction the chain executed, so reporting it as
 * failed would invite a second send. `errors` without effects throw.
 */
export const cleanGraphqlExecution = (raw: unknown): SuiGraphqlExecution => {
  const { data, errors } = asGraphqlReply(raw)
  const executed = asMaybe(asExecutionData)(data)
  if (executed == null) {
    throwGraphqlErrors(errors)
    throw new Error('Sui GraphQL execution has no effects')
  }
  const { digest, status, executionError } = executed.executeTransaction.effects
  return {
    digest,
    status,
    error: executionError?.message,
    errors: (errors ?? []).map(error => error.message)
  }
}
