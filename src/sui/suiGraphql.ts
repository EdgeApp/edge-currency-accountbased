import type { BalanceChange } from '@mysten/sui/client'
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

/** The most balance changes the service returns for one transaction at once. */
const BALANCE_CHANGES_PER_PAGE = 50

/** The service's page size limit for every connection this plugin reads. */
const PAGE_SIZE = 50

const PAGE_INFO_FIELDS = 'pageInfo { hasNextPage endCursor }'

const BALANCE_CHANGES_FIELDS = `
  ${PAGE_INFO_FIELDS}
  nodes { amount coinType { repr } owner { address } }
`

/** Everything history sync reads from one transaction. */
const TRANSACTION_FIELDS = `
  digest
  sender { address }
  gasInput { gasSponsor { address } }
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

/**
 * Every transaction that touched an address, oldest first. `AFFECTED` covers
 * transactions the address sent, received from, or paid gas for.
 */
export const ADDRESS_TRANSACTIONS_QUERY = `
  query ($owner: SuiAddress!, $after: String) {
    address(address: $owner) {
      transactions(first: ${PAGE_SIZE}, after: $after, relation: AFFECTED) {
        ${PAGE_INFO_FIELDS}
        nodes { ${TRANSACTION_FIELDS} }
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

export const BALANCES_QUERY = `
  query ($owner: SuiAddress!, $after: String) {
    address(address: $owner) {
      balances(first: ${PAGE_SIZE}, after: $after) {
        ${PAGE_INFO_FIELDS}
        nodes { coinType { repr } totalBalance }
      }
    }
  }
`

export const COINS_QUERY = `
  query ($owner: SuiAddress!, $type: String!, $after: String) {
    address(address: $owner) {
      objects(first: ${PAGE_SIZE}, after: $after, filter: { type: $type }) {
        ${PAGE_INFO_FIELDS}
        nodes { address version digest contents { json } }
      }
    }
  }
`

/**
 * Kept on one line: the service caps a request at 5000 bytes, variables
 * included, so every byte of the query is a byte less for object ids.
 */
export const OBJECTS_QUERY =
  'query ($keys: [ObjectKey!]!) { multiGetObjects(keys: $keys) { address version digest owner { __typename ... on Shared { initialSharedVersion } ... on ConsensusAddressOwner { startVersion } } } }'

export const MOVE_FUNCTION_QUERY = `
  query ($package: SuiAddress!, $module: String!, $function: String!) {
    package(address: $package) {
      module(name: $module) {
        function(name: $function) { parameters { signature } }
      }
    }
  }
`

export const REFERENCE_GAS_PRICE_QUERY = `
  query { epoch { referenceGasPrice } }
`

export const SIMULATE_QUERY = `
  query ($transaction: JSON!) {
    simulateTransaction(transaction: $transaction) {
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

export const EXECUTE_MUTATION = `
  mutation ($transaction: Base64!, $signatures: [Base64!]!) {
    executeTransaction(
      transactionDataBcs: $transaction
      signatures: $signatures
    ) {
      effects { digest status }
    }
  }
`

//
// Cleaners
//

/** GraphQL sends `UInt53` as a JSON number and `BigInt` as a string. */
const asIntegerString: Cleaner<string> = raw => {
  const value = asEither(asString, asNumber)(raw)
  const out = typeof value === 'number' ? value.toFixed(0) : value
  if (!/^-?\d+$/.test(out)) throw new TypeError(`Expected an integer: ${out}`)
  return out
}

const asNullable = <T>(cleaner: Cleaner<T>): Cleaner<T | null> =>
  asOptional(asEither(cleaner, asNull), null)

const asPageInfo = asObject({
  hasNextPage: asBoolean,
  endCursor: asNullable(asString)
})
export type SuiGraphqlPageInfo = ReturnType<typeof asPageInfo>

const asAddressHolder = asNullable(asObject({ address: asString }))

const asGraphqlBalanceChanges = asObject({
  pageInfo: asPageInfo,
  nodes: asArray(
    asObject({
      amount: asIntegerString,
      coinType: asObject({ repr: asString }),
      // Null when the service cannot name an owner. No such row can belong to
      // the wallet, so the conversion below leaves it out.
      owner: asAddressHolder
    })
  )
})
export type SuiGraphqlBalanceChanges = ReturnType<
  typeof asGraphqlBalanceChanges
>

const asGasSummary = asObject({
  computationCost: asIntegerString,
  storageCost: asIntegerString,
  storageRebate: asIntegerString,
  nonRefundableStorageFee: asIntegerString
})
export type SuiGraphqlGasSummary = ReturnType<typeof asGasSummary>

/**
 * A transaction as `ADDRESS_TRANSACTIONS_QUERY` returns it. Everything history
 * sync reads is required, so a partial answer fails here instead of turning
 * into a transaction the wallet silently never shows.
 *
 * Genesis and system transactions have no sender or gas sponsor, and may have
 * no signatures or transaction bytes, so those parts are optional.
 */
const asGraphqlTransaction = asObject({
  digest: asString,
  sender: asAddressHolder,
  gasInput: asNullable(asObject({ gasSponsor: asAddressHolder })),
  transactionBcs: asNullable(asString),
  signatures: asOptional(asArray(asObject({ signatureBytes: asString })), []),
  effects: asObject({
    timestamp: asString,
    checkpoint: asObject({ sequenceNumber: asIntegerString }),
    gasEffects: asObject({ gasSummary: asGasSummary }),
    balanceChanges: asGraphqlBalanceChanges
  })
})
export type SuiGraphqlTransaction = ReturnType<typeof asGraphqlTransaction>

const asGraphqlError = asObject({
  message: asString,
  path: asOptional(asArray(asEither(asString, asNumber)))
})
type SuiGraphqlErrorRow = ReturnType<typeof asGraphqlError>

const asGraphqlErrors = asOptional(asEither(asArray(asGraphqlError), asNull))

/** A GraphQL response whose `data` is still unchecked. */
const asGraphqlResponse = asObject({
  errors: asGraphqlErrors,
  data: asOptional(asUnknown)
})

/** The service reported errors instead of (or alongside) an answer. */
export class SuiGraphqlError extends Error {
  readonly errors: SuiGraphqlErrorRow[]

  constructor(errors: SuiGraphqlErrorRow[]) {
    super(`Sui GraphQL error: ${errors.map(error => error.message).join('; ')}`)
    this.name = 'SuiGraphqlError'
    this.errors = errors
  }
}

/**
 * The service rejected the history cursor we sent. A cursor belongs to one
 * provider, so this means "start over", not "try again later".
 */
export class SuiCursorError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SuiCursorError'
  }
}

/**
 * Splits a response into its data, throwing on any GraphQL error. `data` is
 * returned unchecked for the caller's cleaner.
 */
const readGraphqlResponse = (raw: unknown): unknown => {
  const { data, errors } = asGraphqlResponse(raw)
  if (errors != null && errors.length > 0) throw new SuiGraphqlError(errors)
  return data
}

const asTransactionPageData = asObject({
  address: asNullable(
    asObject({
      transactions: asObject({
        pageInfo: asPageInfo,
        nodes: asArray(asUnknown)
      })
    })
  )
})

/**
 * How the service words a cursor it cannot decode, for example
 * `Failed to parse "String": Invalid encoding: Invalid cursor`. A bare
 * "invalid cursor" counts too, so a provider that words the same rejection
 * more plainly still sends the wallet back to the start of its history rather
 * than failing on that cursor forever. Other errors that merely mention the
 * cursor, such as a timeout, keep the wallet's place.
 */
const CURSOR_PARSE_ERROR = /^Failed to parse|\binvalid cursor\b/i

/**
 * The service answers every well-formed address, including one the chain has
 * never seen, with an address object. A null one with no error is a reply
 * gone wrong, so it fails here and the race moves to the next node instead
 * of reading it as an empty wallet.
 */
const missingAddress = (what: string): Error =>
  new Error(`Sui GraphQL returned no address for ${what}`)

/** Reads one `ADDRESS_TRANSACTIONS_QUERY` page. */
export const cleanGraphqlTransactionPage = (
  raw: unknown
): { pageInfo: SuiGraphqlPageInfo; nodes: SuiGraphqlTransaction[] } => {
  const { data, errors } = asGraphqlResponse(raw)
  const address = asMaybe(asTransactionPageData)(data)?.address ?? null

  if (errors != null && errors.length > 0) {
    // The service reports a cursor it cannot decode as a parse error on
    // exactly this path, with no error code, and nulls out the whole address.
    // A deeper path is a problem with one transaction, and any other message
    // on this path (a timeout, a resource limit) says nothing about the
    // cursor, so neither may cost the wallet its place in history.
    const isCursorError =
      address == null &&
      errors.some(
        error =>
          error.path != null &&
          error.path.length === 2 &&
          error.path[0] === 'address' &&
          error.path[1] === 'transactions' &&
          CURSOR_PARSE_ERROR.test(error.message)
      )
    if (isCursorError) {
      throw new SuiCursorError(new SuiGraphqlError(errors).message)
    }
    throw new SuiGraphqlError(errors)
  }
  if (address == null) throw missingAddress('a history page')

  const { pageInfo, nodes } = address.transactions
  return {
    pageInfo,
    nodes: nodes.map(node => {
      try {
        return asGraphqlTransaction(node)
      } catch (error: unknown) {
        throw new Error(
          `Sui GraphQL transaction ${describeDigest(
            node
          )} is incomplete: ${String(error)}`
        )
      }
    })
  }
}

const asBalanceChangesData = asObject({
  transaction: asNullable(
    asObject({
      effects: asObject({ balanceChanges: asGraphqlBalanceChanges })
    })
  )
})

/** Reads a `BALANCE_CHANGES_QUERY` response for one transaction. */
export const cleanGraphqlBalanceChanges = (
  raw: unknown,
  digest: string
): SuiGraphqlBalanceChanges => {
  const { transaction } = asBalanceChangesData(readGraphqlResponse(raw))
  if (transaction == null) {
    throw new Error(`Sui GraphQL has no transaction ${digest}`)
  }
  return transaction.effects.balanceChanges
}

const asBalancesData = asObject({
  address: asNullable(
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

/**
 * Reads one `BALANCES_QUERY` page. Coin types come back in the JSON-RPC
 * spelling, so native SUI is `0x2::sui::SUI`.
 */
export const cleanGraphqlBalances = (
  raw: unknown
): {
  pageInfo: SuiGraphqlPageInfo
  balances: Array<{ coinType: string; totalBalance: string }>
} => {
  const { address } = asBalancesData(readGraphqlResponse(raw))
  if (address == null) throw missingAddress('balances')
  const { pageInfo, nodes } = address.balances
  return {
    pageInfo,
    balances: nodes.map(node => ({
      coinType: toRpcCoinType(node.coinType.repr),
      totalBalance: node.totalBalance
    }))
  }
}

export interface SuiCoin {
  coinObjectId: string
  version: string
  digest: string
  balance: string
}

const asCoinsData = asObject({
  address: asNullable(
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

/** Reads one `COINS_QUERY` page. */
export const cleanGraphqlCoins = (
  raw: unknown
): { pageInfo: SuiGraphqlPageInfo; coins: SuiCoin[] } => {
  const { address } = asCoinsData(readGraphqlResponse(raw))
  if (address == null) throw missingAddress('coins')
  const { pageInfo, nodes } = address.objects
  return {
    pageInfo,
    coins: nodes.map(node => ({
      coinObjectId: node.address,
      version: node.version,
      digest: node.digest,
      balance: node.contents.json.balance
    }))
  }
}

const asGraphqlOwner = asNullable(
  asObject({
    __typename: asString,
    initialSharedVersion: asOptional(asIntegerString),
    startVersion: asOptional(asIntegerString)
  })
)

const asGraphqlObject = asObject({
  address: asString,
  version: asIntegerString,
  digest: asString,
  owner: asGraphqlOwner
})
export type SuiGraphqlObject = ReturnType<typeof asGraphqlObject>

const asObjectsData = asObject({
  multiGetObjects: asArray(asNullable(asGraphqlObject))
})

/**
 * Reads an `OBJECTS_QUERY` response. Rows line up with the keys sent, and a
 * missing object is null.
 */
export const cleanGraphqlObjects = (
  raw: unknown
): Array<SuiGraphqlObject | null> =>
  asObjectsData(readGraphqlResponse(raw)).multiGetObjects

const asMoveFunctionData = asObject({
  package: asNullable(
    asObject({
      module: asNullable(
        asObject({
          function: asNullable(
            asObject({
              parameters: asArray(asObject({ signature: asUnknown }))
            })
          )
        })
      )
    })
  )
})

/**
 * Reads a `MOVE_FUNCTION_QUERY` response: the parameter signatures, in the
 * SDK's `{ ref, body }` form.
 */
export const cleanGraphqlMoveFunction = (
  raw: unknown,
  name: string
): unknown[] => {
  const data = asMoveFunctionData(readGraphqlResponse(raw))
  const fn = data.package?.module?.function
  if (fn == null) throw new Error(`Sui GraphQL has no Move function ${name}`)
  return fn.parameters.map(parameter => parameter.signature)
}

const asReferenceGasPriceData = asObject({
  epoch: asObject({ referenceGasPrice: asIntegerString })
})

export const cleanGraphqlReferenceGasPrice = (raw: unknown): string =>
  asReferenceGasPriceData(readGraphqlResponse(raw)).epoch.referenceGasPrice

export interface SuiSimulation {
  status: 'SUCCESS' | 'FAILURE'
  executionError: string | null
  gasSummary: SuiGraphqlGasSummary
}

const asSimulateData = asObject({
  simulateTransaction: asObject({
    effects: asObject({
      status: asValue('SUCCESS', 'FAILURE'),
      executionError: asNullable(asObject({ message: asString })),
      gasEffects: asObject({ gasSummary: asGasSummary })
    })
  })
})

/**
 * Reads a `SIMULATE_QUERY` response. A transaction that would abort comes
 * back as `FAILURE` with its gas cost, while one the service refuses to run
 * at all (a gas coin too small for the budget, say) is a GraphQL error.
 */
export const cleanGraphqlSimulation = (raw: unknown): SuiSimulation => {
  const { effects } = asSimulateData(
    readGraphqlResponse(raw)
  ).simulateTransaction
  return {
    status: effects.status,
    executionError:
      effects.executionError?.message ??
      (effects.status === 'FAILURE' ? 'Unknown execution error' : null),
    gasSummary: effects.gasEffects.gasSummary
  }
}

const asExecuteData = asObject({
  executeTransaction: asObject({
    effects: asObject({
      digest: asString,
      status: asValue('SUCCESS', 'FAILURE')
    })
  })
})

/**
 * Reads an `EXECUTE_MUTATION` response. `FAILURE` means the transaction is on
 * chain but aborted, which still spent gas.
 */
export const cleanGraphqlExecution = (
  raw: unknown
): { digest: string; status: 'SUCCESS' | 'FAILURE' } =>
  asExecuteData(readGraphqlResponse(raw)).executeTransaction.effects

/**
 * The service checks the gas coins against the budget before it simulates
 * anything, and reports a shortfall only as error text, with no code.
 */
const isLowGasBalanceMessage = (message: string): boolean =>
  /balance of gas object .* is lower than the needed amount/i.test(message)

export const isLowGasBalanceError = (error: unknown): boolean =>
  error instanceof SuiGraphqlError &&
  error.errors.some(row => isLowGasBalanceMessage(row.message))

/** A simulated transaction that aborted because a coin was too small. */
export const isInsufficientCoinBalance = (executionError: string): boolean =>
  /insufficient coin balance/i.test(executionError)

//
// Conversions
//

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
      owner: { AddressOwner: normalizeSuiAddress(node.owner.address) }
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

  const sender = toAddress(tx.sender)
  const gasSponsor = toAddress(tx.gasInput?.gasSponsor ?? null)

  return {
    digest: tx.digest,
    sender,
    gasOwner: gasSponsor ?? sender,
    checkpoint: checkpoint.sequenceNumber,
    timestampMs: timestampMs.toFixed(0),
    // Genesis and system transactions carry no transaction bytes to rebuild:
    rawTransaction:
      tx.transactionBcs == null
        ? ''
        : toRawTransaction(tx.transactionBcs, tx.signatures),
    effects: { gasUsed: gasEffects.gasSummary },
    balanceChanges: toRpcBalanceChanges(balanceChanges)
  }
}

//
// Helpers
//

const toAddress = (holder: { address: string } | null): string | null =>
  holder == null ? null : normalizeSuiAddress(holder.address)

const describeDigest = (node: unknown): string => {
  const digest = asMaybe(asObject({ digest: asString }))(node)?.digest
  return digest ?? '(no digest)'
}

/**
 * Digests per `multiGetTransactions` request. The service takes 200 keys but
 * caps the request body at 5000 bytes, which 50 digests stay well inside. A
 * JSON-RPC page holds at most 50 transactions, so one page is one request.
 */
export const GRAPHQL_TRANSACTIONS_PER_REQUEST = 50

export const TRANSACTIONS_QUERY = `
  query ($keys: [String!]!) {
    multiGetTransactions(keys: $keys) {
      ${TRANSACTION_FIELDS}
    }
  }
`

const asTransactionsData = asNullable(
  asObject({
    // The service answers null for a digest it does not hold. The row
    // cleaner runs later, per transaction, so one bad row is reported by
    // its digest.
    multiGetTransactions: asArray(asUnknown)
  })
)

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
  const data = asTransactionsData(readGraphqlResponse(raw) ?? null)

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
