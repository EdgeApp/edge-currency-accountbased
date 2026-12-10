import { EdgeCurrencyEngineCallbacks } from 'edge-core-js/types'

/**
 * Engine callbacks that ignore everything. Tests spread this and override
 * the callbacks they observe, so a change to `EdgeCurrencyEngineCallbacks`
 * breaks this one file.
 */
export const fakeEngineCallbacks: EdgeCurrencyEngineCallbacks = {
  onAddressChanged() {},
  onAddressesChecked() {},
  onBalanceChanged() {},
  onBlockHeightChanged() {},
  onNewTokens() {},
  onSeenTxCheckpoint() {},
  onStakingStatusChanged() {},
  onSubscribeAddresses() {},
  onSyncStatusChanged() {},
  onTokenBalanceChanged() {},
  onTransactions() {},
  onTransactionsChanged() {},
  onTxidsChanged() {},
  onUnactivatedTokenIdsChanged() {},
  onWcNewContractCall() {}
}
