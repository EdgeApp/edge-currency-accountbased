import { PluginEnvironment } from '../../src/common/innerPlugin'
import { solana } from '../../src/solana/solanaInfo'
import { SolanaNetworkInfo } from '../../src/solana/solanaTypes'
import { fakePluginOptions } from './fakePluginOptions'

export const fakeSolanaNetworkInfo: SolanaNetworkInfo = {
  rpcNodes: ['https://built-in.test'],
  rpcNodesArchival: ['https://built-in.test'],
  stakedConnectionRpcNodes: [],
  basePriorityFee: 50000,
  commitment: 'finalized',
  txQueryLimit: 1000,
  derivationPath: "m/44'/501'/0'/0'",
  memoPublicKey: 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr',
  tokenPublicKey: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  token2022PublicKey: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
  associatedTokenPublicKey: 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
}

/** Settings for a wallet whose only node needs an API key */
export const FAKE_SOLANA_KEY = 'SECRET-KEY-VALUE'
export const keyedSolanaEnv: Partial<PluginEnvironment<SolanaNetworkInfo>> = {
  initOptions: { heliusApiKey: FAKE_SOLANA_KEY },
  networkInfo: {
    ...fakeSolanaNetworkInfo,
    rpcNodes: ['https://helius.test?api-key={{heliusApiKey}}'],
    rpcNodesArchival: ['https://helius.test?api-key={{heliusApiKey}}']
  }
}

/** The environment the Solana plugin builds its tools and engines from */
export const makeFakeSolanaEnv = (
  overrides: Partial<PluginEnvironment<SolanaNetworkInfo>> = {}
): PluginEnvironment<SolanaNetworkInfo> => ({
  ...fakePluginOptions,
  builtinTokens: {},
  currencyInfo: solana(fakePluginOptions).currencyInfo,
  networkInfo: fakeSolanaNetworkInfo,
  ...overrides
})
