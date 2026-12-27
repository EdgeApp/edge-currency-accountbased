import type edgeCorePlugins from '../../src/index'

export interface BuiltinTokensFixture {
  caseId: string
  pluginId: keyof typeof edgeCorePlugins

  /** Whether `tokens` is the plugin's whole list, or only some of it. */
  match: 'exact' | 'includes'

  /** True while a product bug makes the test fail. Give its issue's URL. */
  skip?: boolean

  /** Pairs of `[tokenId, currencyCode]`. */
  tokens: Array<[string, string]>
}

export const builtinTokensFixtures: BuiltinTokensFixture[] = [
  {
    caseId: '780665',
    pluginId: 'arbitrum',
    match: 'exact',
    tokens: [
      ['af88d065e77c8cc2239327c5edb3a432268e5831', 'USDC'],
      ['ff970a61a04b1ca14834a43f5de4533ebddb5cc8', 'USDC.e'],
      ['fd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9', 'USDT'],
      ['f97f4df75117a78c1a5a0dbb814af92458539fb4', 'LINK'],
      ['da10009cbd5d07dd0cecc66161fc93d7c9000da1', 'DAI'],
      ['fa7f8980b0f1e64a2062791cc3b0871572f1f7f0', 'UNI'],
      ['912ce59144191c1204e64559fe8253a0e49e6548', 'ARB'],
      ['4d15a3a2286d883af0aa1b3f21367843fac63e07', 'TUSD'],
      ['2f2a2543b76a4166549f7aab2e75bef0aefc5b0f', 'WBTC'],
      ['fc5a1a6eb076a2c7ad06ed22c90d7e710e35ad0a', 'GMX'],
      ['82af49447d8a07e3bd95bd0d56f35241523fbab1', 'WETH']
    ]
  },
  {
    caseId: '780666',
    pluginId: 'base',
    match: 'exact',
    tokens: [['833589fcd6edb6e08f4c7c32d4f71b54bda02913', 'USDC']]
  },
  // The case no longer asks for BUSD, which the plugin still lists:
  {
    caseId: '780653',
    pluginId: 'binancesmartchain',
    match: 'includes',
    tokens: [
      ['8ac76a51cc950d9822d68b83fe1ad97b32cd580d', 'USDC'],
      ['55d398326f99059ff775485246999027b3197955', 'BSC-USD'],
      ['ba2ae424d960c26247dd6c32edc70b295c744c43', 'DOGE'],
      ['7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c', 'BTCB'],
      ['2170ed0880ac9a755fd29b2688956bd959f933f8', 'ETH'],
      ['40af3827f39d0eacbf4a168f8d4ee67c121d11c9', 'TUSD'],
      ['7083609fce4d1d8dc0c979aab8c869ea2c873402', 'DOT'],
      ['bb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', 'WBNB'],
      ['f8a0bf9cf54bb92f17374d9e9a321e6a111a51bd', 'LINK'],
      ['cc42724c6683b7e57334c4e856f4c9965ed682bd', 'MATIC']
    ]
  },
  {
    caseId: '780646',
    pluginId: 'ethereum',
    match: 'includes',
    tokens: [['8207c1ffc5b6804f6024322ccf34f29c3541ae26', 'OGN']]
  },
  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1174
  {
    caseId: '780668',
    pluginId: 'optimism',
    match: 'includes',
    skip: true,
    tokens: [['0994206dfe8de6ec6920ff4d779b0d950605fb53', 'CRV']]
  },
  // Every other Optimism token. Use 'exact', with CRV, once that is fixed:
  {
    caseId: '780668',
    pluginId: 'optimism',
    match: 'includes',
    tokens: [
      ['4200000000000000000000000000000000000006', 'WETH'],
      ['3c8b650257cfb5f272f799f5e2b4e65093a11a05', 'VELOV1'],
      ['9560e827af36c94d2ac33a39bce1fe78631088db', 'VELO'],
      ['4200000000000000000000000000000000000042', 'OP'],
      ['94b008aa00579c1307b0ef2c499ad98a8ce58e58', 'USDT'],
      ['7f5c764cbc14f9669b88837ca1490cca17c31607', 'USDC.e'],
      ['0b2c639c533813f4aa9d7837caf62653d097ff85', 'USDC'],
      ['da10009cbd5d07dd0cecc66161fc93d7c9000da1', 'DAI'],
      ['6fd9d7ad17242c41f7131d257212c54a0e816691', 'UNI'],
      ['68f180fcce6836688e9084f035309e29bf0a2095', 'WBTC'],
      ['350a791bfc2c21f9ed5d10980dad2e2638ffa7f6', 'LINK'],
      ['fdb794692724153d1488ccdbe0c56c252596735f', 'LDO'],
      ['76fb31fb4af56892a25e32cfc43de717950c9278', 'AAVE'],
      ['2e3d870790dc77a83dd1d18184acc7439a53f475', 'FRAX'],
      ['1f514a61bcde34f94bc39731235690ab9da737f7', 'TAROT']
    ]
  },
  // The case also names DPI, which is not a builtin token:
  {
    caseId: '780669',
    pluginId: 'pulsechain',
    match: 'exact',
    tokens: [['a1077a294dde1b09bb078844df40758a5d0f9a27', 'WPLS']]
  },
  {
    caseId: '780647',
    pluginId: 'fantom',
    match: 'includes',
    tokens: [['5f0456f728e2d59028b4f5b8ad8c604100724c6a', 'L3USD']]
  },
  {
    caseId: '780650',
    pluginId: 'fantom',
    match: 'includes',
    tokens: [
      ['1b6382dbdea11d97f24495c9a90b7c88469134a4', 'AXLUSDC'],
      ['d226392c23fb3476274ed6759d4a478db3197d82', 'AXLUSDT']
    ]
  },
  // The case expects default tokens, but the chain has none:
  { caseId: '780000', pluginId: 'cosmoshub', match: 'exact', tokens: [] },
  {
    caseId: '780652',
    pluginId: 'osmosis',
    match: 'exact',
    tokens: [
      ['uion', 'ION'],
      [
        'ibc27394fb092d2eccd56123c74f36e4c1f926001ceada9ca97ea622b25f41e5eb2',
        'ATOM'
      ]
    ]
  },
  {
    caseId: '779983',
    pluginId: 'algorand',
    match: 'exact',
    tokens: [['31566704', 'USDC']]
  },
  {
    caseId: '779984',
    pluginId: 'algorand',
    match: 'includes',
    tokens: [['31566704', 'USDC']]
  },
  {
    caseId: '779978',
    pluginId: 'liberland',
    match: 'exact',
    tokens: [['1', 'LLM']]
  },
  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1175
  {
    caseId: '780672',
    pluginId: 'solana',
    match: 'includes',
    skip: true,
    tokens: [['7i5KKsX2weiTkry7jA4ZwSuXGhs5eJBEjY8vVxR4pfRx', 'GMT']]
  },
  // Every other Solana token. Use 'exact', with GMT, once that is fixed:
  {
    caseId: '780672',
    pluginId: 'solana',
    match: 'includes',
    tokens: [
      ['7atgF8KQo4wJrD5ATGX7t1V2zVvykPJbFfNeVf1icFv1', '$CWIF'],
      ['bioJ9JTqW62MLz7UKHU69gtKhPpGi1BQhccj2kmSvUJ', 'BIO'],
      ['DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', 'BONK'],
      ['CWE8jPTUYhdCTZYWPTe1o5DFqfdjzWKc9WKz6rSjQUdG', 'LINK'],
      ['HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', 'PYTH'],
      ['rndrizKT3MK1iimdxRdWabcF7Zg7AR5T4nud4EkHBof', 'RNDR'],
      ['4geJykZY92d2mZk8zgWDrKoz4BDcSjp7DJdNvH8GoH5f', 'BOBBY'],
      ['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'USDC'],
      ['Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB', 'USDT'],
      ['7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', 'WETH'],
      ['3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', 'WBTC'],
      ['So11111111111111111111111111111111111111112', 'WSOL'],
      ['mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', 'MSOL'],
      ['DriFtupJYLTosbwoN8koMbEYSx54aFAVLddWsbksjwg7', 'DRIFT'],
      ['JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'JUP'],
      ['jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL', 'JTO'],
      ['bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1', 'BSOL'],
      ['BKipkearSqAUdNKa1WDstvcMjoPsSKBuNyvKDQDDu9WE', 'HAWK'],
      ['J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', 'JITOSOL'],
      ['7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn', 'JSOL'],
      ['MangoCzJ36AjZyKwVj3VnYU4GTonjfVEnJmvvWaxLac', 'MNGO'],
      ['9TE7ebz1dsFo1uQ2T4oYAKSm39Y6fWuHrd6Uk6XaiD16', 'MIMO']
    ]
  },
  // The case also names USDC.e, which is not a builtin token:
  {
    caseId: '780009',
    pluginId: 'solana',
    match: 'includes',
    tokens: [
      ['3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', 'WBTC'],
      ['7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', 'WETH'],
      ['So11111111111111111111111111111111111111112', 'WSOL'],
      ['mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So', 'MSOL'],
      ['DriFtupJYLTosbwoN8koMbEYSx54aFAVLddWsbksjwg7', 'DRIFT'],
      ['JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN', 'JUP'],
      ['jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL', 'JTO'],
      ['J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn', 'JITOSOL'],
      ['7Q2afV64in6N6SeZsAAB81TJzwDoD6zpqmHkzi9Dcavn', 'JSOL'],
      ['MangoCzJ36AjZyKwVj3VnYU4GTonjfVEnJmvvWaxLac', 'MNGO']
    ]
  },
  {
    caseId: '780671',
    pluginId: 'zksync',
    match: 'includes',
    tokens: [['1d17cbcf0d6d143135ae902365d2e5e2a16538d4', 'USDC']]
  }
]
