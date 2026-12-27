/**
 * Live contract test: the batch a refresh sends about pending EVM sends.
 *
 * Service: the Ethereum plugin's own JSON-RPC servers, except those that need
 * a key.
 * Env vars: none.
 * Catalog: "Missing, rate-limited or unpaid API keys": a server that refuses
 * the batch gives way to the next one, as it does in the engine.
 */
import { assert } from 'chai'
import { asArray, asEither, asNull, asObject, asString } from 'cleaners'
import { randomBytes } from 'crypto'
import { EdgeTransaction } from 'edge-core-js/types'
import { describe, it } from 'mocha'
import fetch from 'node-fetch'
import { base16 } from 'rfc4648'

import { hexToDecimal, normalizeAddress } from '../../src/common/utils'
import type { EthereumEngine } from '../../src/ethereum/EthereumEngine'
import { currencyInfo } from '../../src/ethereum/info/ethereumInfo'
import { NetworkAdapterConfig } from '../../src/ethereum/networkAdapters/networkAdapterTypes'
import {
  RpcAdapter,
  RpcAdapterConfig
} from '../../src/ethereum/networkAdapters/RpcAdapter'
import {
  makeMinedSend,
  makePendingBatches,
  readPendingReply
} from '../../src/ethereum/pendingTxs'
import { fakeLog } from '../fake/fakeLog'

type EngineFetch = EthereumEngine['engineFetch']

// Far enough back that every server has the block and its receipts:
const BLOCKS_BACK = 5

const asBlockTx = asObject({
  from: asString,
  hash: asString,
  nonce: asString,
  to: asEither(asNull, asString)
})
const asBlockReply = asObject({
  result: asObject({ transactions: asArray(asBlockTx) })
})

describe('pending send lookup', function () {
  this.timeout(60000)

  it('tells a mined transaction from an unknown one', async function () {
    const bodies: string[] = []
    const adapter = makeAdapter(bodies)

    const { blockHeight: height = 0 } = await adapter.fetchBlockheight()
    const blockNumber = height - BLOCKS_BACK
    const block = await adapter.multicastRpc('eth_getBlockByNumber', [
      `0x${blockNumber.toString(16)}`,
      true
    ])
    const [mined] = asBlockReply(block.result).result.transactions
    assert.isDefined(mined, 'the block has a transaction')

    const nonceUsed = hexToDecimal(mined.nonce)
    const unknownTxid = base16.stringify(randomBytes(32)).toLowerCase()
    const [batch] = makePendingBatches(
      [
        { txid: normalizeAddress(mined.hash), nonceUsed },
        // No account gets this far, so the nonce counts as free:
        { txid: unknownTxid, nonceUsed: '1000000000000' }
      ],
      mined.from
    )
    const { result, server } = await adapter.batchMulticastRpc(batch.requests)
    const { accountNonce, outcomes } = readPendingReply(batch.sends, result)
    console.log(
      `${server}: ${mined.hash} nonce ${nonceUsed} of ${accountNonce}`,
      JSON.stringify(outcomes)
    )

    const [minedOutcome, unknownOutcome] = outcomes
    assert.isAbove(Number(accountNonce), Number(nonceUsed))
    assert.equal(unknownOutcome.type, 'lost')
    if (minedOutcome.type !== 'mined' && minedOutcome.type !== 'failed') {
      throw new Error(`The mined transaction reads as ${minedOutcome.type}`)
    }
    const { receipt } = minedOutcome
    assert.equal(receipt.blockHeight, blockNumber)

    const row = makeMinedSend(makeRow(mined), receipt)
    assert.equal(row.blockHeight, blockNumber)
    assert.match(row.networkFee, /^[1-9]\d*$/, 'a fee')

    for (const body of bodies) {
      assert.notInclude(body, 'eth_sendRawTransaction')
    }
  })
})

function makeAdapter(bodies: string[]): RpcAdapter {
  const engineFetch: EngineFetch = async (url, opts) => {
    bodies.push(String(opts?.body))
    return (await fetch(url, opts as any)) as unknown as Awaited<
      ReturnType<EngineFetch>
    >
  }
  const { chainParams, networkAdapterConfigs } =
    currencyInfo.defaultSettings?.otherSettings
  const config = networkAdapterConfigs.find(
    (config: NetworkAdapterConfig): config is RpcAdapterConfig =>
      config.type === 'rpc'
  )
  const engine = {
    currencyInfo,
    engineFetch,
    error: () => undefined,
    initOptions: {},
    log: fakeLog,
    networkInfo: { chainParams },
    warn: () => undefined
  } as unknown as EthereumEngine
  // The adapter leaves out the servers whose key is missing:
  return new RpcAdapter(engine, { ...config })
}

/** The row `saveTx` would have kept for a transaction from a block. */
function makeRow(mined: ReturnType<typeof asBlockTx>): EdgeTransaction {
  return {
    blockHeight: 0,
    currencyCode: 'ETH',
    date: 0,
    isSend: true,
    memos: [],
    nativeAmount: '0',
    networkFee: '0',
    networkFees: [],
    otherParams: {
      from: [mined.from],
      to: [mined.to ?? ''],
      gas: '21000',
      gasPrice: '0',
      gasUsed: '0',
      isFromMakeSpend: true,
      nonceUsed: hexToDecimal(mined.nonce)
    },
    ourReceiveAddresses: [],
    signedTx: '',
    tokenId: null,
    txid: mined.hash,
    walletId: ''
  }
}
