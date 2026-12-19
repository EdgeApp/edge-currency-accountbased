import edgeCorePlugins from '../../src/index'
import { getFixtureAddress } from '../plugin/fixtures'

// The EVM chains of the engine tests, with what each send expects.

export interface SendFixture {
  caseId: string
  gasLimit: string
  /** A legacy transaction's price, or a type 2 transaction's maximum. */
  gasPrice: string
  /** The amount and the fee together, or a token's amount alone. */
  nativeAmount: string
  /**
   * The fee that the app shows, with any OP-stack L1 fee. A token send has it
   * as its parent fee.
   */
  networkFee: string
  /** Type 2 only. The maximum price, less the base fee of 1 gwei. */
  priorityFee?: string
}

export interface TokenFixture {
  contractAddress: string
  receive?: string
  resync?: string
  /**
   * The gas limit is twice the server's estimate of 50000, because the engine
   * doubles an estimate for a contract.
   */
  send?: SendFixture
}

export interface EvmFixture {
  /** Where the chain's derivation path gives another one. */
  address?: string
  chainId: number
  /** True on an OP-stack chain, where a transaction also pays an L1 fee. */
  hasL1Fee?: boolean
  /** False if the engine has no source of transactions. */
  hasTransactions?: boolean
  pluginId: keyof typeof edgeCorePlugins
  /** True if a first sync wrongly reports old transactions as new. */
  reportsOldAsNew?: boolean
  /**
   * Filfox lists the fee that the sender paid, and the engine gives it as the
   * fee of a receive too. The amount does not include it.
   */
  reportsSenderFee?: boolean
  /** A new transaction counts confirmations first. The others need one. */
  slowConfirmations?: boolean
  token?: TokenFixture

  // TestRail case ids:
  history?: string
  receive?: string
  resync: string
  send?: SendFixture
}

/** The server's gas price of 1 gwei, plus 6%. */
const LEGACY_SEND: Omit<SendFixture, 'caseId'> = {
  gasLimit: '21000',
  gasPrice: '1060000000',
  nativeAmount: '-50022260000000000',
  networkFee: '22260000000000'
}

/** 1.25 times the 1 gwei base fee, plus the 2 gwei least priority fee. */
const TYPE_2_SEND: Omit<SendFixture, 'caseId'> = {
  gasLimit: '21000',
  gasPrice: '3250000000',
  nativeAmount: '-50068250000000000',
  networkFee: '68250000000000',
  priorityFee: '2250000000'
}
/** As for `TYPE_2_SEND`, with an L1 fee of 10150000081. */
const OP_STACK_SEND: Omit<SendFixture, 'caseId'> = {
  ...TYPE_2_SEND,
  nativeAmount: '-50068260150000081',
  networkFee: '68260150000081'
}
/** As for `TYPE_2_SEND`, where the least priority fee is 1 gwei. */
const LOW_TIP_SEND: Omit<SendFixture, 'caseId'> = {
  gasLimit: '21000',
  gasPrice: '2250000000',
  nativeAmount: '-50047250000000000',
  networkFee: '47250000000000',
  priorityFee: '1250000000'
}

export const evmFixtures: EvmFixture[] = [
  {
    pluginId: 'abstract',
    chainId: 2741,
    history: '780983',
    receive: '780982',
    resync: '780912',
    send: { caseId: '780981', ...LEGACY_SEND }
  },
  {
    pluginId: 'arbitrum',
    chainId: 42161,
    history: '781021',
    receive: '780234',
    resync: '780913',
    send: {
      caseId: '780168',
      // Arbitrum adds 700 gas for the L1 data:
      gasLimit: '21700',
      // As for `TYPE_2_SEND`, where the least priority fee is 0.1 gwei:
      gasPrice: '1350000000',
      // Wrong, as for the token: the fee leaves out those 700 gas.
      // `evmCases.test.ts` has a skipped test.
      nativeAmount: '-50028350000000000',
      networkFee: '28350000000000',
      priorityFee: '350000000'
    },
    token: {
      contractAddress: '0xaf88d065e77c8cC2239327C5EDb3A432268e5831',
      receive: '780235',
      send: {
        caseId: '780169',
        // With the same 700 gas:
        gasLimit: '100700',
        // As for the coin:
        gasPrice: '1350000000',
        nativeAmount: '-2500000',
        networkFee: '135000000000000',
        priorityFee: '350000000'
      }
    }
  },
  {
    pluginId: 'avalanche',
    chainId: 43114,
    history: '781025',
    receive: '781024',
    resync: '780914'
  },
  {
    pluginId: 'base',
    chainId: 8453,
    hasL1Fee: true,
    history: '781028',
    resync: '780915'
  },
  {
    pluginId: 'binancesmartchain',
    chainId: 56,
    receive: '781031',
    resync: '780155',
    send: { caseId: '781030', ...LEGACY_SEND }
  },
  {
    pluginId: 'bobevm',
    chainId: 60808,
    hasL1Fee: true,
    history: '781035',
    receive: '781034',
    resync: '780916',
    send: {
      ...TYPE_2_SEND,
      caseId: '781033',
      // The L1 fee of 10150000081, and BOB's reserve of 16000000000000:
      nativeAmount: '-50084260150000081',
      networkFee: '84260150000081'
    }
  },
  {
    pluginId: 'celo',
    address: '0xa0c993b3AC8D60900b344077CAb3F5EBb2aD540b',
    chainId: 42220,
    history: '781042',
    receive: '781041',
    resync: '779541',
    send: { caseId: '781040', ...LEGACY_SEND }
  },
  {
    pluginId: 'ethereum',
    chainId: 1,
    history: '781052',
    receive: '781051',
    resync: '780154'
  },
  {
    pluginId: 'ethereumclassic',
    address: '0xD713220E6c7DC78036819Bd3dF341Dd720941ac1',
    chainId: 61,
    history: '781055',
    receive: '781054',
    resync: '780917'
  },
  {
    pluginId: 'ethereumpow',
    chainId: 10001,
    hasTransactions: false,
    receive: '780870',
    resync: '780918',
    send: { caseId: '780101', ...TYPE_2_SEND }
  },
  {
    pluginId: 'filecoinfevm',
    address: getFixtureAddress('filecoinfevm'),
    chainId: 314,
    history: '781060',
    receive: '781059',
    resync: '780935',
    send: {
      caseId: '780177',
      // The chain has no `baseFeeMultiplier`, so the gas limit and the price are
      // the defaults of `filecoinfevmInfo.ts`:
      gasLimit: '7569963',
      gasPrice: '3000000001',
      nativeAmount: '-72709889007569963',
      networkFee: '22709889007569963',
      priorityFee: '2000000001'
    },
    // `evmCases.test.ts` has a skipped test for this:
    reportsOldAsNew: true,
    reportsSenderFee: true,
    slowConfirmations: true
  },
  {
    pluginId: 'hyperevm',
    chainId: 999,
    history: '780131',
    receive: '780239',
    resync: '780919',
    send: { caseId: '780181', ...TYPE_2_SEND }
  },
  {
    pluginId: 'monad',
    chainId: 143,
    history: '780987',
    receive: '780986',
    resync: '780920',
    send: { caseId: '780985', ...LOW_TIP_SEND }
  },
  {
    pluginId: 'opbnb',
    chainId: 204,
    hasL1Fee: true,
    history: '780991',
    receive: '780990',
    resync: '780921',
    send: { caseId: '780989', ...OP_STACK_SEND }
  },
  {
    pluginId: 'optimism',
    chainId: 10,
    hasL1Fee: true,
    history: '781080',
    receive: '781079',
    resync: '780922',
    send: { caseId: '781078', ...OP_STACK_SEND }
  },
  {
    pluginId: 'polygon',
    chainId: 137,
    history: '781085',
    receive: '781084',
    resync: '780923',
    send: {
      caseId: '780095',
      gasLimit: '21000',
      // The chain has no `baseFeeMultiplier`, so this is the default of
      // `polygonInfo.ts`:
      gasPrice: '36000000000',
      nativeAmount: '-50756000000000000',
      networkFee: '756000000000000',
      priorityFee: '35000000000'
    }
  },
  {
    pluginId: 'pulsechain',
    chainId: 369,
    history: '781089',
    receive: '781088',
    resync: '780924',
    send: { caseId: '781087', ...TYPE_2_SEND }
  },
  {
    pluginId: 'rsk',
    address: '0x2B6156b42a59718D182c76977456bd7b22796961',
    chainId: 30,
    history: '780995',
    receive: '780994',
    resync: '780925',
    send: {
      caseId: '780993',
      gasLimit: '21000',
      // The server's gas price of 1 gwei, plus 12%. The chain's fee table counts
      // any amount above 59240000 as high:
      gasPrice: '1120000000',
      nativeAmount: '-50023520000000000',
      networkFee: '23520000000000'
    }
  },
  {
    pluginId: 'sonic',
    chainId: 146,
    history: '781093',
    receive: '780238',
    resync: '779610',
    send: { caseId: '780180', ...LOW_TIP_SEND }
  },
  {
    pluginId: 'zksync',
    chainId: 324,
    history: '779977',
    receive: '780865',
    resync: '780866',
    send: { caseId: '780175', ...LEGACY_SEND },
    token: {
      contractAddress: '0x1d17CBcF0D6D143135aE902365D2E5e2A16538D4',
      receive: '780867',
      resync: '780868',
      send: {
        caseId: '780176',
        gasLimit: '100000',
        gasPrice: '1060000000',
        nativeAmount: '-2500000',
        networkFee: '106000000000000'
      }
    }
  }
]

/** The chains of case 780153, with their USDC contracts. */
export const USDC_RESYNC_FIXTURES: Array<{
  pluginId: string
  token: TokenFixture
}> = [
  {
    pluginId: 'ethereum',
    token: { contractAddress: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48' }
  },
  {
    pluginId: 'polygon',
    token: { contractAddress: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359' }
  }
]
