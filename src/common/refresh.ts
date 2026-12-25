import { EdgeLog } from 'edge-core-js/types'

const REFRESH_DEADLINE_MS = 30000

/** The parts of an engine a refresh reads. */
interface RefreshableEngine {
  engineOn: boolean
  log: EdgeLog
}

/**
 * Builds an engine's `refresh` method around the task that rechecks its
 * balances. The method never rejects, and does nothing while the engine is
 * off. A call during a refresh joins that refresh.
 *
 * A refresh that misses its deadline resolves anyway, and the next call starts
 * a new one. The late task keeps running, so a task that makes requests in
 * sequence checks `stopped` before each one and returns once it is true.
 */
export function makeEngineRefresh(
  engine: RefreshableEngine,
  task: (stopped: () => boolean) => Promise<unknown>
): () => Promise<void> {
  let running: Promise<void> | undefined

  return async () => {
    if (!engine.engineOn) return
    running ??= runRefresh(engine, task).finally(() => {
      running = undefined
    })
    await running
  }
}

/**
 * Runs every check at once, logging each failure under the check's name so
 * that it does not stop the others.
 */
export async function runRefreshChecks(
  log: EdgeLog,
  checks: { [name: string]: () => Promise<unknown> }
): Promise<void> {
  await Promise.all(
    Object.entries(checks).map(async ([name, check]) => {
      try {
        await check()
      } catch (error: unknown) {
        log.warn(`refresh error in ${name}: ${String(error)}`)
      }
    })
  )
}

/** Resolves when the task settles or the deadline passes. Never rejects. */
async function runRefresh(
  engine: RefreshableEngine,
  task: (stopped: () => boolean) => Promise<unknown>
): Promise<void> {
  const startDate = Date.now()
  let expired = false

  await new Promise<void>(resolve => {
    const timer = setTimeout(() => {
      expired = true
      engine.log.warn(`refresh still running after ${REFRESH_DEADLINE_MS} ms`)
      resolve()
    }, REFRESH_DEADLINE_MS)

    const finish = (): void => {
      if (expired) return
      clearTimeout(timer)
      engine.log(`refresh finished in ${Date.now() - startDate} ms`)
      resolve()
    }

    // The wrapper turns a synchronous throw into a rejection:
    new Promise(resolve => resolve(task(() => expired || !engine.engineOn)))
      .catch((error: unknown) => {
        if (!expired) engine.log.warn(`refresh error: ${String(error)}`)
      })
      .then(finish, finish)
  })
}
