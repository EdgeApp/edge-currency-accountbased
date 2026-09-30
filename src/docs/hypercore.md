# HyperCore network notes

HyperCore is the native ledger of Hyperliquid. It is not an EVM chain: balances and history come from an HTTP info API, and sends are signed EIP-712 messages posted to an exchange API. HyperEVM (chain 999) runs beside it. One private key has the same address on both.

## Balances

- `spotClearinghouseState` returns `total` and `hold` per token. Open orders hold part of the total. The wallet reports `total - hold`.
- If the info API fails, balances come from the balance checker contract on HyperEVM.
- HYPE is the wallet's own currency. It also has a spot token id, which the plugin refuses as a custom token.

## Fees

Ordinary transfers are free. Two kinds of transfer are not.

| Transfer | Fee | Paid in |
|---|---|---|
| To an account that does not exist yet | 1 dollar token | The first of USDC, USDT0 and USDH that can cover it |
| HYPE to HyperEVM | None | |
| Any other token to HyperEVM | 200,000 gas at the HyperEVM gas price | HYPE. Without enough HYPE, a dollar token pays for itself at the HYPE price |

<!-- tdd-code-fingerprint: 8a9a57d4d3ef880cc374005a904a032e2bdb9889 -->

`preTransferCheck` reports the first fee and whether the destination is sanctioned. The engine estimates the second with twice the current gas price.

When HyperEVM activates an account, the recipient pays the activation fee out of the transfer. The ledger shows it as an `accountActivationGas` update with the same hash.

## Moving tokens to HyperEVM

Each token has one system address. HYPE uses `0x2222222222222222222222222222222222222222`. Every other token uses `0x20`, then zeros, then its token index in hex. The engine refuses to send a token to another token's system address, because the token would be lost. It also refuses tokens with no linked contract.

The linked contract can have fewer decimals than HyperCore (`evm_extra_wei_decimals`). The engine refuses amounts the contract cannot hold, and rounds the maximum down.

## History

Two queries make up the history, each with its own saved cursor.

- `userNonFundingLedgerUpdates` has transfers, staking moves and moves to and from the perp balance.
- `userFillsByTime` has trades. The API keeps the 10,000 most recent fills. An account that trades heavily has gaps in its older history.

Fills on spot pairs become one transaction per token, grouped by hash. Perp fills are skipped. Some rows have an all-zero hash. Those get a txid built from the time, plus the trade id for fills.

## Stand-in txids

The exchange API does not return a transaction hash. After a send, the engine looks for the nonce in the ledger. If the entry is not there yet, the transaction gets the txid `hypercore-nonce-<nonce>`, and history keeps using it for that nonce. `otherParams.explorerPath` then holds the real hash.

A swap provider submits the transfers it asks the wallet to sign. `signMessage` reserves the same txid for those, and swap plugins must save them under it.
