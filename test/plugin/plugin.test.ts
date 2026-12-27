import { mul, sub } from 'biggystring'
import { assert } from 'chai'
import {
  asMaybeInsufficientFundsError,
  EdgeCorePluginOptions,
  EdgeCurrencyEngine,
  EdgeCurrencyPlugin,
  EdgeCurrencyTools,
  EdgeEncodeUri,
  EdgeFetchFunction,
  EdgeParsedUri,
  EdgeSpendInfo,
  makeFakeIo
} from 'edge-core-js'
import { before, describe, it } from 'mocha'
import fetch from 'node-fetch'

import { CurrencyEngine } from '../../src/common/CurrencyEngine'
import { HederaEngine } from '../../src/hedera/HederaEngine'
import edgeCorePlugins from '../../src/index'
import { PiratechainEngine } from '../../src/piratechain/PiratechainEngine'
import { ZanoEngine } from '../../src/zano/ZanoEngine'
import { ZcashEngine } from '../../src/zcash/ZcashEngine'
import { expectRejection } from '../expectRejection'
import { fakeLog } from '../fake/fakeLog'
import { FixtureEngine, makeFixtureEngine } from '../fake/makeFixtureEngine'
import { makeOfflinePluginOptions } from '../fake/offlinePluginOptions'
import fixtures, {
  AddressFixture,
  addressFixtures,
  ethereumRecipient,
  explorerFixtures,
  explorerSamples,
  paymentUriFixture,
  polkadotAddress,
  rippleAddress
} from './fixtures'

for (const fixture of fixtures) {
  // @ts-expect-error
  let keys
  let tools: EdgeCurrencyTools

  const WALLET_TYPE = fixture.WALLET_TYPE
  // if (WALLET_TYPE !== 'wallet:ethereum' && WALLET_TYPE !== 'wallet:rsk') continue
  const keyName = WALLET_TYPE.split('wallet:')[1].split('-')[0] + 'Key'
  const mnemonicName =
    WALLET_TYPE.split('wallet:')[1].split('-')[0] + 'Mnemonic'
  const address = 'publicKey'

  const fakeIo = makeFakeIo()
  const opts: EdgeCorePluginOptions = {
    initOptions: {},
    // @ts-expect-error
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    io: { ...fakeIo, fetch, fetchCors: fetch, random: size => fixture.key },
    log: fakeLog,
    nativeIo: {},
    pluginDisklet: fakeIo.disklet
  }
  // @ts-expect-error
  const factory = edgeCorePlugins[fixture.pluginId]
  const plugin: EdgeCurrencyPlugin = factory(opts)

  describe(`Info for Wallet type ${WALLET_TYPE}`, function () {
    it('Test Currency code', function () {
      assert.equal(
        plugin.currencyInfo.currencyCode,
        fixture['Test Currency code']
      )
    })
  })

  describe(`createPrivateKey for Wallet type ${WALLET_TYPE}`, function () {
    before('Tools', async function () {
      return await plugin.makeCurrencyTools().then(result => {
        tools = result
      })
    })

    it('Test Currency code', function () {
      assert.equal(
        plugin.currencyInfo.currencyCode,
        fixture['Test Currency code']
      )
    })

    it('Create valid key', async function () {
      const keys = await tools.createPrivateKey(WALLET_TYPE)
      assert.isDefined(keys)
      if (keys[keyName] != null) {
        assert.equal(typeof keys[keyName], 'string')
        const length = keys[keyName].length
        assert.equal(length, fixture.key_length)
      }
    })
  })

  describe(`derivePublicKey for Wallet type ${WALLET_TYPE}`, function () {
    before('Tools', async function () {
      return await plugin.makeCurrencyTools().then(async result => {
        tools = result
        keys = await tools.createPrivateKey(WALLET_TYPE)
      })
    })

    it('Valid private key', async function () {
      keys = await tools.derivePublicKey({
        id: 'id',
        // @ts-expect-error
        keys: { [keyName]: keys[keyName], [mnemonicName]: fixture.mnemonic },
        type: WALLET_TYPE
      })
      assert.equal(keys[address], fixture.xpub)
    })

    it('Invalid key name', async function () {
      return await expectRejection(
        // @ts-expect-error
        tools.derivePublicKey(fixture['Invalid key name'])
      )
    })

    it('Invalid wallet type', async function () {
      return await expectRejection(
        // @ts-expect-error
        tools.derivePublicKey(fixture['Invalid wallet type'])
      )
    })
  })

  describe(`parseUri for Wallet type ${WALLET_TYPE}`, function () {
    before('Tools', async function () {
      return await plugin.makeCurrencyTools().then(result => {
        tools = result
      })
    })
    it('address only', async function () {
      const parsedUri = await tools.parseUri(
        fixture.parseUri['address only'][0]
      )
      assert.equal(parsedUri.publicAddress, fixture.parseUri['address only'][1])
      assert.equal(parsedUri.nativeAmount, undefined)
      assert.equal(parsedUri.currencyCode, undefined)
    })
    if (fixture.parseUri['checksum address only'] != null)
      it('checksum address only', async function () {
        const parsedUri = await tools.parseUri(
          // @ts-expect-error
          fixture.parseUri['checksum address only'][0]
        )
        assert.equal(
          parsedUri.publicAddress,
          // @ts-expect-error
          fixture.parseUri['checksum address only'][1]
        )
      })
    if (fixture.parseUri['invalid checksum address only'] != null)
      it('invalid checksum address only', async function () {
        return await expectRejection(
          // @ts-expect-error
          tools.parseUri(fixture.parseUri['invalid checksum address only'][0])
        )
      })
    it('invalid address', async function () {
      return await expectRejection(
        tools.parseUri(fixture.parseUri['invalid address'][0])
      )
    })
    it('invalid address', async function () {
      return await expectRejection(
        tools.parseUri(fixture.parseUri['invalid address'][1])
      )
    })
    it('invalid address', async function () {
      return await expectRejection(
        tools.parseUri(fixture.parseUri['invalid address'][2])
      )
    })
    it('uri address', async function () {
      const parsedUri = await tools.parseUri(fixture.parseUri['uri address'][0])
      assert.equal(parsedUri.publicAddress, fixture.parseUri['uri address'][1])
      assert.equal(parsedUri.nativeAmount, undefined)
      assert.equal(parsedUri.currencyCode, undefined)
    })
    it('uri address with amount', async function () {
      const parsedUri = await tools.parseUri(
        fixture.parseUri['uri address with amount'][0]
      )
      assert.equal(
        parsedUri.publicAddress,
        fixture.parseUri['uri address with amount'][1]
      )
      assert.equal(
        parsedUri.nativeAmount,
        fixture.parseUri['uri address with amount'][2]
      )
      assert.equal(
        parsedUri.currencyCode,
        fixture.parseUri['uri address with amount'][3]
      )
    })
    it('uri address with unique identifier', async function () {
      const parsedUri = await tools.parseUri(
        fixture.parseUri['uri address with unique identifier'][0]
      )
      assert.equal(
        parsedUri.publicAddress,
        fixture.parseUri['uri address with unique identifier'][1]
      )
      assert.equal(
        parsedUri.uniqueIdentifier,
        fixture.parseUri['uri address with unique identifier'][3]
      )
    })
    it('uri address with unique identifier and without network prefix', async function () {
      const parsedUri = await tools.parseUri(
        fixture.parseUri[
          'uri address with unique identifier and without network prefix'
        ][0]
      )
      assert.equal(
        parsedUri.publicAddress,
        fixture.parseUri[
          'uri address with unique identifier and without network prefix'
        ][1]
      )
      assert.equal(
        parsedUri.uniqueIdentifier,
        fixture.parseUri[
          'uri address with unique identifier and without network prefix'
        ][3]
      )
    })
    it('uri address with amount & label', async function () {
      const parsedUri = await tools.parseUri(
        fixture.parseUri['uri address with amount & label'][0]
      )
      assert.equal(
        parsedUri.publicAddress,
        fixture.parseUri['uri address with amount & label'][1]
      )
      assert.equal(
        parsedUri.nativeAmount,
        fixture.parseUri['uri address with amount & label'][2]
      )
      assert.equal(
        parsedUri.currencyCode,
        fixture.parseUri['uri address with amount & label'][3]
      )
      if (parsedUri.metadata == null) throw new Error('No metadata')
      assert.equal(
        parsedUri.metadata.name,
        fixture.parseUri['uri address with amount & label'][4]
      )
    })
    it('uri address with amount, label & message', async function () {
      const parsedUri = await tools.parseUri(
        fixture.parseUri['uri address with amount & label'][0]
      )
      assert.equal(
        parsedUri.publicAddress,
        fixture.parseUri['uri address with amount & label'][1]
      )
      assert.equal(
        parsedUri.nativeAmount,
        fixture.parseUri['uri address with amount & label'][2]
      )
      assert.equal(
        parsedUri.currencyCode,
        fixture.parseUri['uri address with amount & label'][3]
      )
      if (parsedUri.metadata == null) throw new Error('No metadata')
      assert.equal(
        parsedUri.metadata.name,
        fixture.parseUri['uri address with amount & label'][4]
      )
    })
    it('uri address with unsupported param', async function () {
      const parsedUri = await tools.parseUri(
        fixture.parseUri['uri address with amount & label'][0]
      )
      assert.equal(
        parsedUri.publicAddress,
        fixture.parseUri['uri address with amount & label'][1]
      )
      assert.equal(
        parsedUri.nativeAmount,
        fixture.parseUri['uri address with amount & label'][2]
      )
      assert.equal(
        parsedUri.currencyCode,
        fixture.parseUri['uri address with amount & label'][3]
      )
    })

    /*
    interface TestCase {
      args: any[],
      output: {
        [key: string]: any;
      }
    }
    */
    ;[
      'address only with provided currency code',
      'uri eip681 payment address',
      'uri eip681 payment address with pay prefix',
      'uri eip681 payment address with chainId',
      'uri eip681 payment address with decimal chainId',
      'uri eip681 payment address with pay prefix and chainId',
      'uri eip681 payment address with pay prefix, chainId, and amount',
      'uri eip681 payment address using scientific notation',
      'uri eip681 transfer contract invocation',
      'uri eip681 transfer contract invocation with decimal chainId',
      'RenBrige Gateway uri address with amount, label & message',
      'RenBrige Gateway uri address'
    ].forEach(function (caseName) {
      // @ts-expect-error
      const caseFixtures = fixture.parseUri[caseName]

      if (caseFixtures == null) return

      it(caseName, async function () {
        // @ts-expect-error
        const parsedUri = await tools.parseUri(...caseFixtures.args)

        Object.entries(caseFixtures.output).forEach(([key, value]) => {
          if (caseName === 'address only with provided currency code')
            console.log(';;', parsedUri)

          if (key === 'metadata') {
            // @ts-expect-error
            Object.keys(parsedUri[key]).forEach(metaKey => {
              // @ts-expect-error
              if (parsedUri[key][metaKey] === undefined)
                // @ts-expect-error
                // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                delete parsedUri[key][metaKey]
            })
          }
          // @ts-expect-error
          assert.deepEqual(parsedUri[key], value)
        })
      })
    })
  })

  describe(`encodeUri for Wallet type ${WALLET_TYPE}`, function () {
    before('Tools', async function () {
      return await plugin.makeCurrencyTools().then(result => {
        tools = result
      })
    })
    it('address only', async function () {
      const encodedUri = await tools.encodeUri(
        // @ts-expect-error
        fixture.encodeUri['address only'][0]
      )
      assert.equal(encodedUri, fixture.encodeUri['address only'][1])
    })
    it('weird address', async function () {
      const encodedUri = await tools.encodeUri(
        // @ts-expect-error
        fixture.encodeUri['weird address'][0]
      )
      assert.equal(encodedUri, fixture.encodeUri['weird address'][1])
    })
    it('invalid address 0', async function () {
      return await expectRejection(
        tools.encodeUri(fixture.encodeUri['invalid address'][0])
      )
    })
    it('invalid address 1', async function () {
      return await expectRejection(
        tools.encodeUri(fixture.encodeUri['invalid address'][1])
      )
    })
    it('invalid address 2', async function () {
      return await expectRejection(
        tools.encodeUri(fixture.encodeUri['invalid address'][2])
      )
    })
    it('address & amount', async function () {
      const encodedUri = await tools.encodeUri(
        // @ts-expect-error
        fixture.encodeUri['address & amount'][0]
      )
      assert.equal(encodedUri, fixture.encodeUri['address & amount'][1])
    })
    it('address, amount, and label', async function () {
      const encodedUri = await tools.encodeUri(
        // @ts-expect-error
        fixture.encodeUri['address, amount, and label'][0]
      )
      assert.equal(
        encodedUri,
        fixture.encodeUri['address, amount, and label'][1]
      )
    })
    it('address, amount, label, & message', async function () {
      const encodedUri = await tools.encodeUri(
        // @ts-expect-error
        fixture.encodeUri['address, amount, label, & message'][0]
      )
      assert.equal(
        encodedUri,
        fixture.encodeUri['address, amount, label, & message'][1]
      )
    })
  })
}

describe('Explorer links', function () {
  this.timeout(30000)

  const opts = makeOfflinePluginOptions()

  function fillTemplate(template: string, value: string): string {
    const parts = template.split('%s')
    assert.equal(parts.length, 2, `"${template}" needs exactly one %s`)
    return parts.join(value)
  }

  for (const fixture of explorerFixtures) {
    const { caseId, pluginId, addressUrl, explorerPath, transactionUrl } =
      fixture
    const title =
      addressUrl == null
        ? 'links transactions to its explorer and hides the address link'
        : 'links addresses and transactions to its explorer'

    it(`#${caseId} ${pluginId} ${title}`, function () {
      const { currencyInfo } = edgeCorePlugins[pluginId](opts)

      if (addressUrl == null) {
        // An empty template is what hides the link:
        assert.equal(currencyInfo.addressExplorer, '')
      } else {
        assert.equal(
          fillTemplate(currencyInfo.addressExplorer, explorerSamples.address),
          addressUrl
        )
      }
      assert.equal(
        fillTemplate(
          currencyInfo.transactionExplorer,
          explorerPath ?? explorerSamples.txid
        ),
        transactionUrl
      )
    })
  }

  function expectOtherHost(
    pluginId: keyof typeof edgeCorePlugins,
    deadHost: string
  ): void {
    const { addressExplorer, transactionExplorer } =
      edgeCorePlugins[pluginId](opts).currencyInfo
    for (const template of [addressExplorer, transactionExplorer]) {
      const { hostname } = new URL(fillTemplate(template, 'sample'))
      assert.notEqual(hostname, deadHost)
    }
  }

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1176
  it.skip('#779990 pulsechain links to an explorer that resolves', function () {
    expectOtherHost('pulsechain', 'scan.pulsechainfoundation.org')
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1182
  it.skip('#780053 coreum links to an explorer that answers', function () {
    expectOtherHost('coreum', 'explorer.coreum.com')
  })
})

/** Monero reads the chain height when it creates a key. */
const moneroFetch: EdgeFetchFunction = async (uri, opts) => {
  assert.include(String(opts?.body), 'get_block_count')
  return new Response(JSON.stringify({ result: { count: 3000000 } }))
}

/**
 * What an EVM chain reads when it prices a spend: the base fee, here 1 gwei,
 * and the recipient's code, which is empty because it is not a contract.
 */
const ethereumFetch: EdgeFetchFunction = async (uri, opts) => {
  const { method } = JSON.parse(String(opts?.body))
  const results: { [method: string]: unknown } = {
    eth_getBlockByNumber: { baseFeePerGas: '0x3b9aca00' },
    eth_getCode: '0x'
  }
  if (results[method] == null) throw new Error(`Unexpected ${method}`)
  return new Response(
    JSON.stringify({ id: 1, jsonrpc: '2.0', result: results[method] })
  )
}

async function makeAddressEngine(
  pluginId: AddressFixture['pluginId']
): Promise<FixtureEngine> {
  return await makeFixtureEngine(
    pluginId,
    pluginId === 'monero' ? { fetch: moneroFetch } : {}
  )
}

/** Asserts that `parseUri` finds this address. EVM chains lower the case. */
async function expectAccepted(
  tools: EdgeCurrencyTools,
  address: string
): Promise<void> {
  const { publicAddress } = await tools.parseUri(address)
  const expected = address.startsWith('0x') ? address.toLowerCase() : address
  assert.equal(publicAddress, expected)
}

describe('Address validation', function () {
  this.timeout(30000)

  for (const fixture of addressFixtures) {
    const {
      address,
      invalidAddressCaseId,
      invalidAddresses,
      invalidAddressError = 'InvalidPublicAddressError',
      pluginId
    } = fixture

    it(`#${invalidAddressCaseId} ${pluginId} rejects a malformed address`, async function () {
      const { tools } = await makeAddressEngine(pluginId)

      // A validator that rejects everything must not pass:
      await expectAccepted(tools, address)
      for (const invalidAddress of invalidAddresses) {
        await expectRejection(
          tools.parseUri(invalidAddress),
          `Error: ${invalidAddressError}`
        )
      }
    })
  }

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1173
  it.skip('#737421 liberland rejects an address with the prefix of another network', async function () {
    const { tools } = await makeAddressEngine('liberland')
    await expectRejection(
      tools.parseUri(polkadotAddress),
      'Error: InvalidPublicAddressError'
    )
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1177
  it.skip('#737394 hedera rejects an account ID with stray letters', async function () {
    const { tools } = await makeAddressEngine('hedera')
    for (const address of ['0.0.6789b', '0.0.67e90', '0.0.a7890']) {
      await expectRejection(
        tools.parseUri(address),
        'Error: InvalidPublicAddressError'
      )
    }
  })

  it('#780028 zano rejects an Ethereum address', async function () {
    const { addressChecks, tools } = await makeAddressEngine('zano')
    await expectRejection(
      tools.parseUri(ethereumRecipient),
      'Error: InvalidPublicAddressError'
    )

    // The SDK calls the address valid, so the plugin is what refuses it:
    assert.deepInclude(addressChecks, {
      address: ethereumRecipient,
      valid: true
    })
  })

  it('#779590 polkadot rejects an Ethereum address', async function () {
    const { tools } = await makeAddressEngine('polkadot')
    await expectRejection(
      tools.parseUri(ethereumRecipient),
      'Error: InvalidPublicAddressError'
    )
  })
})

describe('Receive addresses', function () {
  this.timeout(30000)

  for (const fixture of addressFixtures) {
    const { address, pluginId, singleAddressCaseId, transparentAddress } =
      fixture
    if (singleAddressCaseId == null) continue
    const title =
      transparentAddress == null
        ? 'has one receive address'
        : 'has one shielded and one transparent receive address'

    it(`#${singleAddressCaseId} ${pluginId} ${title}`, async function () {
      const { engine, tools } = await makeAddressEngine(pluginId)

      if (pluginId === 'hedera') {
        // The account ID that the mirror node lookup stores:
        const hederaEngine = engine as HederaEngine
        hederaEngine.otherData.hederaAccount = address
      }

      const expected = [address]
      if (transparentAddress != null) expected.push(transparentAddress)
      assert.deepEqual(await getReceiveAddresses(engine), expected)
      for (const receiveAddress of expected) {
        await expectAccepted(tools, receiveAddress)
      }
    })
  }
})

/** Every address the Receive scene can show, in every format. */
async function getReceiveAddresses(
  engine: EdgeCurrencyEngine
): Promise<string[]> {
  if (engine.getAddresses != null) {
    const addresses = await engine.getAddresses({ tokenId: null })
    return addresses.map(row => row.publicAddress)
  }
  const { legacyAddress, publicAddress, segwitAddress } =
    await engine.getFreshAddress({ tokenId: null })
  return [publicAddress, segwitAddress, legacyAddress].filter(
    (address): address is string => address != null
  )
}

/** Asserts that the wallet lacks the funds, in its own coin, for a spend. */
async function expectInsufficientFunds(
  engine: EdgeCurrencyEngine,
  spendInfo: EdgeSpendInfo
): Promise<void> {
  const error: unknown = await engine.makeSpend(spendInfo).then(
    () => assert.fail('Expecting makeSpend to reject'),
    error => error
  )
  const fundsError = asMaybeInsufficientFundsError(error)
  if (fundsError == null) throw error
  assert.isNull(fundsError.tokenId)
}

/**
 * Asserts that a balance covers a spend. `fundedSpend` says how much of that an
 * offline engine can show.
 */
async function expectSufficientFunds(
  engine: CurrencyEngine<any, any, any>,
  spendInfo: EdgeSpendInfo,
  fundedSpend: AddressFixture['fundedSpend']
): Promise<void> {
  // The check that every engine shares:
  engine.makeSpendCheck(spendInfo)

  if (fundedSpend === 'notRun') return
  if (fundedSpend === 'resolves') {
    await engine.makeSpend(spendInfo)
    return
  }
  const error: unknown = await engine.makeSpend(spendInfo).then(
    () => assert.fail('Expecting makeSpend to reject'),
    error => error
  )
  if (!String(error).includes(fundedSpend.stopsAt)) throw error
}

/** Gives the wallet this much of its own coin, all of it spendable. */
function setBalance(
  engine: CurrencyEngine<any, any, any>,
  nativeBalance: string
): void {
  engine.updateBalance(null, nativeBalance)

  // A sync tells these engines how much of the balance they can spend:
  const { pluginId } = engine.currencyInfo
  if (pluginId === 'piratechain' || pluginId === 'zcash') {
    const zcashEngine = engine as PiratechainEngine | ZcashEngine
    zcashEngine.availableZatoshi = nativeBalance
  } else if (pluginId === 'zano') {
    const zanoEngine = engine as ZanoEngine
    zanoEngine.unlockedBalanceMap.set(null, nativeBalance)
  }
}

describe('Insufficient funds', function () {
  this.timeout(30000)

  for (const fixture of addressFixtures) {
    const {
      address,
      fundedSpend,
      insufficientFundsCaseId,
      pluginId,
      recipientAddress,
      sendsToOwnAddress = false
    } = fixture
    const title =
      pluginId === 'ethereum'
        ? 'refuses to spend more than its balance, gas fee included'
        : 'refuses to spend more than its balance'

    it(`#${insufficientFundsCaseId} ${pluginId} ${title}`, async function () {
      const { engine, plugin, tools } =
        pluginId === 'ethereum' || pluginId === 'filecoinfevm'
          ? await makeFixtureEngine(pluginId, { fetch: ethereumFetch })
          : await makeAddressEngine(pluginId)

      if (pluginId === 'piratechain') {
        // This engine refuses every spend until it has synced:
        const piratechainEngine = engine as PiratechainEngine
        piratechainEngine.synchronizerStatus = 'SYNCED'
      } else if (pluginId === 'hedera') {
        // Without an account ID, this engine refuses every spend:
        const hederaEngine = engine as HederaEngine
        hederaEngine.otherData.hederaAccount = address
      }

      // `makeSpend` checks the balance first, so check the recipient here:
      await expectAccepted(tools, recipientAddress)

      const oneCoin = plugin.currencyInfo.denominations[0].multiplier
      const commonEngine = engine as CurrencyEngine<any, any, any>
      setBalance(commonEngine, oneCoin)
      assert.equal(engine.getBalance({ tokenId: null }), oneCoin)
      const makeTenCoinSpend = (publicAddress?: string): EdgeSpendInfo => ({
        tokenId: null,
        spendTargets: [{ nativeAmount: mul(oneCoin, '10'), publicAddress }]
      })
      const tenCoins = makeTenCoinSpend(recipientAddress)
      await expectInsufficientFunds(engine, tenCoins)

      if (sendsToOwnAddress) {
        // The app spends to what `parseUri` returns, not to the typed text:
        const { publicAddress } = await tools.parseUri(address)
        await expectInsufficientFunds(engine, makeTenCoinSpend(publicAddress))
      }

      if (pluginId === 'ethereum') {
        const makeCustomFeeSpend = (nativeAmount: string): EdgeSpendInfo => ({
          tokenId: null,
          spendTargets: [{ nativeAmount, publicAddress: recipientAddress }],
          networkFeeOption: 'custom',
          customNetworkFee: { gasLimit: '21000', gasPrice: '10' }
        })
        const networkFee = mul('21000', '10000000000')

        // The balance covers this amount, but not the gas fee on top:
        await expectInsufficientFunds(engine, makeCustomFeeSpend(oneCoin))
        // It covers this amount and the fee exactly:
        await engine.makeSpend(makeCustomFeeSpend(sub(oneCoin, networkFee)))
      }

      // The balance is what refused that spend, so a larger one covers it:
      setBalance(commonEngine, mul(oneCoin, '100'))
      await expectSufficientFunds(commonEngine, tenCoins, fundedSpend)
    })
  }
})

describe('Payment URI', function () {
  this.timeout(30000)

  const { caseId, nativeAmount, publicAddress, uri } = paymentUriFixture

  it(`#${caseId} ethereum puts the address and amount in its payment URI`, async function () {
    const { tools } = await makeFixtureEngine('ethereum')
    assert.equal(await tools.encodeUri({ nativeAmount, publicAddress }), uri)
  })

  async function roundTrip(
    pluginId: keyof typeof edgeCorePlugins,
    obj: EdgeEncodeUri
  ): Promise<EdgeParsedUri> {
    const { tools } = await makeFixtureEngine(pluginId)
    return await tools.parseUri(await tools.encodeUri(obj))
  }

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1178
  it.skip('ethereum reads its payment URI for a token as that token', async function () {
    const parsed = await roundTrip('ethereum', {
      currencyCode: 'USDC',
      nativeAmount: '2000000',
      publicAddress
    })
    assert.equal(parsed.nativeAmount, '2000000')
    assert.equal(parsed.currencyCode, 'USDC')
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1179
  it.skip('ripple reads its payment URI for a token as that token', async function () {
    const parsed = await roundTrip('ripple', {
      currencyCode: 'RLUSD',
      nativeAmount: '2000000000000000000',
      publicAddress: rippleAddress
    })
    assert.equal(parsed.nativeAmount, '2000000000000000000')
    assert.equal(parsed.currencyCode, 'RLUSD')
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1180
  it.skip('each EVM chain reads its own payment URI', async function () {
    const pluginIds = [
      'binancesmartchain',
      'bobevm',
      'botanix',
      'filecoinfevm',
      'hyperevm'
    ] as const
    for (const pluginId of pluginIds) {
      const parsed = await roundTrip(pluginId, { nativeAmount, publicAddress })
      assert.equal(parsed.nativeAmount, nativeAmount, pluginId)
    }
  })

  // https://github.com/EdgeApp/edge-currency-accountbased/issues/1181
  it.skip('ethereum keeps an ampersand in a payment URI label and message', async function () {
    const label = 'Tom & Jerry'
    const message = 'a=b#c&amount=9'
    const parsed = await roundTrip('ethereum', {
      label,
      message,
      publicAddress
    })
    assert.equal(parsed.metadata?.name, label)
    assert.equal(parsed.metadata?.notes, message)
    assert.isUndefined(parsed.nativeAmount)
  })
})
