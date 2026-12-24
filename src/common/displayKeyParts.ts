import { EdgeDisplayKeyPart } from 'edge-core-js/types'

export interface KeyPartInput {
  name: string
  value?: string | number
  secret: boolean
}

/**
 * Builds the list a tools class returns from its display key parts methods.
 * Pass the parts in display order. A part with no value, or an empty one,
 * is left out, so optional keys can go straight into the list.
 */
export function makeKeyParts(parts: KeyPartInput[]): EdgeDisplayKeyPart[] {
  const out: EdgeDisplayKeyPart[] = []
  for (const { name, value, secret } of parts) {
    if (value == null || value === '') continue
    out.push({ name, value: String(value), secret })
  }
  return out
}
