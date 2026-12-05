import {
  Address,
  Cell,
  MessageRelaxed,
  SendMode,
  WalletContractV4,
  WalletContractV5R1
} from '@ton/ton'

import { TonWalletContract } from './tonTypes'

export interface TonTransferArgs {
  seqno: number
  secretKey: Buffer
  messages: MessageRelaxed[]
  sendMode: SendMode
}

/**
 * The parts of a wallet contract the engine uses,
 * which every supported contract has.
 */
export interface TonWallet {
  readonly address: Address
  readonly init: { code: Cell; data: Cell }
  readonly createTransfer: (args: TonTransferArgs) => Cell
}

/**
 * Builds the wallet contract for a public key,
 * on workchain 0, where user wallets live.
 */
export function makeTonWallet(
  walletContract: TonWalletContract,
  publicKey: Buffer
): TonWallet {
  switch (walletContract) {
    case 'v4r2': {
      const wallet = WalletContractV4.create({ workchain: 0, publicKey })
      return {
        address: wallet.address,
        init: wallet.init,
        createTransfer: args => wallet.createTransfer(args)
      }
    }
    case 'v5r1': {
      const wallet = WalletContractV5R1.create({ publicKey })
      return {
        address: wallet.address,
        init: wallet.init,
        createTransfer: args => wallet.createTransfer(args)
      }
    }
  }
}
