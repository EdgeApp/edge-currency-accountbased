import { Ed25519PublicKey } from '@mysten/sui/keypairs/ed25519'
import {
  EdgeCurrencyEngineCallbacks,
  EdgeCurrencyEngineOptions,
  EdgeIo,
  EdgeLog,
  EdgeTokenMap,
  makeFakeIo
} from 'edge-core-js'

import { PluginEnvironment } from '../../src/common/innerPlugin'
import { SuiEngine } from '../../src/sui/SuiEngine'
import { currencyInfo } from '../../src/sui/suiInfo'
import { SuiTools } from '../../src/sui/SuiTools'
import type { SuiNetworkInfo } from '../../src/sui/suiTypes'
import { fakeLog } from '../fake/fakeLog'

export const FAKE_GRAPHQL_URL = 'https://graphql.test'
export const FAKE_GRAPHQL_URL_2 = 'https://graphql2.test'

export interface FakeGraphqlCall {
  url: string
  operationName: string
  query: string
  variables: { [name: string]: unknown }
}

/** A non-2xx answer, which `httpStatus` makes. */
interface FakeHttpReply {
  fakeHttpStatus: number
}

/** Makes a route answer with this HTTP status and no body. */
export const httpStatus = (status: number): FakeHttpReply => ({
  fakeHttpStatus: status
})

/**
 * Answers one operation: the JSON body to return (or a promise of it), or
 * `httpStatus(n)`. A throw is a network failure; a promise that never settles
 * is a node that never answers.
 */
export type FakeGraphqlRoute = (
  variables: { [name: string]: unknown },
  call: FakeGraphqlCall
) => unknown

export interface FakeSuiGraphql {
  io: EdgeIo

  /** Each request as `<operationName> <key variables>`, in order. */
  requests: string[]

  /** Each request in full, in order. */
  calls: FakeGraphqlCall[]
}

/** The operation names a document declares. */
const declaredNames = (query: string): string[] =>
  Array.from(
    query.matchAll(/\b(?:query|mutation)\s+([_A-Za-z][_0-9A-Za-z]*)/g),
    match => match[1]
  )

/** The variables worth showing in a request log, in the order sent. */
const describeVariables = (variables: { [name: string]: unknown }): string =>
  Object.values(variables)
    .filter(value => value != null)
    .map(value => (typeof value === 'string' ? value : JSON.stringify(value)))
    .join(' ')

/**
 * A fake `io.fetch` for Mysten's GraphQL service. It routes on the request's
 * `operationName`, by node URL first when `routes` has an entry for the URL,
 * and answers like the live service when the name is not declared in the
 * query text.
 */
export function makeFakeSuiGraphql(
  routes: { [operationName: string]: FakeGraphqlRoute },
  byUrl: { [url: string]: { [operationName: string]: FakeGraphqlRoute } } = {}
): FakeSuiGraphql {
  const requests: string[] = []
  const calls: FakeGraphqlCall[] = []

  const fetch = async (
    url: string,
    init?: { body?: unknown }
  ): Promise<unknown> => {
    const body = JSON.parse(String(init?.body)) as {
      query: string
      operationName?: string
      variables?: { [name: string]: unknown }
    }
    const { query, operationName = '', variables = {} } = body
    const call: FakeGraphqlCall = { url, operationName, query, variables }
    calls.push(call)
    requests.push(`${operationName} ${describeVariables(variables)}`.trim())

    let json: unknown
    if (!declaredNames(query).includes(operationName)) {
      json = {
        data: null,
        errors: [{ message: `Unknown operation named "${operationName}".` }]
      }
    } else {
      const route = byUrl[url]?.[operationName] ?? routes[operationName]
      if (route == null) {
        throw new Error(`Unexpected ${operationName} request to ${url}`)
      }
      json = await route(variables, call)
    }

    const status =
      json != null && typeof json === 'object' && 'fakeHttpStatus' in json
        ? (json as FakeHttpReply).fakeHttpStatus
        : 200
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => json
    }
  }

  const io: EdgeIo = { ...makeFakeIo(), fetch: fetch as EdgeIo['fetch'] }
  return { io, requests, calls }
}

/** A plugin environment over a fake service. */
export function makeFakeSuiEnv(
  fake: FakeSuiGraphql,
  networkInfo: Partial<SuiNetworkInfo> = {},
  builtinTokens: EdgeTokenMap = {}
): PluginEnvironment<SuiNetworkInfo> {
  return {
    builtinTokens,
    currencyInfo,
    initOptions: {},
    io: fake.io,
    log: fakeLog,
    networkInfo: {
      network: 'mainnet',
      pluginMnemonicKeyName: 'suiMnemonic',
      totalSupply: '10000000000000000000',
      rpcNodesArchival: [],
      graphqlNodes: [FAKE_GRAPHQL_URL],
      maxRequestsPerSecond: 1000,
      ...networkInfo
    }
  } as unknown as PluginEnvironment<SuiNetworkInfo>
}

/** Real `SuiTools` over a fake service. */
export function makeFakeSuiTools(
  fake: FakeSuiGraphql,
  networkInfo: Partial<SuiNetworkInfo> = {}
): SuiTools {
  return new SuiTools(makeFakeSuiEnv(fake, networkInfo))
}

/** The wallet `makeFakeSuiEngine` opens, watch-only. */
export const FAKE_PUBLIC_KEY = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE='
export const FAKE_ADDRESS = new Ed25519PublicKey(FAKE_PUBLIC_KEY).toSuiAddress()

export interface FakeSuiEngineOptions {
  networkInfo?: Partial<SuiNetworkInfo>
  builtinTokens?: EdgeTokenMap
  enabledTokenIds?: string[]
  callbacks?: Partial<EdgeCurrencyEngineCallbacks>
  log?: EdgeLog
}

/** A loaded `SuiEngine` and real `SuiTools` over a fake service. */
export async function makeFakeSuiEngine(
  fake: FakeSuiGraphql,
  opts: FakeSuiEngineOptions = {}
): Promise<SuiEngine> {
  const env = makeFakeSuiEnv(fake, opts.networkInfo, opts.builtinTokens)
  const noop = (): void => {}
  const callbacks: EdgeCurrencyEngineCallbacks = {
    onAddressChanged: noop,
    onAddressesChecked: noop,
    onBalanceChanged: noop,
    onBlockHeightChanged: noop,
    onNewTokens: noop,
    onSeenTxCheckpoint: noop,
    onStakingStatusChanged: noop,
    onSubscribeAddresses: noop,
    onSyncStatusChanged: noop,
    onTokenBalanceChanged: noop,
    onTransactions: noop,
    onTransactionsChanged: noop,
    onTxidsChanged: noop,
    onUnactivatedTokenIdsChanged: noop,
    onWcNewContractCall: noop,
    ...opts.callbacks
  }
  const engineOptions: EdgeCurrencyEngineOptions = {
    callbacks,
    customTokens: {},
    enabledTokenIds: opts.enabledTokenIds ?? [],
    log: opts.log ?? fakeLog,
    seenTxCheckpoint: '0',
    userSettings: {},
    walletLocalDisklet: fake.io.disklet,
    walletLocalEncryptedDisklet: fake.io.disklet,
    walletSettings: {}
  }
  const engine = new SuiEngine(
    env,
    new SuiTools(env),
    {
      id: 'wallet-1',
      type: 'wallet:sui',
      keys: { publicKey: FAKE_PUBLIC_KEY }
    },
    engineOptions
  )
  await engine.loadEngine()
  return engine
}
