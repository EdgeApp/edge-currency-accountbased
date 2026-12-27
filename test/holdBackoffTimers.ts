/** Checks between short timers, which `holdBackoffTimers` does not hold. */
export async function waitUntil(check: () => boolean): Promise<void> {
  const giveUpTime = Date.now() + 7500
  while (!check()) {
    if (Date.now() > giveUpTime) throw new Error('waitUntil timed out')
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}

export interface BackoffTimer {
  delays: number[]
  /**
   * Ends the backoff waits started so far, as their timers would. With a
   * delay, ends only the waits of exactly that many milliseconds.
   */
  fire: (delay?: number) => void
  restore: () => void
}

interface HeldTimer {
  callback: () => void
  delay: number
  handle: ReturnType<typeof setTimeout>
}

/**
 * Holds every setTimeout of a second or more (the backoff waits) until
 * `fire`, so a test ends a wait without waiting it out. Shorter timers,
 * such as waitUntil's, run as usual. A held timer that gets cleared never
 * fires.
 */
export function holdBackoffTimers(): BackoffTimer {
  const delays: number[] = []
  let held: HeldTimer[] = []
  const realSetTimeout = global.setTimeout
  const realClearTimeout = global.clearTimeout
  global.setTimeout = ((callback: () => void, delay: number = 0) => {
    if (delay < 1000) return realSetTimeout(callback, delay)
    delays.push(delay)
    const handle = realSetTimeout(() => {}, 0)
    held.push({ callback, delay, handle })
    return handle
  }) as typeof global.setTimeout
  global.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
    held = held.filter(timer => timer.handle !== handle)
    realClearTimeout(handle)
  }) as typeof global.clearTimeout
  return {
    delays,
    fire(delay) {
      const firing = held.filter(
        timer => delay == null || timer.delay === delay
      )
      held = held.filter(timer => !firing.includes(timer))
      for (const { callback } of firing) callback()
    },
    restore() {
      global.setTimeout = realSetTimeout
      global.clearTimeout = realClearTimeout
    }
  }
}
