import type { RpcAdapterConfig } from './RpcAdapter'

/**
 * True when an RPC adapter can ask one contract for every token balance.
 * Lives apart from `RpcAdapter` so the info files can use it without loading
 * the adapter's libraries.
 */
export const hasBalanceChecker = (
  config: Pick<RpcAdapterConfig, 'ethBalCheckerContract'>
): boolean => config.ethBalCheckerContract != null
