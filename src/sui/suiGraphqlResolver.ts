import { normalizeSuiAddress, SUI_TYPE_ARG } from '@mysten/sui/utils'
import type { JsonObject } from 'edge-core-js/types'
import { base64 } from 'rfc4648'

import {
  cleanGraphqlCoins,
  cleanGraphqlMoveFunction,
  cleanGraphqlObjects,
  cleanGraphqlReferenceGasPrice,
  cleanGraphqlSimulation,
  COINS_QUERY,
  MOVE_FUNCTION_QUERY,
  OBJECTS_QUERY,
  REFERENCE_GAS_PRICE_QUERY,
  SIMULATE_QUERY,
  SuiGraphqlObject
} from './suiGraphql'

/** Sends one GraphQL request to one node and returns the parsed reply. */
export type SuiGraphqlQuery = (
  query: string,
  variables: JsonObject
) => Promise<unknown>

/**
 * The most object ids one request carries. The service rejects a request
 * body over 5000 bytes, variables included, and 20 full-length ids plus the
 * query stay well inside that.
 */
const OBJECTS_PER_REQUEST = 20

/** The framework packages JSON-RPC writes in short form. */
const FRAMEWORK_ADDRESSES = new Map(
  ['0x1', '0x2', '0x3'].map(short => [normalizeSuiAddress(short), short])
)

/** Rust-style names the SDK's normalized Move types use for primitives. */
const PRIMITIVE_NAMES: Record<string, string> = {
  address: 'Address',
  bool: 'Bool',
  u8: 'U8',
  u16: 'U16',
  u32: 'U32',
  u64: 'U64',
  u128: 'U128',
  u256: 'U256'
}

export interface SuiResolverClient {
  getReferenceGasPrice: () => Promise<string>
  dryRunTransactionBlock: (params: {
    transactionBlock: Uint8Array
  }) => Promise<{
    effects: {
      status: { status: 'success' | 'failure'; error?: string }
      gasUsed: {
        computationCost: string
        storageCost: string
        storageRebate: string
        nonRefundableStorageFee: string
      }
    }
  }>
  getCoins: (params: { owner: string; coinType?: string | null }) => Promise<{
    data: Array<{ coinObjectId: string; digest: string; version: string }>
  }>
  multiGetObjects: (params: {
    ids: string[]
  }) => Promise<
    Array<
      | { data: ResolverObject; error?: undefined }
      | { data?: undefined; error: { code: string; object_id: string } }
    >
  >
  getNormalizedMoveFunction: (params: {
    package: string
    module: string
    function: string
  }) => Promise<{ parameters: unknown[] }>
}

interface ResolverObject {
  objectId: string
  digest: string
  version: string
  owner:
    | { Shared: { initial_shared_version: string } }
    | { ConsensusAddressOwner: { start_version: string } }
    | null
}

/**
 * Implements the five client methods the SDK's transaction resolver calls
 * (`jsonRpcClientResolveTransactionPlugin`), backed by Sui GraphQL.
 *
 * `Transaction.build` takes this resolver whenever the client it is handed
 * has no `core` property (`@mysten/sui` `transactions/resolve.js`), so this
 * object deliberately has none. The SDK's own GraphQL and gRPC clients do
 * have one, and their resolvers throw in the installed SDK version.
 *
 * Each method returns only the fields the resolver reads, in the JSON-RPC
 * spelling it expects.
 */
export function makeGraphqlResolverClient(
  query: SuiGraphqlQuery
): SuiResolverClient {
  return {
    async getReferenceGasPrice() {
      return cleanGraphqlReferenceGasPrice(
        await query(REFERENCE_GAS_PRICE_QUERY, {})
      )
    },

    async dryRunTransactionBlock({ transactionBlock }) {
      const simulation = cleanGraphqlSimulation(
        await query(SIMULATE_QUERY, {
          transaction: { bcs: { value: base64.stringify(transactionBlock) } }
        })
      )
      return {
        effects: {
          status:
            simulation.status === 'SUCCESS'
              ? { status: 'success' }
              : {
                  status: 'failure',
                  error: simulation.executionError ?? undefined
                },
          gasUsed: simulation.gasSummary
        }
      }
    },

    // The resolver reads only the first page, to pick gas coins:
    async getCoins({ owner, coinType }) {
      const { coins } = cleanGraphqlCoins(
        await query(COINS_QUERY, {
          owner,
          type: `0x2::coin::Coin<${coinType ?? SUI_TYPE_ARG}>`,
          after: null
        })
      )
      return {
        data: coins.map(coin => ({
          coinObjectId: coin.coinObjectId,
          digest: coin.digest,
          version: coin.version
        }))
      }
    },

    async multiGetObjects({ ids }) {
      const chunks: string[][] = []
      for (let i = 0; i < ids.length; i += OBJECTS_PER_REQUEST) {
        chunks.push(ids.slice(i, i + OBJECTS_PER_REQUEST))
      }
      const replies = await Promise.all(
        chunks.map(async chunk => {
          const rows = cleanGraphqlObjects(
            await query(OBJECTS_QUERY, {
              keys: chunk.map(address => ({ address }))
            })
          )
          if (rows.length !== chunk.length) {
            throw new Error(
              `Sui GraphQL returned ${rows.length} objects for ${chunk.length} ids`
            )
          }
          return rows.map((row, i) => toResolverObject(row, chunk[i]))
        })
      )
      return replies.flat()
    },

    async getNormalizedMoveFunction(params) {
      const name = `${params.package}::${params.module}::${params.function}`
      const signatures = cleanGraphqlMoveFunction(
        await query(MOVE_FUNCTION_QUERY, {
          package: params.package,
          module: params.module,
          function: params.function
        }),
        name
      )
      return {
        parameters: signatures.map(signature =>
          toNormalizedType(signature, name)
        )
      }
    }
  }
}

//
// Helpers
//

const toResolverObject = (
  row: SuiGraphqlObject | null,
  id: string
):
  | { data: ResolverObject; error?: undefined }
  | { data?: undefined; error: { code: string; object_id: string } } => {
  if (row == null) return { error: { code: 'notExists', object_id: id } }

  // The resolver only tells shared and consensus objects apart from the rest,
  // so every other owner kind is left out:
  let owner: ResolverObject['owner'] = null
  if (row.owner != null) {
    const { __typename: kind, initialSharedVersion, startVersion } = row.owner
    if (kind === 'Shared' && initialSharedVersion != null) {
      owner = { Shared: { initial_shared_version: initialSharedVersion } }
    } else if (kind === 'ConsensusAddressOwner' && startVersion != null) {
      owner = { ConsensusAddressOwner: { start_version: startVersion } }
    }
  }

  return {
    data: {
      objectId: row.address,
      digest: row.digest,
      version: row.version,
      owner
    }
  }
}

/**
 * Turns a GraphQL Move signature (`{ ref, body }`, the form the SDK builds
 * internally) back into the normalized form JSON-RPC returns, which the
 * resolver converts forward again.
 */
const toNormalizedType = (signature: unknown, fnName: string): unknown => {
  if (!isRecord(signature) || !('body' in signature)) {
    throw unsupported(signature, fnName)
  }
  const body = toNormalizedBody(signature.body, fnName)
  const ref = signature.ref ?? null
  if (ref === null) return body
  if (ref === '&') return { Reference: body }
  if (ref === '&mut') return { MutableReference: body }
  throw unsupported(signature, fnName)
}

const toNormalizedBody = (body: unknown, fnName: string): unknown => {
  if (typeof body === 'string') {
    const name = PRIMITIVE_NAMES[body]
    if (name == null) throw unsupported(body, fnName)
    return name
  }
  if (!isRecord(body)) throw unsupported(body, fnName)

  if ('vector' in body) {
    return { Vector: toNormalizedBody(body.vector, fnName) }
  }
  if ('typeParameter' in body && typeof body.typeParameter === 'number') {
    return { TypeParameter: body.typeParameter }
  }
  if ('datatype' in body && isRecord(body.datatype)) {
    const { package: pkg, module, type, typeParameters } = body.datatype
    if (
      typeof pkg !== 'string' ||
      typeof module !== 'string' ||
      typeof type !== 'string' ||
      !Array.isArray(typeParameters)
    ) {
      throw unsupported(body, fnName)
    }
    const address = normalizeSuiAddress(pkg)
    return {
      Struct: {
        // The resolver spots `Receiving<T>` by comparing against the literal
        // "0x2", so the framework packages go back to short form:
        address: FRAMEWORK_ADDRESSES.get(address) ?? address,
        module,
        name: type,
        typeArguments: typeParameters.map(param =>
          toNormalizedBody(param, fnName)
        )
      }
    }
  }
  throw unsupported(body, fnName)
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const unsupported = (value: unknown, fnName: string): Error =>
  new Error(
    `Move type ${JSON.stringify(
      value
    )} in ${fnName} is unsupported by the Sui GraphQL resolver`
  )
