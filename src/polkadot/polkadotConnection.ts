import type { ApiPromise } from '@polkadot/api'
import { EdgeLog } from 'edge-core-js/types'

export interface PolkadotConnectionOptions {
  log: EdgeLog

  /**
   * How long a connected socket gets, counted from the API's creation, to
   * finish loading the API before it is replaced.
   */
  loadWaitMs: number

  /**
   * Builds an API whose provider starts connecting at once, and reports why
   * it could not load.
   */
  makeApi: (onLoadError: (error: unknown) => void) => ApiPromise

  /** Called each time `getApi` starts returning an API. */
  onUsable: () => void

  /** How long a closed socket gets to open before its API is replaced. */
  openWaitMs: number
}

interface CurrentApi {
  api: ApiPromise
  /** True if an error on the open socket made the API unusable. */
  isFailed: boolean
  isLoaded: boolean
}

export interface PolkadotConnection {
  /** Stops reconnecting and closes the socket. */
  close: () => Promise<void>

  /** The API, while it is loaded and its socket is up. */
  getApi: () => ApiPromise | undefined

  /**
   * Replaces the API after a call on it lost the node, and logs why. Does
   * nothing if the API is no longer in use, or if its closed socket is
   * already reopening.
   */
  reportLost: (api: ApiPromise, error: Error) => void
}

/**
 * Keeps a node API usable until `close`. The provider retries only when a
 * socket closes, and on iOS a socket to an unreachable node can hang or fail
 * without closing. It also loads the API only when a socket opens, so a load
 * that fails on a healthy socket is never retried. An API that stays unusable
 * for either reason is replaced by a new one. Closing a hung socket does fire
 * its close event in WebKit, which stops the old provider's timer.
 */
export function makePolkadotConnection(
  opts: PolkadotConnectionOptions
): PolkadotConnection {
  const { loadWaitMs, log, makeApi, onUsable, openWaitMs } = opts

  let current: CurrentApi | undefined
  /** What this outage already logged. Empty while the node is up. */
  const loggedReasons = new Set<string>()
  let timer: ReturnType<typeof setTimeout> | undefined

  const getApi = (): ApiPromise | undefined => {
    if (current == null || !current.isLoaded || current.isFailed) return
    return current.api.isConnected ? current.api : undefined
  }

  /** Logs each cause of an outage once, however many retries it lasts. */
  const reportDown = (reason: string): void => {
    if (loggedReasons.has(reason)) return
    loggedReasons.add(reason)
    log.warn(`Node connection is down: ${reason}`)
  }

  const clearTimer = (): void => {
    if (timer != null) clearTimeout(timer)
    timer = undefined
  }

  const closeApi = async (api: ApiPromise): Promise<void> => {
    try {
      await api.disconnect()
    } catch (error: unknown) {
      log.error('Closing a node connection failed:', error)
    }
  }

  /** Closes the current API and opens another. */
  const replace = (api: ApiPromise, reason: string): void => {
    clearTimer()
    reportDown(reason)
    // Forget the old API before closing it, so that its events are ignored:
    current = undefined
    // This logs its own failure, so it never rejects:
    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    closeApi(api)
    open()
  }

  const open = (): void => {
    const onError = (error: unknown): void => {
      if (current !== opening) return
      // The socket or the load failed, even if no close event follows:
      opening.isFailed = opening.api.isConnected
      reportDown(error instanceof Error ? error.message : 'socket error')
      update()
    }
    const api = makeApi(onError)
    const opening: CurrentApi = { api, isFailed: false, isLoaded: false }
    const openedAt = Date.now()
    current = opening

    const onTimeout = (): void => {
      timer = undefined
      const isLoading =
        api.isConnected &&
        !opening.isFailed &&
        Date.now() - openedAt < loadWaitMs
      if (isLoading) update()
      else replace(api, 'timed out')
    }

    const update = (): void => {
      // Another API replaced this one, or the connection closed:
      if (current !== opening) return

      if (getApi() == null) {
        timer ??= setTimeout(onTimeout, openWaitMs)
        return
      }
      clearTimer()
      if (loggedReasons.size > 0) log('Node connection is up')
      loggedReasons.clear()
      onUsable()
    }

    api.on('connected', () => {
      opening.isFailed = false
      update()
    })
    api.on('ready', () => {
      opening.isLoaded = true
      update()
    })
    api.on('disconnected', () => {
      if (current === opening) reportDown('disconnected')
      update()
    })
    api.on('error', onError)
    update()
  }

  open()

  return {
    async close() {
      const api = current?.api
      current = undefined
      clearTimer()
      if (api != null) await closeApi(api)
    },
    getApi,

    reportLost(api, error) {
      if (current?.api !== api) return
      // The error holds the close code, which the close event leaves out:
      if (api.isConnected) replace(api, error.message)
      else reportDown(error.message)
    }
  }
}
