import { EdgeLog } from 'edge-core-js/types'

export const fakeLog: EdgeLog = Object.assign(() => undefined, {
  warn() {},
  error() {},
  crash() {},
  breadcrumb() {}
})

/**
 * An EdgeLog that keeps every line, so tests can assert the
 * exact lines an engine writes for support logs.
 */
export function makeRecordingLog(): {
  log: EdgeLog
  infos: string[]
  warnings: string[]
  errors: string[]
} {
  const infos: string[] = []
  const warnings: string[] = []
  const errors: string[] = []
  const join = (args: unknown[]): string =>
    args.map(arg => String(arg)).join(' ')
  const info = (...args: unknown[]): void => {
    infos.push(join(args))
  }
  const log: EdgeLog = Object.assign(info, {
    warn(...args: unknown[]) {
      warnings.push(join(args))
    },
    error(...args: unknown[]) {
      errors.push(join(args))
    },
    crash() {},
    breadcrumb() {}
  })
  return { log, infos, warnings, errors }
}
