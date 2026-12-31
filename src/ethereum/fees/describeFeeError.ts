import { EthereumInitOptions } from '../ethereumTypes'

const MAX_ERROR_LENGTH = 500

/** Replaces every API key in `initOptions` with `<key>`. */
export function replaceApiKeys(
  text: string,
  initOptions: EthereumInitOptions
): string {
  const values: unknown[] = Object.values(initOptions).flat()
  const keys = values
    .filter((key): key is string => typeof key === 'string' && key !== '')
    .flatMap(key => [key, encodeURIComponent(key)])
    // Longest first, so a key that contains another is replaced whole:
    .sort((a, b) => b.length - a.length)

  let out = text
  for (const key of keys) out = out.split(key).join('<key>')
  return out
}

/**
 * Makes text from a server safe to log: without API keys,
 * and with long text, such as an error page, cut short.
 */
export function cleanServerText(
  text: string,
  initOptions: EthereumInitOptions
): string {
  // Cut last, so no part of a key survives at the end:
  const out = replaceApiKeys(text, initOptions)
  return out.length > MAX_ERROR_LENGTH
    ? `${out.slice(0, MAX_ERROR_LENGTH)}…`
    : out
}

/** An error's name and message for the log, without API keys. */
export function describeFeeError(
  error: unknown,
  initOptions: EthereumInitOptions
): string {
  return cleanServerText(String(error), initOptions)
}
