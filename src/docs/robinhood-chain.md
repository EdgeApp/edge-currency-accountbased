# Robinhood Chain: an Arbitrum Nitro L2 as an Edge EVM currency plugin

| | |
|---|---|
| Status | Implemented |
| Author | Jon Tzeng |
| Reviewer | - |
| Last updated | 2026-12-15 |
| Repos | [edge-currency-accountbased](https://github.com/EdgeApp/edge-currency-accountbased), [edge-react-gui](https://github.com/EdgeApp/edge-react-gui), [edge-exchange-plugins](https://github.com/EdgeApp/edge-exchange-plugins), [edge-rates-server](https://github.com/EdgeApp/edge-rates-server) |
| Implementation | see the repo table in [4. Design overview](#4-design-overview) |
| Supersedes | - |
| Related | [Asana 1217382370104887](https://app.asana.com/1/9976422036640/project/1213843652804305/task/1217382370104887) |

<!-- tdd-code-fingerprint: e1e083322dbd00d8e701fabb68df27137b2de2e6 -->

File and branch references point at the `jon/robinhood-chain` branch in all four repos. The task description carried a single link, `https://docs.robinhood.com/chain/`. Every chain parameter below was read from Robinhood's published documentation and then confirmed against the live network.

## Contents

1. [Problem](#1-problem)
2. [Prior art](#2-prior-art)
3. [Goals and non-goals](#3-goals-and-non-goals)
4. [Design overview](#4-design-overview)
5. [Detailed design: edge-currency-accountbased](#5-detailed-design-edge-currency-accountbased)
6. [Detailed design: edge-react-gui](#6-detailed-design-edge-react-gui)
7. [Detailed design: edge-exchange-plugins](#7-detailed-design-edge-exchange-plugins)
8. [Detailed design: edge-rates-server](#8-detailed-design-edge-rates-server)
9. [Testing](#9-testing)
10. [Phase history](#10-phase-history)
11. [Decisions](#11-decisions)
12. [Glossary](#12-glossary)
13. [References](#13-references)
14. [Post-implementation retrospective](#14-post-implementation-retrospective)

## 1. Problem

Edge has no wallet for Robinhood Chain, an [EVM](#evm) Layer 2 that Robinhood runs on the [Arbitrum Nitro](#arbitrum-nitro) stack with ETH as its gas token. A user holding ETH or bridged stablecoins there cannot hold, receive, or spend them from Edge.

The chain differs from Edge's existing EVM plugins in two ways that decide the design. Etherscan's V2 API serves its chain ID, 4663, on paid plans only, and a free-tier key gets a refusal; the history design has to work whichever key a build carries. And its blocks arrive roughly every 96ms, which is 10 to 100 times faster than the chains whose block-count constants Edge copies between plugins.

## 2. Prior art

Two existing plugins are close relatives, and each is wrong in one respect.

`arbitrumInfo.ts` is the same rollup family. Its fee path is the one this chain needs: an Arbitrum chain charges an L1 data component that a plain `eth_estimateGas` does not see, and the plugin recovers it by calling `gasEstimateL1Component` on the [NodeInterface](#nodeinterface) precompile. Its transaction history comes from Etherscan and Arbiscan. Arbiscan does not cover chain 4663 and Etherscan covers it on paid plans only, which rules either out as this plugin's only history source.

`opbnbInfo.ts` is the most recent chain added and is the better template for the file's shape, but it sets `optimismRollup: true`, which routes fees through the [OP Stack](#op-stack) `GasPriceOracle` contract. That contract does not exist on an Arbitrum chain.

`ethereumclassicInfo.ts` and `rskInfo.ts` both point their `evmscan` adapter at a [Blockscout](#blockscout) instance, which is the precedent this design follows for its fallback history source.

## 3. Goals and non-goals

Goals:

- A `robinhood` currency plugin whose wallets derive addresses, report balances, list transactions, and estimate fees correctly on chain 4663.
- Registration in `edge-react-gui` so the wallet is creatable and importable from the app.
- Built-in tokens for the assets a user is most likely to hold, with contract addresses that cannot be confused with imitations.
- A swap route that can fund a Robinhood Chain wallet from another chain. A user arriving with no ETH on 4663 could then acquire gas without leaving the app, and a send could be exercised at all.

Non-goals:

- Currency icons. They live in the `content.edge.app` asset repo, outside the three repos here.
- Testnet (chain 46630) support. Nothing asked for it.

## 4. Design overview

| Repo | Deliverable | Scope |
|---|---|---|
| edge-currency-accountbased | [#1087](https://github.com/EdgeApp/edge-currency-accountbased/pull/1087) | The plugin itself: [5. Detailed design](#5-detailed-design-edge-currency-accountbased) |
| edge-react-gui | [#6150](https://github.com/EdgeApp/edge-react-gui/pull/6150) | Plugin registration and wallet naming: [6. Detailed design](#6-detailed-design-edge-react-gui) |
| edge-exchange-plugins | [#483](https://github.com/EdgeApp/edge-exchange-plugins/pull/483) | Swap routing to and from the chain: [7. Detailed design](#7-detailed-design-edge-exchange-plugins) |
| edge-rates-server | [#123](https://github.com/EdgeApp/edge-rates-server/pull/123) | Exchange rates for the chain's assets: [8. Detailed design](#8-detailed-design-edge-rates-server) |

The plugin is a configuration file. Every behavior it needs already exists in the shared `EthereumEngine`, selected by the fields the config sets. The engine runs inside edge-core-js's plugin WebView, and the app reaches it through the plugin registration in [6. Detailed design: edge-react-gui](#6-detailed-design-edge-react-gui).

Four network adapters back the plugin, and the order they are declared in decides behavior. `EthereumNetwork.check()` runs an `asyncWaterfall` over the adapters that implement the method it wants, in declaration order. The RPC adapter is declared before both scan adapters because [Blockscout](#blockscout)'s API answers `Unknown module` to the `proxy` module that `EvmScanAdapter.fetchNonce` uses. An evmscan-first order would fail every nonce lookup before falling through.

```mermaid
sequenceDiagram
  box edge-react-gui
    participant App as Wallet scene
  end
  box edge-currency-accountbased
    participant Engine as EthereumEngine
    participant AlchemyNode as AlchemyAdapter
    participant RpcNode as RpcAdapter
    participant ScanNode as EvmScanAdapter
    participant ScoutNode as BlockscoutAdapter
  end
  box External
    participant Chain as rpc.mainnet.chain.robinhood.com
    participant AlchemyApi as robinhood-mainnet.g.alchemy.com
    participant Etherscan as api.etherscan.io
    participant Scout as api.blockscout.com
  end

  App->>Engine: create wallet (wallet:robinhood)
  Engine->>RpcNode: fetchBlockheight, fetchNonce, fetchBalance
  RpcNode->>Chain: eth_blockNumber, eth_getTransactionCount, eth_getBalance
  Chain-->>RpcNode: results
  Engine->>AlchemyNode: fetchTxs(startBlock)
  AlchemyNode->>AlchemyApi: alchemy_getAssetTransfers (external, erc20)
  AlchemyApi-->>AlchemyNode: rows without internal transfers
  Engine->>ScanNode: fetchInternalTxs(startBlock)
  ScanNode->>Etherscan: /v2/api?chainid=4663&action=txlistinternal
  Etherscan-->>ScanNode: rows, or a status 0 plan refusal
  Note over ScanNode,ScoutNode: a refusal or 5s of silence<br/>starts the Blockscout call,<br/>and the first success wins
  Engine->>ScoutNode: fetchInternalTxs(startBlock)
  ScoutNode->>Scout: /v2/api?chain_id=4663&action=txlistinternal
  Scout-->>ScoutNode: rows
  Note over Engine: mergeEdgeTransactions folds<br/>the internal rows into the<br/>Alchemy rows before the<br/>engine sees them
  Engine->>RpcNode: gasEstimateL1Component on NodeInterface
  RpcNode->>Chain: eth_call to 0x…C8
  Chain-->>RpcNode: gasEstimateForL1, baseFee
  Engine-->>App: balance, transactions, fee estimate
```

## 5. Detailed design: edge-currency-accountbased

The plugin is one new file plus a two-line registration.

[`src/ethereum/info/robinhoodInfo.ts`](https://github.com/EdgeApp/edge-currency-accountbased/blob/927c7cf958de8060d1d184d02fe1e8d3988951ce/src/ethereum/info/robinhoodInfo.ts)
```ts
export const networkInfo: EthereumNetworkInfo = {
  // Blocks arrive about every 96ms, so this is the usual ~2 minute overlap
  addressQueryLookbackBlocks: 1250,
  networkAdapterConfigs: [
    {
      // Keyed history source. Alchemy does not serve the `internal` category
      // on this network; the `evmscan` adapter below supplies those rows,
      // with `blockscout` as its fallback, merged into every native-asset
      // sync.
      type: 'alchemy',
      servers: ['https://robinhood-mainnet.g.alchemy.com/v2/{{alchemyApiKey}}']
    },
    {
      type: 'rpc',
      servers: [
        'https://rpc.mainnet.chain.robinhood.com',
        'https://robinhood-rpc.publicnode.com',
        'https://robinhood-mainnet.g.alchemy.com/v2/{{alchemyApiKey}}'
      ],
      ethBalCheckerContract: '0x8950F12786CAE64F94a02733A260ca6FecDaeD7f'
    },
    {
      // Etherscan V2 serves chain 4663 on paid plans only: a free-tier key,
      // and the keyless requests a build with no `etherscanApiKey` sends,
      // both get a "Free API access is not supported" refusal. It fails the
      // call and hands it to the next adapter, and the adapter leaves the
      // refused key (or keyless use) out for an hour, failing those calls
      // without a request. `internalTxsSupport`
      // makes this the first source for the internal transactions the
      // engine merges into every native-asset sync; without a usable key the
      // adapter leaves that waterfall.
      type: 'evmscan',
      servers: ['https://api.etherscan.io'],
      internalTxsSupport: true
    },
    {
      // Blockscout is the fallback for internal transactions when Etherscan
      // fails or is slow, and the history fallback when Alchemy and
      // Etherscan fail.
      //
      // Blockscout's hosted API is the one that answers: it needs the
      // `blockscoutApiKey` init option and drops out of the list without it.
      // The chain's own instance is listed as a keyless fallback, but its
      // budget is 10 requests per window, so it answers 429 to most of a
      // wallet's sync. `serialServers` shuffles this list, so neither is
      // tried first; the first to answer wins the call.
      type: 'blockscout',
      servers: [
        'https://api.blockscout.com',
        'https://robinhoodchain.blockscout.com'
      ]
    }
  ],
  uriNetworks: ['robinhood'],
  ercTokenStandard: 'ERC20',
  chainParams: {
    chainId: 4663,
    name: 'Robinhood Chain'
  },
  arbitrumRollupParams: {
    nodeInterfaceAddress: '0x00000000000000000000000000000000000000C8'
  },
  supportsEIP1559: true,
  hdPathCoinType: 60,
  pluginMnemonicKeyName: 'robinhoodMnemonic',
  pluginRegularKeyName: 'robinhoodKey',
  evmGasStationUrl: null,
  networkFees,
  decoyAddressConfig: {
    count: 5,
    minTransactionCount: 10,
    maxTransactionCount: 100
  }
}
```

`arbitrumRollupParams` is what selects the L1-component fee path in `EthereumEngine`. `hdPathCoinType: 60` puts wallets on the standard Ethereum derivation path. One seed produces the same address here as on mainnet, which is what a bridged user expects.

`currencyInfo` points `addressExplorer` and `transactionExplorer` at `https://robin.etherscan.io/address/%s` and `https://robin.etherscan.io/tx/%s`, the explorer Etherscan's `/v2/chainlist` names for chain 4663. The explorer is a web page and needs no key, whichever plan the build's `etherscanApiKey` is on.

### History source

`EthereumNetwork.check` runs the adapters that implement a method through `asyncWaterfall`: the first adapter starts alone, the next one starts when the current one fails or has not resolved within 5 seconds, and from then on the outstanding adapters race, with the first successful result winning the call and the loser's result discarded while its request runs to completion. `fetchInternalTxs` goes through the same `check`, and `mergeInternalTxs` inherits that behavior. With `alchemy` listed first, transaction history and token balances come from Alchemy's `alchemy_getAssetTransfers` and `alchemy_getTokenBalances`, keyed by the plugin's `alchemyApiKey` init option, and the public [Blockscout](#blockscout) instance only wins those calls while Alchemy is failing or slower than the 5-second start delay. Internal transactions are the exception: `fetchInternalTxs` is its own adapter method, the `evmscan` adapter (Etherscan) and the `blockscout` adapter implement it here, in that order, and `EthereumNetwork.acquireTxs` asks for it on every native-asset sync whose `fetchTxs` rows did not already carry internal transfers (the tuple's `includesInternal` flag), merging the rows with `mergeEdgeTransactions` before the engine sees them. The merge has to happen inside one pass because `addTransaction` replaces a known transaction whose amount changed. The external and internal halves of one transaction must arrive as a single row. When `fetchInternalTxs` fails, the engine marks the pass `partial`: it applies only the rows it has never seen or still holds as unconfirmed. An external-only row therefore cannot overwrite a known transaction that already carries an internal half; it leaves `lastTransactionQueryHeight` where it was, and the next pass re-covers the same range; and it withholds the asset from the synced ids, which holds the wallet's history ratio still. That last part is why an outage of both internal-transaction sources at once freezes every wallet's sync ratio rather than degrading quietly, and it is the intended reading: the history really is incomplete until the source answers. `test/ethereum/network/partialTxSync.test.ts` pins that contract. The Alchemy key reaches the plugin through `ROBINHOOD_INIT.alchemyApiKey` in the app's `env.json`; the `AlchemyAdapter` constructor drops a server whose placeholder has no init option. A build without the key falls back to Blockscout.

`AlchemyAdapter` lives in `src/ethereum/networkAdapters/AlchemyAdapter.ts` and is written for any network Alchemy serves. Asset transfers are value movements rather than transactions and carry no gas data. The adapter therefore completes the wallet's own spends with `eth_getTransactionByHash` and `eth_getTransactionReceipt` from the same endpoint, then folds the rows per transaction hash with the amount and fee conventions of `processEvmScanTransaction`. Native-asset queries ask for `external` and `internal` together; Alchemy rejects the `internal` category on this network (`-32602 The 'internal' category is not supported for this network`). The adapter remembers the rejection per endpoint, re-queries with `external` alone, and leaves internal transfers to `fetchInternalTxs`. On a network where Alchemy does serve the category the same code returns them and marks the tuple `includesInternal`, and no Blockscout adapter is needed. A failed transaction moves no value. A reverted send only shows up through a scan adapter's `txlist` while Etherscan or Blockscout is winning the `fetchTxs` call.

The `evmscan` entry points at Etherscan's V2 API, `https://api.etherscan.io`, which `makeEvmScanUrl` turns into `/v2/api?chainid=4663`. Etherscan lists chain 4663 as paid-plan only. A free-tier key gets `{"status":"0","message":"NOTOK","result":"Free API access is not supported for this chain. Please upgrade your api plan for full chain coverage. https://etherscan.io/apis"}`, and `isEvmScanRateLimitResponse` does not count that reply as throttling: the call fails at once and the waterfall starts the next adapter instead of spending the 1s/2s/4s backoff on a refusal that will not change. `internalTxsSupport: true` is what puts this adapter in the `fetchInternalTxs` waterfall. On every other chain `EvmScanAdapter` folds internal transactions into its own `fetchTxs` and leaves `fetchInternalTxs` null; the flag defines it as a `txlistinternal` query whose tuple carries `includesInternal`. Declared before `blockscout`, it is asked first, and Blockscout starts when it fails or has not answered within 5 seconds. The method stays null when the build has no usable `etherscanApiKey`, when the config lists no servers, or when `disableEvmScanInternal` is set, and Blockscout then serves internal transactions alone. `usableApiKeys` decides what counts as a key: only non-blank strings, trimmed, because the app's `env.json` schema fills an unset key with `''` or `[]`, and a list can carry blank entries. The adapter's other methods are not gated on the key: they come after Alchemy and RPC in the waterfall and fail over the same way when they are reached. `broadcast` is the exception to that ordering. `broadcastTx` sends through every adapter at once and takes the first success with `promiseAny`. The evmscan entry therefore joins this chain's broadcast race. A `status: "0"` envelope from the `proxy` module's `eth_sendRawTransaction` now throws with the API's message. Without that check `broadcastResponseHandler` would count the refusal string as a transaction id, and the refusal could win the race over a real node rejection.

`fetchGetEtherscan` picks one key per request at random from `usableApiKeys(scanApiKey(server))`, and with none it sends a keyless request, counted as the key `''`. The app's `env.json` turns a missing `etherscanApiKey` into `''`. A build without a key therefore sends keyless requests rather than throwing `Missing etherscanApiKey`. On chain 4663 a keyless request and a free-tier key both get the plan refusal. `isEvmScanPlanRefusalResponse` matches that reply, and `fetchGetEtherscan` then records the key in the module-level `keyRefusals` map, keyed by server, chain and key, for an hour. That check runs before the rate-limit classifier: a refusal whose text also mentions a rate limit still leaves the key out instead of retrying it. Later requests pick only among the keys not in the map, and once none remain the call throws `EvmScanKeyRefusalError` (declared in `networkAdapterTypes.ts`) without a request. The map is shared by every wallet and method on the chain: after a refusal, no wallet spends a request on that key until the hour ends. Only the plan refusal counts: "Invalid API Key" can be a passing fault about a good key. It fails that call, and the next call sends the key again. A changed key takes an app restart, which clears the map, and the hour bounds how long a plan upgrade waits to take effect. `handledUnexpectedResponse` throws `EvmScanKeyRefusalError` for either refusal (`isEvmScanKeyRefusalResponse`), and `checkTokenBalEthscan` rethrows it unwrapped to keep it as the cause of a balance error.

`fetchEvmScanInternalTxs`, the shared `txlistinternal` path behind both scan adapters' `fetchInternalTxs`, pauses a source for 60 seconds after a `RateLimitError` (`internalTxsRateLimits`). The pause covers every wallet on the chain, which hands the call straight to the next source instead of each wallet spending a request to rediscover the throttle.

`BlockscoutAdapter` overrides `scanApiKey` to send no key to any server except Blockscout's hosted API. Without the override, `getEvmScanApiKey` would hand a self-hosted instance such as `robinhoodchain.blockscout.com` the chain's `evmScanApiKey` or, on an ETH-denominated chain, the deprecated `etherscanApiKey` fallback, sending a paid Etherscan key to whoever runs the instance.

The chain's RPC list carries the Alchemy endpoint, whose path is the key. `RpcAdapter` logs and errors now name a server by its host (`cleanServerUrl`, `parsedUrl.hostname`) rather than its full URL, `redactServerUrls` rewrites full URLs inside aggregated error text, and the server passed to `broadcastResponseHandler` is the hostname.

`BlockscoutAdapter` (`type: 'blockscout'`) extends `EvmScanAdapter` for the places Blockscout differs from Etherscan: block height from `module=block&action=eth_block_number`, no gastracker module, internal transactions through `fetchInternalTxs` (`txlistinternal`) instead of folded into `fetchTxs`, and a `status: "2"` reply, "Some internal transactions within this block range have not yet been processed", accepted as a success carrying the rows indexed so far (the 1250-block lookback re-covers the rest on the next sync). The chain's `blockscout` adapter carries two servers: Blockscout's hosted API at `https://api.blockscout.com`, and `https://robinhoodchain.blockscout.com`, the instance the chain runs itself. `serialServers` shuffles the list before the waterfall. Neither is tried first, and the first to answer wins the call.

The hosted API is the one that answers. It indexes many chains behind one origin. It takes the chain in the query string, and its route is `/v2/api?chain_id=<chainId>` rather than the `/api` a single-chain instance serves; `makeEvmScanUrl` (`src/ethereum/networkAdapters/evmScanUrl.ts`) is the pure function that picks among that shape, [Etherscan v2](#etherscan-v2)'s `chainid` spelling, and the plain `/api`, and `test/ethereum/networkAdapters/evmScanUrl.test.ts` covers all three. It also bills per key and answers HTTP 402 to a keyless request, which `throwError` classifies as a rate limit. Without the drop, `serialServers` would spend its whole 1s/2s/4s backoff rediscovering that on every call; the `BlockscoutAdapter` constructor therefore warns and drops that server when the `blockscoutApiKey` init option is absent, the same shape `AlchemyAdapter` uses for a missing `alchemyApiKey`. When that empties the list, the constructor also nulls `fetchBlockheight`, `fetchTxs` and `fetchInternalTxs` to take the adapter out of the waterfall, again as `AlchemyAdapter` does. What that buys is a false claim removed and a throw avoided, not a history that stops looking complete: kept in, `getAllTxsEthscan` answers an empty server list with zero rows, which `fetchInternalTxs` would mark `includesInternal`, and `fetchBlockheight` would throw on the `undefined` an empty waterfall resolves to. Dropped, the wallet still reports 100%, because `mergeInternalTxs` returns at its zero-adapter guard before the `partial` flag that withholds the asset is set: the pass counts as complete since nothing is configured to withhold for. This chain never reaches that state, as only the hosted server carries a key requirement and `robinhoodchain.blockscout.com` always survives the filter. Deleting that instance from `robinhoodInfo` is the cleanup its zero successful merges over the 43-minute run below invite, and it would leave the chain hosted-only, and a keyless build would then sync complete-looking with no internal source at all. The drop does not cover that case; withholding would have to come from the engine side. `test/ethereum/networkAdapters/blockscoutAdapter.test.ts` covers the drop. The key is its own init option rather than a value inside `evmScanApiKey`, because that option holds a chain's Etherscan keys and `fetchGetEtherscan` picks one at random per request. A hosted-Blockscout key mixed in there would be skipped on most calls. On the free plan the hosted API allows 5 requests per second and roughly 5,000 calls per day (about 20 credits per call, reported in `x-credits-remaining`); a throttled call costs no credits.

The chain's own instance remains as a keyless fallback, but its budget is now 10 requests per window, reported as `x-ratelimit-limit: 10` and resetting roughly every 16 minutes (measured 2026-09-09), rather than the 300 per minute it allowed through phase 8. One wallet's sync exhausts that in a single pass. After that it answers `{"message":"Too many requests. Increase limits now at https://dev.blockscout.com","result":null,"status":"0"}` to nearly everything after; `isEvmScanRateLimitResponse` classifies that as a `RateLimitError` so `serialServers` backs off. Cloudflare in front of that instance also answers a managed challenge page (HTTP 403, `cf-mitigated: challenge`) to every request that does not look like it came from a browser, from any IP: measured on 2026-09-03 from the build host and from a phone on mobile data, the app's CFNetwork and OkHttp agents got the challenge and a Chrome agent string got the JSON, while `eth.blockscout.com` answered every agent. By 2026-09-09 the agent string alone was challenged too, and the request had to carry the `sec-ch-ua` client hint naming the same browser. The adapter sends both on its requests, the same workaround `BlockbookAdapter` applies to Trezor's Blockbook servers. Passing the challenge is all that buys: the 10-per-window budget is what actually keeps this instance from serving a sync.

`ethBalCheckerContract` points at an [eth-balance-checker](#eth-balance-checker) deployed to `0x8950F12786CAE64F94a02733A260ca6FecDaeD7f` in block 52107662 on 2026-09-01, with the same runtime bytecode that Edge's other [EVM](#evm) plugins use at `0x7263…`. `RpcAdapter.fetchTokenBalances` is therefore defined and sits behind Alchemy's `alchemy_getTokenBalances` in the waterfall. Token balances stay batched even when Alchemy is unavailable.

### Fees

Fees follow the EIP-1559 formula the engine implements, `baseMultiplier * baseFee + minPriorityFee`. The chain's base fee sits near 0.053 gwei and `eth_maxPriorityFeePerGas` returns zero. Arbitrum One's 0.1 gwei floor would be double the base fee by itself.

[`src/ethereum/info/robinhoodInfo.ts`](https://github.com/EdgeApp/edge-currency-accountbased/blob/927c7cf958de8060d1d184d02fe1e8d3988951ce/src/ethereum/info/robinhoodInfo.ts)
```ts
    minPriorityFee: '10000000' // 0.01 Gwei
```

### Built-in tokens

[Blockscout](#blockscout)'s token list for this chain is full of imitations. A search for `USDC` returns a 30,726-holder contract named "Universal Stable Digital Coin" with 18 decimals, which is not USDC. Rather than trust any name, the four bridged tokens were derived from the canonical bridge by calling `calculateL2TokenAddress(l1Token)` on the L2 Gateway Router that Robinhood's contract documentation publishes, passing each token's known Ethereum mainnet address.

| Token | L2 address | Decimals | Source |
|---|---|---|---|
| USDC | `0x80e0e24718dbFcad49ECAA6F1e6C89A190586cA8` | 6 | Gateway router |
| USDT | `0xE246BC49b0598d7Cd9f0eAD48B885034f1254380` | 6 | Gateway router |
| WBTC | `0x6bac06600D220Ac5Ac281AD1f504D2Cf0F90F6e6` | 8 | Gateway router |
| WETH | `0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73` | 18 | Gateway router, and named in the contract docs |
| USDG | `0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168` | 6 | Natively issued, see below |
| CASHCAT | `0x020bfC650A365f8BB26819deAAbF3E21291018b4` | 18 | Chain-native, see below |
| PONS | `0x39dBED3a2bd333467115dE45665cC57F813C4571` | 18 | Chain-native, see below |

USDG has no bridged deployment; `calculateL2TokenAddress` returns an address with no code. The listed contract is issued on the chain directly, and it checks out as genuine: it is a verified [ERC-1967](#erc-1967-proxy) proxy whose implementation contract is named `USDG`, with 354,036,599 units outstanding across 60,946 holders.

CASHCAT and PONS are chain-native too, and neither the gateway router nor the contract docs can vouch for them. They are corroborated a different way. Each address is the one the swap providers themselves settle to, and more than one provider names it: CASHCAT appears at `0x020bfC65…` in ChangeNow, Swapuz, LetsExchange and Rango, and PONS at `0x39dBED3a…` in Swapuz and Rango. Each contract then confirms its own identity on chain, which is what rules out the same-symbol imitations the explorer is full of:

| Token | `name()` | `symbol()` | `decimals()` | Deployed bytecode |
|---|---|---|---|---|
| CASHCAT | Cash Cat | CASHCAT | 18 | 4830 bytes |
| PONS | Pons | PONS | 18 | 5274 bytes |

A single provider catalogue is not enough on its own. A provider can list a wrong address as easily as an explorer can. The rule that holds here is two independent catalogues agreeing plus the contract's own answer, never a name lookup.

## 6. Detailed design: edge-react-gui

Five files, matching the shape of the `opbnb` and `monad` registrations.

`src/util/corePlugins.ts` adds `robinhood: ENV.ROBINHOOD_INIT`, and `src/envConfig.ts` adds `ROBINHOOD_INIT: asCorePluginInit(asEvmApiKeys)`. `asCorePluginInit` returns `false` for a key that `env.json` does not carry. The plugin stays off until an `ROBINHOOD_INIT` entry is provisioned, exactly like every other [EVM](#evm) chain.

`src/constants/WalletAndCurrencyConstants.ts` appends `'wallet:robinhood'` to `WALLET_TYPE_ORDER` and adds the special-currency entry:

[`src/constants/WalletAndCurrencyConstants.ts`](https://github.com/EdgeApp/edge-react-gui/blob/4ca5637c8aba0e936ef2c29348e38aa435844f46/src/constants/WalletAndCurrencyConstants.ts)
```ts
  robinhood: {
    initWalletName: lstrings.string_first_robinhood_wallet_name,
    dummyPublicAddress: '0x0d73358506663d484945ba85d0cd435ad610b0a0',
    allowZeroTx: true,
    isImportKeySupported: true,
    showChainIcon: true,
    walletConnectV2ChainId: {
      namespace: 'eip155',
      reference: '4663'
    }
  },
```

`showChainIcon` is set because the native asset is ETH. Without the chain badge a Robinhood Chain wallet is visually identical to an Ethereum mainnet wallet in the wallet list, which is the same reason `arbitrum` and `base` set it.

The wallet name string is `'My Robinhood Chain'` rather than `'My Robinhood'`, since the shorter form reads as a brokerage account.

One search behavior is worth knowing: `filterWalletCreateItemListBySearchText` splits the query on whitespace and requires every term to match a field by prefix. Typing the full name "Robinhood Chain" returns nothing. "Robinhood" matches on `displayName`.

## 7. Detailed design: edge-exchange-plugins

Every swap plugin resolves a wallet to its provider-side chain code through one shared map, `MAINNET_CODE_TRANSCRIPTION`, keyed by Edge pluginId. `lifi.ts` and `rango.ts` gate entirely on a non-null lookup for both the source and destination wallet. A chain the map does not know is invisible to the provider regardless of what the provider's API supports. Adding a chain is therefore a mapping change, not a code change.

The maps are generated. `scripts/mappings/<provider>Mappings.ts` holds the authored direction, provider chain code to Edge pluginId; `npm run mapctl update-mappings` inverts each one into `src/mappings/<provider>.ts`, which is what the plugins import. Every pluginId must exist in `src/util/edgeCurrencyPluginIds.ts` first: `mapctl add-plugin` adds `robinhood` there.

A full audit probed every provider in the repo against its own live discovery endpoint. Six carry the chain and are mapped; the rest carry nothing on it:

| Provider | Chain code | Assets seen on the chain |
|---|---|---|
| SideShift | `robinhood` | Native ETH and bridged WETH, both directions |
| LI.FI | `out` | Cross-chain routes into 4663; the chain's LI.FI key is the literal string `out` |
| Rango | `ROBINHOOD` | Chain enabled, tokens indexed including CASHCAT, routes via Relay and GasZip |
| ChangeNow | `hood` | Native ETH, USDG, CASHCAT, and tokenized equities (NVDA, SPY, AAPL) |
| Swapuz | `ROBINHOOD` | Native ETH, USDG, CASHCAT, PONS, PIPEDOG |
| LetsExchange | `ROBINHOOD` | CASHCAT and ARROW only, no native ETH |
| ChangeHero, Exolix, Godex, n.exchange | none | Probed live; the chain is absent from each catalogue |
| SwapKit | `HOOD` | Chain code appeared in an earlier sweep, but it is absent from the keyed provider list. Left unmapped |
| Changelly, Xgram | unknown | Not probed: Changelly's API is request-signed and the available Xgram key returns 401 |

Two providers are mapped without a fillable native-ETH pair at the time of mapping, on the same reasoning: the map is chain-level while fill availability is per-pair and dynamic. `changenow.ts` rebuilds `chainCodeTickerMap` hourly from `exchange/currencies?active=true`, filtered to the chain codes the map knows. An unmapped chain can never appear even after a pair activates. ChangeNow proved the point: its native-ETH pair was inactive when the chain was first mapped and filled by phase 5 with no further change. LetsExchange is the same bet on tokens rather than gas, and costs a declined quote in the meantime, since `checkWhitelistedMainnetCodes` raises a plain `SwapCurrencyError` for a pair the provider cannot serve.

LI.FI's key deserves a note. Every other chain in `lifiMappings.ts` uses a mnemonic three-letter key (`arb`, `bas`, `opt`); LI.FI assigned Robinhood Chain `out`, which reads like a placeholder and is easy to mistake for a bug. It is what `https://li.quest/v1/chains` returns for chain ID 4663.

One asymmetry is worth recording: `https://li.quest/v1/connections?toChain=4663` returns zero connections while `https://li.quest/v1/quote` into the same chain returns a route. The connections endpoint lags; quoting is the reliable probe.

## 8. Detailed design: edge-rates-server

A chain can hold a real balance, receive a swap and send a transaction and still be unusable, because every fiat figure attached to it renders `$0`: wallet list, wallet scene, send confirm and swap quote. On the exchange scene the zero destination value also trips a "High Price Impact" warning. A correct quote then reads to the user as broken or predatory.

The reason is that the rates server's v3 API keys on `{pluginId, tokenId}`, not on currency code. Robinhood Chain's native asset is ETH and its `currencyInfo.currencyCode` is `'ETH'`, but that string never reaches the rate lookup. `toCryptoKey` turns the asset into the bare pluginId `robinhood`, and no provider map contained it. The response came back with the asset echoed and the `rate` field simply absent.

Registration spans four maps plus one bridge:

| Map | Value | Effect |
|---|---|---|
| `coingeckoMainnetCurrencyMapping` | `ethereum` | Native ETH prices off ETH |
| `coingeckoPlatformIdMapping` | `robinhood` | This chain's tokens map automatically |
| `coinmarketcapMainnetCurrencyMapping` | `1027` | ETH, the same id arbitrum, base, optimism and zksync use |
| `coinmarketcapPlatformIdMapping` | `null` | CoinMarketCap has no platform id for the chain yet |
| `defaultTokenTypes` | [`evm`](#evm) | Contract addresses become tokenIds |
| `defaultPlatformPriority` | `630` | Ranks last, so a bridged asset resolves to its canonical chain |
| `defaultCrossChainMapping` | 3 entries | USDC, USDT and WBTC price off their Ethereum counterparts |

CoinGecko already carries the chain as asset platform `robinhood`, with chain identifier `4663` and native coin `ethereum`, and lists 534 coins on it, mostly the tokenized equities the chain exists to host. It does not, however, carry a Robinhood Chain address on the canonical `usd-coin`, `tether` or `wrapped-bitcoin` coins. The automated sweep can never reach those three. They get explicit cross-chain entries pointing at the Ethereum contracts. WETH and USDG need no entry: CoinGecko does list both here. The sweep maps WETH to `robinhood-wrapped-eth-robinhood-chain` and bridges USDG through `global-dollar` on its own.

### Why half of this deploys itself and half does not

The two halves behave differently, and the difference decides what an operator has to do.

`templates` in a `DatabaseSetup` are written only when the document does not already exist. On a running deployment every one of these documents exists. Editing a template is inert there.

The mainnet maps escape that, because the daily `tokenMapping` engine does not read them from CouchDB at all. It rebuilds `uidMapping` from the code constant on every run and writes `{...existingDoc, ...uidMapping}`, spreading the code constant last. Deploying the branch therefore fixes the native ETH rate on the next engine run with no manual step.

The platform, token-type, priority and cross-chain documents have no such engine. They are read only from CouchDB. They need a one-time write to the production `rates_settings` database using exactly the values in the table above.

That asymmetry is itself worth fixing: a chain added to `coingeckoPlatformIdMapping` in code never reaches production on its own, which is a trap for the next chain as much as this one. Having the sweep merge the code defaults underneath the database documents, `{...codeDefault, ...dbDoc}`, would remove the manual step permanently and would preserve deliberate overrides, since disabling a platform is expressed as an explicit `null` rather than a deleted key. It was left out of this work because it changes shared merge semantics for every chain and every provider, which does not belong in a change that registers one chain.

## 9. Testing

1. **Unit, built-in token IDs.** `test/builtinTokens.test.ts` iterates every registered plugin and asserts each `builtinTokens` key equals what `tools.getTokenId` derives from the token. The five contracts above pass, which is what proves the lowercased-address keys are right. The full `npm test` suite passes.
2. **Type check.** `tsc --noEmit` reports no errors in `src/ethereum`. Nine pre-existing errors in `src/zcash` come from an unpublished `react-native-zcash` and are untouched by this work.
3. **Key derivation.** Instantiating the plugin against `makeFakeIo` and importing the BIP-39 test vector `abandon abandon … about` derives `0x9858EfFD232B4033E47d90003D41EC34EcaEda94`, the canonical `m/44'/60'/0'/0/0` address. `parseUri('robinhood:0x…?amount=1.5')` returns `nativeAmount` `1500000000000000000` and `currencyCode` `ETH`.
4. **Live network, RPC.** Both configured servers answer `eth_chainId` with `0x1237`, and agree on `eth_blockNumber`, `eth_getBalance` and `eth_getTransactionCount`. The [NodeInterface](#nodeinterface) call at `0x…C8` returns a `baseFee`, which is what confirms the chain runs Nitro and that the Arbitrum fee path applies. The second server was originally `rpc.arrowrpc.com`; it went dark between phases (HTTP 530, Cloudflare error 1033) and was replaced with `robinhood-rpc.publicnode.com`, re-verified on the same four methods plus `gasEstimateL1Component`, which returns the same `l1BaseFeeEstimate` as the primary.
5. **In-app, wallet creation.** On the iOS simulator, "Robinhood Chain" appears in Choose Wallets to Add, creates as "My Robinhood Chain", and opens on a wallet scene titled "Robinhood Chain Network" showing 0 ETH.
6. **In-app, live balance.** Importing the test-vector seed as a second wallet renders `0.000000019866 ETH`, matching the `0x4a01b1a80` wei that `eth_getBalance` returns for that address. This is the end-to-end proof: the app is running the modified plugin, deriving the address, and reading the live chain.
7. **Transaction history.** The address's two real transactions, read from [Blockscout](#blockscout)'s v2 API, run through the repo's own `asEvmScanTransaction` cleaner and `processEvmScanTransaction` to `nativeAmount` `-11497329332206467` / `networkFee` `1182846000000` (21000 gas at 56,326,000 wei) / `blockHeight` `10328717` for the outgoing transfer, and `nativeAmount` `0` / `blockHeight` `25585560` for the incoming one. Both then render in the app as "Sent Ethereum -Ξ 0.011497, Jul 15 2026" and "Received Ethereum +Ξ 0, Aug 1 2026", captured under a forced response because the live endpoint was rate-limited; see [14. Post-implementation retrospective](#14-post-implementation-retrospective).
8. **Provider survey, live.** Each provider's own discovery endpoint was queried for a chain code matching the chain, then each candidate was asked for a real quote into native ETH on 4663. SideShift, LI.FI and Rango returned routes; ChangeNow returned `pair_is_inactive` in both directions; LetsExchange listed only two tokens and no native asset. The mapped codes in [7. Detailed design](#7-detailed-design-edge-exchange-plugins) come from that survey, not from documentation.
9. **In-app, funded swap.** With the modified `edge-exchange-plugins` served into the app, an exchange of 529.16 S from My Sonic to My Robinhood Chain quoted at 0.006243 ETH "Powered by LI.FI" and executed to the Congratulations scene. `eth_getBalance` for the receiving address then returned `0x1632fcdd394831`, 6248511112300593 wei, and the wallet scene rendered `0.006248511112300593 ETH`. This is the first spendable balance any Edge account has held on the chain.
10. **In-app, send.** Sending 0.001 ETH from that wallet reached the "Transaction Success" modal. On chain, transaction `0x70e4950b5991c9419eff70ea2478c7ae55c5c58adcc3da237d5889394f8fdf62` is `success` in block 35308086, value 1000000000000000 wei, fee 1427144040000 wei, and the sender's balance fell by exactly the sum. Send and fee estimation on the chain are now exercised rather than deferred.
11. **Rates, production reproduction.** `POST /v3/rates` for `{pluginId: 'robinhood', tokenId: null}` against `rates1` through `rates4` returned the asset with no `rate` field, while `ethereum`, `arbitrum` and `base` all returned about 1875.9 in the same response. `rates3` and `rates4` are the hosts the app actually calls, per `RATES_SERVERS` in edge-react-gui `src/util/network.ts`.
12. **Rates, local instance of the branch.** Against local CouchDB and Redis, with the real provider code path and nothing stubbed: seeding the databases wrote `robinhood` into all eight documents, confirming the fresh-deploy path. Stripping `robinhood` back out of all eight, to match an existing deployment, left the patched server still returning no rate, which is what proves the stored document wins over the code default at runtime. Running the `tokenMapping` engine once then added `robinhood: {id: 'ethereum'}` to `coingecko:automated` while `coingecko:platforms`, `tokenTypes` and `platformPriority` stayed empty, exactly as the template semantics predict, and the native rate resolved at 1878.73 against `ethereum` at 1878.73.
13. **Rates, cross-chain remap in isolation.** Sentinel rates were seeded in `constantrates` on the Ethereum token keys only, USDC 111.111, USDT 222.222 and WBTC 333.333. Querying the Robinhood Chain token ids returned each sentinel, a value reachable only through the remap, and an unmapped Robinhood Chain address returned no rate, which rules out a blanket fallthrough.
14. **Rates, in-app.** With the app pointed at that local instance, the wallet list rendered ETH on Robinhood Chain at `$1,877` per unit and `-0.14%`, and My Robinhood Chain's `0.005247 ETH` as `$9.85`. The same rows had rendered `$0` throughout phases 1 and 2.
15. **Unit, history source.** `test/ethereum/network/alchemyTxProcessing.test.ts` folds captured `alchemy_getAssetTransfers` rows into EdgeTransactions for a receive, a spend, a self-send seen from both query directions, a zero-value contract call, a token receive, a token spend, and a token pull the wallet did not sign, and checks the amounts, fees and `parentNetworkFee` against the evmscan conventions. `test/ethereum/network/evmScanRateLimit.test.ts` feeds the captured Blockscout throttle reply and the Etherscan variants to `isEvmScanRateLimitResponse`.
16. **In-app, history from Alchemy.** With the plugin linked into the app on the iOS simulator and three Robinhood Chain wallets of one account syncing at once, the engine log reports `processEthereumNetworkUpdate tokenTxs robinhood-mainnet.g.alchemy.com won` and the same for `tokenBal` on every sync, with no Blockscout request and no throttle reply in the log. The wallet's transaction list rendered the earlier sends and receives, and a real send of 0.0005389 ETH to `0xeC892dfb84B3c0567Cc2A7118A0885aC6D109Cf3` reached the "Transaction Success" scene; transaction `0xe2be5265fa03f9704960c31d7aa8bbe5fb839a82d7d9c280690be49fc0d21419` is in block 52101999.
17. **Balance checker, on chain.** After deployment, `eth_getCode` at the new address returns the 2234-byte runtime that the Sonic and Celo checkers hold, and `balances([0x9488ee…], [USDC, 0x0])` answers `[0, <wallet balance in wei>]` through the same `ETH_BAL_CHECKER_ABI` call `RpcAdapter.fetchTokenBalances` makes.
18. **Unit, Etherscan as an internal source.** `test/ethereum/networkAdapters/evmScanAdapter.test.ts` checks that `fetchInternalTxs` exists only when the config opts in and an `etherscan.io` server has a usable key, that it returns `txlistinternal` rows marked `includesInternal`, that the plan refusal rejects without a rate-limit retry, that the flag survives the info-server payload cleaner, and that a refused broadcast fails rather than reporting a send. Its key-refusal cases check that a refused key, or keyless use, is left out for every wallet and method; that the keys the server did not refuse keep being sent; that a key called invalid is sent again; that a plan refusal naming a rate limit still leaves the key out; and that a balance error keeps `EvmScanKeyRefusalError` as its cause. `blockscoutAdapter.test.ts` checks that an instance gets no key and the hosted API gets its own, and `test/ethereum/networkAdapters/rpcAdapter.test.ts` checks that a keyed RPC URL stays out of every method's logs and errors. `test/ethereum/network/internalTxsWaterfall.test.ts` runs `acquireTxs` with two internal sources: the first source's rows merge and the second is never asked, a failing first source hands over to the second, and when both fail the external rows apply as a `partial` pass. `test/ethereum/info/robinhoodInfo.test.ts` pins the adapter order and the explorer templates, and `evmScanRateLimit.test.ts` checks that the plan refusal is not classified as throttling.
19. **Live network, Etherscan.** `test/ethereum/networkAdapters/etherscanRobinhood.nettest.ts` runs against `api.etherscan.io`. Its keyless case passed on 2026-12-15. Its four keyed cases (block height, internal rows for an active address marked complete, zero rows for an empty address, and agreement with Blockscout on internal txids) read a paid key from `ETHERSCAN_API_KEY` and skip with a printed reason when it is unset or gets the plan refusal. With the key the app's `env.json` carries in `ROBINHOOD_INIT.etherscanApiKey`, all five passed live on 2026-12-15. The internal-rows case accepts a zero `nativeAmount`: the active address holds a value-less internal call, a real row that Blockscout lists too.
20. **In-app, Etherscan explorer links.** With this branch linked into the app on the iOS simulator, My Robinhood Chain listed its seven sends and receives after sync. The Receive scene's address link opened `robin.etherscan.io/address/0xb66BF1bAf65BC6B83eDF38831298a594D3e85897`, showing the wallet's balance, and a sent transaction's Show in Explorer opened `robin.etherscan.io/tx/0x87228eabfbb0b327a4eea69b16e8c977296bbd85b6a6ee51e684aedbce50330b` with status Success.

## 10. Phase history

### Phase 1: initial integration

Shipped as designed, with three changes made during verification:

| Sketched | Shipped | Why |
|---|---|---|
| No `CURRENCY_SETTINGS_KEYS` entry | Added between `ravencoin` and `rsk` | Bugbot caught it on #6150. Without it `WalletSettingsModal` hides the Asset Settings row and `AssetSettingsScene` omits the chain |
| One RPC server | Two | `chainid.network` lists additional public endpoints for 4663. The fallback is `robinhood-rpc.publicnode.com`, which answers every method the plugin uses, including the Arbitrum [`NodeInterface`](#nodeinterface) precompile |
| `addressQueryLookbackBlocks: 480`, copied from `arbitrumInfo` | `1250` | 480 blocks is ~46 seconds here, not the ~2 minutes the constant means elsewhere. Measured 626 blocks in 60.2s |
| `minPriorityFee: '100000000'` (Arbitrum's 0.1 gwei) | `'10000000'` | The chain's base fee is ~0.053 gwei, so Arbitrum's floor would dominate the fee |

Deferred:

- A funded send. No swap provider quotes chain 4663 and no roster account holds a spendable balance there. Acquiring gas would need an L1 bridge deposit through the Delayed Inbox contract, which Edge cannot drive from the app.
- Currency icons at `content.edge.app/currencyIconsV3/robinhood/`. The app requests `robinhood.png` and `chain_robinhood.png` and gets neither. The wallet renders a text placeholder.
- A `robinhood` entry in edge-change-server's plugin registry. `usesChangeServer: true` is set to match `opbnb` and `monad`, which are also absent from that registry; an unknown plugin ID returns `-1` from the hub and the engine polls instead.

### Phase 2: swap routing, and the send it unblocked

Phase 1 recorded "no swap provider quotes chain 4663" and deferred a funded send on that basis. Both halves were wrong. The claim rested on the chain being absent from Edge's provider maps, which is a statement about Edge's configuration, not about the providers: a direct sweep of each provider's own discovery endpoint found six advertising the chain within a day of the integration landing. Mapping three of them turned an undeliverable send into a routine one.

| Phase 1 believed | Phase 2 found |
|---|---|
| No provider quotes 4663 | Six advertise it; SideShift, LI.FI and Rango fill orders into it |
| Funding needs an L1 bridge deposit through the Delayed Inbox, undrivable from the app | A single in-app exchange funds the wallet in about four minutes |
| A funded send is deferred | Sent, mined, and confirmed against the chain |

Scope added in this phase: `edge-exchange-plugins` [#483](https://github.com/EdgeApp/edge-exchange-plugins/pull/483), 27 inserted lines across the generated maps and no engine or plugin code.

Deferred, still:

- Currency icons, unchanged from phase 1.
- An exchange rate for ETH on `robinhood`. Edge's rates server has no entry for the pluginId. Every fiat figure on the chain renders `$0`. On the exchange scene that also trips the "High Price Impact" banner, since the destination value compares as zero against a priced source. Cosmetic, but it looks like a routing fault to a user and should be fixed where rates are configured, not here.
- A [Blockscout](#blockscout) API key, unchanged from phase 1 and now the one remaining functional gap: transaction history still rate-limits. The send above is confirmed against the chain rather than in the app's own list.

### Phase 3: exchange rates

Phase 2 ended with a chain that could be funded, spent from, and swapped into, yet displayed `$0` everywhere. This phase priced it.

| Phase 2 expectation | What phase 3 found |
|---|---|
| A rates entry for the pluginId is all that is missing | True, but it is seven map entries across four documents, not one |
| Cosmetic | The zero destination value also trips the exchange scene's "High Price Impact" warning, so a correct quote reads as predatory |
| Fixing it needs production credentials | Only for the token half. The native ETH rate, the reported bug, self-propagates on deploy |

The split between the two halves is the finding worth carrying forward, and is described in [8. Detailed design: edge-rates-server](#8-detailed-design-edge-rates-server). It was not predictable from reading the maps: it falls out of `templates` being create-only while the daily sweep rebuilds its own document from the code constant.

Scope added in this phase: `edge-rates-server` [#123](https://github.com/EdgeApp/edge-rates-server/pull/123), 32 inserted lines across three map files, no engine or route code.

Deferred, still:

- Currency icons, unchanged from phases 1 and 2.
- A Blockscout API key, unchanged. Transaction history still rate-limits.
- The one-time write of the platform, token-type, priority and cross-chain documents to the production `rates_settings` database, without which the five built-in tokens stay unpriced. The native ETH rate does not depend on it.
- Merging code defaults underneath the database documents in the sweep, which would retire that manual step for every future chain.

### Phase 4: review pass

A deep review of all four PRs, run before any of them landed. Two findings survived verification, and both were fixed rather than filed.

| Assumption carried since phase 1 | What the review found |
|---|---|
| Two RPC endpoints give the plugin redundancy | The fallback had gone dark. `rpc.arrowrpc.com` returns HTTP 530 (Cloudflare error 1033) and had been answering when phase 1 tested it, so the plugin was one outage away from being unable to fetch balance, nonce or block height |
| The mapping sweep updates every generated file | Two files were missing exactly the `robinhood` key. `changelly.ts` has a mapping source but no synchronizer, and `mapctl update-mappings` iterates synchronizers, so the generator can never write it; `nexchange.ts` is hand-maintained with no source file at all |

The RPC finding is the one worth generalizing. A third-party endpoint verified at integration time is not verified at merge time, and nothing in CI re-checks a hard-coded server list. The gap between the two phases was two weeks.

Scope added in this phase: no new PRs. `edge-currency-accountbased` [#1087](https://github.com/EdgeApp/edge-currency-accountbased/pull/1087) swaps the dead endpoint for `robinhood-rpc.publicnode.com`; `edge-exchange-plugins` [#483](https://github.com/EdgeApp/edge-exchange-plugins/pull/483) gets the two missing null entries.

Deferred, still: everything listed under phase 3, plus making `mapctl update-mappings` iterate the authored mapping files rather than the synchronizer list. A provider without a synchronizer cannot drift silently.

### Phase 5: the full provider audit

Phase 2 mapped four providers and recorded two exclusions. Both records turned out to be narrower than the truth, because that sweep read the providers Edge already had synchronizers for rather than probing every provider in the repo.

| Phase 2 record | What a full live probe found |
|---|---|
| "Six providers advertise the chain, only three can fill" | Six providers carry it and are mapped. Swapuz was never checked and serves native ETH plus USDG, CASHCAT, PONS and PIPEDOG |
| ChangeNow's native-ETH pair is inactive | It fills today. The chain-level mapping bet paid off with no further change |
| LetsExchange "cannot deliver gas, left unmapped" | True and beside the point. Not serving gas is not the same as not serving the chain, and its CASHCAT and ARROW pairs are unreachable while it stays unmapped |

The exclusion reasoning is the part worth keeping. "This provider cannot deliver gas" was treated as "this provider does not support the chain", and those differ: a provider that lists only tokens is still a route for those tokens, and `checkWhitelistedMainnetCodes` declines the pairs it cannot serve on its own.

CASHCAT is the asset that motivated the audit. It verifies on chain at `0x020bfc650a365f8bb26819deaabf3e21291018b4` with `name()` "Cash Cat", `symbol()` CASHCAT and `decimals()` 18, and ChangeNow and LetsExchange independently report the same address. It is NOT shipped as a built-in token here: the chain's built-in set is deliberately blue-chip and bridged assets. Adding a memecoin is an asset-listing call rather than a mapping one.

Scope added in this phase: no new PRs. `edge-exchange-plugins` [#483](https://github.com/EdgeApp/edge-exchange-plugins/pull/483) gains Swapuz and LetsExchange.

Deferred, still: everything under phase 4, plus the decision on whether CASHCAT (and the other Robinhood-native tokens the providers list) should become built-in tokens. Without one, LetsExchange's mapping is inert, since Edge has no wallet-side asset for the only pairs it serves.

### Phase 6: chain-native tokens

Phase 5 ended by asking whether the chain-native assets the swap providers carry should ship as built-in tokens, and deliberately left the call to the operator. The answer was CASHCAT, PONS and USDG. USDG already shipped in phase 1. The work is the other two, plus checking whether the exchanges need anything to reach them.

They did not. The exchange half was already satisfied by phase 5's chain mappings, for a reason worth writing down: `createEdgeIdToSwapIdMap` matches a wallet's tokens to a provider's live ticker set BY CONTRACT ADDRESS, building a throwaway token from the provider's address and asking `getTokenId` for the answer. Ticker strings never enter it. A provider calling something `cashcat` and Edge calling it `CASHCAT` cannot desynchronise. LI.FI and Rango are contract-address native for the same reason. Swapuz is the one exception, since it uses `getCodesWithTranscription` and passes Edge's `currencyCode` through unchanged, and there Edge's codes already equal Swapuz's tickers exactly.

| Token | Listed by | Quotes today |
|---|---|---|
| CASHCAT | ChangeNow, Swapuz, LetsExchange, Rango | Yes: Swapuz 0.05 ETH into 577.27, LetsExchange 0.1 ETH into 1150.94 |
| PONS | Swapuz, Rango | No: Swapuz answers "coin direction not available for market" |
| USDG | ChangeNow, Swapuz, Rango | No: Swapuz answers "withdraw not available"; ChangeNow lists it buyable but its quote endpoint needs a key |

That table is the phase's real lesson. A built-in token earns its place by letting a user hold, receive, send and price the asset, and swap availability is a separate, per-pair, provider-side fact that moves on its own. ChangeNow's native-ETH pair already demonstrated the movement, going from inactive in phase 2 to filling in phase 5 with no change on our side. Shipping PONS while no provider fills it is the same bet, and it costs a declined quote in the meantime.

Scope added in this phase: no new PRs. `edge-currency-accountbased` [#1087](https://github.com/EdgeApp/edge-currency-accountbased/pull/1087) gains CASHCAT and PONS.

Deferred, still: everything under phase 5, minus the token question this phase answered. PIPEDOG, ARROW and the tokenized equities (NVDA, SPY, AAPL) were surfaced in the phase 5 audit and were not blessed. They stay out.

### Phase 7: token parity check

A parity pass over the two sides, the app's built-in tokens and what the rates server prices. It shipped no code, because they were already aligned.

The rates PR carries explicit cross-chain entries for USDC, USDT and WBTC, the three CoinGecko does not list on this chain. Everything else it reaches through the platform mapping, and that turns out to include phase 6's additions: CoinGecko lists CASHCAT as `cash-cat` and PONS as `pons` on the `robinhood` platform, and for both it is their only platform. The daily sweep gives each its own uid mapping rather than a cross-chain entry.

Confirmed on a local instance of the rates PR rather than reasoned: every built-in token prices, along with native ETH.

```
ETH 2423.84   USDC 1   USDT 1   USDG 1   WBTC 77312
WETH 2424.22  CASHCAT 0.184152   PONS 0.132356
```

Neither direction owed anything: every token the rates PR tracks is already a built-in, and every built-in already prices.

Scope added in this phase: none.

### Phase 8: keyed transaction history

The cheese re-test of phase 7 ran two simulators on one IP and lost wallet history: Blockscout's public API allows 300 requests per minute per client IP, and past that it answered every history call with `{"message":"Too many requests…","result":null,"status":"0"}`. The engine did not recognize that reply as throttling. It never backed off, the transaction list stayed empty, one send sat at unconfirmed, and the send slider stayed blocked with "Pending Transaction" until a wallet resync. Balances were unaffected because they come from RPC.

No other Edge-held key covers chain 4663 ([Etherscan V2](#etherscan-v2)'s chain list lacks it; Blockchair, NowNodes, Amberdata and Routescan do not serve it; dRPC, QuickNode and Pocket serve RPC only), and a Blockscout Pro key is shared by every app install. The chain was enabled on the Alchemy app the user base already runs on for every other [EVM](#evm) chain. This phase added the `alchemy` network adapter and put it first, taught `EvmScanAdapter` to classify Blockscout's throttle reply as a rate limit, deployed the [eth-balance-checker](#eth-balance-checker) to the chain, and corrected the retrospective's claim that a Blockscout key would have removed the limit without a code change. Review of the first PR round caught that "Blockscout stays the source of internal transactions" was false under waterfall dispatch (Blockscout is never asked while Alchemy answers). The phase grew a `fetchInternalTxs` adapter method, a `blockscout` adapter that implements it, and the engine-side merge that folds those rows into each native-asset sync; the Alchemy adapter now asks for `internal` too and remembers when a network rejects the category.

Scope added in this phase: `AlchemyAdapter`, reusable on any Alchemy-served chain; `BlockscoutAdapter` and the `fetchInternalTxs` adapter method; the `apiKeyTemplate` helper shared with `RpcAdapter`; the balance checker at `0x8950F12786CAE64F94a02733A260ca6FecDaeD7f`.

### Phase 9: the sync that never finished

QA reported every Robinhood Chain wallet stuck at exactly 50% on both platforms, on develop and staging. The number is `makeTokenSyncTracker` arithmetic: a wallet with no enabled tokens splits its ratio evenly between balance and history, balance completed, history never did. History never completed because every native-asset pass was `partial`, and a partial pass withholds the synced flag. Every pass was partial because Alchemy rejects the `internal` category on this network. Each one asked Blockscout for internal transactions, and the chain's Blockscout instance had begun challenging the browser user agent the adapter sends. Two single points of failure in series, neither with a fallback. The freeze was permanent rather than intermittent.

The frozen ratio is not the defect. It is the engine reporting, accurately, that this chain's history is incomplete: internal transfers are how ETH arrives through a contract call here, and a wallet that silently claimed 100% would be hiding missing money movements rather than a missing progress bar. The first attempt at this phase counted a partial pass as synced and was rejected for exactly that reason; every other evmscan-backed chain withholds the pass on the same failure, and `test/ethereum/network/partialTxSync.test.ts` now pins the contract so the symptom cannot be answered that way again.

The repair is a source that answers. Restoring access to the chain's own instance was not enough: the `sec-ch-ua` client hint gets past Cloudflare, but the instance's budget had dropped to 10 requests per window. A 43-minute device run with the header fix logged zero successful internal merges against 84 direct 429s. Nothing else covers chain 4663 either, as phase 8 established, and Alchemy's `debug_traceTransaction` returns the same rows but is not an adapter method the engine asks for. This phase therefore added Blockscout's hosted API as a second server on the same adapter, keyed by a new `blockscoutApiKey` init option, with its `/v2/api?chain_id=` route extracted into `makeEvmScanUrl` and unit-tested, and its server dropped from the list on a build that has no key.

Scope added in this phase: the `sec-ch-ua` request header; `makeEvmScanUrl` and its test; the `blockscoutApiKey` init option and its branch in `getEvmScanApiKey`; the keyless server drop in the `BlockscoutAdapter` constructor and its test; `test/ethereum/network/partialTxSync.test.ts`. `edge-react-gui` carries the key in `ROBINHOOD_INIT.blockscoutApiKey`.

### Phase 10: Etherscan adds chain 4663

Etherscan's V2 API added chain 4663 on paid plans and stood up `robin.etherscan.io` as its explorer. This is the trigger [Decision 2](#decision-2-history-comes-from-alchemy-internal-transactions-from-etherscan-then-blockscout) recorded for reopening the history design.

| Item | Sketched | Shipped |
|---|---|---|
| Etherscan's role | A second internal-transaction source ahead of Blockscout | The same: an `evmscan` entry between `rpc` and `blockscout` with `internalTxsSupport: true` |
| Keyless builds | Drop `api.etherscan.io` from the adapter's server list, and leave the waterfall when that empties it | Only `fetchInternalTxs` is gated on a usable key. Dropping the server would null `fetchTxs` on chains where Etherscan is the only history source, and those wallets would show an empty history marked synced |
| Opt-in | Etherscan as an internal source for every evmscan chain | A per-config flag, so no other chain's waterfall changes |
| API keys | Not in the sketch | A key the server refuses on plan grounds, or keyless use, is left out for an hour. Blockscout instances get no key, and RPC logs name hosts only, because review found the app's keys reaching servers and logs that should not see them |
| Broadcast | Not in the sketch | A `status: "0"` envelope now fails the broadcast instead of counting as a transaction id, because the new entry put an evmscan adapter in this chain's broadcast race |
| Explorer links | `robin.etherscan.io` | The same |

Verified live on 2026-12-15: a keyless request for chain 4663 gets the plan refusal (a free-tier key gets the same reply), the adapter leaves `fetchInternalTxs` null, and `fetchBlockheight` rejects with an error that is not a `RateLimitError`. The `ROBINHOOD_INIT.etherscanApiKey` in the app's `env.json` is a paid key: with it, `txlistinternal` for chain 4663 answers `status: "1"`, and the five cases of [9. Testing](#9-testing) item 19 succeeded against the live API, keyed ones included.

Scope added in this phase: the `internalTxsSupport` config flag and its `fetchInternalTxs`; `makeTxsUpdate` and `fetchEvmScanInternalTxs` moved from `BlockscoutAdapter` up to `EvmScanAdapter`; the broadcast refusal check; the per-key plan-refusal pause and `EvmScanKeyRefusalError`; `BlockscoutAdapter.scanApiKey`; the `RpcAdapter` log redaction; the explorer links; `test/ethereum/networkAdapters/evmScanAdapter.test.ts`, `test/ethereum/network/internalTxsWaterfall.test.ts`, `test/ethereum/info/robinhoodInfo.test.ts`, `test/ethereum/networkAdapters/rpcAdapter.test.ts` and the nettest. `edge-react-gui` needs no change: its `env.json` already carries a paid key in `ROBINHOOD_INIT.etherscanApiKey`, and a build whose env has no key keeps Blockscout as the only internal source.

## 11. Decisions

### Decision 1: pluginId is `robinhood`

Chosen because Edge names chain plugins after the chain: `arbitrum`, `base`, `monad`, `sonic`, `abstract`. Nothing named `robinhood` exists in edge-react-gui, edge-exchange-plugins, edge-core-js or edge-info-server.

Rejected: `robinhoodchain`, on the theory that `bobevm`, `hyperevm` and `filecoinfevm` set a precedent for suffixing. They do not. Each of those disambiguates two chains from one project (Hyperliquid's HyperCore and HyperEVM, Filecoin's native chain and its FEVM), not a brand collision.

Rejected: `hood`, from the task title. HOOD is Robinhood's stock ticker and this chain's gas token is ETH. The ticker names nothing in the plugin.

Reopens if: Edge adds a Robinhood brokerage ramp or swap plugin. `corePlugins.ts` merges `currencyPlugins` and `swapPlugins` into one ID space, so that plugin would have to pick a different name.

### Decision 2: history comes from Alchemy, internal transactions from Etherscan then Blockscout

Chosen because Alchemy is the one keyed provider that serves the chain on a plan the user base already runs on, and its per-key quota is not shared with every other client behind an IP. Verified on `robinhood-mainnet.g.alchemy.com`: `eth_chainId` `0x1237`, `alchemy_getAssetTransfers` for `external` and `erc20` with `pageKey` pagination and `withMetadata` timestamps, `alchemy_getTokenBalances` and `alchemy_getTokenMetadata`. Internal transactions come from Etherscan's V2 API first, through the `evmscan` adapter's `fetchInternalTxs` (one `txlistinternal` call per wallet per sync), because a paid Etherscan key is a per-key quota the app already holds for other paid-only chains, and Etherscan reached the chain after [Blockscout](#blockscout)'s own instance fell to 10 requests per window. Blockscout stays behind it for internal transactions and behind Alchemy for everything else, which keeps a build with no paid Etherscan key, or a refused one, syncing.

Rejected: Etherscan in place of Blockscout. A build without a paid key would then have no internal source, and every native pass would be `partial` until a key arrived.

Rejected: Etherscan as the internal source for every `evmscan` chain by default. That would change the waterfall of every chain whose `evmscan` entry already folds internal transactions into `fetchTxs`; the `internalTxsSupport` flag keeps the change to this config.

Rejected: Routescan. `api.routescan.io/v2/network/mainnet/evm/4663` returns `chain not supported`.

Rejected: HoodScan, the second explorer `chainid.network` lists. It is a web application with no Etherscan-compatible `/api`.

Rejected: a Blockscout API key. Per-instance keys are retired; a Blockscout Pro key is shared by every app install and its free tier is about 5,000 requests per day for the whole user base.

Rejected: Alchemy's Data API `transactions/history/by-address`, which does not support this network.

Reopens if: Alchemy adds the `internal` category for this network, which the adapter would pick up on its own and which would make both scan entries pure fallbacks; or Etherscan opens chain 4663 to its free tier, which would remove the reason to keep Blockscout ahead of a keyless build.

### Decision 3: `ethBalCheckerContract` is a fresh deployment

Chosen in phase 8, reopening phase 1's "nothing is deployed to check against": `eth_getCode` returned empty for all twelve balance-checker addresses in use across Edge's [EVM](#evm) plugins. The checker was deployed. The runtime bytecode is the one the Sonic and Celo checkers hold at `0x7263…`, copied with `eth_getCode` and wrapped in a twelve-byte `CODECOPY`/`RETURN` init stub (the contract has no constructor and no immutables), and sent from a key generated for the purpose and funded by the phase's in-app test send. The address differs from `0x7263…` because that address came from a deployer key this work did not hold.

Rejected: Multicall3 at `0xcA11bde05977b3631167028862bE2a173976CA11`, which is deployed here (7,618 bytes). `RpcAdapter.fetchTokenBalances` calls `balances(address[],address[])` from the [eth-balance-checker](#eth-balance-checker) [ABI](#abi), which Multicall3 does not implement. Pointing at it would fail every call.

Rejected: leaving the checker out now that Alchemy batches token balances. Alchemy is first in the waterfall, but the checker keeps balances batched when it is unavailable, and the twelve-checker convention is what every other EVM plugin follows.

Reopens if: the deployer of `0x7263…` deploys to this chain, in which case the shared address is preferable to a one-off one.

### Decision 4: built-in token addresses come from the gateway router

Chosen because the chain's token namespace is adversarial. Deriving each address from `calculateL2TokenAddress(l1Token)` is deterministic and needs no trust in a name or holder count.

Rejected: Blockscout's token search ranked by holders. It returns a fake USDC ahead of the real one.

Rejected: shipping no built-in tokens at all. Auto-detection would eventually surface holdings, but a user bridging USDC would see an unnamed contract until then.

Reopens if: Robinhood publishes a canonical token list, which would also settle USDG without the proxy-implementation check.

### Decision 5: map only the providers that fill, and only ChangeNow on faith

Chosen because a mapped chain code is a promise the plugin will quote. LetsExchange and SwapKit advertise the chain but cannot deliver native ETH. Mapping them would produce failed quotes with no path to a filled one. ChangeNow is the exception: it lists three assets on the chain and its plugin re-reads fill availability hourly. The inactive pair is a temporary state the mapping does not have to encode.

Rejected: mapping all six advertised codes. It reads as broader support but converts a provider's marketing into a user-visible error.

Rejected: mapping only LI.FI, the provider actually used for the test. Two independent routes is what keeps the funding path alive when one is degraded, and Rango quoted a comparable rate through a different swapper.

Reopens if: Tether or another issuer bridges native liquidity that changes which providers can fill.

### Decision 6: the funding swap ran through LI.FI rather than SideShift

Chosen because SideShift is geographically blocked from this host's egress: quotes and the confirm slider render, but shift creation is denied at any amount. LI.FI and Rango are on-chain aggregators with no such gate. Competitors were disabled locally to pin the route and LI.FI won it.

Rejected: routing the test through SideShift to exercise the map's first entry. Its mapping is verified by its live pair endpoint quoting both directions; executing through it needs non-US egress the environment does not have.

Reopens if: a non-US egress path becomes available, which would let the SideShift leg be exercised end to end.

### Decision 7: register the chain, leave the sweep's merge semantics alone

Chosen because the two changes have very different blast radii. Registering `robinhood` touches only rows keyed by that pluginId. Making the sweep merge code defaults underneath the database documents changes how every chain and every provider resolves its configuration, and it would ship inside a change whose stated purpose is to add one chain. The registration also fully fixes the reported bug on its own, since the native ETH rate self-propagates.

Rejected: making the merge change here to avoid the manual database write. It is the more complete fix and it is probably correct, but a reviewer evaluating a one-chain registration is not being asked to evaluate a config-resolution change, and the two would land or revert together.

Rejected: pricing the five built-in tokens through `constantrates` to sidestep the platform document. That hard-codes values that must then be maintained by hand, and it would leave the chain's 534 CoinGecko-listed assets, which are the tokenized equities the chain exists for, still unpriced.

Reopens if: a second chain hits the same wall, which would make the asymmetry a pattern rather than an instance and justify its own change.

## 12. Glossary

### Arbitrum Nitro

The rollup software Arbitrum One runs, and the base for the Orbit / Dedicated Blockchain product this chain is built on. It executes EVM bytecode natively and posts compressed transaction batches to Ethereum. In this design its presence is what makes `arbitrumRollupParams` the right fee configuration. See [Arbitrum Nitro documentation](https://docs.arbitrum.io/how-arbitrum-works/inside-arbitrum-nitro).

### ABI

Application Binary Interface: the JSON description of a contract's functions and their argument types, which a client uses to encode a call. Two contracts can occupy the same address role while implementing different ABIs, which is why Multicall3 cannot stand in for eth-balance-checker here. See [the Solidity ABI specification](https://docs.soliditylang.org/en/latest/abi-spec.html).

### Blockscout

An open-source blockchain explorer that exposes an Etherscan-compatible REST API at `/api`. Here it is the fallback for internal transactions and transaction history, configured as the plugin's `blockscout` adapter. Its `proxy` and `gastracker` modules are absent on this deployment. See [Blockscout API documentation](https://docs.blockscout.com/devs/apis/rpc).

### Etherscan V2

Etherscan's multichain API: one origin, `api.etherscan.io/v2/api`, with the chain picked by a `chainid` parameter and one key across chains. Here it is the first source for internal transactions, configured as the plugin's `evmscan` adapter, and `robin.etherscan.io` is the explorer the wallet links to. Chain 4663 needs a paid plan. See [Etherscan V2 documentation](https://docs.etherscan.io/etherscan-v2) and the [supported chain list](https://api.etherscan.io/v2/chainlist).

### ERC-1967 proxy

A standard storage layout for upgradeable contracts: the proxy holds state and delegates execution to an implementation address kept at a fixed storage slot. USDG on this chain is one, which is how its implementation contract could be read and identified. See [EIP-1967](https://eips.ethereum.org/EIPS/eip-1967).

### EVM

Ethereum Virtual Machine: the execution environment Ethereum defines for smart contracts. A chain that runs it unmodified can reuse Ethereum's addresses, signatures and tooling, which is why this whole plugin is configuration rather than new engine code. See [the Ethereum documentation](https://ethereum.org/en/developers/docs/evm/).

### eth-balance-checker

A helper contract that returns many token balances for many addresses in a single call. Edge's `RpcAdapter` uses it when a chain has one deployed, to avoid one RPC round trip per token. None is deployed here. See [the contract](https://github.com/wbobeirne/eth-balance-checker).

### NodeInterface

A virtual Arbitrum precompile at `0x00000000000000000000000000000000000000C8`. It is not a deployed contract. `eth_getCode` returns empty for it, but `eth_call` against it works and `gasEstimateL1Component` reports the L1 data-posting component of a transaction's cost. See [Arbitrum gas estimation](https://docs.arbitrum.io/build-decentralized-apps/how-to-estimate-gas).

### JSON-RPC

The request format Ethereum nodes answer on, carrying methods like `eth_getBalance` and `eth_call` over HTTP POST. Edge's `RpcAdapter` speaks it to the two servers this plugin configures, and it is the transport for everything except transaction history. See [the Ethereum JSON-RPC specification](https://ethereum.org/en/developers/docs/apis/json-rpc/).

### OP Stack

Optimism's rollup framework, used by Base, opBNB and others. Its fee model differs from Arbitrum's: the L1 component comes from a `GasPriceOracle` contract rather than a NodeInterface call, which is why `optimismRollup` is the wrong flag for this chain. See [OP Stack documentation](https://docs.optimism.io/stack/getting-started).

## 13. References

- [Robinhood Chain documentation](https://docs.robinhood.com/chain/)
- [Connecting to Robinhood Chain](https://docs.robinhood.com/chain/connecting), the source for chain ID, RPC and explorer URLs
- [Robinhood Chain protocol contracts](https://docs.robinhood.com/chain/protocol-contracts), the source for the gateway router and [NodeInterface](#nodeinterface) addresses
- [chainid.network chain registry](https://chainid.network/chains.json), the source for the second RPC endpoint

## 14. Post-implementation retrospective

### Estimate vs. actuals

| Item | Expected | Actual |
|---|---|---|
| Files changed | 3 in accountbased, 6 in gui | 3 and 6, plus 19 in exchange-plugins (17 of them generated) |
| New engine code | none | none, config and mappings only |
| Chain params from docs | all | all but the token addresses, which the docs do not list |
| Swap support | none expected | three providers, reached by mapping alone |
| Exchange rates | one rates-server entry | seven entries across four documents, in a fourth repo |
| Rate fix reaching production | one deploy | one deploy for native ETH, plus a manual database write for tokens |

### Where this document was wrong or silent

1. [5. Detailed design](#5-detailed-design-edge-currency-accountbased) originally carried Arbitrum One's `addressQueryLookbackBlocks: 480` with a "~2 minutes" comment copied from that plugin. On a 96ms block time that is 46 seconds. The constant is a re-scan overlap. Too small a value narrows the window that absorbs indexer lag. Corrected to 1250 before the first PR.
2. Nothing anticipated the token-imitation problem. The first pass would have read addresses off [Blockscout](#blockscout)'s token list, which ranks a fake USDC above the real one by holder count.
3. The largest error was the non-goal itself. "No Edge swap provider quotes chain 4663" was inferred from the chain being absent in Edge's own provider maps and never checked against a provider API, and a deferred send was justified with an L1-bridge argument that a four-minute in-app swap made moot. The absence of a chain in a mapping file says nothing about the provider; only the provider's endpoint does. Any future chain integration should query the provider discovery endpoints before writing down what swap support exists.
4. The document assumed a working balance implies a working fiat display. It does not: the rates server keys on pluginId. A new chain reads `$0` everywhere until it is registered there, and the exchange scene turns that zero into a "High Price Impact" warning that looks like a routing fault.
5. Having identified the rates gap, phase 2 then described it as one entry to add and called it cosmetic. Both were wrong. It is seven entries across four documents, and only some of them reach a running server, because `templates` are create-only while the daily sweep rebuilds its own document from the code constant. Editing a default in a server repo is not the same as changing that server's behavior, and which of the two you get depends on whether an engine rewrites the document.
6. Nothing re-checks the hard-coded RPC server list after integration. Phase 1 verified both endpoints answering, and by phase 4 one of them was dead. A server list is external state that decays, not configuration that stays true, and only a review that actually called the endpoints would have caught it.
7. The provider survey was scoped to the providers with synchronizers, and the document then wrote its result down as a fact about all providers. Swapuz has served this chain, native ETH included, the whole time and was simply never asked. A survey's coverage is part of its finding, and "six providers advertise the chain" should have read "six of the thirteen we probed".
8. Phase 10's first draft said a build without `etherscanApiKey` throws `Missing etherscanApiKey` on every call. It does not: the app's `env.json` fills an unset key with `''`, `getEvmScanApiKey` throws only on a missing one, and the adapter sends keyless requests, which Etherscan answers on this chain with the same plan refusal a free-tier key gets. The one-hour pause covers keyless use for that reason.
9. Phase 10's first pass also recorded that no paid key was available and left the keyed nettest cases unrun. The key the app's `env.json` already carries for `ROBINHOOD_INIT` was paid and answered for chain 4663. Checking the key a build ships before calling one absent would have run those cases, and the in-app drive, on the first pass.

### What held

The plugin needed no engine changes in phases 1 through 7. `arbitrumRollupParams`, `supportsEIP1559` and the `evmscan` adapter's existing Blockscout branch covered the chain as configured. The claim that no rate-limit handling had to be written did not hold: the HTTP 429 path raises `RateLimitError`, but Blockscout's per-IP throttle answers HTTP 200 with the text in `message`, which nothing classified until phase 8.

### Verification highlights

- Phase 10: `robin.etherscan.io/address/<addr>` and `/tx/<hash>` render in a browser with no key, and a keyless `api.etherscan.io` request for chain 4663 got the plan refusal on 2026-12-15. With the app's paid key all five nettest cases passed, and on the iOS simulator the synced wallet's address and transaction links opened `robin.etherscan.io`.
- Block rate measured on the live chain: 626 blocks in 60.2 seconds, 96ms per block.
- The rates fix was verified by first reproducing the bug locally rather than only observing it fixed. Stripping `robinhood` out of a freshly seeded database and watching the patched server still return nothing is what established that the stored document beats the code default, and therefore that a deploy alone would not have been enough. Confirming a fix without first reproducing the failure in the same harness would have credited the deploy with a change the daily sweep actually makes.
- The cross-chain remap was proven with sentinels rather than market data, because market data cannot distinguish a working remap from a coincidence: Robinhood Chain USDC reading `$1.00` looks identical whether it resolved through Ethereum's USDC or through some unrelated stablecoin match. Seeding 111.111, 222.222 and 333.333 on the Ethereum keys only, then reading them back off the Robinhood Chain token ids, leaves no other path they could have come from. The unmapped-address control rules out a fallthrough.
- The in-app frame proves the fix but no same-session "before" frame is possible. The app caches rates. Pointing it back at production and relaunching still rendered the local server's `$1,877`. The before state is established by the production API returning no `rate` field, which is reproducible by anyone, not by a screenshot.
- In-app balance `0.000000019866 ETH` matches `eth_getBalance` returning `0x4a01b1a80` for the imported address.
- The funding swap delivered 6248511112300593 wei against a quoted 0.006243 ETH, slightly above quote, and the app rendered the figure to the wei once the engine's next balance poll landed. The poll is the lag to expect after any receive: the balance arrived on chain before the wallet scene showed it, and no resync was needed.
- The send's destination was the `abandon abandon … about` test vector, whose private key is public. It was credited by the transaction above and drained to zero shortly after. A destination-balance delta is not a usable check there. The transaction receipt is.
- The public Blockscout instance returns HTTP 429 after a small number of requests from one egress address and recovers after about three minutes. During this run the simulator's own polling and the verification probes competed for that budget. The transaction list was verified by forcing the response instead: `fetchGetEtherscan` was temporarily stubbed to return the address's two real rows, leaving the cleaner, `processEvmScanTransaction` and the list component untouched. The stub was reverted afterwards.
- Its v2 API (`/api/v2/addresses/<addr>/transactions`) has a SEPARATE quota from the Etherscan-compatible `/api` and answered while the latter was still returning 429. That is where the real row data above came from. No Edge-held provider key covered chain 4663 at the time: [Etherscan V2](#etherscan-v2) does not serve it, the dRPC key is deactivated account-wide, nowNodes and quiknode have no endpoint for it, and Alchemy supported the network but answered `ROBINHOOD_MAINNET is not enabled for this app`. This retrospective originally concluded that enabling the Alchemy app, or a Blockscout API key, would remove the limit without a code change. Neither was true: per-instance Blockscout keys are retired and a Pro key is shared across every install, and Alchemy's history API is `alchemy_getAssetTransfers`, not an Etherscan-compatible `txlist`. Using it needed the adapter phase 8 added.
