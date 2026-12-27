import { add, mul } from 'biggystring'
import { Buffer } from 'buffer'
import {
  asArray,
  asEither,
  asNull,
  asObject,
  asOptional,
  asString
} from 'cleaners'
import {
  EdgeCurrencyInfo,
  EdgeDenomination,
  EdgeFetchFunction,
  EdgeFetchOptions,
  EdgeIo,
  EdgeMetaToken,
  EdgeTokenMap,
  EdgeTransaction,
  JsonObject
} from 'edge-core-js/types'
import { ethers } from 'ethers'
import { base16 } from 'rfc4648'
import parse from 'url-parse'

import { asyncWaterfall } from './promiseUtils'

export function normalizeAddress(address: string): string {
  return address.toLowerCase().replace('0x', '')
}

export function shuffleArray<T>(array: T[]): T[] {
  let currentIndex = array.length
  let temporaryValue, randomIndex

  // While there remain elements to shuffle...
  while (currentIndex !== 0) {
    // Pick a remaining element...
    randomIndex = Math.floor(Math.random() * currentIndex)
    currentIndex -= 1

    // And swap it with the current element.
    temporaryValue = array[currentIndex]
    array[currentIndex] = array[randomIndex]
    array[randomIndex] = temporaryValue
  }

  return array
}

export function isEmpty(map: Object): boolean {
  return Object.keys(map).length !== 0
}

export function isHex(h: string): boolean {
  const out = /^[0-9A-F]+$/i.test(removeHexPrefix(h))
  return out
}

export function toHex(num: string): `0x${string}` {
  return add(num, '0', 16) as `0x${string}`
}

export function hexToBuf(hex: string): Buffer {
  const noHexPrefix = hex.replace('0x', '')
  const buf = Buffer.from(noHexPrefix, 'hex')
  return buf
}

export function padHex(hex: string, bytes: number): string {
  if (2 * bytes - hex.length > 0) {
    return hex.padStart(2 * bytes, '0')
  }
  return hex
}

export function removeHexPrefix(value: string): string {
  if (value.indexOf('0x') === 0) {
    return value.substring(2)
  } else {
    return value
  }
}

export function hexToDecimal(num: string): string {
  const safeNum = num.toLowerCase()
  const hexNum = safeNum.startsWith('0x') ? safeNum : `0x${safeNum}`
  return add(hexNum, '0', 10)
}

export function decimalToHex(num: string): `0x${string}` {
  return add(num, '0', 16) as `0x${string}`
}

export function uint8ArrayToHex(bytes: Uint8Array): string {
  return '0x' + base16.stringify(bytes).toLowerCase()
}

export function bufToHex(buf: Buffer): string {
  const signedTxBuf = Buffer.from(buf)
  const hex = '0x' + signedTxBuf.toString('hex')
  return hex
}

export function getLegacyDenomination(
  name: string,
  currencyInfo: EdgeCurrencyInfo,
  legacyTokens: EdgeMetaToken[],
  builtinTokens: EdgeTokenMap
): EdgeDenomination | undefined {
  // Look in the primary currency info:
  if (currencyInfo.currencyCode === name) {
    return currencyInfo.denominations[0]
  }

  // Look in the custom tokens:
  for (const metaToken of legacyTokens) {
    if (metaToken.currencyCode === name) return metaToken.denominations[0]
  }

  // Look in the builtin tokens:
  for (const token of Object.values(builtinTokens)) {
    if (token.currencyCode === name) return token.denominations[0]
  }
}

export const snoozeReject: Function = async (ms: number) =>
  await new Promise((resolve: Function, reject: Function) =>
    setTimeout(reject, ms)
  )
export const snooze: Function = async (ms: number): Promise<void> =>
  await new Promise((resolve: Function) => setTimeout(resolve, ms))

export function pickRandom<T>(list: T[], count: number): T[] {
  if (list.length <= count) return list

  // Algorithm from https://stackoverflow.com/a/48089/1836596
  const out = []
  for (let i = 0; i < list.length && out.length < count; ++i) {
    const probability = (count - out.length) / (list.length - i)
    if (Math.random() <= probability) out.push(list[i])
  }
  return out
}

export function pickRandomOne<T>(list: T[]): T {
  return list[Math.floor(Math.random() * list.length)]
}

/**
 * Safely read `otherParams` from a transaction, throwing if it's missing.
 */
export function getOtherParams<T extends JsonObject>(tx: EdgeTransaction): T {
  const otherParams: any = tx.otherParams
  if (otherParams == null) {
    throw new TypeError('Transaction is missing otherParams')
  }
  return otherParams
}

export type Mutex = <T>(callback: () => Promise<T>) => Promise<T>
/**
 * Constructs a mutex.
 *
 * The mutex is a function that accepts & runs a callback,
 * ensuring that only one callback runs at a time. Use it like:
 *
 * const result = await mutex(() => {
 *   // Critical code that must not run more than one copy.
 *   return result
 * })
 */
export function makeMutex(): Mutex {
  let busy = false
  const queue: Array<() => void> = []
  return async function lock<T>(callback: () => T | Promise<T>): Promise<T> {
    if (busy) await new Promise(resolve => queue.push(() => resolve(undefined)))
    try {
      busy = true
      return await callback()
    } finally {
      busy = false
      const resolve = queue.shift()
      if (resolve != null) resolve()
    }
  }
}

const asCleanTxLogs = asObject({
  txid: asString,
  spendTargets: asOptional(
    asArray(
      asObject({
        currencyCode: asString,
        nativeAmount: asString,
        publicAddress: asString,
        uniqueIdentifier: asOptional(asString)
      })
    )
  ),
  tokenId: asEither(asNull, asString),
  signedTx: asString,
  otherParams: asOptional(
    asObject({
      gas: asOptional(asString),
      gasPrice: asOptional(asString),
      nonceUsed: asOptional(asString)
    })
  )
})

export function cleanTxLogs(tx: EdgeTransaction): string {
  return JSON.stringify(asCleanTxLogs(tx), null, 2)
}

/**
 * Reduces a server URL to its origin so it can be logged. Users can type any
 * URL into currency settings, including one carrying credentials in the
 * userinfo or a token in the query string, and plugin logs end up attached to
 * support requests. An unparsable value is reported as such rather than passed
 * through, since nothing about it can be assumed safe.
 */
export function cleanServerUrl(url: string): string {
  try {
    const { protocol, host } = new URL(url)
    return `${protocol}//${host}`
  } catch (error: unknown) {
    return '<invalid url>'
  }
}

// Convert number strings in scientific notation to decimal notation using biggystring
export function biggyScience(num: string): string {
  const [factor, exponent] = num.split('e')

  // exit early if the number is not in scientific notation
  if (exponent == null) return num

  return mul(factor, '1' + '0'.repeat(parseInt(exponent))).toString()
}

/**
 * Emulates the browser Fetch API more accurately than fetch JSON.
 * Optionally accepts a function that returns additional init options
 * to merge into fetch requests dynamically, and the `corsBypass` mode for
 * servers that need another one than 'auto'.
 */
export function makeEngineFetch(
  io: EdgeIo,
  getInitOverload: () => EdgeFetchOptions = () => ({}),
  corsBypass: EdgeFetchOptions['corsBypass'] = 'auto'
): EdgeFetchFunction {
  return async (input, init) => {
    const initOverload = getInitOverload()
    try {
      return await io.fetch(input, {
        ...initOverload,
        ...init,
        corsBypass
      })
    } catch (error: unknown) {
      // Platform fetch errors quote the URL, which can carry an API key:
      throw typeof input === 'string' ? redactUrls(error, [input]) : error
    }
  }
}

// Every provider's keys are longer, and path words such as `v2` are shorter
const MIN_API_KEY_LENGTH = 16

/**
 * Names each of `urls` by its hostname in an error's message and stack, so
 * a URL carrying an API key never reaches a log or a thrown error.
 * Returns a new Error with only the original `name`, the clean message and
 * the clean original stack when the message or stack quoted a URL, since
 * libraries such as ethers also copy the URL onto other properties.
 * Otherwise returns `error` as is.
 */
export function redactUrls(error: unknown, urls: string[]): unknown {
  if (!(error instanceof Error)) return error
  const { stack } = error
  const message = redactText(error.message, urls)
  const cleanStack = stack == null ? undefined : redactText(stack, urls)
  if (message === error.message && cleanStack === stack) return error

  const out = new Error(message)
  out.name = error.name
  // Keep the caller's frames rather than this function's:
  if (cleanStack != null) out.stack = cleanStack
  return out
}

/**
 * Names each of `urls` by its hostname in a text, and hides any part of their
 * paths and queries that is long enough to be an API key, since a server can
 * quote just the path or the key.
 */
export function redactText(text: string, urls: string[]): string {
  // Longest first, so a URL that extends another is replaced whole:
  const spellings = urls
    .flatMap(getUrlSpellings)
    .filter(url => url !== '')
    .sort((a, b) => b.length - a.length)
  const keys = urls.flatMap(getUrlKeys).sort((a, b) => b.length - a.length)

  let out = text
  for (const url of spellings) out = out.split(url).join(parse(url).hostname)
  for (const key of keys) out = out.split(key).join('***')
  return out
}

/** The parts of a URL's path and query that could be an API key */
function getUrlKeys(url: string): string[] {
  try {
    const { pathname, search } = new URL(url)
    return `${pathname}${search}`
      .split(/[/?&=]/)
      .filter(part => part.length >= MIN_API_KEY_LENGTH)
  } catch (error: unknown) {
    // Not a valid URL, so no request went to it:
    return []
  }
}

/**
 * A URL as given, plus the normalized form that platform fetches quote when
 * it differs, such as `https://host/?key=1` for `https://host?key=1`.
 */
function getUrlSpellings(url: string): string[] {
  try {
    const { href } = new URL(url)
    // The given form already matches inside a longer one:
    return href.startsWith(url) ? [url] : [url, href]
  } catch (error: unknown) {
    // Not a valid URL, so it has no other form:
    return [url]
  }
}

export function safeErrorMessage(e?: Error): string {
  let sāfError = ''
  if (e != null) {
    if (e.name != null) sāfError += `${e.name} `
    if (e.message != null) sāfError += e.message
  }
  return sāfError
}

/**
 * Cuts the middle out of a long text, so an error that quotes a whole request
 * or reply still logs its reason, which can sit at either end.
 */
export function shortenText(text: string, limit: number = 400): string {
  if (text.length <= limit) return text
  const half = Math.floor(limit / 2)
  return `${text.slice(0, half)} ... ${text.slice(-half)}`
}

/**
 * Merges several JSON objects deeply,
 * preferring the items from later objects.
 */
export function mergeDeeply(...objects: any[]): any {
  const out: any = {}

  for (const o of objects) {
    if (o == null) continue

    for (const key of Object.keys(o)) {
      if (o[key] === undefined) continue

      const isObject =
        out[key] != null && typeof o[key] === 'object' && !Array.isArray(o[key])
      out[key] = isObject ? mergeDeeply(out[key], o[key]) : o[key]
    }
  }

  return out
}

export function biggyRoundToNearestInt(float: string): string {
  const [int, dec] = float.split('.')
  if (dec == null) return int
  if (parseInt(dec[0]) >= 5) return add(int, '1')
  return int
}

export const prettyPrintObject = (obj: any): void =>
  console.log(JSON.stringify(obj, null, 2))

/**
 * Compares two JSON-like objects, returning false if they differ.
 */
export function matchJson(a: any, b: any): boolean {
  // Use simple equality, unless a and b are proper objects:
  if (
    typeof a !== 'object' ||
    typeof b !== 'object' ||
    a == null ||
    b == null
  ) {
    return a === b
  }

  // These must either be both arrays or both objects:
  const aIsArray = Array.isArray(a)
  const bIsArray = Array.isArray(b)
  if (aIsArray !== bIsArray) return false

  // Compare arrays in order:
  if (aIsArray) {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; ++i) {
      if (!matchJson(a[i], b[i])) return false
    }
    return true
  }

  // These are both regular objects, so grab the keys,
  // ignoring entries where the value is `undefined`:
  const aKeys = Object.getOwnPropertyNames(a).filter(
    key => a[key] !== undefined
  )
  const bKeys = Object.getOwnPropertyNames(b).filter(
    key => b[key] !== undefined
  )
  if (aKeys.length !== bKeys.length) return false

  // We know that both objects have the same number of properties,
  // so if every property in `a` has a matching property in `b`,
  // the objects must be identical, regardless of key order.
  for (const key of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false
    if (!matchJson(a[key], b[key])) return false
  }
  return true
}

// Checks that all keys in obj1 exist in obj2 and have the same values
export const objectCheckOneWay = (obj1: any, obj2: any): boolean => {
  for (const key of Object.keys(obj1)) {
    if (typeof obj1[key] === 'object') {
      if (typeof obj2[key] !== 'object') {
        return false
      }
      const result = objectCheckOneWay(obj1[key], obj2[key])
      if (!result) {
        return false
      }
      continue
    }
    if (obj1[key] !== obj2[key]) {
      return false
    }
  }
  return true
}

/**
 * Calls `func` on ethers JsonRpcProviders initialized with configured
 * RPC servers. Randomizes order priority to distribute load.
 */
export const multicastEthProviders = async <
  R,
  P extends ethers.providers.Provider
>(props: {
  func: (ethProvider: P) => Promise<R>
  providers: P[]
}): Promise<R> => {
  const { func, providers } = props
  const funcs: Array<() => Promise<any>> = providers.map(
    provider => async () => {
      return await func(provider)
    }
  )
  return await asyncWaterfall(shuffleArray(funcs))
}

/**
 * Cache expensive function results
 */
export function cache<T>(
  func: () => Promise<T>,
  validMs: number
): () => Promise<T> {
  let dateUpdated: number | undefined
  let cachedValue: T

  return async () => {
    if (dateUpdated == null || Date.now() - dateUpdated > validMs) {
      cachedValue = await func()
      dateUpdated = Date.now()
    }
    return cachedValue
  }
}

/**
 * Retries the provided async function with exponential backoff on failure.
 * @param fn The async function to execute.
 * @param maxRetries Maximum number of retries (default: 5). If undefined, retries forever.
 * @param baseDelay Initial delay in ms (default: 1000)
 * @param factor Exponential factor (default: 2)
 * @returns The result of the function if successful, otherwise throws the last error (if maxRetries is reached).
 */
export async function exponentialBackoff<T>(
  fn: () => Promise<T>,
  baseDelay = 1000,
  factor = 2,
  maxRetries: number = Infinity
): Promise<T> {
  let attempt = 0
  let delay = baseDelay
  while (true) {
    try {
      return await fn()
    } catch (error) {
      if (attempt++ >= maxRetries) throw error
      await snooze(delay)
      delay *= factor
    }
  }
}

export const safeParseInt = (value: string): number => {
  const num = Number(value)
  if (!Number.isSafeInteger(num)) {
    throw new Error(`Amount exceeds safe integer precision: ${value}`)
  }
  return num
}
