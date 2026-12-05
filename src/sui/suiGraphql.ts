import type {
  BalanceChange,
  CoinStruct,
  ExecutionStatus,
  GasCostSummary,
  ObjectOwner,
  SuiMoveNormalizedType,
  SuiObjectResponse
} from '@mysten/sui/client'
import {
  normalizeStructTag,
  normalizeSuiAddress,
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

import type { SuiHistoryTx } from './suiTypes'

/**
 * Digests per `multiGetTransactions` request. The service takes 200 keys but
 * caps the request body at 5000 bytes, which 50 digests stay well inside. A
 * JSON-RPC page holds at most 50 transactions, so one page is one request.
 */
export const GRAPHQL_TRANSACTIONS_PER_REQUEST = 50

/** The most balance changes the service returns for one transaction at once. */
const BALANCE_CHANGES_PER_PAGE = 50

/** The most rows the service returns from one page of any connection. */
export const GRAPHQL_PAGE_SIZE = 50

const BALANCE_CHANGES_FIELDS = `
  pageInfo { hasNextPage endCursor }
  nodes { amount coinType { repr } owner { address } }
`

const GAS_SUMMARY_FIELDS = `
  gasSummary {
    computationCost
    storageCost
    storageRebate
    nonRefundableStorageFee
  }
`

/** What history sync reads from one transaction. */
const TRANSACTION_FIELDS = `
  digest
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
`

export const TRANSACTIONS_QUERY = `
  query ($keys: [String!]!) {
    multiGetTransactions(keys: $keys) {
      ${TRANSACTION_FIELDS}
    }
  }
`

/**
 * One page of every transaction that changed the address: sent, received, or
 * paid for. The service lists them oldest first.
 */
export const HISTORY_QUERY = `
  query ($address: SuiAddress!, $after: String) {
    address(address: $address) {
      transactions(first: ${GRAPHQL_PAGE_SIZE}, after: $after, relation: AFFECTED) {
        pageInfo { hasNextPage endCursor }
        nodes {
          ${TRANSACTION_FIELDS}
        }
      }
    }
  }
`

/**
 * One page of the address's balances. Coin types it holds none of are left
 * out. `coinBalance` is the part held in Coin objects, which is all a
 * transaction built here can spend; `totalBalance` adds the address balance.
 */
export const BALANCES_QUERY = `
  query ($address: SuiAddress!, $after: String) {
    address(address: $address) {
      balances(first: ${GRAPHQL_PAGE_SIZE}, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { coinType { repr } totalBalance coinBalance }
      }
    }
  }
`

/** One page of the address's coin objects of one type, `0x2::coin::Coin<T>`. */
export const COINS_QUERY = `
  query ($address: SuiAddress!, $type: String!, $after: String) {
    address(address: $address) {
      objects(first: ${GRAPHQL_PAGE_SIZE}, after: $after, filter: { type: $type }) {
        pageInfo { hasNextPage endCursor }
        nodes { address version digest contents { json } }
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
    package(address: $package) {
      module(name: $module) {
        function(name: $function) {
          parameters { signature }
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

/**
 * Runs a transaction without committing it. The variable is
 * `{ transaction: { bcs: { value: <base64 TransactionData> } } }`.
 */
export const SIMULATE_QUERY = `
  query ($transaction: JSON!) {
    simulateTransaction(transaction: $transaction) {
      effects {
        status
        executionError { message }
        gasEffects { ${GAS_SUMMARY_FIELDS} }
      }
    }
  }
`

export const EXECUTE_MUTATION = `
  mutation ($transactionDataBcs: Base64!, $signatures: [Base64!]!) {
    executeTransaction(
      transactionDataBcs: $transactionDataBcs
      signatures: $signatures
    ) {
      effects {
        digest
        status
        executionError { message }
      }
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

/**
 * A GraphQL error. `code` is the service's `extensions.code`, such as
 * `BAD_USER_INPUT`, when it sent one.
 */
export class SuiGraphqlError extends Error {
  code?: string

  constructor(message: string, code?: string) {
    super(message)
    this.name = 'SuiGraphqlError'
    this.code = code
  }
}

/**
 * The service rejected the history cursor sent with the request. It answers
 * an unreadable cursor with a null `address` and an error on
 * `address.transactions` that carries no `extensions.code`; every other
 * failure has a code or a different path.
 */
export class SuiCursorError extends SuiGraphqlError {
  constructor(message: string) {
    super(message)
    this.name = 'SuiCursorError'
  }
}

const asGraphqlError = asObject({
  message: asString,
  path: asOptional(asArray(asEither(asString, asNumber))),
  extensions: asOptional(asObject({ code: asOptional(asString) }))
})
type GraphqlError = ReturnType<typeof asGraphqlError>

const asGraphqlErrors = asOptional(asArray(asGraphqlError), null)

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

const formatGraphqlErrors = (errors: GraphqlError[]): string =>
  `Sui GraphQL error: ${errors.map(error => error.message).join('; ')}`

const throwGraphqlErrors = (errors: GraphqlError[] | null): void => {
  if (errors == null || errors.length === 0) return
  const code = errors.find(error => error.extensions?.code != null)?.extensions
    ?.code
  throw new SuiGraphqlError(formatGraphqlErrors(errors), code)
}

/** Reads `{ data, errors }`, throwing on any error or a null `data`. */
const cleanGraphqlData = <T>(raw: unknown, asData: Cleaner<T>): T => {
  const { data, errors } = asObject({
    errors: asGraphqlErrors,
    data: asOptional(asUnknown, null)
  })(raw)
  throwGraphqlErrors(errors)
  if (data == null) throw new SuiGraphqlError('Sui GraphQL returned no data')
  return asData(data)
}

const asPageInfo = asObject({
  hasNextPage: asBoolean,
  endCursor: asOptional(asString, null)
})
export type SuiGraphqlPageInfo = ReturnType<typeof asPageInfo>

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
    return cleanTransactionRow(row, digest)
  })
}

/**
 * Reads one `HISTORY_QUERY` page. Throws `SuiCursorError` when the service
 * rejected the cursor, and a plain error for any other failure or for a row
 * missing what history sync reads, so the caller never moves its cursor past
 * a transaction it could not store.
 */
export const cleanGraphqlHistoryPage = (
  raw: unknown
): { transactions: SuiGraphqlTransaction[]; pageInfo: SuiGraphqlPageInfo } => {
  const { data, errors } = asObject({
    errors: asGraphqlErrors,
    data: asOptional(asObject({ address: asOptional(asUnknown, null) }), null)
  })(raw)
  if (errors != null && errors.length > 0) {
    if (data?.address == null && errors.some(isCursorRejection)) {
      throw new SuiCursorError(formatGraphqlErrors(errors))
    }
    throwGraphqlErrors(errors)
  }
  if (data?.address == null) {
    throw new SuiGraphqlError('Sui GraphQL returned no address')
  }

  const { transactions } = asObject({
    transactions: asObject({ pageInfo: asPageInfo, nodes: asArray(asUnknown) })
  })(data.address)
  return {
    pageInfo: transactions.pageInfo,
    transactions: transactions.nodes.map(row => cleanTransactionRow(row))
  }
}

const isCursorRejection = (error: GraphqlError): boolean =>
  error.extensions?.code == null &&
  error.path != null &&
  error.path.length === 2 &&
  error.path[0] === 'address' &&
  error.path[1] === 'transactions'

const cleanTransactionRow = (
  row: unknown,
  digest?: string
): SuiGraphqlTransaction => {
  try {
    return asGraphqlTransaction(row)
  } catch (error: unknown) {
    const name =
      digest ?? asMaybe(asObject({ digest: asString }))(row)?.digest ?? '?'
    throw new Error(
      `Sui GraphQL transaction ${name} is incomplete: ${String(error)}`
    )
  }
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

export interface SuiGraphqlBalance {
  coinType: string
  totalBalance: string
  coinBalance: string
}

/** Reads one `BALANCES_QUERY` page, with the native coin type shortened. */
export const cleanGraphqlBalances = (
  raw: unknown
): { balances: SuiGraphqlBalance[]; pageInfo: SuiGraphqlPageInfo } => {
  const { address } = cleanGraphqlData(
    raw,
    asObject({
      address: asObject({
        balances: asObject({
          pageInfo: asPageInfo,
          nodes: asArray(
            asObject({
              coinType: asObject({ repr: asString }),
              totalBalance: asIntegerString,
              coinBalance: asIntegerString
            })
          )
        })
      })
    })
  )
  const { nodes, pageInfo } = address.balances
  return {
    pageInfo,
    balances: nodes.map(node => ({
      coinType: toRpcCoinType(node.coinType.repr),
      totalBalance: node.totalBalance,
      coinBalance: node.coinBalance
    }))
  }
}

/** The parts of a JSON-RPC `CoinStruct` that coin selection reads. */
export type SuiGraphqlCoin = Pick<
  CoinStruct,
  'balance' | 'coinObjectId' | 'coinType' | 'digest' | 'version'
>

/**
 * Reads one `COINS_QUERY` page into the JSON-RPC `getCoins` shape, for coins
 * of `coinType`.
 */
export const cleanGraphqlCoins = (
  raw: unknown,
  coinType: string
): {
  data: SuiGraphqlCoin[]
  hasNextPage: boolean
  nextCursor: string | null
} => {
  const { address } = cleanGraphqlData(
    raw,
    asObject({
      address: asObject({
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
    })
  )
  const { nodes, pageInfo } = address.objects
  return {
    data: nodes.map(node => ({
      balance: node.contents.json.balance,
      coinObjectId: node.address,
      coinType: toRpcCoinType(coinType),
      digest: node.digest,
      version: node.version
    })),
    hasNextPage: pageInfo.hasNextPage,
    nextCursor: pageInfo.endCursor
  }
}

const asOwnerAddress = asObject({ address: asObject({ address: asString }) })

/**
 * An object owner in the JSON-RPC shape, which spells the shared versions in
 * snake case. The SDK's JSON-RPC resolver reads those keys to tell a shared
 * object from an owned one.
 */
const asGraphqlOwner: Cleaner<ObjectOwner> = raw => {
  const typename = asObject({ __typename: asString })(raw).__typename
  switch (typename) {
    case 'AddressOwner':
      return { AddressOwner: asOwnerAddress(raw).address.address }
    case 'ObjectOwner':
      return { ObjectOwner: asOwnerAddress(raw).address.address }
    case 'Shared': {
      const { initialSharedVersion } = asObject({
        initialSharedVersion: asIntegerString
      })(raw)
      return { Shared: { initial_shared_version: initialSharedVersion } }
    }
    case 'ConsensusAddressOwner': {
      const { address, startVersion } = asObject({
        address: asObject({ address: asString }),
        startVersion: asIntegerString
      })(raw)
      return {
        ConsensusAddressOwner: {
          owner: address.address,
          start_version: startVersion
        }
      }
    }
    case 'Immutable':
      return 'Immutable'
    default:
      throw new TypeError(`Unknown Sui object owner: ${typename}`)
  }
}

const asGraphqlObject = asObject({
  address: asString,
  version: asIntegerString,
  digest: asString,
  owner: asOptional(asGraphqlOwner)
})

/**
 * Reads an `OBJECTS_QUERY` response into JSON-RPC `multiGetObjects` answers,
 * one per id in the order given. The SDK resolver pairs answers with ids by
 * position, so an object the service does not hold becomes an `error` entry
 * in its place rather than being left out.
 */
export const cleanGraphqlObjects = (
  raw: unknown,
  ids: string[]
): SuiObjectResponse[] => {
  const { multiGetObjects } = cleanGraphqlData(
    raw,
    asObject({
      multiGetObjects: asArray(asOptional(asGraphqlObject, null))
    })
  )
  const byId = new Map<string, ReturnType<typeof asGraphqlObject>>()
  for (const row of multiGetObjects) {
    if (row != null) byId.set(normalizeSuiAddress(row.address), row)
  }
  return ids.map(id => {
    const row = byId.get(normalizeSuiAddress(id))
    if (row == null) return { error: { code: 'notExists', object_id: id } }
    return {
      data: {
        objectId: row.address,
        version: row.version,
        digest: row.digest,
        owner: row.owner
      }
    }
  })
}

/**
 * Reads a `MOVE_FUNCTION_QUERY` response into the part of JSON-RPC's
 * `getNormalizedMoveFunction` answer that the SDK resolver reads.
 */
export const cleanGraphqlMoveFunction = (
  raw: unknown,
  name: string
): { parameters: SuiMoveNormalizedType[] } => {
  const { package: pkg } = cleanGraphqlData(
    raw,
    asObject({
      package: asOptional(
        asObject({
          module: asOptional(
            asObject({
              function: asOptional(
                asObject({
                  parameters: asArray(asObject({ signature: asUnknown }))
                }),
                null
              )
            }),
            null
          )
        }),
        null
      )
    })
  )
  const fn = pkg?.module?.function
  if (fn == null) throw new Error(`Sui GraphQL has no Move function ${name}`)
  return {
    parameters: fn.parameters.map(({ signature }) =>
      toNormalizedMoveType(signature)
    )
  }
}

const PRIMITIVE_MOVE_TYPES = new Map<string, SuiMoveNormalizedType>([
  ['address', 'Address'],
  ['bool', 'Bool'],
  ['signer', 'Signer'],
  ['u8', 'U8'],
  ['u16', 'U16'],
  ['u32', 'U32'],
  ['u64', 'U64'],
  ['u128', 'U128'],
  ['u256', 'U256']
])

const FRAMEWORK_PACKAGES = ['0x1', '0x2', '0x3']

/**
 * JSON-RPC writes the framework packages short, and the SDK resolver compares
 * `0x2` as a plain string to find `Receiving<T>` parameters, so GraphQL's
 * full-length spelling is shortened back.
 */
const toNormalizedPackage = (pkg: string): string =>
  FRAMEWORK_PACKAGES.find(
    short => normalizeSuiAddress(short) === normalizeSuiAddress(pkg)
  ) ?? pkg

const asMoveTypeSignature = asObject({
  ref: asOptional(asValue('&', '&mut'), null),
  body: asUnknown
})

/**
 * Converts a GraphQL `MoveTypeSignature` into the JSON-RPC normalized type,
 * the inverse of the SDK's `normalizedTypeToMoveTypeSignature`. The service
 * leaves `ref` out for a parameter taken by value.
 */
export const toNormalizedMoveType = (raw: unknown): SuiMoveNormalizedType => {
  const { ref, body } = asMoveTypeSignature(raw)
  const type = toNormalizedMoveBody(body)
  if (ref === '&') return { Reference: type }
  if (ref === '&mut') return { MutableReference: type }
  return type
}

const toNormalizedMoveBody = (raw: unknown): SuiMoveNormalizedType => {
  if (typeof raw === 'string') {
    const type = PRIMITIVE_MOVE_TYPES.get(raw)
    if (type == null) throw new TypeError(`Unknown Move type: ${raw}`)
    return type
  }
  const { vector, datatype, typeParameter } = asObject({
    vector: asOptional(asUnknown),
    datatype: asOptional(
      asObject({
        package: asString,
        module: asString,
        type: asString,
        typeParameters: asArray(asUnknown)
      })
    ),
    typeParameter: asOptional(asNumber)
  })(raw)
  if (vector != null) return { Vector: toNormalizedMoveBody(vector) }
  if (datatype != null) {
    return {
      Struct: {
        address: toNormalizedPackage(datatype.package),
        module: datatype.module,
        name: datatype.type,
        typeArguments: datatype.typeParameters.map(toNormalizedMoveBody)
      }
    }
  }
  if (typeParameter != null) return { TypeParameter: typeParameter }
  throw new TypeError(`Unknown Move type: ${JSON.stringify(raw)}`)
}

/** Reads a `GAS_PRICE_QUERY` response: the epoch's reference gas price. */
export const cleanGraphqlGasPrice = (raw: unknown): string =>
  cleanGraphqlData(
    raw,
    asObject({ epoch: asObject({ referenceGasPrice: asIntegerString }) })
  ).epoch.referenceGasPrice

const asGasSummary = asObject({
  computationCost: asIntegerString,
  storageCost: asIntegerString,
  storageRebate: asIntegerString,
  nonRefundableStorageFee: asIntegerString
})

const asExecutionEffects = asObject({
  status: asValue('SUCCESS', 'FAILURE'),
  executionError: asOptional(asObject({ message: asString }), null)
})

const toExecutionStatus = (
  effects: ReturnType<typeof asExecutionEffects>
): ExecutionStatus =>
  effects.status === 'SUCCESS'
    ? { status: 'success' }
    : {
        status: 'failure',
        error: effects.executionError?.message ?? 'unknown execution error'
      }

/** A simulation in the shape of JSON-RPC's `dryRunTransactionBlock` reply. */
export interface SuiGraphqlSimulation {
  effects: { status: ExecutionStatus; gasUsed: GasCostSummary }
}

/**
 * Reads a `SIMULATE_QUERY` response. A transaction the service will not run
 * (a bad input, a budget below the minimum) comes back as `errors[]` with
 * null effects, and throws with that text.
 */
export const cleanGraphqlSimulation = (raw: unknown): SuiGraphqlSimulation => {
  const { simulateTransaction } = cleanGraphqlData(
    raw,
    asObject({
      simulateTransaction: asObject({ effects: asOptional(asUnknown, null) })
    })
  )
  if (simulateTransaction.effects == null) {
    throw new SuiGraphqlError('Sui GraphQL simulation returned no effects')
  }
  const effects = asObject({
    ...asExecutionEffects.shape,
    gasEffects: asObject({ gasSummary: asGasSummary })
  })(simulateTransaction.effects)
  return {
    effects: {
      status: toExecutionStatus(effects),
      gasUsed: effects.gasEffects.gasSummary
    }
  }
}

export interface SuiGraphqlExecution {
  digest: string
  status: ExecutionStatus
}

/**
 * Reads an `EXECUTE_MUTATION` response. A transaction that ran and failed is
 * on chain with its gas charged, so a failure status is returned, not thrown.
 */
export const cleanGraphqlExecution = (raw: unknown): SuiGraphqlExecution => {
  const { executeTransaction } = cleanGraphqlData(
    raw,
    asObject({
      executeTransaction: asObject({ effects: asOptional(asUnknown, null) })
    })
  )
  if (executeTransaction.effects == null) {
    throw new SuiGraphqlError('Sui GraphQL execution returned no effects')
  }
  const effects = asObject({
    ...asExecutionEffects.shape,
    digest: asString
  })(executeTransaction.effects)
  return { digest: effects.digest, status: toExecutionStatus(effects) }
}
