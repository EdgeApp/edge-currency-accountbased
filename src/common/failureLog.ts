import { EdgeLog } from 'edge-core-js/types'

/**
 * Logs problems that come back every few seconds. Each one logs when it
 * starts, when its cause changes, and when it clears.
 */
export interface FailureLog {
  report: (name: string, error: unknown) => void

  /** Call this whenever the thing works. It logs only after a failure. */
  clear: (name: string) => void
}

export function makeFailureLog(log: EdgeLog): FailureLog {
  const failures = new Map<string, { cause: string; count: number }>()

  return {
    report(name, error) {
      const last = failures.get(name)
      // Some servers put the time in their replies, which is not a new cause:
      const cause = String(error).replace(/\d{6,}/g, '')
      failures.set(name, { cause, count: (last?.count ?? 0) + 1 })
      if (cause !== last?.cause) log.warn(`${name} failed: ${String(error)}`)
    },

    clear(name) {
      const last = failures.get(name)
      if (last == null) return
      failures.delete(name)
      log(`${name} works again after ${last.count} failures`)
    }
  }
}
