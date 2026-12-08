import type {
  CoinStruct,
  DryRunTransactionBlockResponse,
  ObjectOwner,
  SuiMoveNormalizedType
} from '@mysten/sui/client'
import { SUI_TYPE_ARG } from '@mysten/sui/utils'
import { Cleaner } from 'cleaners'
import { JsonObject } from 'edge-core-js/types'
import { base64 } from 'rfc4648'

import {
  cleanCoins,
  cleanGasPrice,
  cleanMoveFunction,
  cleanObjects,
  cleanSimulate,
  COINS_QUERY,
  GAS_PRICE_QUERY,
  MOVE_FUNCTION_QUERY,
  OBJECTS_QUERY,
  SIMULATE_QUERY,
  toNormalizedMoveType,
  toRpcOwner
} from './suiGraphql'

/** What the resolver needs from `SuiTools`: one cleaned GraphQL request. */
export interface SuiGraphqlTransport {
  queryGraphql: <T>(
    url: string,
    query: string,
    variables: JsonObject,
    cleaner: Cleaner<T>
  ) => Promise<T>
}

export interface SuiResolverObject {
  data?: {
    objectId: string
    version: string
    digest: string
    owner: ObjectOwner
  }
  error?: { code: 'notExists'; object_id: string }
}

/**
 * Stands in for `SuiClient` in `Transaction.build({ client })`, against one
 * GraphQL node. Without a `core` property the SDK resolves the transaction
 * with its own JSON-RPC resolver, which calls only the five methods here, so
 * the SDK still does normalisation, object resolution, gas price, gas budget
 * and gas payment. Each method answers in the JSON-RPC shape that resolver
 * reads, and no more of it.
 */
export class SuiGraphqlResolver {
  /** The SDK's `CoinWithBalance` intent requires this before `getCoins`. */
  readonly jsonRpc = this

  private readonly transport: SuiGraphqlTransport
  private readonly url: string

  constructor(transport: SuiGraphqlTransport, url: string) {
    this.transport = transport
    this.url = url
  }

  private async query<T>(
    query: string,
    variables: JsonObject,
    cleaner: Cleaner<T>
  ): Promise<T> {
    return await this.transport.queryGraphql(
      this.url,
      query,
      variables,
      cleaner
    )
  }

  async getReferenceGasPrice(): Promise<bigint> {
    return BigInt(await this.query(GAS_PRICE_QUERY, {}, cleanGasPrice))
  }

  async getCoins(params: {
    owner: string
    coinType?: string | null
    cursor?: string | null
  }): Promise<{
    data: CoinStruct[]
    hasNextPage: boolean
    nextCursor: string | null
  }> {
    const { owner, cursor } = params
    const coinType = params.coinType ?? SUI_TYPE_ARG
    const page = await this.query(
      COINS_QUERY,
      { owner, type: `0x2::coin::Coin<${coinType}>`, after: cursor ?? null },
      cleanCoins
    )
    return {
      // `previousTransaction` is part of the JSON-RPC type, but nothing in
      // the resolver or `CoinWithBalance` reads it.
      data: page.coins.map(coin => ({
        ...coin,
        coinType,
        previousTransaction: ''
      })),
      hasNextPage: page.hasNextPage,
      nextCursor: page.endCursor
    }
  }

  async multiGetObjects(params: {
    ids: string[]
  }): Promise<SuiResolverObject[]> {
    const { ids } = params
    const objects = await this.query(
      OBJECTS_QUERY,
      { keys: ids.map(address => ({ address })) },
      raw => cleanObjects(raw, ids)
    )
    return objects.map((object, index) =>
      object == null
        ? { error: { code: 'notExists', object_id: ids[index] } }
        : {
            data: {
              objectId: object.objectId,
              version: object.version,
              digest: object.digest,
              owner: toRpcOwner(object.owner)
            }
          }
    )
  }

  async getNormalizedMoveFunction(params: {
    package: string
    module: string
    function: string
  }): Promise<{ parameters: SuiMoveNormalizedType[] }> {
    const parameters = await this.query(
      MOVE_FUNCTION_QUERY,
      {
        package: params.package,
        module: params.module,
        function: params.function
      },
      cleanMoveFunction
    )
    return { parameters: parameters.map(toNormalizedMoveType) }
  }

  async dryRunTransactionBlock(params: {
    transactionBlock: Uint8Array | string
  }): Promise<{
    effects: {
      status: { status: 'success' | 'failure'; error?: string }
      gasUsed: DryRunTransactionBlockResponse['effects']['gasUsed']
    }
  }> {
    const { transactionBlock } = params
    const bcs =
      typeof transactionBlock === 'string'
        ? transactionBlock
        : base64.stringify(transactionBlock)
    const { status, error, gasUsed } = await this.query(
      SIMULATE_QUERY,
      { bcs },
      cleanSimulate
    )
    return {
      effects: {
        status:
          status === 'SUCCESS'
            ? { status: 'success' }
            : { status: 'failure', error: error ?? 'unknown error' },
        gasUsed
      }
    }
  }
}
