import { EdgeLog } from 'edge-core-js/types'

export const fakeLog: EdgeLog = Object.assign(() => undefined, {
  warn() {},
  error() {},
  crash() {},
  breadcrumb() {}
})

/** Joins what someone logged into one line, with the stack of any error. */
export const joinWithStacks = (args: unknown[]): string =>
  args
    .map(arg => (arg instanceof Error ? arg.stack ?? String(arg) : String(arg)))
    .join(' ')

/**
 * An EdgeLog that keeps every warning and error, so tests can assert the
 * exact lines an engine writes for support logs. `lines` has everything
 * the engine logs at any level, in order, with the stacks of its errors.
 */
export function makeRecordingLog(): {
  log: EdgeLog
  lines: string[]
  warnings: string[]
  errors: string[]
} {
  const lines: string[] = []
  const warnings: string[] = []
  const errors: string[] = []
  const join = (args: unknown[]): string =>
    args.map(arg => String(arg)).join(' ')
  const record = (...args: unknown[]): void => {
    lines.push(joinWithStacks(args))
  }
  const log: EdgeLog = Object.assign((...args: unknown[]) => record(...args), {
    warn(...args: unknown[]) {
      record(...args)
      warnings.push(join(args))
    },
    error(...args: unknown[]) {
      record(...args)
      errors.push(join(args))
    },
    crash: record,
    breadcrumb: record
  })
  return { log, lines, warnings, errors }
}
