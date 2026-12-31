import { afterEach, beforeEach } from 'mocha'

/**
 * Drops what the code under test prints with `console.error`, such as the
 * stack traces of expected failures, in each test of one `describe` block.
 */
export function hideConsoleErrors(): void {
  const { error } = console
  beforeEach(function () {
    console.error = () => {}
  })
  afterEach(function () {
    console.error = error
  })
}
