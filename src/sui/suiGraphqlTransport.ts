import type {
  CoinStruct,
  DryRunTransactionBlockResponse,
  ObjectOwner,
  PaginatedCoins,
  SuiMoveAbility,
  SuiMoveNormalizedFunction,
  SuiMoveNormalizedType,
  SuiMoveVisibility,
  SuiObjectResponse,
  SuiTransport,
  SuiTransportRequestOptions
} from '@mysten/sui/client'
import { SUI_TYPE_ARG } from '@mysten/sui/utils'
import { asArray, asNumber, asString, asTuple, asUnknown } from 'cleaners'
import type { JsonObject } from 'edge-core-js/types'

import {
  asNullable,
  cleanGraphqlCoinsPage,
  cleanGraphqlGasPrice,
  cleanGraphqlMoveFunction,
  cleanGraphqlObjects,
  cleanGraphqlSimulation,
  COINS_QUERY,
  GAS_PRICE_QUERY,
  GRAPHQL_PAGE_SIZE,
  MOVE_FUNCTION_QUERY,
  OBJECTS_QUERY,
  SIMULATE_QUERY,
  SuiGraphqlObject,
  SuiGraphqlOwner,
  SuiGraphqlTypeBody,
  SuiGraphqlTypeSignature
} from './suiGraphql'

/** Posts one GraphQL request and returns the parsed JSON reply. */
export type SuiGraphqlQuery = (
  query: string,
  variables: JsonObject
) => Promise<unknown>

/**
 * The most bytes one `OBJECTS_QUERY` request body may take. The service caps
 * the query text plus its variables at 5000 bytes; this leaves headroom.
 */
export const MAX_OBJECTS_BODY_BYTES = 4500

/**
 * The parts of a dry run that callers read: the SDK resolver reads the
 * status and gas, and so does the engine's fee quote.
 */
export interface SuiGraphqlDryRun {
  effects: Pick<DryRunTransactionBlockResponse['effects'], 'status' | 'gasUsed'>
}

/**
 * A `SuiTransport` that answers, from Mysten GraphQL, the JSON-RPC methods
 * the SDK calls while building a transaction: `Transaction.build` resolves
 * gas price, budget, gas coins, object versions, and Move argument types
 * through exactly these. Replies take the JSON-RPC shapes those `SuiClient`
 * methods return, so the SDK's own resolver runs unchanged. Any other method
 * throws, so a call that would need a JSON-RPC node fails loudly.
 */
export const makeGraphqlTransport = (query: SuiGraphqlQuery): SuiTransport => {
  const handlers: {
    [method: string]: ((params: unknown[]) => Promise<unknown>) | undefined
  } = {
    suix_getReferenceGasPrice: async () =>
      cleanGraphqlGasPrice(await query(GAS_PRICE_QUERY, {})),

    sui_dryRunTransactionBlock: async params => {
      const [bytes] = asTuple(asString)(params)
      return await dryRun(query, bytes)
    },

    suix_getCoins: async params => {
      const [owner, coinType, cursor, limit] = asTuple(
        asString,
        asNullable(asString),
        asNullable(asString),
        asNullable(asNumber)
      )(params)
      // JSON-RPC callers send null for an argument they omit:
      return await getCoins(
        query,
        owner,
        coinType ?? undefined,
        cursor ?? undefined,
        limit ?? undefined
      )
    },

    sui_multiGetObjects: async params => {
      const [ids] = asTuple(asArray(asString), asUnknown)(params)
      return await multiGetObjects(query, ids)
    },

    sui_getNormalizedMoveFunction: async params => {
      const [pkg, module, name] = asTuple(asString, asString, asString)(params)
      return await getMoveFunction(query, pkg, module, name)
    }
  }

  return {
    async request<T>(input: SuiTransportRequestOptions): Promise<T> {
      const handler = handlers[input.method]
      if (handler == null) {
        throw new Error(
          `Sui GraphQL transport does not support ${input.method}`
        )
      }
      // Each handler returns the JSON-RPC shape of its method, which is the
      // `T` the calling `SuiClient` method asks for.
      return (await handler(input.params)) as T
    },

    async subscribe() {
      throw new Error('Sui GraphQL transport does not support subscriptions')
    }
  }
}

const dryRun = async (
  query: SuiGraphqlQuery,
  bytes: string
): Promise<SuiGraphqlDryRun> => {
  const simulation = cleanGraphqlSimulation(
    await query(SIMULATE_QUERY, { bytes })
  )
  return {
    effects: {
      status:
        simulation.status === 'SUCCESS'
          ? { status: 'success' }
          : { status: 'failure', error: simulation.error },
      gasUsed: simulation.gasSummary
    }
  }
}

const getCoins = async (
  query: SuiGraphqlQuery,
  owner: string,
  coinType: string = SUI_TYPE_ARG,
  cursor?: string,
  limit?: number
): Promise<PaginatedCoins> => {
  const variables: JsonObject = {
    address: owner,
    type: `0x2::coin::Coin<${coinType}>`,
    first: Math.min(limit ?? GRAPHQL_PAGE_SIZE, GRAPHQL_PAGE_SIZE)
  }
  if (cursor != null) variables.after = cursor

  const page = cleanGraphqlCoinsPage(await query(COINS_QUERY, variables))
  const data = page.nodes.map(
    (coin): CoinStruct => ({
      ...coin,
      coinType
    })
  )
  return {
    data,
    hasNextPage: page.hasNextPage,
    nextCursor: page.endCursor
  }
}

/**
 * Splits `ids` into requests whose bodies stay under
 * `MAX_OBJECTS_BODY_BYTES`, then answers one entry per id in the order
 * asked, because the SDK resolver pairs replies with ids by index.
 */
const multiGetObjects = async (
  query: SuiGraphqlQuery,
  ids: string[]
): Promise<SuiObjectResponse[]> => {
  const out: SuiObjectResponse[] = []
  for (const chunk of chunkObjectIds(ids)) {
    const keys = chunk.map(address => ({ address }))
    const objects = cleanGraphqlObjects(
      await query(OBJECTS_QUERY, { keys }),
      chunk
    )
    chunk.forEach((id, i) => out.push(toObjectResponse(id, objects[i])))
  }
  return out
}

/** Groups ids so each `OBJECTS_QUERY` body fits the service's size cap. */
export const chunkObjectIds = (ids: string[]): string[][] => {
  const bodyBytes = (chunk: string[]): number =>
    JSON.stringify({
      query: OBJECTS_QUERY,
      variables: { keys: chunk.map(address => ({ address })) }
    }).length

  const chunks: string[][] = []
  let chunk: string[] = []
  for (const id of ids) {
    if (
      chunk.length > 0 &&
      bodyBytes([...chunk, id]) > MAX_OBJECTS_BODY_BYTES
    ) {
      chunks.push(chunk)
      chunk = []
    }
    chunk.push(id)
  }
  if (chunk.length > 0) chunks.push(chunk)
  return chunks
}

const toObjectResponse = (
  id: string,
  object: SuiGraphqlObject | null
): SuiObjectResponse => {
  if (object == null) {
    return { error: { code: 'notExists', object_id: id } }
  }
  return {
    data: {
      objectId: object.address,
      version: object.version,
      digest: object.digest,
      owner: object.owner == null ? null : toObjectOwner(object.owner)
    }
  }
}

const toObjectOwner = (owner: SuiGraphqlOwner): ObjectOwner => {
  switch (owner.kind) {
    case 'AddressOwner':
      return { AddressOwner: owner.address }
    case 'ObjectOwner':
      return { ObjectOwner: owner.address }
    case 'Shared':
      return {
        Shared: { initial_shared_version: owner.initialSharedVersion }
      }
    case 'ConsensusAddressOwner':
      return {
        ConsensusAddressOwner: {
          owner: owner.address,
          start_version: owner.startVersion
        }
      }
    case 'Immutable':
      return 'Immutable'
  }
}

const getMoveFunction = async (
  query: SuiGraphqlQuery,
  pkg: string,
  module: string,
  name: string
): Promise<SuiMoveNormalizedFunction> => {
  const found = cleanGraphqlMoveFunction(
    await query(MOVE_FUNCTION_QUERY, { package: pkg, module, function: name }),
    `${pkg}::${module}::${name}`
  )
  return {
    isEntry: found.isEntry,
    visibility: toVisibility(found.visibility),
    typeParameters: found.typeParameters.map(({ constraints }) => ({
      abilities: constraints.map(toAbility)
    })),
    parameters: found.parameters.map(toNormalizedType),
    return: found.return.map(toNormalizedType)
  }
}

const toVisibility = (visibility: string): SuiMoveVisibility => {
  switch (visibility) {
    case 'PUBLIC':
      return 'Public'
    case 'PRIVATE':
      return 'Private'
    case 'FRIEND':
      return 'Friend'
  }
  throw new TypeError(`Unknown Sui Move visibility: ${visibility}`)
}

const toAbility = (constraint: string): SuiMoveAbility => {
  switch (constraint) {
    case 'COPY':
      return 'Copy'
    case 'DROP':
      return 'Drop'
    case 'STORE':
      return 'Store'
    case 'KEY':
      return 'Key'
  }
  throw new TypeError(`Unknown Sui Move ability: ${constraint}`)
}

/**
 * Converts a GraphQL signature (`{ ref, body }`) into the JSON-RPC
 * normalized type the SDK resolver reads back into that same signature.
 */
export const toNormalizedType = (
  signature: SuiGraphqlTypeSignature
): SuiMoveNormalizedType => {
  const body = toNormalizedTypeBody(signature.body)
  switch (signature.ref) {
    case '&':
      return { Reference: body }
    case '&mut':
      return { MutableReference: body }
    case undefined:
      return body
  }
}

const toNormalizedTypeBody = (
  body: SuiGraphqlTypeBody
): SuiMoveNormalizedType => {
  if (typeof body === 'string') {
    switch (body) {
      case 'address':
        return 'Address'
      case 'bool':
        return 'Bool'
      case 'signer':
        return 'Signer'
      case 'u8':
        return 'U8'
      case 'u16':
        return 'U16'
      case 'u32':
        return 'U32'
      case 'u64':
        return 'U64'
      case 'u128':
        return 'U128'
      case 'u256':
        return 'U256'
    }
    throw new TypeError(`Unknown Sui Move type: ${body}`)
  }
  if ('vector' in body) return { Vector: toNormalizedTypeBody(body.vector) }
  if ('datatype' in body) {
    const { datatype } = body
    return {
      Struct: {
        address: datatype.package,
        module: datatype.module,
        name: datatype.type,
        typeArguments: datatype.typeParameters.map(toNormalizedTypeBody)
      }
    }
  }
  return { TypeParameter: body.typeParameter }
}
