import { assert } from 'chai'
import { asNumber, asObject, asString } from 'cleaners'
import {
  EdgeCorePluginOptions,
  EdgeCurrencyPlugin,
  EdgeSpendInfo,
  EdgeToken,
  EdgeTransaction,
  JsonObject,
  makeFakeIo
} from 'edge-core-js'
import { recoverTypedSignature_v4 } from 'eth-sig-util'
import { before, beforeEach, describe, it } from 'mocha'

import { EthereumTools } from '../../src/ethereum/EthereumTools'
import { ethereum } from '../../src/ethereum/info/ethereumInfo'
import { hyperevm } from '../../src/ethereum/info/hyperEvmInfo'
import {
  decimalToNative,
  HyperCoreEngine,
  nativeToDecimal
} from '../../src/hypercore/HyperCoreEngine'
import { hypercore } from '../../src/hypercore/hypercoreInfo'
import { HyperCoreTools } from '../../src/hypercore/HyperCoreTools'
import {
  asHyperCoreWalletOtherData,
  asLedgerUpdate,
  HyperCoreLedgerUpdate,
  HyperCoreUserFill
} from '../../src/hypercore/hypercoreTypes'
import { expectRejection } from '../expectRejection'
import { fakeLog } from '../fake/fakeLog'

const MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const MNEMONIC_KEY =
  '1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727'
const MNEMONIC_ADDRESS = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'

const OTHER_ADDRESS = '0xe96d37d2dd7b70834d6a0e9c419f3028f0f5a7f3'

const HYPE = '0d01dc56dcaaca66ad901c959b4011ec'
const USDC = '6d1e7cde53ba9467b783cb7c530ce054'
const UBTC = '8f254b963e8468305d409b33aa137c67'
const USDH = '54e00a5988577cb0b0c9ab0cb6ef7f4b'

/** The system addresses that move each token to HyperEVM. */
const HYPE_BRIDGE = '0x2222222222222222222222222222222222222222'
const USDC_BRIDGE = '0x2000000000000000000000000000000000000000'
const UBTC_BRIDGE = '0x20000000000000000000000000000000000000c5'

const fakeIo = makeFakeIo()
const opts: EdgeCorePluginOptions = {
  infoPayload: {},
  initOptions: {},
  io: fakeIo,
  log: fakeLog,
  nativeIo: {},
  pluginDisklet: fakeIo.disklet
}
const plugin: EdgeCurrencyPlugin = hypercore(opts)

const asPublicKeys = asObject({ publicKey: asString })

/**
 * Mirrors the key renaming in edge-core-js `makeSplitWalletInfo`, which is
 * not exported: `<network>Key` becomes the new network's key and every other
 * key is copied as-is.
 */
function splitKeys(
  keys: JsonObject,
  fromType: string,
  toType: string
): JsonObject {
  const fromName = fromType.replace(/wallet:/, '').replace('-', '')
  const toName = toType.replace(/wallet:/, '').replace('-', '')
  const out: JsonObject = {}
  for (const key of Object.keys(keys)) {
    out[key === fromName + 'Key' ? toName + 'Key' : key] = keys[key]
  }
  return out
}

describe('HyperCore tools', function () {
  let tools: HyperCoreTools
  before(async function () {
    tools = (await plugin.makeCurrencyTools()) as HyperCoreTools
  })

  it('derives mnemonic keys on the Ethereum path', async function () {
    const keys = await tools.importPrivateKey(MNEMONIC)
    assert.deepEqual(keys, {
      hypercoreMnemonic: MNEMONIC,
      hypercoreKey: MNEMONIC_KEY
    })
    const { publicKey } = await tools.derivePublicKey({
      id: 'id',
      type: 'wallet:hypercore',
      keys
    })
    assert.equal(publicKey, MNEMONIC_ADDRESS)
  })

  it('imports a raw key with or without 0x', async function () {
    assert.deepEqual(await tools.importPrivateKey(`0x${MNEMONIC_KEY}`), {
      hypercoreKey: MNEMONIC_KEY
    })
    assert.deepEqual(await tools.importPrivateKey(MNEMONIC_KEY), {
      hypercoreKey: MNEMONIC_KEY
    })
    await expectRejection(tools.importPrivateKey('not a key'))
  })

  it('normalizes token ids', async function () {
    const tokenId = await tools.getTokenId({
      currencyCode: 'USDC',
      displayName: 'USDC',
      denominations: [{ name: 'USDC', multiplier: '100000000' }],
      networkLocation: { contractAddress: `0x${USDC.toUpperCase()}` }
    })
    assert.equal(tokenId, USDC)
    await expectRejection(
      tools.getTokenId({
        currencyCode: 'BAD',
        displayName: 'BAD',
        denominations: [{ name: 'BAD', multiplier: '1' }],
        networkLocation: { contractAddress: '0x1234' }
      })
    )
    // The wallet already holds HYPE as its own currency:
    await expectRejection(
      tools.getTokenId({
        currencyCode: 'HYPE',
        displayName: 'HYPE',
        denominations: [{ name: 'HYPE', multiplier: '100000000' }],
        networkLocation: { contractAddress: `0x${HYPE}` }
      })
    )
    assert.deepEqual(
      await tools.getTokenDetails({ contractAddress: `0x${HYPE}` }),
      []
    )
  })

  it('looks up custom tokens, but never HYPE', async function () {
    const tools = (await plugin.makeCurrencyTools()) as HyperCoreTools
    const row = (name: string, index: number, tokenId: string): object => ({
      name,
      index,
      tokenId: `0x${tokenId}`,
      weiDecimals: 5,
      evmContract: null
    })
    const PURR = 'c1fb593aeffbeb02f85e0308e9956a90'
    const lookup: any = Object.assign(Object.create(tools), {
      getSpotMeta: async () => ({
        tokens: [row('PURR', 1, PURR), row('HYPE', 150, HYPE)],
        universe: []
      })
    })
    const [purr] = await lookup.getTokenDetails({ contractAddress: PURR })
    assert.equal(purr.currencyCode, 'PURR')
    assert.equal(purr.denominations[0].multiplier, '100000')
    // The app edits every field as text, so a number would crash its form:
    assert.deepEqual(purr.networkLocation, { contractAddress: `0x${PURR}` })
    assert.equal(await lookup.getTokenId(purr), PURR)
    assert.deepEqual(
      await lookup.getTokenLocation({
        ...purr,
        networkLocation: { contractAddress: PURR }
      }),
      {
        contractAddress: `0x${PURR}`,
        name: 'PURR',
        index: 1,
        weiDecimals: 5
      }
    )

    assert.deepEqual(
      await lookup.getTokenDetails({ contractAddress: HYPE }),
      []
    )
    await expectRejection(
      lookup.getTokenId({
        ...purr,
        networkLocation: { contractAddress: HYPE }
      }),
      'Error: ErrorInvalidContractAddress'
    )
  })

  it('tells an unknown token from a failed lookup', async function () {
    const lookup: any = Object.assign(Object.create(tools), {
      getSpotMeta: async () => ({ tokens: [], universe: [] })
    })
    const token: EdgeToken = {
      currencyCode: 'CUSTOM',
      displayName: 'Custom',
      denominations: [{ name: 'CUSTOM', multiplier: '100000' }],
      networkLocation: { contractAddress: `0x${'11'.repeat(16)}` }
    }
    assert.equal(await lookup.getTokenLocation(token), undefined)
    lookup.getSpotMeta = async () => {
      throw new Error('offline')
    }
    await expectRejection(lookup.getTokenLocation(token), 'Error: offline')
  })

  /** Tools with one server, which gives this answer. */
  const makeServedTools = async (
    status: number,
    body: string
  ): Promise<HyperCoreTools> => {
    const served: any = await plugin.makeCurrencyTools()
    served.io = {
      ...fakeIo,
      fetch: async () => ({
        ok: status === 200,
        status,
        json: async () => JSON.parse(body),
        text: async () => body
      })
    }
    return served
  }

  it('reports what a HyperEVM server refused', async function () {
    const served = await makeServedTools(
      200,
      '{"jsonrpc":"2.0","id":1,"error":{"code":-32005,"message":"rate limited"}}'
    )
    await expectRejection(
      served.fetchEvmGasPrice(),
      'Error: HyperEVM eth_gasPrice error -32005: rate limited'
    )
  })

  it('stops waiting for a reply whose body stalls', async function () {
    this.timeout(15000)
    const served: any = await plugin.makeCurrencyTools()
    served.io = {
      ...fakeIo,
      fetch: async () => ({
        ok: true,
        status: 200,
        text: async () => await new Promise(() => {})
      })
    }
    const error = await served
      .postExchange({ action: {}, nonce: 1, signature: {} })
      .catch((error: unknown) => error)
    assert.include(String(error), 'timed out')
  })

  it('tells a refused transfer from an unknown outcome', async function () {
    const signedTx: any = { action: {}, nonce: 1, signature: {} }
    const refused = await makeServedTools(422, 'bad request')
    assert.deepEqual(await refused.postExchange(signedTx), {
      status: 'err',
      response: '422 bad request'
    })
    for (const status of [408, 502]) {
      const unknown = await makeServedTools(status, 'x'.repeat(1000))
      const error: any = await unknown
        .postExchange(signedTx)
        .catch(error => error)
      assert.instanceOf(error, Error)
      assert.isBelow(error.message.length, 300)
    }
  })

  it('parses and encodes addresses', async function () {
    const parsed = await tools.parseUri(OTHER_ADDRESS)
    assert.equal(
      parsed.publicAddress,
      '0xE96D37D2DD7b70834d6A0E9C419f3028F0f5A7F3'
    )
    await expectRejection(tools.parseUri('0x1234'))
    assert.equal(
      await tools.encodeUri({ publicAddress: OTHER_ADDRESS }),
      OTHER_ADDRESS
    )
  })
})

describe('HyperCore wallet splitting', function () {
  it('offers HyperEVM and HyperCore as splits of each other only', async function () {
    const coreTools = (await plugin.makeCurrencyTools()) as HyperCoreTools
    const evmTools = (await hyperevm(opts).makeCurrencyTools()) as EthereumTools
    const ethTools = (await ethereum(opts).makeCurrencyTools()) as EthereumTools
    const walletInfo = { id: 'id', type: 'wallet:hypercore', keys: {} }

    assert.deepEqual(await coreTools.getSplittableTypes(walletInfo), [
      'wallet:hyperevm'
    ])
    const evmTypes = await evmTools.getSplittableTypes(walletInfo)
    assert.include(evmTypes, 'wallet:hypercore')
    assert.include(evmTypes, 'wallet:ethereum')
    const ethTypes = await ethTools.getSplittableTypes(walletInfo)
    assert.notInclude(ethTypes, 'wallet:hypercore')
  })

  it('keeps the address when splitting either way', async function () {
    const coreTools = (await plugin.makeCurrencyTools()) as HyperCoreTools
    const evmTools = (await hyperevm(opts).makeCurrencyTools()) as EthereumTools

    // HyperEVM to HyperCore, from a mnemonic wallet:
    const evmKeys = await evmTools.importPrivateKey(MNEMONIC)
    const toCore = await coreTools.derivePublicKey({
      id: 'id',
      type: 'wallet:hypercore',
      keys: splitKeys(evmKeys, 'wallet:hyperevm', 'wallet:hypercore')
    })
    assert.equal(toCore.publicKey, MNEMONIC_ADDRESS)
    // Core leaves the phrase under its old name:
    assert.equal(
      await coreTools.getDisplayPrivateKey({
        id: 'id',
        type: 'wallet:hypercore',
        keys: splitKeys(evmKeys, 'wallet:hyperevm', 'wallet:hypercore')
      }),
      MNEMONIC
    )

    // HyperCore to HyperEVM, from a mnemonic wallet and a raw key:
    for (const input of [MNEMONIC, MNEMONIC_KEY]) {
      const coreKeys = await coreTools.importPrivateKey(input)
      const toEvm = asPublicKeys(
        await evmTools.derivePublicKey({
          id: 'id',
          type: 'wallet:hyperevm',
          keys: splitKeys(coreKeys, 'wallet:hypercore', 'wallet:hyperevm')
        })
      )
      // EVM tools only checksum addresses derived from a mnemonic:
      assert.equal(
        toEvm.publicKey.toLowerCase(),
        MNEMONIC_ADDRESS.toLowerCase()
      )
    }
  })
})

describe('HyperCore amounts', function () {
  it('converts between API decimals and native units', function () {
    assert.equal(
      decimalToNative('16793.47860483', '100000000'),
      '1679347860483'
    )
    assert.equal(decimalToNative('1.0', '100000000'), '100000000')
    assert.equal(decimalToNative('0.0001', '100000000'), '10000')
    assert.equal(decimalToNative('0', '100000'), '0')
    assert.equal(decimalToNative('1.234567891', '100000000'), '123456789')
    assert.equal(nativeToDecimal('10000', '100000000'), '0.0001')
    assert.equal(nativeToDecimal('100000000', '100000000'), '1')
    assert.equal(nativeToDecimal('150000000', '100000000'), '1.5')
  })
})

/** Only the members the tested engine methods reach through `this`. */
const makeEngine = async (
  added: EdgeTransaction[],
  unresolvedNonces: { [nonce: string]: string } = {}
): Promise<HyperCoreEngine> => {
  const tools = (await plugin.makeCurrencyTools()) as HyperCoreTools
  return Object.assign(Object.create(HyperCoreEngine.prototype), {
    address: MNEMONIC_ADDRESS.toLowerCase(),
    allTokensMap: tools.builtinTokens,
    currencyInfo: plugin.currencyInfo,
    engineOn: true,
    error: () => {},
    lastNonce: 0,
    log: fakeLog,
    networkInfo: tools.networkInfo,
    otherData: {
      ledgerCursor: 0,
      fillCursor: 0,
      newestRows: {},
      historyTokenIds: [],
      ledgerSkippedAt: 0,
      unresolvedNonces
    },
    customLocations: new Map(),
    problems: new Map(),
    settledNonces: new Set(),
    txIdMap: {},
    walletId: 'wallet',
    walletInfo: { keys: { publicKey: MNEMONIC_ADDRESS } },
    addTransaction: (_tokenId: unknown, tx: EdgeTransaction) => added.push(tx),
    saveWalletLoop: async () => {},
    getCurrencyCode: (tokenId: string | null) =>
      tokenId == null
        ? plugin.currencyInfo.currencyCode
        : tools.builtinTokens[tokenId]?.currencyCode,
    sendTransactionEvents: () => {},
    transactionEvents: [],
    warn: () => {}
  })
}

/** Answers from fixed data, with a HyperEVM gas price of 0.1 gwei. */
const fakeTools = (
  tools: HyperCoreTools,
  replies: { [type: string]: (body: any) => unknown } = {}
): object => ({
  fetchEvmGasPrice: async () => '100000000',
  fetchInfo: async (body: any, cleaner: (raw: unknown) => unknown) => {
    const allReplies: { [type: string]: (body: any) => unknown } = {
      allMids: () => ({ '@107': '70' }),
      preTransferCheck: () => ({ fee: '0.0', isSanctioned: false }),
      ...replies
    }
    const reply = allReplies[body.type]
    if (reply == null) throw new Error(`Unexpected request ${body.type}`)
    return cleaner(reply(body))
  },
  getSpotMeta: async () => ({
    tokens: [
      {
        name: 'USDC',
        index: 0,
        tokenId: `0x${USDC}`,
        weiDecimals: 8,
        evmContract: { address: '0x', evm_extra_wei_decimals: -2 }
      },
      {
        name: 'HYPE',
        index: 150,
        tokenId: `0x${HYPE}`,
        weiDecimals: 8,
        evmContract: null
      },
      {
        name: 'UBTC',
        index: 197,
        tokenId: `0x${UBTC}`,
        weiDecimals: 10,
        evmContract: { address: '0x', evm_extra_wei_decimals: -2 }
      }
    ],
    universe: []
  }),
  getTokenLocation: async (token?: EdgeToken) => {
    if (token == null) return tools.networkInfo.nativeToken
    if (token.currencyCode === 'UBTC') {
      return { name: 'UBTC', contractAddress: `0x${UBTC}`, index: 197 }
    }
    return await tools.getTokenLocation(token)
  }
})

/** Collects what an engine logs. */
const watchLog = (engine: any): string[] => {
  const lines: string[] = []
  const write =
    (level: string) =>
    (...args: unknown[]): void => {
      lines.push(`${level}: ${args.map(String).join(' ').trim()}`)
    }
  engine.log = Object.assign(write('info'), {
    warn: write('warn'),
    error: write('error')
  })
  return lines
}

const tokenIdsByName = new Map<string, string | null>([
  ['HYPE', null],
  ['USDC', USDC]
])

const addLedgerUpdates = (
  engine: HyperCoreEngine,
  rows: HyperCoreLedgerUpdate[],
  tokenIds: Map<string, string | null>
): void => {
  engine.addHistoryEntries(engine.parseLedgerUpdates(rows), tokenIds)
}

const addFills = (
  engine: HyperCoreEngine,
  rows: HyperCoreUserFill[],
  pairs: Map<string, string[]>,
  tokenIds: Map<string, string | null>
): void => {
  engine.addHistoryEntries(engine.parseFills(rows, pairs), tokenIds)
}

const updates = (...deltas: object[]): HyperCoreLedgerUpdate[] =>
  deltas.map(delta => ({ time: 1790637521000, hash: '0xabc123', delta }))

describe('HyperCore ledger history', function () {
  it('splits an activation fee paid in another token', async function () {
    const added: EdgeTransaction[] = []
    const engine = await makeEngine(added)
    addLedgerUpdates(
      engine,
      updates({
        type: 'send',
        user: MNEMONIC_ADDRESS.toLowerCase(),
        destination: OTHER_ADDRESS,
        sourceDex: 'spot',
        destinationDex: 'spot',
        token: 'HYPE',
        amount: '0.0001',
        fee: '1.0',
        nativeTokenFee: '0.0',
        nonce: 1790637520677,
        feeToken: 'USDC'
      }),
      tokenIdsByName
    )

    assert.equal(added.length, 2)
    const [hype, usdc] = added
    assert.equal(hype.tokenId, null)
    assert.equal(hype.nativeAmount, '-10000')
    assert.equal(hype.networkFee, '0')
    assert.deepEqual(hype.networkFees, [
      { tokenId: USDC, nativeAmount: '100000000' }
    ])
    assert.equal(usdc.tokenId, USDC)
    assert.equal(usdc.nativeAmount, '-100000000')
    assert.equal(usdc.networkFee, '100000000')
    assert.equal(hype.txid, '0xabc123')
    assert.equal(usdc.txid, '0xabc123')
  })

  it('folds a fee in the sent token into the amount', async function () {
    const added: EdgeTransaction[] = []
    addLedgerUpdates(
      await makeEngine(added),
      updates({
        type: 'spotTransfer',
        user: MNEMONIC_ADDRESS.toLowerCase(),
        destination: OTHER_ADDRESS,
        token: 'USDC',
        amount: '5.0',
        fee: '1.0',
        nativeTokenFee: '0.0',
        feeToken: 'USDC',
        nonce: 1
      }),
      tokenIdsByName
    )
    assert.equal(added.length, 1)
    assert.equal(added[0].nativeAmount, '-600000000')
    assert.equal(added[0].networkFee, '100000000')
  })

  it('records receives without fees', async function () {
    const added: EdgeTransaction[] = []
    addLedgerUpdates(
      await makeEngine(added),
      updates({
        type: 'spotTransfer',
        user: OTHER_ADDRESS,
        destination: MNEMONIC_ADDRESS.toLowerCase(),
        token: 'HYPE',
        amount: '2.5',
        fee: '1.0',
        nativeTokenFee: '0.0',
        feeToken: 'USDC'
      }),
      tokenIdsByName
    )
    assert.equal(added.length, 1)
    assert.equal(added[0].nativeAmount, '250000000')
    assert.equal(added[0].isSend, false)
    assert.deepEqual(added[0].networkFees, [])
  })

  it('skips transfers that never touch the spot balance', async function () {
    const added: EdgeTransaction[] = []
    const engine = await makeEngine(added)
    // Incoming to our perp balance:
    addLedgerUpdates(
      engine,
      updates({
        type: 'send',
        user: OTHER_ADDRESS,
        destination: MNEMONIC_ADDRESS.toLowerCase(),
        sourceDex: 'spot',
        destinationDex: '',
        token: 'USDC',
        amount: '8.8',
        fee: '0.0',
        nativeTokenFee: '0.0',
        nonce: 3633293,
        feeToken: ''
      }),
      tokenIdsByName
    )
    // Perp activity this wallet does not model:
    addLedgerUpdates(
      engine,
      updates({ type: 'deposit', usdc: '10.0' }),
      tokenIdsByName
    )
    assert.equal(added.length, 0)
  })

  it('treats staking and perp moves as spot sends and receives', async function () {
    const added: EdgeTransaction[] = []
    const engine = await makeEngine(added)
    addLedgerUpdates(
      engine,
      updates({
        type: 'cStakingTransfer',
        token: 'HYPE',
        amount: '50.0',
        isDeposit: true
      }),
      tokenIdsByName
    )
    addLedgerUpdates(
      engine,
      updates({ type: 'accountClassTransfer', usdc: '3.0', toPerp: false }),
      tokenIdsByName
    )
    assert.equal(added[0].nativeAmount, '-5000000000')
    assert.equal(added[1].tokenId, USDC)
    assert.equal(added[1].nativeAmount, '300000000')
  })

  it('gives staking transfers with a zero hash their own txids', async function () {
    const added: EdgeTransaction[] = []
    const engine = await makeEngine(added)
    for (const time of [1757954062072, 1757954118077]) {
      addLedgerUpdates(
        engine,
        [
          {
            time,
            hash: `0x${'0'.repeat(64)}`,
            delta: {
              type: 'cStakingTransfer',
              token: 'HYPE',
              amount: '1.0',
              isDeposit: false
            }
          }
        ],
        tokenIdsByName
      )
    }
    assert.deepEqual(
      added.map(tx => tx.txid),
      ['hypercore-ledger-1757954062072', 'hypercore-ledger-1757954118077']
    )
  })

  it('reads the ledger again for a token it has not covered', async function () {
    const engine: any = await makeEngine([])
    const cover = (...tokenIds: Array<string | null>): [number, string[]] => {
      engine.otherData.ledgerCursor = 5
      engine.otherData.fillCursor = 5
      engine.coverTokens(tokenIds)
      const { fillCursor, historyTokenIds, ledgerCursor } = engine.otherData
      assert.equal(fillCursor, ledgerCursor)
      return [ledgerCursor, historyTokenIds]
    }
    assert.deepEqual(cover(null, USDC), [0, [USDC]])
    assert.deepEqual(cover(null, USDC), [5, [USDC]])
    assert.deepEqual(cover(null, USDC, UBTC), [0, [USDC, UBTC]])
    // Entries for a removed token are skipped until it comes back:
    assert.deepEqual(cover(null, USDC), [5, [USDC]])
    assert.deepEqual(cover(null, USDC, UBTC), [0, [USDC, UBTC]])
  })

  it('logs which updates it could not read', async function () {
    const engine: any = await makeEngine([])
    const lines = watchLog(engine)
    const time = 1790637521000
    addLedgerUpdates(
      engine,
      [
        { time, hash: '0x1', delta: { type: 'send', amount: 5 } },
        { time, hash: '0x2', delta: { type: 'accountActivationGas' } },
        { time, hash: '0x3', delta: { type: 'deposit' } }
      ],
      tokenIdsByName
    )
    assert.equal(lines.length, 1)
    assert.match(
      lines[0],
      /^warn: Skipped 2 ledger update rows: 0x1 at 1790637521000, 0x2 at 1790637521000: TypeError/
    )
    assert.equal(engine.otherData.ledgerSkippedAt, time)

    // A resync reads the same rows again, which are not news any more:
    engine.otherData.ledgerSkippedAt = 0
    addLedgerUpdates(
      engine,
      [{ time, hash: '0x1', delta: { type: 'send', amount: 5 } }],
      tokenIdsByName
    )
    engine.otherData.ledgerSkippedAt = 0
    addLedgerUpdates(
      engine,
      [{ time, hash: '0x1', delta: { type: 'send', amount: 5 } }],
      tokenIdsByName
    )
    assert.equal(lines.length, 2)
    assert.equal(engine.otherData.ledgerSkippedAt, time)
  })

  it('saves a skipped row without a time only once', async function () {
    const engine: any = await makeEngine([])
    const row = { hash: '0x1', error: new Error('bad row') }
    engine.skipLedgerRows('ledger update', [row])
    assert.isAtLeast(engine.otherData.ledgerSkippedAt, Date.now())
    assert.isTrue(engine.walletLocalDataDirty)

    engine.walletLocalDataDirty = false
    engine.skipLedgerRows('ledger update', [row])
    assert.isFalse(engine.walletLocalDataDirty)
  })

  it('keeps the stand-in txid of an unresolved broadcast', async function () {
    const added: EdgeTransaction[] = []
    addLedgerUpdates(
      await makeEngine(added, { '42': 'hypercore-nonce-42' }),
      updates({
        type: 'spotTransfer',
        user: MNEMONIC_ADDRESS.toLowerCase(),
        destination: OTHER_ADDRESS,
        token: 'HYPE',
        amount: '1.0',
        nonce: 42
      }),
      tokenIdsByName
    )
    assert.equal(added[0].txid, 'hypercore-nonce-42')
    // The app links to the real hash:
    assert.equal(added[0].otherParams?.explorerPath, '0xabc123')
  })

  it('reuses the stand-in txid of a relayed swap', async function () {
    const added: EdgeTransaction[] = []
    const engine = await makeEngine(added)
    await HyperCoreEngine.prototype.saveTx.call(engine, {
      ...added[0],
      txid: 'hypercore-nonce-77'
    } as unknown as EdgeTransaction)
    addLedgerUpdates(
      engine,
      updates({
        type: 'send',
        user: MNEMONIC_ADDRESS.toLowerCase(),
        destination: OTHER_ADDRESS,
        sourceDex: 'spot',
        destinationDex: '',
        token: 'USDC',
        amount: '15.0',
        usdcValue: '15.0',
        fee: '0.0',
        nativeTokenFee: '0.0',
        nonce: 77,
        feeToken: 'USDC'
      }),
      tokenIdsByName
    )
    assert.equal(added[1].txid, 'hypercore-nonce-77')
  })
})

describe('HyperCore signing', function () {
  it('signs a spotSend that recovers to the wallet address', async function () {
    const engine = await makeEngine([])
    const edgeTx: EdgeTransaction = {
      blockHeight: 0,
      currencyCode: 'HYPE',
      date: 0,
      isSend: true,
      memos: [],
      nativeAmount: '-10000',
      networkFee: '0',
      networkFees: [],
      otherParams: {
        destination: OTHER_ADDRESS,
        token: `HYPE:0x${HYPE}`,
        amount: '0.0001'
      },
      ourReceiveAddresses: [],
      signedTx: '',
      tokenId: null,
      txid: '',
      walletId: 'wallet'
    }

    await HyperCoreEngine.prototype.signTx.call(engine, edgeTx, {
      hypercoreKey: MNEMONIC_KEY
    })
    const { action, nonce, signature } = JSON.parse(edgeTx.signedTx)
    assert.equal(action.type, 'spotSend')
    assert.equal(action.signatureChainId, '0xa4b1')
    assert.equal(nonce, action.time)

    const recovered = recoverTypedSignature_v4({
      data: {
        domain: {
          name: 'HyperliquidSignTransaction',
          version: '1',
          chainId: 42161,
          verifyingContract: '0x0000000000000000000000000000000000000000'
        },
        types: {
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' }
          ],
          'HyperliquidTransaction:SpotSend': [
            { name: 'hyperliquidChain', type: 'string' },
            { name: 'destination', type: 'string' },
            { name: 'token', type: 'string' },
            { name: 'amount', type: 'string' },
            { name: 'time', type: 'uint64' }
          ]
        },
        primaryType: 'HyperliquidTransaction:SpotSend',
        message: {
          hyperliquidChain: 'Mainnet',
          destination: OTHER_ADDRESS,
          token: `HYPE:0x${HYPE}`,
          amount: '0.0001',
          time: action.time
        }
      },
      sig: `${signature.r}${signature.s.slice(2)}${signature.v.toString(16)}`
    })
    assert.equal(recovered, MNEMONIC_ADDRESS.toLowerCase())
  })

  it('signs a sendAsset when the spend names a destination dex', async function () {
    const engine = await makeEngine([])
    const edgeTx: EdgeTransaction = {
      blockHeight: 0,
      currencyCode: 'USDC',
      date: 0,
      isSend: true,
      memos: [],
      nativeAmount: '-500000000',
      networkFee: '0',
      networkFees: [],
      otherParams: {
        destination: OTHER_ADDRESS,
        token: `USDC:0x${USDC}`,
        amount: '5',
        destinationDex: ''
      },
      ourReceiveAddresses: [],
      signedTx: '',
      tokenId: USDC,
      txid: '',
      walletId: 'wallet'
    }

    await HyperCoreEngine.prototype.signTx.call(engine, edgeTx, {
      hypercoreKey: MNEMONIC_KEY
    })
    const { action, nonce, signature } = JSON.parse(edgeTx.signedTx)
    assert.deepEqual(action, {
      type: 'sendAsset',
      hyperliquidChain: 'Mainnet',
      signatureChainId: '0xa4b1',
      destination: OTHER_ADDRESS,
      sourceDex: 'spot',
      destinationDex: '',
      token: `USDC:0x${USDC}`,
      amount: '5',
      fromSubAccount: '',
      nonce
    })

    const recovered = recoverTypedSignature_v4({
      data: {
        domain: {
          name: 'HyperliquidSignTransaction',
          version: '1',
          chainId: 42161,
          verifyingContract: '0x0000000000000000000000000000000000000000'
        },
        types: {
          EIP712Domain: [
            { name: 'name', type: 'string' },
            { name: 'version', type: 'string' },
            { name: 'chainId', type: 'uint256' },
            { name: 'verifyingContract', type: 'address' }
          ],
          'HyperliquidTransaction:SendAsset': [
            { name: 'hyperliquidChain', type: 'string' },
            { name: 'destination', type: 'string' },
            { name: 'sourceDex', type: 'string' },
            { name: 'destinationDex', type: 'string' },
            { name: 'token', type: 'string' },
            { name: 'amount', type: 'string' },
            { name: 'fromSubAccount', type: 'string' },
            { name: 'nonce', type: 'uint64' }
          ]
        },
        primaryType: 'HyperliquidTransaction:SendAsset',
        message: {
          hyperliquidChain: 'Mainnet',
          destination: OTHER_ADDRESS,
          sourceDex: 'spot',
          destinationDex: '',
          token: `USDC:0x${USDC}`,
          amount: '5',
          fromSubAccount: '',
          nonce
        }
      },
      sig: `${signature.r}${signature.s.slice(2)}${signature.v.toString(16)}`
    })
    assert.equal(recovered, MNEMONIC_ADDRESS.toLowerCase())
  })

  it('signs typed data that recovers to the wallet address', async function () {
    const engine = await makeEngine([])
    const typedData = {
      domain: {
        name: 'RelayNonceMapping',
        version: '2',
        chainId: 1,
        verifyingContract: '0x0000000000000000000000000000000000000000'
      },
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' }
        ],
        NonceMapping: [
          { name: 'chainId', type: 'string' },
          { name: 'wallet', type: 'address' },
          { name: 'depositor', type: 'address' },
          { name: 'id', type: 'bytes32' },
          { name: 'nonce', type: 'uint256' }
        ]
      },
      primaryType: 'NonceMapping' as const,
      message: {
        chainId: 'hyperliquid',
        wallet: MNEMONIC_ADDRESS,
        depositor: MNEMONIC_ADDRESS,
        id: `0x${'11'.repeat(32)}`,
        nonce: 1790745002682
      }
    }

    const sig = await HyperCoreEngine.prototype.signMessage.call(
      engine,
      JSON.stringify(typedData),
      { hypercoreKey: MNEMONIC_KEY },
      { otherParams: { typedData: true } }
    )
    assert.equal(
      recoverTypedSignature_v4({ data: typedData, sig }),
      MNEMONIC_ADDRESS.toLowerCase()
    )

    const signMapping = async (
      domain: object,
      message: object,
      types: object = typedData.types
    ): Promise<string> =>
      await HyperCoreEngine.prototype.signMessage.call(
        engine,
        JSON.stringify({
          ...typedData,
          types,
          domain: { ...typedData.domain, ...domain },
          message: { ...typedData.message, ...message }
        }),
        { hypercoreKey: MNEMONIC_KEY },
        { otherParams: { typedData: true } }
      )
    await signMapping({}, { wallet: MNEMONIC_ADDRESS.toLowerCase() })
    await expectRejection(
      signMapping({}, { wallet: OTHER_ADDRESS }),
      'Error: HyperCoreEngine: nonce mapping is for another wallet'
    )
    await expectRejection(
      signMapping({}, { depositor: OTHER_ADDRESS }),
      'Error: HyperCoreEngine: nonce mapping is for another wallet'
    )
    await expectRejection(
      signMapping({ name: 'OtherNonceMapping' }, {}),
      'Error: HyperCoreEngine: nonce mapping is for another network'
    )
    await expectRejection(
      signMapping({ chainId: 42161 }, {}),
      'Error: HyperCoreEngine: nonce mapping is for another network'
    )
    await expectRejection(
      signMapping({}, { chainId: 'ethereum' }),
      'Error: HyperCoreEngine: nonce mapping is for another network'
    )
    // A signed struct without the wallet field binds the nonce to no one:
    await expectRejection(
      signMapping(
        {},
        {},
        {
          ...typedData.types,
          NonceMapping: typedData.types.NonceMapping.filter(
            field => field.name !== 'wallet'
          )
        }
      ),
      'Error: HyperCoreEngine: unexpected NonceMapping types'
    )
    await expectRejection(
      signMapping({}, {}, { ...typedData.types, Extra: [] }),
      'Error: HyperCoreEngine: unexpected NonceMapping types'
    )

    await expectRejection(
      HyperCoreEngine.prototype.signMessage.call(
        engine,
        JSON.stringify({
          ...typedData,
          primaryType: 'HyperliquidTransaction:ApproveAgent'
        }),
        { hypercoreKey: MNEMONIC_KEY },
        { otherParams: { typedData: true } }
      ),
      'Error: HyperCoreEngine: signMessage() does not sign HyperliquidTransaction:ApproveAgent'
    )
    await expectRejection(
      HyperCoreEngine.prototype.signMessage.call(
        engine,
        JSON.stringify({ ...typedData, primaryType: 'constructor', types: {} }),
        { hypercoreKey: MNEMONIC_KEY },
        { otherParams: { typedData: true } }
      ),
      'Error: HyperCoreEngine: signMessage() does not sign constructor'
    )
    await expectRejection(
      HyperCoreEngine.prototype.signMessage.call(
        engine,
        '0x1234',
        { hypercoreKey: MNEMONIC_KEY },
        {}
      ),
      'Error: HyperCoreEngine: signMessage() only signs typed data'
    )
  })

  it('signs a swap provider sendAsset only within our limits', async function () {
    const engine: any = await makeEngine([])
    const tools = (await plugin.makeCurrencyTools()) as HyperCoreTools
    engine.tools = fakeTools(tools)
    const lookup: { lookupError?: Error } = {}
    engine.getLocations = async () => ({
      locations: new Map([
        [null, tools.networkInfo.nativeToken],
        [USDC, { name: 'USDC', contractAddress: `0x${USDC}`, index: 0 }]
      ]),
      ...lookup
    })
    engine.getSpendable = (tokenId: string | null) =>
      tokenId === USDC ? '500000000' : '0'

    // Shaped like the relay deposit in a live LI.FI HyperCore quote:
    const typedData = {
      domain: {
        name: 'HyperliquidSignTransaction',
        version: '1',
        chainId: 42161,
        verifyingContract: '0x0000000000000000000000000000000000000000'
      },
      types: {
        EIP712Domain: [
          { name: 'name', type: 'string' },
          { name: 'version', type: 'string' },
          { name: 'chainId', type: 'uint256' },
          { name: 'verifyingContract', type: 'address' }
        ],
        'HyperliquidTransaction:SendAsset': [
          { name: 'hyperliquidChain', type: 'string' },
          { name: 'destination', type: 'string' },
          { name: 'sourceDex', type: 'string' },
          { name: 'destinationDex', type: 'string' },
          { name: 'token', type: 'string' },
          { name: 'amount', type: 'string' },
          { name: 'fromSubAccount', type: 'string' },
          { name: 'nonce', type: 'uint64' }
        ]
      },
      primaryType: 'HyperliquidTransaction:SendAsset' as const,
      message: {
        type: 'sendAsset',
        hyperliquidChain: 'Mainnet',
        signatureChainId: '0xa4b1',
        destination: OTHER_ADDRESS,
        sourceDex: 'spot',
        destinationDex: '',
        token: `USDC:0x${USDC}`,
        amount: '3',
        fromSubAccount: '',
        nonce: 1790768607173
      }
    }
    const sign = async (domain: object, message: object): Promise<string> =>
      await HyperCoreEngine.prototype.signMessage.call(
        engine,
        JSON.stringify({
          ...typedData,
          domain: { ...typedData.domain, ...domain },
          message: { ...typedData.message, ...message }
        }),
        { hypercoreKey: MNEMONIC_KEY },
        { otherParams: { typedData: true } }
      )

    const sig = await sign({}, {})
    assert.equal(
      recoverTypedSignature_v4({ data: typedData, sig }),
      MNEMONIC_ADDRESS.toLowerCase()
    )
    // History may show the transfer before the swap is saved:
    assert.deepEqual(engine.otherData.unresolvedNonces, {
      '1790768607173': 'hypercore-nonce-1790768607173'
    })
    await sign({}, { amount: '5' })
    await sign({ chainId: 999 }, {})
    await expectRejection(
      sign({}, { destination: HYPE_BRIDGE }),
      `Error: HyperCoreEngine: ${HYPE_BRIDGE} does not accept USDC`
    )

    await expectRejection(
      sign({ chainId: 1 }, {}),
      'Error: HyperCoreEngine: sendAsset is for another network'
    )
    await expectRejection(
      sign({}, { hyperliquidChain: 'Testnet' }),
      'Error: HyperCoreEngine: sendAsset is for another network'
    )
    await expectRejection(
      HyperCoreEngine.prototype.signMessage.call(
        engine,
        JSON.stringify({
          ...typedData,
          types: {
            ...typedData.types,
            'HyperliquidTransaction:SendAsset': typedData.types[
              'HyperliquidTransaction:SendAsset'
            ].filter(field => field.name !== 'destination')
          }
        }),
        { hypercoreKey: MNEMONIC_KEY },
        { otherParams: { typedData: true } }
      ),
      'Error: HyperCoreEngine: unexpected HyperliquidTransaction:SendAsset types'
    )
    await expectRejection(
      sign({}, { fromSubAccount: OTHER_ADDRESS }),
      'Error: HyperCoreEngine: sendAsset must spend our spot balance'
    )
    await expectRejection(
      sign({}, { sourceDex: '' }),
      'Error: HyperCoreEngine: sendAsset must spend our spot balance'
    )
    await expectRejection(
      sign({}, { sourceDex: 'xyz' }),
      'Error: HyperCoreEngine: sendAsset must spend our spot balance'
    )
    await expectRejection(
      sign({}, { destination: 'nope' }),
      'Error: InvalidPublicAddressError'
    )
    const errorName = async (promise: Promise<unknown>): Promise<string> =>
      await promise.then(
        () => 'resolved',
        (error: Error) => error.name
      )
    assert.equal(
      await errorName(sign({}, { destination: MNEMONIC_ADDRESS })),
      'SpendToSelfError'
    )
    assert.equal(
      await errorName(sign({}, { amount: '5.00000001' })),
      'InsufficientFundsError'
    )
    await sign({}, { amount: '4.500000000' })
    await expectRejection(
      sign({}, { amount: '-5' }),
      'Error: HyperCoreEngine: invalid sendAsset amount -5'
    )
    await expectRejection(
      sign({}, { amount: '4.000000001' }),
      'Error: HyperCoreEngine: invalid sendAsset amount 4.000000001'
    )
    await expectRejection(
      sign({}, { token: 'PURR:0xc1fb593aeffbeb02f85e0308e9956a90' }),
      'Error: HyperCoreEngine: unknown sendAsset token PURR:0xc1fb593aeffbeb02f85e0308e9956a90'
    )
    lookup.lookupError = new Error('offline')
    await expectRejection(
      sign({}, { token: 'PURR:0xc1fb593aeffbeb02f85e0308e9956a90' }),
      'Error: offline'
    )
  })
})

describe('HyperCore spending', function () {
  const NEW_ADDRESS = '0x00000000000000000000000000000000000000aa'
  const SANCTIONED = '0x00000000000000000000000000000000000000bb'

  const makeSpender = async (
    spendable: Array<[string | null, string]>
  ): Promise<any> => {
    const tools = (await plugin.makeCurrencyTools()) as HyperCoreTools
    const engine: any = await makeEngine([])
    engine.tools = fakeTools(tools, {
      preTransferCheck: ({ user }) => ({
        fee: user === NEW_ADDRESS ? '1.0' : '0.0',
        isSanctioned: user === SANCTIONED
      })
    })
    // A finished balance read lists every token, held or not:
    const totals = new Map<string | null, string>([
      ...[null, ...Object.keys(tools.builtinTokens)].map(
        (tokenId): [string | null, string] => [tokenId, '0']
      ),
      ...spendable
    ])
    engine.spotBalances = new Map(
      [...totals].map(([tokenId, total]) => [tokenId, { total, hold: '0' }])
    )
    engine.makeSpendCheck = (edgeSpendInfo: EdgeSpendInfo) => ({
      edgeSpendInfo,
      currencyCode: engine.getCurrencyCode(edgeSpendInfo.tokenId),
      skipChecks: edgeSpendInfo.skipChecks
    })
    return engine
  }
  const spend = (
    tokenId: string | null,
    publicAddress: string,
    nativeAmount: string = '0'
  ): EdgeSpendInfo => ({
    tokenId,
    spendTargets: [{ publicAddress, nativeAmount }]
  })
  const errorOf = async (promise: Promise<unknown>): Promise<any> =>
    await promise.then(
      () => assert.fail('expected a rejection'),
      (error: unknown) => error
    )

  it('sends for free to an existing account', async function () {
    const engine = await makeSpender([[null, '300']])
    assert.equal(
      await engine.getMaxSpendable(spend(null, OTHER_ADDRESS)),
      '300'
    )
    const tx = await engine.makeSpend(spend(null, OTHER_ADDRESS, '300'))
    assert.equal(tx.nativeAmount, '-300')
    assert.equal(tx.networkFee, '0')
    assert.deepEqual(tx.networkFees, [])
  })

  it('refuses a sanctioned destination', async function () {
    const engine = await makeSpender([[null, '300']])
    await expectRejection(
      engine.makeSpend(spend(null, SANCTIONED, '1')),
      'Error: HyperCore does not allow transfers to this address'
    )
  })

  it('charges the activation fee in a dollar token', async function () {
    const engine = await makeSpender([
      [null, '300'],
      [USDC, '500000000']
    ])
    const hype = await engine.makeSpend(spend(null, NEW_ADDRESS, '300'))
    assert.equal(hype.nativeAmount, '-300')
    assert.equal(hype.networkFee, '0')
    assert.deepEqual(hype.networkFees, [
      { tokenId: USDC, nativeAmount: '100000000' }
    ])
    assert.equal(
      await engine.getMaxSpendable(spend(USDC, NEW_ADDRESS)),
      '400000000'
    )
    const usdc = await engine.makeSpend(spend(USDC, NEW_ADDRESS, '400000000'))
    assert.equal(usdc.nativeAmount, '-500000000')
    assert.equal(usdc.networkFee, '100000000')

    const error = await errorOf(
      engine.makeSpend(spend(USDC, NEW_ADDRESS, '400000001'))
    )
    assert.equal(error.name, 'InsufficientFundsError')
    assert.equal(error.tokenId, USDC)
  })

  it('names the sent token when it can pay the fee itself', async function () {
    const engine = await makeSpender([[USDH, '500000000']])
    const error = await errorOf(
      engine.makeSpend(spend(USDH, NEW_ADDRESS, '500000000'))
    )
    assert.equal(error.name, 'InsufficientFundsError')
    assert.equal(error.tokenId, USDH)
    assert.equal(error.networkFee, '100000000')
  })

  it('moves HYPE to HyperEVM for free', async function () {
    const engine = await makeSpender([[null, '300']])
    const tx = await engine.makeSpend(spend(null, HYPE_BRIDGE, '300'))
    assert.equal(tx.nativeAmount, '-300')
    assert.deepEqual(tx.networkFees, [])
  })

  it('pays HYPE to move a token to HyperEVM', async function () {
    const engine = await makeSpender([
      [null, '4000'],
      [USDC, '500000099']
    ])
    // HyperEVM USDC has two decimals fewer:
    assert.equal(
      await engine.getMaxSpendable(spend(USDC, USDC_BRIDGE)),
      '500000000'
    )
    const tx = await engine.makeSpend(spend(USDC, USDC_BRIDGE, '500000000'))
    assert.equal(tx.nativeAmount, '-500000000')
    assert.equal(tx.networkFee, '0')
    // Twice 200000 gas at 0.1 gwei:
    assert.equal(tx.parentNetworkFee, '4000')
    assert.deepEqual(tx.networkFees, [{ tokenId: null, nativeAmount: '4000' }])
    await expectRejection(
      engine.makeSpend(spend(USDC, USDC_BRIDGE, '499999999')),
      'Error: HyperCoreEngine: the amount has more decimals than HyperEVM holds'
    )
  })

  it('pays USDC to move USDC to HyperEVM without HYPE', async function () {
    const engine = await makeSpender([
      [null, '3999'],
      [USDC, '500000000']
    ])
    // 0.00004 HYPE at $70 is $0.0028:
    assert.equal(
      await engine.getMaxSpendable(spend(USDC, USDC_BRIDGE)),
      '499720000'
    )
    const tx = await engine.makeSpend(spend(USDC, USDC_BRIDGE, '499720000'))
    assert.equal(tx.networkFee, '280000')
    assert.equal(tx.nativeAmount, '-500000000')
  })

  it('sends the max amount when the gas price moves', async function () {
    const engine = await makeSpender([[USDC, '500000000']])
    let gasPrice = 100000000
    engine.tools.fetchEvmGasPrice = async () => {
      gasPrice *= 2
      return String(gasPrice)
    }
    const max = await engine.getMaxSpendable(spend(USDC, USDC_BRIDGE))
    const tx = await engine.makeSpend(spend(USDC, USDC_BRIDGE, max))
    assert.equal(tx.nativeAmount, '-500000000')
  })

  it('builds a transaction it cannot pay for when checks are off', async function () {
    const engine = await makeSpender([])
    engine.spotBalances = new Map()
    const skip = (address: string): EdgeSpendInfo => ({
      ...spend(USDC, address, '100'),
      skipChecks: true
    })
    const toSelf = await engine.makeSpend(skip(MNEMONIC_ADDRESS))
    assert.equal(toSelf.nativeAmount, '-100')
    const toNew = await engine.makeSpend(skip(NEW_ADDRESS))
    assert.equal(toNew.networkFees.length, 1)

    const error = await errorOf(
      engine.makeSpend(spend(USDC, MNEMONIC_ADDRESS, '100'))
    )
    assert.equal(error.name, 'SpendToSelfError')
  })

  it('refuses a malformed destination dex', async function () {
    const engine = await makeSpender([[null, '300']])
    await errorOf(
      engine.makeSpend({
        ...spend(null, OTHER_ADDRESS, '1'),
        otherParams: { destinationDex: 5 }
      })
    )
  })

  it('needs HYPE to move other tokens to HyperEVM', async function () {
    const engine = await makeSpender([[UBTC, '500000000']])
    engine.allTokensMap = {
      ...engine.allTokensMap,
      [UBTC]: {
        currencyCode: 'UBTC',
        displayName: 'Unit Bitcoin',
        denominations: [{ name: 'UBTC', multiplier: '10000000000' }],
        networkLocation: { contractAddress: `0x${UBTC}` }
      }
    }
    engine.getCurrencyCode = () => 'UBTC'
    const error = await errorOf(
      engine.makeSpend(spend(UBTC, UBTC_BRIDGE, '100'))
    )
    assert.equal(error.name, 'InsufficientFundsError')
    assert.equal(error.tokenId, null)
    assert.equal(error.networkFee, '4000')
  })

  it('refuses a system address that would lose the token', async function () {
    const engine = await makeSpender([
      [null, '4000'],
      [USDC, '500000000']
    ])
    for (const [tokenId, address, name] of [
      [USDC, HYPE_BRIDGE, 'USDC'],
      [USDC, UBTC_BRIDGE, 'USDC'],
      [null, USDC_BRIDGE, 'HYPE'],
      // HYPE has its own address, not the one its index would give:
      [null, '0x2000000000000000000000000000000000000096', 'HYPE']
    ] as const) {
      await expectRejection(
        engine.makeSpend(spend(tokenId, address, '100')),
        `Error: HyperCoreEngine: ${address} does not accept ${name}`
      )
    }
    // An ordinary address may also start with 0x20:
    await engine.makeSpend(
      spend(USDC, '0x2000000000005b1a4c9ce6b1a5a16cd37b52f5a1', '100')
    )
  })
})

describe('HyperCore broadcast', function () {
  const signedTx = JSON.stringify({
    action: {
      type: 'spotSend',
      hyperliquidChain: 'Mainnet',
      signatureChainId: '0xa4b1',
      destination: OTHER_ADDRESS,
      token: `HYPE:0x${HYPE}`,
      amount: '1',
      time: 42
    },
    nonce: 42,
    signature: { r: '0x01', s: '0x02', v: 27 }
  })
  const broadcast = async (
    postExchange: () => unknown,
    ledger: HyperCoreLedgerUpdate[] | (() => never),
    prepare: (engine: any) => void = () => {}
  ): Promise<{ engine: any; tx: EdgeTransaction; out: EdgeTransaction }> => {
    const engine: any = await makeEngine([])
    engine.tools = {
      postExchange: async () => postExchange(),
      fetchInfo: async ({ startTime }: any) =>
        Array.isArray(ledger)
          ? ledger.filter(row => row.time >= startTime)
          : ledger()
    }
    prepare(engine)
    const tx: EdgeTransaction = {
      blockHeight: 0,
      currencyCode: 'HYPE',
      date: 0,
      isSend: true,
      memos: [],
      nativeAmount: '-100000000',
      networkFee: '0',
      networkFees: [],
      ourReceiveAddresses: [],
      signedTx,
      tokenId: null,
      txid: '',
      walletId: 'wallet'
    }
    const out = await HyperCoreEngine.prototype.broadcastTx.call(engine, tx)
    return { engine, tx, out }
  }
  const sent = updates({
    type: 'spotTransfer',
    user: MNEMONIC_ADDRESS.toLowerCase(),
    destination: OTHER_ADDRESS,
    token: 'HYPE',
    amount: '1.0',
    nonce: 42
  })
  const accepted = { status: 'ok', response: { type: 'default' } }

  it('returns the same transaction with its ledger hash', async function () {
    const { engine, out, tx } = await broadcast(() => accepted, sent)
    assert.equal(out, tx)
    assert.equal(tx.txid, '0xabc123')
    assert.deepEqual(engine.otherData.unresolvedNonces, {})
  })

  it('finds a transfer whose reply was lost', async function () {
    const { tx } = await broadcast(() => {
      throw new Error('timeout')
    }, sent)
    assert.equal(tx.txid, '0xabc123')
  })

  it('finds a transfer dated before the nonce of a fast clock', async function () {
    const { tx } = await broadcast(
      () => accepted,
      sent.map(row => ({ ...row, time: 42 - 60 * 60 * 1000 }))
    )
    assert.equal(tx.txid, '0xabc123')
  })

  it('saves the stand-in txid before the transfer is out', async function () {
    const steps: string[] = []
    const { tx } = await broadcast(
      () => {
        steps.push('post')
        return accepted
      },
      sent,
      engine => {
        engine.saveWalletLoop = async () => {
          steps.push(...Object.keys(engine.otherData.unresolvedNonces))
          throw new Error('storage is full')
        }
      }
    )
    assert.deepEqual(steps, ['42', 'post'])
    assert.equal(tx.txid, '0xabc123')
  })

  it('looks only at new ledger rows on each try', async function () {
    this.timeout(10000)
    const startTimes: number[] = []
    const row = { ...sent[0], delta: { type: 'deposit', usdc: '1.0' } }
    await broadcast(
      () => accepted,
      [{ ...row, time: 40 }],
      engine => {
        const { fetchInfo } = engine.tools
        engine.tools.fetchInfo = async (body: any) => {
          startTimes.push(body.startTime)
          return fetchInfo(body)
        }
      }
    )
    const day = 24 * 60 * 60 * 1000
    assert.deepEqual(startTimes, [42 - day, 40, 40, 40, 40])
  })

  it('keeps a transfer that can still land after a lost reply', async function () {
    this.timeout(10000)
    let lines: string[] = []
    const { engine, tx } = await broadcast(
      () => {
        throw new Error('timeout')
      },
      [],
      engine => {
        lines = watchLog(engine)
      }
    )
    assert.equal(tx.txid, 'hypercore-nonce-42')
    assert.property(engine.otherData.unresolvedNonces, '42')
    assert.include(
      lines,
      'error: No clear reply to the transfer with nonce 42: Error: timeout'
    )
  })

  it('keeps the txid history used while the hash was looked up', async function () {
    const { engine, tx } = await broadcast(
      () => accepted,
      sent,
      engine => {
        const { postExchange } = engine.tools
        engine.addTransaction = (_: unknown, { txid }: EdgeTransaction) => {
          engine.txIdMap = { '': { [txid]: 0 } }
        }
        engine.tools.postExchange = async () => {
          addLedgerUpdates(engine, sent, tokenIdsByName)
          return postExchange()
        }
      }
    )
    assert.equal(tx.txid, 'hypercore-nonce-42')
    assert.property(engine.otherData.unresolvedNonces, '42')
  })

  it('keeps the transfer when nothing can tell what happened', async function () {
    this.timeout(10000)
    const { engine, tx } = await broadcast(
      () => {
        throw new Error('timeout')
      },
      () => {
        throw new Error('offline')
      }
    )
    assert.equal(tx.txid, 'hypercore-nonce-42')
    assert.deepEqual(engine.otherData.unresolvedNonces, {
      '42': 'hypercore-nonce-42'
    })
  })

  it('uses a stand-in txid when the ledger lags', async function () {
    this.timeout(10000)
    const { engine, tx } = await broadcast(() => accepted, [])
    assert.equal(tx.txid, 'hypercore-nonce-42')
    assert.deepEqual(engine.otherData.unresolvedNonces, {
      '42': 'hypercore-nonce-42'
    })
  })

  it('fails on an error in a successful HTTP reply', async function () {
    let engine: any
    await expectRejection(
      broadcast(
        () => ({ status: 'err', response: 'Must deposit' }),
        sent,
        broadcaster => {
          engine = broadcaster
        }
      ),
      'Error: HyperCore rejected the transfer: Must deposit'
    )
    assert.deepEqual(engine.otherData.unresolvedNonces, {})
  })

  it('never signs with the same nonce twice', async function () {
    const engine = await makeEngine([])
    const nonces: number[] = []
    for (let i = 0; i < 5; ++i) {
      const tx: any = {
        otherParams: {
          destination: OTHER_ADDRESS,
          token: `HYPE:0x${HYPE}`,
          amount: '1'
        }
      }
      await HyperCoreEngine.prototype.signTx.call(engine, tx, {
        hypercoreKey: MNEMONIC_KEY
      })
      nonces.push(JSON.parse(tx.signedTx).nonce)
    }
    assert.equal(new Set(nonces).size, 5)
  })
})

describe('HyperCore trade history', function () {
  const pairs = new Map([['@107', ['HYPE', 'USDC']]])
  const fill = (extra: Partial<HyperCoreUserFill>): HyperCoreUserFill => ({
    coin: '@107',
    px: '70',
    sz: '1',
    side: 'B',
    time: 1790637521000,
    hash: '0xf1',
    tid: 1,
    fee: '0.001',
    feeToken: 'HYPE',
    ...extra
  })
  const rows = async (
    ...fills: Array<Partial<HyperCoreUserFill>>
  ): Promise<Array<[string, string | null, string, string]>> => {
    const added: EdgeTransaction[] = []
    addFills(await makeEngine(added), fills.map(fill), pairs, tokenIdsByName)
    return added.map(tx => [
      tx.txid,
      tx.tokenId,
      tx.nativeAmount,
      tx.networkFee
    ])
  }

  it('records both sides of a trade, net of its fee', async function () {
    assert.deepEqual(await rows({}), [
      ['0xf1', null, '99900000', '0'],
      ['0xf1', USDC, '-7000000000', '0']
    ])
    assert.deepEqual(await rows({ side: 'A', fee: '0.07', feeToken: 'USDC' }), [
      ['0xf1', null, '-100000000', '0'],
      ['0xf1', USDC, '6993000000', '0']
    ])
  })

  it('adds up the partial fills of one order', async function () {
    assert.deepEqual(await rows({}, { tid: 2, px: '71', sz: '2' }), [
      ['0xf1', null, '299800000', '0'],
      ['0xf1', USDC, '-21200000000', '0']
    ])
  })

  it('credits a maker rebate', async function () {
    assert.deepEqual(await rows({ fee: '-0.001' }), [
      ['0xf1', null, '100100000', '0'],
      ['0xf1', USDC, '-7000000000', '0']
    ])
  })

  it('keeps fills without a hash apart', async function () {
    const hash = `0x${'0'.repeat(64)}`
    const txids = (
      await rows({ hash, tid: 0 }, { hash, tid: 0, time: 1790637522000 })
    ).map(row => row[0])
    assert.deepEqual(
      [...new Set(txids)],
      ['hypercore-fill-1790637522000-0', 'hypercore-fill-1790637521000-0']
    )
  })

  it('skips perps', async function () {
    assert.deepEqual(await rows({ coin: 'BTC' }), [])
    assert.deepEqual(await rows({ coin: 'xyz:GOLD' }), [])
  })

  it('logs a fill on an unknown spot pair', async function () {
    const engine: any = await makeEngine([])
    const lines = watchLog(engine)
    addFills(engine, [fill({ coin: '@999' })], pairs, tokenIdsByName)
    addFills(engine, [fill({ coin: 'BTC' })], pairs, tokenIdsByName)
    assert.deepEqual(lines, [
      'warn: Skipped 1 fill rows: 0xf1 tid 1 at 1790637521000: Error: Unknown spot pair @999'
    ])
  })

  it('refreshes the pair list for a newly listed pair', async function () {
    const added: EdgeTransaction[] = []
    const engine: any = await makeEngine(added)
    const tools = (await plugin.makeCurrencyTools()) as HyperCoreTools
    const base: any = fakeTools(tools, {
      userNonFundingLedgerUpdates: () => [],
      userFillsByTime: () => [fill({ coin: '@200' })]
    })
    const ages: unknown[] = []
    engine.builtinTokens = tools.builtinTokens
    engine.tools = {
      ...base,
      getSpotMeta: async (maxAgeMs?: number) => {
        ages.push(maxAgeMs)
        const { tokens } = await base.getSpotMeta()
        const universe =
          maxAgeMs === 0 ? [{ name: '@200', tokens: [150, 0] }] : []
        return { tokens, universe }
      }
    }
    await engine.queryTransactionsInner()
    assert.deepEqual(ages, [undefined, 0])
    assert.deepEqual(
      added.map(tx => tx.tokenId),
      [null, USDC]
    )
    assert.equal(engine.otherData.fillCursor, 1790637521000)
  })
})

describe('HyperCore history sync', function () {
  it('pages through history without skipping a shared millisecond', async function () {
    const engine: any = await makeEngine([])
    const history = Array.from({ length: 2500 }, (_, i) => ({
      time: 1000 + Math.floor(i / 2),
      id: i
    }))
    const batches: number[][] = []
    engine.tools = {
      fetchInfo: async ({ startTime }: any) =>
        history.filter(row => row.time >= startTime).slice(0, 2000)
    }
    const walk = async (): Promise<void> => {
      const { rows, saveCursor } = await engine.readNewRows(
        'fillCursor',
        'userFillsByTime',
        asObject({ time: asNumber, id: asNumber })
      )
      if (rows.length > 0) batches.push(rows.map((row: any) => row.id))
      saveCursor()
    }
    await walk()
    assert.deepEqual(batches, [history.map(row => row.id)])
    assert.equal(engine.otherData.fillCursor, 2249)

    // Nothing new, so there is nothing to process, even after a restart:
    engine.otherData = asHyperCoreWalletOtherData(
      JSON.parse(JSON.stringify(engine.otherData))
    )
    engine.walletLocalDataDirty = false
    await walk()
    assert.equal(batches.length, 1)
    assert.isFalse(engine.walletLocalDataDirty)

    // A late row in the same millisecond still counts:
    history.push({ time: 2249, id: 2500 })
    await walk()
    assert.deepEqual(batches[1], [2498, 2499, 2500])
  })

  it('skips an unreadable row, but not an unreadable page', async function () {
    const engine: any = await makeEngine([])
    const good = { time: 1000, hash: '0x1', delta: {} }
    let page: unknown[] = [{ time: 'soon' }, good]
    engine.tools = { fetchInfo: async () => page }
    const seen: unknown[] = []
    const walk = async (): Promise<void> => {
      const { rows, saveCursor } = await engine.readNewRows(
        'ledgerCursor',
        'userNonFundingLedgerUpdates',
        asLedgerUpdate
      )
      seen.push(...rows)
      saveCursor()
    }
    await walk()
    assert.deepEqual(seen, [good])
    assert.equal(engine.otherData.ledgerCursor, 1000)

    page = Array.from({ length: 2000 }, () => ({ hash: 2, time: 5 }))
    const error: unknown = await walk().catch((error: unknown) => error)
    assert.match(
      String(error),
      /^Error: HyperCore userNonFundingLedgerUpdates rows are unreadable, such as no hash at 5: TypeError: .*hash/
    )
    assert.equal(engine.otherData.ledgerCursor, 1000)
  })

  it('stops reading once the engine is off', async function () {
    const engine: any = await makeEngine([])
    engine.tools = {
      fetchInfo: async () => {
        engine.engineOn = false
        return [{ time: 1000, hash: '0x1', delta: {} }]
      }
    }
    const newRows = await engine.readNewRows(
      'ledgerCursor',
      'userNonFundingLedgerUpdates',
      asLedgerUpdate
    )
    assert.isUndefined(newRows)
  })

  it('leaves the cursor alone while a token cannot be looked up', async function () {
    const engine: any = await makeEngine([])
    engine.getLocations = async () => ({
      locations: new Map(),
      lookupError: new Error('offline')
    })
    engine.tools = { fetchInfo: () => assert.fail('read history') }
    await expectRejection(engine.queryTransactionsInner(), 'Error: offline')
  })

  it('adds the newest transactions first', async function () {
    const added: EdgeTransaction[] = []
    const [row] = updates({ type: 'spotGenesis', token: 'HYPE', amount: '1' })
    addLedgerUpdates(
      await makeEngine(added),
      [
        { ...row, hash: '0xold' },
        { ...row, hash: '0xnew', time: row.time + 1 }
      ],
      tokenIdsByName
    )
    assert.deepEqual(
      added.map(tx => tx.txid),
      ['0xnew', '0xold']
    )
  })

  describe('with transfers and trades', function () {
    const start = 1790637521000
    let added: EdgeTransaction[]
    let engine: any
    let transfers: object[]
    let trades: () => object[]

    const transfer = (time: number): object => ({
      time,
      hash: `0xtransfer${time - start}`,
      delta: { type: 'spotGenesis', token: 'HYPE', amount: '1' }
    })
    const trade = (time: number): object => ({
      coin: '@107',
      px: '70',
      sz: '1',
      side: 'B',
      time,
      hash: `0xtrade${time - start}`,
      tid: 1,
      fee: '0',
      feeToken: 'HYPE'
    })
    const getHypeTxids = (): string[] =>
      added.filter(tx => tx.tokenId == null).map(tx => tx.txid)

    beforeEach(async function () {
      added = []
      engine = await makeEngine(added)
      transfers = [transfer(start), transfer(start + 2)]
      trades = () => [trade(start + 1), trade(start + 3)]
      const tools = (await plugin.makeCurrencyTools()) as HyperCoreTools
      engine.builtinTokens = tools.builtinTokens
      engine.tools = {
        ...fakeTools(tools, {
          userNonFundingLedgerUpdates: () => transfers,
          userFillsByTime: () => trades()
        }),
        getSpotMeta: async () => ({
          tokens: [
            { name: 'USDC', index: 0 },
            { name: 'HYPE', index: 150 }
          ],
          universe: [{ name: '@107', tokens: [150, 0] }]
        })
      }
    })

    it('adds the newest of both first', async function () {
      await engine.queryTransactionsInner()
      assert.deepEqual(getHypeTxids(), [
        '0xtrade3',
        '0xtransfer2',
        '0xtrade1',
        '0xtransfer0'
      ])
      assert.equal(engine.otherData.ledgerCursor, start + 2)
      assert.equal(engine.otherData.fillCursor, start + 3)
    })

    it('needs the trades on the first read only', async function () {
      const goodTrades = trades
      trades = () => {
        throw new Error('no trades')
      }
      await expectRejection(engine.queryTransactionsInner(), 'Error: no trades')
      assert.deepEqual(getHypeTxids(), [])
      assert.equal(engine.otherData.ledgerCursor, 0)

      trades = goodTrades
      await engine.queryTransactionsInner()
      added.length = 0

      // A later outage must not hide a transfer:
      trades = () => {
        throw new Error('no trades')
      }
      transfers = [transfer(start + 2), transfer(start + 4)]
      await expectRejection(engine.queryTransactionsInner(), 'Error: no trades')
      assert.include(getHypeTxids(), '0xtransfer4')
      assert.equal(engine.otherData.ledgerCursor, start + 4)
      assert.equal(engine.otherData.fillCursor, start + 3)

      // Trades we cannot name the tokens of have to wait too:
      trades = () => [trade(start + 5)]
      const { getSpotMeta } = engine.tools
      engine.tools.getSpotMeta = async () => {
        throw new Error('no pairs')
      }
      await expectRejection(engine.queryTransactionsInner(), 'Error: no pairs')
      assert.equal(engine.otherData.fillCursor, start + 3)
      engine.tools.getSpotMeta = getSpotMeta
      await engine.queryTransactionsInner()
      assert.include(getHypeTxids(), '0xtrade5')
    })
  })

  it('fails a send that expired without a ledger entry', async function () {
    const now = Date.now()
    const expired = now - 3 * 24 * 60 * 60 * 1000
    const engine: any = await makeEngine([], {
      [expired]: 'hypercore-nonce-expired',
      [expired + 1]: 'hypercore-nonce-listed',
      [now]: 'hypercore-nonce-fresh'
    })
    engine.loadTransactions = async () => {}
    const tx = (txid: string, confirmations?: string): object => ({
      txid,
      confirmations
    })
    engine.transactionList = {
      '': [
        tx('hypercore-nonce-fresh'),
        tx('hypercore-nonce-listed', 'confirmed'),
        tx('hypercore-nonce-expired')
      ],
      [USDC]: [tx('hypercore-nonce-expired')]
    }
    const failed: unknown[] = []
    engine.updateTransaction = (
      tokenId: string | null,
      { txid, confirmations }: EdgeTransaction,
      index: number
    ) => failed.push([tokenId, txid, confirmations, index])

    await engine.failExpiredSends()
    assert.deepEqual(failed, [
      [null, 'hypercore-nonce-expired', 'failed', 2],
      [USDC, 'hypercore-nonce-expired', 'failed', 0]
    ])
    assert.deepEqual(engine.otherData.unresolvedNonces, {
      [expired + 1]: 'hypercore-nonce-listed',
      [now]: 'hypercore-nonce-fresh'
    })
  })

  it('checks a confirmed stand-in only once', async function () {
    const nonce = Date.now() - 3 * 24 * 60 * 60 * 1000
    const engine: any = await makeEngine([], { [nonce]: 'stand-in' })
    let loads = 0
    engine.loadTransactions = async () => {
      ++loads
    }
    engine.transactionList = {
      '': [{ txid: 'stand-in', confirmations: 'confirmed' }]
    }
    await engine.failExpiredSends()
    await engine.failExpiredSends()
    assert.equal(loads, 1)
    assert.property(engine.otherData.unresolvedNonces, String(nonce))
  })

  it('does not fail a send that a skipped row could be', async function () {
    const nonce = Date.now() - 3 * 24 * 60 * 60 * 1000
    const engine: any = await makeEngine([], { [nonce]: 'stand-in' })
    engine.loadTransactions = async () => {}
    engine.transactionList = { '': [{ txid: 'stand-in' }] }
    const failed: unknown[] = []
    engine.updateTransaction = (...args: unknown[]) => failed.push(args)

    const lines = watchLog(engine)
    engine.otherData.ledgerSkippedAt = nonce
    await engine.failExpiredSends()
    await engine.failExpiredSends()
    assert.deepEqual(failed, [])
    assert.deepEqual(lines, [
      `warn: Skipped ledger rows hide what happened to 1 sends, with nonces ${nonce}`
    ])

    // A row from long before the send says nothing about it:
    engine.otherData.ledgerSkippedAt = nonce - 2 * 24 * 60 * 60 * 1000
    await engine.failExpiredSends()
    assert.equal(failed.length, 1)
    assert.equal(lines[1], 'info: Recovered: expired sends, after 2 failures')
  })

  it('logs an outage once, and its end', async function () {
    const engine: any = await makeEngine([])
    const lines = watchLog(engine)
    engine.enabledTokenIds = []
    engine.queryTxMutex = async (callback: () => Promise<void>) =>
      await callback()
    engine.syncTracker = { setHistoryRatios: () => {} }
    const servers = ['https://a.test/info', 'https://b.test/info']
    engine.queryTransactionsInner = async () => {
      const server = servers.shift()
      if (server != null) throw new Error(`HyperCore ${server} 502`)
    }
    for (let i = 0; i < 4; ++i) await engine.queryTransactions()
    assert.deepEqual(lines, [
      'error: queryTransactions error: Error: HyperCore https://a.test/info 502',
      'info: Recovered: history, after 2 failures'
    ])
  })

  it('logs alternating causes of one outage once each', async function () {
    const engine: any = await makeEngine([])
    const lines = watchLog(engine)
    for (const cause of ['429', 'timeout', '429', 'timeout', '429']) {
      engine.logProblem('error', 'balance', 'queryBalance error:', cause)
    }
    assert.deepEqual(lines, [
      'error: queryBalance error: 429',
      'error: queryBalance error: (failure 2) timeout'
    ])
  })

  it('takes the activation fee out of a first receive from HyperEVM', async function () {
    const added: EdgeTransaction[] = []
    // A live ledger, whose account ended with 2.0 USDC:
    addLedgerUpdates(
      await makeEngine(added),
      updates(
        { type: 'accountActivationGas', amount: '1.0', token: 'USDC' },
        {
          type: 'spotTransfer',
          token: 'USDC',
          amount: '3.0',
          user: USDC_BRIDGE,
          destination: MNEMONIC_ADDRESS.toLowerCase(),
          fee: '1.0',
          nativeTokenFee: '0.0',
          nonce: 7052101,
          feeToken: 'USDC'
        }
      ),
      tokenIdsByName
    )
    assert.equal(added.length, 1)
    assert.equal(added[0].nativeAmount, '200000000')
  })

  it('records genesis distributions and claimed rewards', async function () {
    for (const type of ['spotGenesis', 'rewardsClaim']) {
      const added: EdgeTransaction[] = []
      addLedgerUpdates(
        await makeEngine(added),
        updates({ type, token: 'HYPE', amount: '2.0' }),
        tokenIdsByName
      )
      assert.equal(added[0].nativeAmount, '200000000')
    }
  })

  it('records a transfer whose nonce is null', async function () {
    const added: EdgeTransaction[] = []
    addLedgerUpdates(
      await makeEngine(added),
      updates({
        type: 'spotTransfer',
        user: OTHER_ADDRESS,
        destination: MNEMONIC_ADDRESS.toLowerCase(),
        token: 'HYPE',
        amount: '1.0',
        nonce: null
      }),
      tokenIdsByName
    )
    assert.equal(added[0].txid, '0xabc123')
  })

  it('keeps stand-in txids across a resync', async function () {
    const engine: any = await makeEngine([], { '42': 'hypercore-nonce-42' })
    engine.spotBalances = new Map()
    engine.killEngine = async () => {}
    engine.startEngine = async () => {}
    const steps: string[] = []
    engine.loadTransactions = async () => steps.push('load')
    engine.clearBlockchainCache = async () => {
      steps.push('clear')
      engine.setOtherData({})
    }
    engine.otherData.ledgerCursor = 5
    engine.otherData.newestRows.ledgerCursor = '[]'
    await HyperCoreEngine.prototype.resyncBlockchain.call(engine)
    // A save would read transactions that were never loaded back in:
    assert.deepEqual(steps, ['load', 'clear'])
    assert.deepEqual(engine.otherData, {
      ledgerCursor: 0,
      fillCursor: 0,
      newestRows: {},
      historyTokenIds: [],
      ledgerSkippedAt: 0,
      unresolvedNonces: { '42': 'hypercore-nonce-42' }
    })
  })

  it('stays stopped when the wallet closes during a resync', async function () {
    const engine: any = await makeEngine([])
    let starts = 0
    engine.killCount = 0
    engine.queryTxMutex = async (callback: () => Promise<void>) =>
      await callback()
    engine.spotBalances = new Map()
    engine.startEngine = async () => {
      ++starts
    }
    engine.tasks = new Map()
    engine.loadTransactions = async () => {}
    engine.clearBlockchainCache = async () => {}
    await engine.resyncBlockchain()
    assert.equal(starts, 1)

    engine.clearBlockchainCache = async () => {
      await engine.killEngine()
    }
    await engine.resyncBlockchain()
    assert.equal(starts, 1)
  })

  it('orders new transactions by time', async function () {
    const engine = await makeEngine([])
    assert.equal(
      engine.getTxCheckpoint({ date: 1790637521.123 } as any),
      '1790637521123'
    )
  })
})

describe('HyperCore spendable balance', function () {
  it('waits for a live read that reports holds', async function () {
    const engine: any = await makeEngine([])
    engine.spotBalances = new Map()
    engine.getBalance = () => '500000000'
    const getSpendable = (tokenId: string | null): string =>
      (HyperCoreEngine.prototype as any).getSpendable.call(engine, tokenId)

    assert.throws(
      () => getSpendable(USDC),
      'HyperCoreEngine: the balance has not loaded yet'
    )

    // Another token's balance says nothing about this one:
    engine.spotBalances.set(null, { total: '1', hold: '0' })
    assert.throws(
      () => getSpendable(USDC),
      'HyperCoreEngine: the balance has not loaded yet'
    )

    engine.spotBalances.set(USDC, { total: '0', hold: '0' })
    assert.equal(getSpendable(USDC), '0')

    engine.spotBalances.set(USDC, { total: '500000000', hold: '200000000' })
    assert.equal(getSpendable(USDC), '300000000')

    engine.spotBalances.set(USDC, { total: '100000000', hold: '200000000' })
    assert.equal(getSpendable(USDC), '0')
  })
})

describe('HyperCore balances', function () {
  it('reports the balance of a detected token before announcing it', async function () {
    const engine: any = await makeEngine([])
    const events: string[] = []
    engine.enabledTokenIds = []
    engine.spotBalances = new Map()
    engine.getLocations = async () => ({
      locations: new Map([
        [null, { contractAddress: HYPE, name: 'HYPE', index: 150 }],
        [USDC, { contractAddress: USDC, name: 'USDC', index: 0 }]
      ])
    })
    engine.fetchApiBalances = async () =>
      new Map([
        [null, { total: '1000', hold: '0' }],
        [USDC, { total: '2500000', hold: '500000' }]
      ])
    engine.updateBalance = (tokenId: string | null, balance: string) =>
      events.push(`balance ${String(tokenId)} ${balance}`)
    engine.currencyEngineCallbacks = {
      onNewTokens: (tokenIds: string[]) => events.push(`new ${tokenIds.join()}`)
    }
    engine.syncTracker = { setBalanceRatios: () => {} }
    engine.log = fakeLog

    await HyperCoreEngine.prototype.queryBalance.call(engine)
    assert.deepEqual(events, [
      'balance null 1000',
      // Open orders hold the rest:
      `balance ${USDC} 2000000`,
      `new ${USDC}`
    ])
  })

  it('leaves a token it could not look up unsynced', async function () {
    const engine: any = await makeEngine([])
    let synced: unknown
    engine.enabledTokenIds = [USDC, UBTC]
    engine.spotBalances = new Map()
    engine.getLocations = async () => ({
      locations: new Map([
        [null, { contractAddress: HYPE, name: 'HYPE', index: 150 }],
        [USDC, { contractAddress: USDC, name: 'USDC', index: 0 }]
      ]),
      lookupError: new Error('offline')
    })
    engine.fetchApiBalances = async () => new Map()
    engine.updateBalance = () => {}
    engine.syncTracker = {
      setBalanceRatios: (tokenIds: unknown) => {
        synced = tokenIds
      }
    }
    await engine.queryBalance()
    assert.deepEqual(synced, [null, USDC])
    assert.isFalse(engine.spotBalances.has(UBTC))
  })

  it('looks up custom tokens with one read of the token list', async function () {
    const engine: any = await makeEngine([])
    const lines = watchLog(engine)
    const custom = (contractAddress: string): object => ({
      currencyCode: 'CUSTOM',
      networkLocation: { contractAddress }
    })
    engine.allTokensMap = { a: custom(`0x${UBTC}`), b: custom(`0x${HYPE}`) }
    engine.builtinTokens = {}
    engine.tools = (await plugin.makeCurrencyTools()) as HyperCoreTools
    let reads = 0
    engine.tools.fetchInfo = async () => {
      ++reads
      throw new Error('offline')
    }
    const { locations, lookupError } = await engine.getLocations()
    assert.equal(reads, 1)
    assert.deepEqual([...locations.keys()], [null])
    assert.equal(String(lookupError), 'Error: offline')
    assert.deepEqual(lines, [
      'error: Cannot look up custom tokens: Error: offline'
    ])
  })

  it('reads balances from HyperEVM when the info API fails', async function () {
    const engine: any = await makeEngine([])
    const balances: { [tokenId: string]: string } = {}
    engine.enabledTokenIds = [USDC]
    engine.spotBalances = new Map()
    engine.getLocations = async () => ({
      locations: new Map([
        [null, { contractAddress: HYPE, name: 'HYPE', index: 150 }],
        [USDC, { contractAddress: USDC, name: 'USDC', index: 0 }]
      ])
    })
    engine.tools = {
      fetchInfo: async () => {
        throw new Error('offline')
      },
      fetchEvmBalances: async (address: string, indexes: number[]) => {
        assert.equal(address, MNEMONIC_ADDRESS.toLowerCase())
        assert.deepEqual(indexes, [150, 0])
        return [
          { total: '1000', hold: '0' },
          { total: '2500000', hold: '500000' }
        ]
      }
    }
    engine.updateBalance = (tokenId: string | null, balance: string) => {
      balances[String(tokenId)] = balance
    }
    engine.syncTracker = { setBalanceRatios: () => {} }

    await HyperCoreEngine.prototype.queryBalance.call(engine)
    assert.deepEqual(balances, { null: '1000', [USDC]: '2000000' })
  })

  it('reads the same balance from both sources with custom decimals', async function () {
    const engine: any = await makeEngine([])
    const tools = (await plugin.makeCurrencyTools()) as HyperCoreTools
    const { getSpotMeta } = fakeTools(tools) as any
    tools.getSpotMeta = getSpotMeta
    // The network has 10 decimals for this token:
    const makeToken = (multiplier: string): EdgeToken => ({
      currencyCode: 'UBTC',
      denominations: [{ name: 'UBTC', multiplier }],
      displayName: 'Bitcoin',
      networkLocation: { contractAddress: `0x${UBTC}` }
    })
    engine.builtinTokens = {}
    engine.tools = tools
    tools.fetchInfo = async (_body, cleaner) =>
      cleaner({
        balances: [
          {
            coin: 'UBTC',
            token: 197,
            total: '1.5',
            hold: '0.25',
            entryNtl: '0'
          }
        ]
      })
    tools.fetchEvmBalances = async (_address, indexes) =>
      indexes.map(index =>
        index === 197
          ? { index, total: '15000000000', hold: '2500000000' }
          : { index, total: '0', hold: '0' }
      )

    for (const [decimals, total, hold] of [
      [8, '150000000', '25000000'],
      [10, '15000000000', '2500000000'],
      [12, '1500000000000', '250000000000']
    ] as Array<[number, string, string]>) {
      engine.allTokensMap = { [UBTC]: makeToken('1' + '0'.repeat(decimals)) }
      const { locations } = await engine.getLocations()
      const fromApi = await engine.fetchApiBalances(locations)
      const fromEvm = await engine.fetchEvmBalances(locations)
      assert.deepEqual(fromApi.get(UBTC), { total, hold })
      assert.deepEqual(fromEvm.get(UBTC), { total, hold })
    }
  })
})
