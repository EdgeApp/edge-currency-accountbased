import { assert } from 'chai'
import { asMaybeInsufficientFundsError, EdgeTokenId } from 'edge-core-js/types'

/**
 * Verifies that a spend is refused because the wallet has too little of one
 * asset. Any other error is thrown as it is.
 */
export async function expectInsufficientFunds(
  spend: Promise<unknown>,
  tokenId: EdgeTokenId
): Promise<void> {
  const error: unknown = await spend.then(
    () => assert.fail('Expecting this spend to be refused'),
    error => error
  )
  const fundsError = asMaybeInsufficientFundsError(error)
  if (fundsError == null) throw error
  assert.strictEqual(fundsError.tokenId, tokenId)
}
