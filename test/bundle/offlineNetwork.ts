import { EdgeFetchFunction, EdgeFetchResponse } from 'edge-core-js/types'

import { snooze } from '../../src/common/utils'

/**
 * How long a request takes to fail. It must not fail at once: some engines
 * repeat a failed request with no pause, which would then hang the test:
 * https://github.com/EdgeApp/edge-currency-accountbased/issues/1187
 */
export const FAILURE_MS = 20

/**
 * Every request fails after a moment, as on a phone with no network. The one
 * exception is Monero's block count, which it needs to make a key.
 */
export const offlineFetch: EdgeFetchFunction = async (uri, opts) => {
  await snooze(FAILURE_MS)
  if (String(opts?.body).includes('get_block_count')) {
    const out: Partial<EdgeFetchResponse> = {
      ok: true,
      json: async () => ({ result: { count: 3000000, status: 'OK' } })
    }
    return out as EdgeFetchResponse
  }
  throw new Error('Network request failed')
}

/** A web socket that never connects. `opened` holds every address tried. */
export class OfflineWebSocket {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSING = 2
  static readonly CLOSED = 3
  static readonly opened = new Set<string>()

  readyState = OfflineWebSocket.CONNECTING
  onclose?: (event: object) => void
  onerror?: (event: object) => void

  constructor(url: string) {
    OfflineWebSocket.opened.add(url)
    setTimeout(() => {
      if (this.readyState === OfflineWebSocket.CLOSED) return
      this.onerror?.(new Error('Network request failed'))
      this.close()
    }, FAILURE_MS)
  }

  addEventListener(): void {}
  removeEventListener(): void {}
  send(): void {}

  close(): void {
    if (this.readyState === OfflineWebSocket.CLOSED) return
    this.readyState = OfflineWebSocket.CLOSED
    this.onclose?.({ code: 1006, reason: '' })
  }
}
