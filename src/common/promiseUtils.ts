import AggregateError from 'es-aggregate-error'

type AsyncFunction = () => Promise<any>

/**
 * Runs `asyncFuncs` one after another, starting the next one when the
 * current one rejects or has run for `timeoutMs`, and resolves with the
 * first success. A rejection only takes its own function out of the race;
 * the others still running keep their chance to answer.
 *
 * The call rejects with the last error once every function has started and
 * every one of them has rejected. The last function to start is awaited
 * until it settles, the same as a list of one, whatever the earlier ones do.
 * Once it has rejected, the earlier functions still running get one more
 * `timeoutMs` to answer before the call rejects, so a hung earlier function
 * cannot hold the call open after the last one has failed.
 */
export async function asyncWaterfall(
  asyncFuncs: AsyncFunction[],
  timeoutMs: number = 5000
): Promise<any> {
  if (asyncFuncs.length === 0) return

  return await new Promise((resolve, reject) => {
    let nextIndex = 0
    let running = 0
    let settled = false
    let lastError: unknown
    let lastFuncFailed = false
    let staggerTimer: ReturnType<typeof setTimeout> | undefined
    let graceTimer: ReturnType<typeof setTimeout> | undefined

    function settle(): void {
      settled = true
      clearTimeout(staggerTimer)
      clearTimeout(graceTimer)
    }

    function onError(error: unknown, isLastFunc: boolean): void {
      if (settled) return
      --running
      lastError = error
      if (isLastFunc) lastFuncFailed = true
      if (nextIndex < asyncFuncs.length) {
        startNext()
      } else if (running === 0) {
        settle()
        reject(lastError)
      } else if (lastFuncFailed && graceTimer == null) {
        graceTimer = setTimeout(() => {
          settle()
          reject(lastError)
        }, timeoutMs)
      }
    }

    function startNext(): void {
      clearTimeout(staggerTimer)
      staggerTimer = undefined
      const func = asyncFuncs[nextIndex++]
      const isLastFunc = nextIndex === asyncFuncs.length
      ++running
      if (!isLastFunc) {
        staggerTimer = setTimeout(startNext, timeoutMs)
      }
      // Calling through `then` turns a synchronous throw into a rejection:
      Promise.resolve()
        .then(func)
        .then(
          result => {
            if (settled) return
            settle()
            resolve(result)
          },
          error => onError(error, isLastFunc)
        )
    }

    startNext()
  })
}

/**
 * A ponyfill for `Promise.any`.
 * Once we upgrade our browser environment,
 * we can just use the built-in one instead.
 */
export async function promiseAny<T>(promises: Array<Promise<T>>): Promise<T> {
  const errors: unknown[] = []

  return await new Promise((resolve: Function, reject: Function) => {
    let pending = promises.length
    for (const promise of promises) {
      promise.then(
        value => {
          resolve(value)
        },
        error => {
          errors.push(error)
          if (--pending === 0) {
            // Match what the Node.js Promise.any does:
            reject(new AggregateError(errors, 'All promises were rejected'))
          }
        }
      )
    }
  })
}

/**
 * Waits for the promises to resolve and uses a provided checkResult function
 * to return a key to identify the result. The returned promise resolves when
 * n number of promises resolve to identical keys.
 */
export async function promisesAgree<T>(
  promises: Array<Promise<T>>,
  checkResult: (arg: T) => string | undefined,
  n: number = promises.length
): Promise<T> {
  const map: { [key: string]: number } = {}
  return await new Promise((resolve, reject) => {
    let resolved = 0
    let failed = 0
    let done = false
    for (const promise of promises) {
      promise.then(
        result => {
          const key = checkResult(result)
          if (key !== undefined) {
            resolved++
            if (map[key] !== undefined) {
              map[key]++
            } else {
              map[key] = 1
            }
            if (!done && map[key] >= n) {
              done = true
              resolve(result)
            }
          } else if (++failed + resolved === promises.length) {
            reject(Error(`Could not resolve ${n} promises`))
          }
        },
        error => {
          if (++failed + resolved === promises.length) {
            reject(error)
          }
        }
      )
    }
  })
}

/**
 * If the promise doesn't resolve in the given time,
 * reject it with the provided error, or a generic error if none is provided.
 */
export async function timeout<T>(
  promise: Promise<T>,
  ms: number,
  error: Error = new Error(`Timeout of ${ms}ms exceeded`)
): Promise<T> {
  return await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(error), ms)
    promise.then(
      ok => {
        resolve(ok)
        clearTimeout(timer)
      },
      error => {
        reject(error)
        clearTimeout(timer)
      }
    )
  })
}

/**
 * Catch AggregateError objects, and format them more nicely.
 * Instead of the built-in `Promise.any` error message, we can have:
 *
 * ```
 * Could not broadcast:
 * • Error: Request timed out
 * • TypeError: Expected a string at .txid
 * ```
 */
export async function formatAggregateError<T>(
  promise: Promise<T>,
  title?: string
): Promise<T> {
  return await promise.catch(error => {
    // Skip things that don't duck-type as `AggregateError`:
    const errors = error?.errors
    if (!(error instanceof Error)) throw error
    if (!Array.isArray(errors)) throw error

    // eslint-disable-next-line @typescript-eslint/require-array-sort-compare
    const messages = errors.map(error => String(error)).sort()

    // Filter duplicate messages:
    let lastMessage = ''
    const uniqueMessages: string[] = [title ?? error.message]
    for (const message of messages) {
      if (message === lastMessage) continue
      uniqueMessages.push(message)
      lastMessage = message
    }

    const message = uniqueMessages.join('\n• ')
    throw new AggregateError(errors, message)
  })
}

/**
 * This fires off async functions sequentially at intervalMs. It allows any
 * invoked function to resolve the entire promise. Errors thrown by the most
 * recently run task will reschedule the remaining pending tasks to avoid
 * waiting unnecessarily
 */
export async function asyncStaggeredRace(
  asyncFuncs: AsyncFunction[],
  intervalMs: number = 2000
): Promise<any> {
  if (asyncFuncs.length === 0) {
    throw new Error('No functions to run')
  }
  return await new Promise((resolve, reject) => {
    let timers: Array<ReturnType<typeof setTimeout>> = []
    const invoked: boolean[] = new Array(asyncFuncs.length).fill(false)
    const failed: boolean[] = new Array(asyncFuncs.length).fill(false)

    const setTimers = (): void => {
      let queuedCount = 0
      for (let i = 0; i < asyncFuncs.length; i++) {
        if (invoked[i] || failed[i]) continue

        const delay = queuedCount * intervalMs
        queuedCount++

        const timerId = setTimeout(() => {
          runTask(i).catch(() => {})
        }, delay)

        timers.push(timerId)
      }
    }

    const clearTimers = (): void => {
      for (const timer of timers.values()) {
        clearTimeout(timer)
      }
      timers = []
    }

    let lastError: Error | undefined
    let isRescheduling = false
    let mostRecentTaskIndex: number | null = null
    const runTask = async (i: number): Promise<void> => {
      try {
        invoked[i] = true
        mostRecentTaskIndex = i
        const result = await asyncFuncs[i]()
        clearTimers()
        resolve(result)
      } catch (error: unknown) {
        if (error instanceof Error) {
          lastError = error
        }
        failed[i] = true

        if (failed.every(Boolean)) {
          reject(lastError ?? new Error('Unknown error'))
          return
        }
        if (!isRescheduling && mostRecentTaskIndex === i) {
          isRescheduling = true
          clearTimers()
          setTimers()
          isRescheduling = false
        }
      }
    }

    setTimers()
  })
}

/**
 * Returns a runner that starts each task only once every task queued before
 * it has settled, so tasks never interleave. A task's rejection reaches only
 * its own caller: the tasks queued behind it still run.
 */
export function makeSerialQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve()
  return async <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task)
    tail = run.then(
      () => undefined,
      () => undefined
    )
    return await run
  }
}
