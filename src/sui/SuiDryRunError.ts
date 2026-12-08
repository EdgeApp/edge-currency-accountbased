/**
 * A simulation that ran and aborted. It carries the fee the simulation
 * charged, so a spend can still tell an over-balance send (which aborts the
 * same way) apart from a transaction that is broken for another reason.
 */
export class SuiDryRunError extends Error {
  readonly networkFee: string

  constructor(message: string, networkFee: string) {
    super(`Sui dry run failed: ${message}`)
    this.name = 'SuiDryRunError'
    this.networkFee = networkFee
  }
}
