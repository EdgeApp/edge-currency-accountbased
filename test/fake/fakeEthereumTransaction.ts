import { EdgeTransaction } from 'edge-core-js/types'

/** A signed Ethereum transaction, ready for `broadcastTx`. */
export const fakeEthereumTransaction: EdgeTransaction = {
  blockHeight: 0,
  currencyCode: 'ETH',
  date: 1,
  isSend: true,
  memos: [],
  nativeAmount: '-1000',
  networkFee: '21000',
  networkFees: [],
  ourReceiveAddresses: [],
  signedTx: '0x02f8',
  tokenId: null,
  txid: '0xabcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
  walletId: 'test-wallet'
}
