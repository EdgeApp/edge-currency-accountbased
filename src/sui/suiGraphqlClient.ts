import type {
  SuiMoveNormalizedType,
  SuiObjectResponse
} from '@mysten/sui/client'
import { SUI_TYPE_ARG } from '@mysten/sui/utils'
import type { JsonObject } from 'edge-core-js/types'
import { base64 } from 'rfc4648'

import {
  cleanGraphqlCoins,
  cleanGraphqlGasPrice,
  cleanGraphqlMoveFunction,
  cleanGraphqlObjects,
  cleanGraphqlSimulation,
  COINS_QUERY,
  GAS_PRICE_QUERY,
  MOVE_FUNCTION_QUERY,
  OBJECTS_QUERY,
  SIMULATE_QUERY,
  SuiGraphqlCoin,
  SuiGraphqlSimulation
} from './suiGraphql'

/** Sends one GraphQL request to the node the client is bound to. */
export type SuiGraphqlCall = (
  query: string,
  variables: JsonObject
) => Promise<unknown>

/**
 * The JSON-RPC client methods that the SDK's transaction resolver
 * (`jsonRpcClientResolveTransactionPlugin`) calls, answered from GraphQL.
 * `Transaction.build` picks that resolver for any client without a `core`
 * property, so a `makeTx` payload naming an MVR package (which needs
 * `client.core.mvr`) is not supported.
 */
export interface SuiResolverClient {
  getReferenceGasPrice: () => Promise<bigint>
  dryRunTransactionBlock: (input: {
    transactionBlock: Uint8Array | string
  }) => Promise<SuiGraphqlSimulation>
  getCoins: (input: {
    owner: string
    coinType?: string | null
    cursor?: string | null
  }) => Promise<{
    data: SuiGraphqlCoin[]
    hasNextPage: boolean
    nextCursor: string | null
  }>
  multiGetObjects: (input: { ids: string[] }) => Promise<SuiObjectResponse[]>
  getNormalizedMoveFunction: (input: {
    package: string
    module: string
    function: string
  }) => Promise<{ parameters: SuiMoveNormalizedType[] }>
}

/**
 * Ids per `multiGetObjects` request. The service caps a request at 5000
 * bytes, and 50 full-length ids take 4160 bytes of variables alone.
 */
const OBJECTS_PER_REQUEST = 25

export const makeSuiResolverClient = (
  call: SuiGraphqlCall
): SuiResolverClient => ({
  async getReferenceGasPrice() {
    return BigInt(cleanGraphqlGasPrice(await call(GAS_PRICE_QUERY, {})))
  },

  async dryRunTransactionBlock({ transactionBlock }) {
    const value =
      typeof transactionBlock === 'string'
        ? transactionBlock
        : base64.stringify(transactionBlock)
    return cleanGraphqlSimulation(
      await call(SIMULATE_QUERY, { transaction: { bcs: { value } } })
    )
  },

  async getCoins({ owner, coinType, cursor }) {
    const type = coinType ?? SUI_TYPE_ARG
    return cleanGraphqlCoins(
      await call(COINS_QUERY, {
        address: owner,
        type: `0x2::coin::Coin<${type}>`,
        after: cursor ?? null
      }),
      type
    )
  },

  async multiGetObjects({ ids }) {
    const out: SuiObjectResponse[] = []
    for (let i = 0; i < ids.length; i += OBJECTS_PER_REQUEST) {
      const chunk = ids.slice(i, i + OBJECTS_PER_REQUEST)
      const raw = await call(OBJECTS_QUERY, {
        keys: chunk.map(address => ({ address }))
      })
      out.push(...cleanGraphqlObjects(raw, chunk))
    }
    return out
  },

  async getNormalizedMoveFunction(input) {
    const name = `${input.package}::${input.module}::${input.function}`
    return cleanGraphqlMoveFunction(
      await call(MOVE_FUNCTION_QUERY, {
        package: input.package,
        module: input.module,
        function: input.function
      }),
      name
    )
  }
})
