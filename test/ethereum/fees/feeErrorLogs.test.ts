import { assert } from 'chai'
import { EdgeFetchFunction, makeFakeIo } from 'edge-core-js'
import { afterEach, describe, it } from 'mocha'

import type { EthereumEngine } from '../../../src/ethereum/EthereumEngine'
import { EthereumInitOptions } from '../../../src/ethereum/ethereumTypes'
import {
  cleanServerText,
  describeFeeError
} from '../../../src/ethereum/fees/describeFeeError'
import { base } from '../../../src/ethereum/info/baseInfo'
import { binancesmartchain } from '../../../src/ethereum/info/binancesmartchainInfo'
import { ethereum } from '../../../src/ethereum/info/ethereumInfo'
import { fakeEngineCallbacks } from '../../fake/fakeEngineCallbacks'
import { makeRecordingLog } from '../../fake/fakeLog'
import { hideConsoleErrors } from '../../fake/hideConsoleErrors'
import { waitUntil } from '../../fake/waitUntil'

const plugins = { base, binancesmartchain, ethereum }

/** Its percent-encoded form differs from the plain one. */
const KEY = 'Zq7+Wv9/Jk3='

const initOptions: Required<EthereumInitOptions> = {
  alchemyApiKey: KEY,
  amberdataApiKey: KEY,
  blockchairApiKey: KEY,
  blockscoutApiKey: [KEY],
  drpcApiKey: KEY,
  etherscanApiKey: [KEY],
  evmScanApiKey: [KEY],
  gasStationApiKey: KEY,
  infuraProjectId: KEY,
  nowNodesApiKey: KEY,
  poktPortalApiKey: KEY,
  quiknodeApiKey: KEY
}

interface FakeRequest {
  url: string
  body: string
}

/** Returns a reply, or throws like a failed request. */
type Answer = (request: FakeRequest) => { status?: number; body: unknown }

interface FeeTestWallet {
  address: string
  engine: EthereumEngine
  errors: string[]
  requests: FakeRequest[]
  warnings: string[]
}

const isGasTracker = ({ url }: FakeRequest): boolean =>
  url.includes('module=gastracker')
const isInfoServer = ({ url }: FakeRequest): boolean =>
  url.includes('/v1/networkFees/')

const throwWithUrl: Answer = ({ url }) => {
  throw new TypeError(`request to ${url} or ${encodeURIComponent(url)} failed`)
}

describe('EVM fee error logs', function () {
  this.timeout(10000)

  // Block height and nonce failures go to the console with their stack:
  hideConsoleErrors()

  const engines: EthereumEngine[] = []
  afterEach(async function () {
    for (const engine of engines.splice(0)) await engine.killEngine()
  })

  async function makeWallet(
    pluginId: keyof typeof plugins,
    answer: Answer
  ): Promise<FeeTestWallet> {
    const requests: FakeRequest[] = []
    const fetch = async (url: string, opts: any = {}): Promise<unknown> => {
      const request = { url, body: String(opts.body ?? '') }
      requests.push(request)
      const { status = 200, body } = answer(request)
      const text = typeof body === 'string' ? body : JSON.stringify(body)
      return {
        headers: new Headers(),
        json: async () => JSON.parse(text),
        ok: status < 300,
        status,
        text: async () => text
      }
    }
    const io = {
      ...makeFakeIo(),
      fetch: fetch as unknown as EdgeFetchFunction,
      fetchCors: fetch as unknown as EdgeFetchFunction
    }
    const { log, errors, warnings } = makeRecordingLog()

    const plugin = plugins[pluginId]({
      // Engines write keys into their server list and fees into their fee
      // table. This gives each plugin its own copies, not the shared defaults:
      infoPayload: {
        networkAdapterConfigs: [
          { type: 'rpc', servers: ['https://rpc.test/v2/{{alchemyApiKey}}'] },
          { type: 'evmscan', servers: ['https://api.etherscan.io'] }
        ],
        networkFees: { default: {} }
      },
      initOptions,
      io,
      log,
      nativeIo: {},
      pluginDisklet: io.disklet
    })
    const tools = await plugin.makeCurrencyTools()
    const { walletType } = plugin.currencyInfo
    const keys: any = await tools.createPrivateKey(walletType)
    const walletInfo = { id: pluginId, type: walletType, keys }
    Object.assign(keys, await tools.derivePublicKey(walletInfo))

    const engine: any = await plugin.makeCurrencyEngine(walletInfo, {
      callbacks: fakeEngineCallbacks,
      customTokens: {},
      enabledTokenIds: [],
      log,
      userSettings: {},
      walletLocalDisklet: io.disklet,
      walletLocalEncryptedDisklet: io.disklet,
      walletSettings: {}
    })
    engines.push(engine)

    // The payload cleaner drops this flag, so turn the gas tracker on here:
    for (const config of engine.networkInfo.networkAdapterConfigs) {
      if (config.type === 'evmscan') config.gastrackerSupport = true
    }
    return { address: keys.publicKey, engine, errors, requests, warnings }
  }

  it('names the error of each failed provider and base fee', async function () {
    const { address, engine, errors, requests } = await makeWallet(
      'ethereum',
      throwWithUrl
    )
    await engine.updateNetworkFees()

    // The gas tracker, the base fee provider, and the base fee itself:
    assert.lengthOf(errors, 3)
    assert.match(
      errors[0],
      /^Error fetching fees from EvmScan\. TypeError: request to api\.etherscan\.io or .* failed$/
    )
    assert.match(
      errors[1],
      /^Error fetching fees from BaseFeePerGas\. TypeError: request to rpc\.test or .* failed$/
    )
    assert.match(
      errors[2],
      /^Error fetching base fee: TypeError: request to rpc\.test or .* failed$/
    )
    for (const line of errors) assert.include(line, '<key>')
    assertNoKey(errors)

    assert.isAtLeast(requests.length, 3)
    assertNoAddress(address, errors, requests)
  })

  it('uses the next provider after a failure', async function () {
    const { engine, errors } = await makeWallet('ethereum', request =>
      isGasTracker(request)
        ? throwWithUrl(request)
        : { body: { result: { baseFeePerGas: '0x2540be400' } } }
    )
    await engine.updateNetworkFees()

    assert.lengthOf(errors, 1)
    assert.match(errors[0], /^Error fetching fees from EvmScan\. TypeError: /)
    // 10 gwei times each multiplier, plus the 2 gwei priority fee:
    const { baseFee, gasPrice } = engine.networkInfo.networkFees.default
    assert.equal(baseFee, '0x2540be400')
    assert.equal(gasPrice?.lowFee, '12000000000')
    assert.equal(gasPrice?.standardFeeLow, '14500000000')
    assert.equal(gasPrice?.standardFeeHigh, '17000000000')
    assert.equal(gasPrice?.highFee, '19500000000')
  })

  it('names the info server error and starts the fee loop', async function () {
    const { engine, warnings } = await makeWallet('ethereum', throwWithUrl)
    await engine.startEngine()

    await waitUntil(() => isFeeLoopStarted(engine))
    const lines = warnings.filter(line => line.includes('Info Server'))
    assert.lengthOf(lines, 1)
    assert.match(
      lines[0],
      /^Error fetching fees from Info Server: TypeError: request to info\d\.edge\.app /
    )
  })

  for (const [name, status, body] of [
    ['a JSON', 500, { error: 'down' }],
    ['an empty', 502, '']
  ] as const) {
    it(`gives the status of ${name} info server error`, async function () {
      const { engine, warnings } = await makeWallet('ethereum', request =>
        isInfoServer(request) ? { status, body } : throwWithUrl(request)
      )
      await engine.startEngine()

      await waitUntil(() => isFeeLoopStarted(engine))
      const lines = warnings.filter(line => line.includes('Info Server'))
      assert.deepEqual(lines, [
        `Error fetching fees from Info Server: Error: Info server fetch error: ${status}`
      ])
    })
  }

  it('names the base fee error after the info server answers', async function () {
    const { engine, errors } = await makeWallet('ethereum', request =>
      isInfoServer(request) ? { body: { default: {} } } : throwWithUrl(request)
    )
    // Keep the fee loop out, since it logs the same line:
    engine.updateNetworkFees = async () => {}
    await engine.startEngine()

    await waitUntil(() => isFeeLoopStarted(engine))
    const lines = errors.filter(line => line.includes('base fee'))
    assert.lengthOf(lines, 1)
    assert.match(
      lines[0],
      /^Error fetching base fee: TypeError: request to rpc\.test /
    )
    assertNoKey(lines)
  })

  for (const { pluginId, start } of [
    {
      pluginId: 'base',
      start:
        'fetchFeesFromFeeHistory failed: Error: eth_feeHistory fetch error: 403 from rpc.test: '
    },
    {
      pluginId: 'binancesmartchain',
      start:
        'Error fetching fees from RPC. Error: fetchFeesFromRpc fetch error: 403 from rpc.test: '
    }
  ] as const) {
    const getBodyLine = async (body: string): Promise<string> => {
      const { address, engine, errors, requests, warnings } = await makeWallet(
        pluginId,
        () => ({ status: 403, body })
      )
      await engine.updateNetworkFees()

      const all = [...errors, ...warnings]
      assertNoKey(all)
      assertNoAddress(address, all, requests)
      const lines = all.filter(line => line.startsWith(start))
      assert.lengthOf(lines, 1)
      return lines[0]
    }

    it(`gives the status and host of an empty reply on ${pluginId}`, async function () {
      assert.equal(await getBodyLine(''), start)
    })

    it(`cuts a large error page on ${pluginId}`, async function () {
      const line = await getBodyLine(`${KEY} is denied ${'x'.repeat(10000)}`)
      assert.include(line, '<key> is denied')
      assert.isBelow(line.length, 700)
    })

    it(`leaves no part of a key at the cut on ${pluginId}`, async function () {
      // The cut counts from the error's name:
      const prefix = start.slice(start.indexOf('Error: '))
      const padding = 'x'.repeat(500 - prefix.length - KEY.length / 2)
      const line = await getBodyLine(`${padding}${KEY}${'x'.repeat(10000)}`)
      assert.include(line, `${padding}<key>`)
      assert.isBelow(line.length, 700)
    })
  }

  it('leaves no key in a data dump', async function () {
    const { engine } = await makeWallet('ethereum', throwWithUrl)
    engine.networkInfo.networkAdapterConfigs = [
      {
        type: 'rpc',
        servers: [
          `https://a.test/${KEY}`,
          `https://b.test/?key=${KEY}`,
          `https://c.test/?key=${encodeURIComponent(KEY)}`
        ]
      }
    ]
    const { data } = await engine.dumpData()
    assert.deepEqual(data.networkConfig, {
      networkAdapterConfigs: [
        {
          type: 'rpc',
          servers: [
            'https://a.test/<key>',
            'https://b.test/?key=<key>',
            'https://c.test/?key=<key>'
          ]
        }
      ]
    })
  })

  it('cuts a long JSON-RPC error', async function () {
    const { engine, errors, warnings } = await makeWallet('ethereum', () => ({
      body: { error: { code: -32000, message: 'x'.repeat(10000) } }
    }))
    await engine.updateNetworkFees()

    const isReply = (line: string): boolean =>
      line.includes('get_baseFeePerGas error response')
    assert.lengthOf(warnings.filter(isReply), 2)
    assert.lengthOf(errors.filter(isReply), 2)
    for (const line of [...errors, ...warnings])
      assert.isBelow(line.length, 700)
  })

  it('cleans a JSON-RPC error and a gas tracker refusal', async function () {
    const message = `${KEY} and ${encodeURIComponent(KEY)} are over the limit`
    const { address, engine, errors, requests, warnings } = await makeWallet(
      'ethereum',
      request =>
        isGasTracker(request)
          ? { body: { status: '0', message: 'NOTOK', result: message } }
          : { body: { error: { code: -32000, message } } }
    )
    await engine.updateNetworkFees()

    const cleaned = '<key> and <key> are over the limit'
    const reply = `multicast get_baseFeePerGas error response from rpc.test: {"code":-32000,"message":"${cleaned}"}`
    assert.deepEqual(errors, [
      `Error fetching fees from EvmScan. Error: fetchFeesFromEvmScan unrecognized response message: NOTOK: ${cleaned}`,
      `Error fetching fees from BaseFeePerGas. Error: ${reply}`,
      `Error fetching base fee: Error: ${reply}`
    ])
    // The base fee provider and the base fee itself ask once each:
    assert.deepEqual(
      warnings.filter(line => line.includes('get_baseFeePerGas')),
      [reply, reply]
    )
    assertNoKey([...errors, ...warnings])
    assertNoAddress(address, [...errors, ...warnings], requests)
  })
})

describe('describeFeeError', function () {
  it('gives the name and message', function () {
    assert.equal(
      describeFeeError(new TypeError('Network request failed'), {}),
      'TypeError: Network request failed'
    )
  })

  it('accepts a thrown string', function () {
    assert.equal(
      describeFeeError('no key-1 here', { alchemyApiKey: 'key-1' }),
      'no <key> here'
    )
  })

  it('cleans every key of a list and skips empty keys', function () {
    assert.equal(
      describeFeeError(new Error('key-1, key-2, key-3'), {
        alchemyApiKey: '',
        blockscoutApiKey: [],
        drpcApiKey: undefined,
        etherscanApiKey: ['key-1', '', 'key-2'],
        infuraProjectId: 'key-3'
      }),
      'Error: <key>, <key>, <key>'
    )
  })

  it('replaces a key that contains another as a whole', function () {
    assert.equal(
      describeFeeError(new Error('abc-long and abc'), {
        alchemyApiKey: 'abc',
        drpcApiKey: 'abc-long'
      }),
      'Error: <key> and <key>'
    )
  })

  it('cuts only text over 500 characters', function () {
    assert.equal(cleanServerText('x'.repeat(500), {}), 'x'.repeat(500))
    assert.equal(cleanServerText('x'.repeat(501), {}), `${'x'.repeat(500)}…`)
  })
})

/** Fails on any four characters in a row of the key, plain or encoded. */
function assertNoKey(lines: string[]): void {
  for (const key of [KEY, encodeURIComponent(KEY)]) {
    for (let i = 0; i + 4 <= key.length; ++i) {
      const part = key.slice(i, i + 4)
      for (const line of lines) assert.notInclude(line, part)
    }
  }
}

function assertNoAddress(
  address: string,
  lines: string[],
  requests: FakeRequest[]
): void {
  const bare = address.toLowerCase().replace('0x', '')
  assert.lengthOf(bare, 40)
  const texts = [...lines, ...requests.map(({ url, body }) => url + body)]
  for (const text of texts) assert.notInclude(text.toLowerCase(), bare)
}

function isFeeLoopStarted(engine: any): boolean {
  return engine.tasks.get('updateNetworkFees')?.started === true
}
