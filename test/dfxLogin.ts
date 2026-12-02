/**
 * DFX's login message for an address, as its API's
 * `/v1/auth/signMessage?address=` returns it.
 */
export function makeDfxLoginMessage(address: string): string {
  return (
    'By_signing_this_message,_you_confirm_that_you_are_the_sole_owner_of_the_provided_Blockchain_address._Your_ID:_' +
    address
  )
}
