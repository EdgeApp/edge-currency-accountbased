import edgeCorePlugins from '../../src/index'

// The Cosmos chains of the engine tests, with what each send expects.

export interface SendFixture {
  caseId: string
  /** What the transaction declares, in the chain's coin. */
  gasFee: string
  gasLimit: string
  /** The amount and the fee together, for the chain's coin. */
  nativeAmount: string
  /** The fee that the app shows. A token send has it as its parent fee. */
  networkFee: string
}

/** The wallet's one send of 10000000000, and what it leaves of 30000000000. */
export interface OutgoingFixture {
  balance: string
  balanceAfterGain: string
  nativeAmount: string
  networkFee: string
}

export interface CosmosFixture {
  addressPrefix: string
  chainId: string
  /** Midgard's name for the coin, on a chain with a Midgard server. */
  midgardAsset?: string
  nativeDenom: string
  /** `FREE_OUTGOING` if missing. */
  outgoing?: OutgoingFixture
  pluginId: keyof typeof edgeCorePlugins
  /** Its receive and send are part of the chain's own cases. */
  token?: { denom: string; tokenId: string }

  // TestRail case ids:
  history: string
  receive?: string
  resync: string
  send?: SendFixture
}

/**
 * A send whose sender paid no fee. The Cosmos SDK chains use it because the
 * engine counts a fee twice there. `cosmosCases.test.ts` has a skipped test.
 */
export const FREE_OUTGOING: OutgoingFixture = {
  balance: '20000000000',
  balanceAfterGain: '22500000000',
  nativeAmount: '-10000000000',
  networkFee: '0'
}

// A Cosmos SDK chain's fee is the simulated gas of 100000, times 1.5, at the
// average price in the `chain-registry` package.
export const cosmosFixtures: CosmosFixture[] = [
  {
    pluginId: 'axelar',
    addressPrefix: 'axelar',
    chainId: 'axelar-dojo-1',
    nativeDenom: 'uaxl',
    history: '781026',
    receive: '780860',
    resync: '780926',
    send: {
      caseId: '780857',
      // At 0.007 uaxl:
      gasFee: '1050',
      gasLimit: '150000',
      nativeAmount: '-500001050',
      networkFee: '1050'
    }
  },
  {
    pluginId: 'coreum',
    addressPrefix: 'core',
    chainId: 'coreum-mainnet-1',
    nativeDenom: 'ucore',
    token: {
      denom:
        'ibc/E1E3674A0E4E1EF9C69646F9AF8D9497173821826074622D831BAB73CCB99A2D',
      tokenId:
        'ibce1e3674a0e4e1ef9c69646f9af8d9497173821826074622d831bab73ccb99a2d'
    },
    history: '781044',
    receive: '780861',
    resync: '780927',
    send: {
      caseId: '780858',
      // At 0.0625 ucore:
      gasFee: '9375',
      gasLimit: '150000',
      nativeAmount: '-500009375',
      networkFee: '9375'
    }
  },
  {
    pluginId: 'cosmoshub',
    addressPrefix: 'cosmos',
    chainId: 'cosmoshub-4',
    nativeDenom: 'uatom',
    history: '779612',
    resync: '780928'
  },
  {
    pluginId: 'mayachain',
    addressPrefix: 'maya',
    chainId: 'mayachain-mainnet-v1',
    midgardAsset: 'MAYA.CACAO',
    nativeDenom: 'cacao',
    // The chain's flat fee, and the declared gas fee of 1:
    outgoing: {
      balance: '17999999999',
      balanceAfterGain: '20499999999',
      nativeAmount: '-12000000001',
      networkFee: '2000000001'
    },
    history: '781076',
    receive: '781075',
    resync: '780929',
    send: {
      caseId: '781074',
      gasFee: '1',
      gasLimit: '60000000',
      nativeAmount: '-2500000001',
      networkFee: '2000000001'
    }
  },
  {
    pluginId: 'nym',
    addressPrefix: 'n',
    chainId: 'nyx',
    nativeDenom: 'unym',
    history: '781007',
    receive: '781006',
    resync: '780939',
    send: {
      caseId: '781005',
      // At 0.025 unym:
      gasFee: '3750',
      gasLimit: '150000',
      nativeAmount: '-500003750',
      networkFee: '3750'
    }
  },
  {
    pluginId: 'osmosis',
    addressPrefix: 'osmo',
    chainId: 'osmosis-1',
    nativeDenom: 'uosmo',
    token: {
      denom:
        'ibc/27394FB092D2ECCD56123C74F36E4C1F926001CEADA9CA97EA622B25F41E5EB2',
      tokenId:
        'ibc27394fb092d2eccd56123c74f36e4c1f926001ceada9ca97ea622b25f41e5eb2'
    },
    history: '781082',
    receive: '780862',
    resync: '780930',
    send: {
      caseId: '780859',
      // At 0.1 uosmo:
      gasFee: '15000',
      gasLimit: '150000',
      nativeAmount: '-500015000',
      networkFee: '15000'
    }
  },
  {
    pluginId: 'thorchainrune',
    addressPrefix: 'thor',
    chainId: 'thorchain-mainnet-v1',
    midgardAsset: 'THOR.RUNE',
    nativeDenom: 'rune',
    // The chain's flat fee. It ignores the declared one:
    outgoing: {
      balance: '19998000000',
      balanceAfterGain: '22498000000',
      nativeAmount: '-10002000000',
      networkFee: '2000000'
    },
    history: '781101',
    receive: '781100',
    resync: '780931',
    send: {
      caseId: '781099',
      gasFee: '1',
      gasLimit: '60000000',
      nativeAmount: '-502000000',
      networkFee: '2000000'
    }
  }
]
