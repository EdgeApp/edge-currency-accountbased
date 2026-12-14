interface FakeTimer {
  at: number
  fire: () => void
}

/**
 * Replaces `setTimeout` with a clock the test moves by hand, so a case can
 * cover seconds of staggers and timeouts without waiting for them or
 * depending on how busy the machine is. Call `restore` when done.
 */
export function useFakeTimers(): {
  advance: (ms: number) => Promise<void>
  restore: () => void
} {
  const realSetTimeout = global.setTimeout
  const realClearTimeout = global.clearTimeout
  const timers = new Map<number, FakeTimer>()
  let now = 0
  let nextId = 1

  const fakeSetTimeout = (
    handler: (...args: unknown[]) => void,
    ms: number = 0,
    ...args: unknown[]
  ): number => {
    const id = nextId++
    timers.set(id, { at: now + ms, fire: () => handler(...args) })
    return id
  }
  const fakeClearTimeout = (id: unknown): void => {
    if (typeof id === 'number') timers.delete(id)
  }
  global.setTimeout = fakeSetTimeout as unknown as typeof setTimeout
  global.clearTimeout = fakeClearTimeout as unknown as typeof clearTimeout

  function fireDue(): void {
    while (true) {
      let dueId: number | undefined
      let dueAt = Infinity
      for (const [id, timer] of timers) {
        if (timer.at <= now && timer.at < dueAt) {
          dueId = id
          dueAt = timer.at
        }
      }
      if (dueId == null) return
      const timer = timers.get(dueId)
      timers.delete(dueId)
      timer?.fire()
    }
  }

  return {
    // Small steps with a drain between them, so a timer that a promise
    // callback schedules mid-advance still fires at its own time:
    async advance(ms: number): Promise<void> {
      for (let elapsed = 0; elapsed < ms; elapsed += 10) {
        now += Math.min(10, ms - elapsed)
        fireDue()
        await new Promise(resolve => setImmediate(resolve))
      }
    },
    restore() {
      global.setTimeout = realSetTimeout
      global.clearTimeout = realClearTimeout
    }
  }
}
