import { expect } from 'chai'
import { describe, it } from 'mocha'

import { ZcashNetworkInfo } from '../../src/zcash/zcashTypes'
import {
  computeAvailableZatoshi,
  describeLightwalletdPick,
  describeLightwalletdServer,
  normalizeLightwalletdUrl,
  pickLightwalletdServer,
  synchronizerRetryDelay
} from '../../src/zcash/zcashUtils'

const balances = {
  transparentAvailableZatoshi: '10',
  transparentTotalZatoshi: '20',
  saplingAvailableZatoshi: '100',
  saplingTotalZatoshi: '200',
  orchardAvailableZatoshi: '1000',
  orchardTotalZatoshi: '2000',
  ironwoodAvailableZatoshi: '10000',
  ironwoodTotalZatoshi: '20000'
}

const defaultRpcNode: ZcashNetworkInfo['rpcNode'] = {
  networkName: 'mainnet',
  defaultHost: 'zec.rocks',
  defaultPort: 443
}

describe('zcash utils', function () {
  describe('computeAvailableZatoshi', function () {
    it('sums the shielded pools and excludes transparent', function () {
      expect(computeAvailableZatoshi(balances)).equals('11100')
    })
  })

  describe('normalizeLightwalletdUrl', function () {
    it('defaults a bare host to https and port 443', function () {
      expect(normalizeLightwalletdUrl('na.zec.rocks')).deep.equals({
        url: 'https://na.zec.rocks:443',
        port: 443
      })
    })

    it('keeps the port of host:port', function () {
      expect(normalizeLightwalletdUrl('na.zec.rocks:9067')).deep.equals({
        url: 'https://na.zec.rocks:9067',
        port: 9067
      })
    })

    it('drops a trailing slash', function () {
      expect(normalizeLightwalletdUrl('na.zec.rocks:9067/')).deep.equals({
        url: 'https://na.zec.rocks:9067',
        port: 9067
      })
      expect(normalizeLightwalletdUrl('https://na.zec.rocks/')?.url).equals(
        'https://na.zec.rocks:443'
      )
    })

    it('lowercases the scheme and host', function () {
      expect(normalizeLightwalletdUrl('HTTPS://Na.Zec.Rocks')?.url).equals(
        'https://na.zec.rocks:443'
      )
    })

    it('keeps http and its port', function () {
      expect(normalizeLightwalletdUrl('http://10.0.0.5:9067')).deep.equals({
        url: 'http://10.0.0.5:9067',
        port: 9067
      })
    })

    it('accepts a bracketed IPv6 host', function () {
      expect(
        normalizeLightwalletdUrl('https://[2001:db8::1]:9067')
      ).deep.equals({ url: 'https://[2001:db8::1]:9067', port: 9067 })
      expect(normalizeLightwalletdUrl('[2001:DB8::1]')?.url).equals(
        'https://[2001:db8::1]:443'
      )
    })

    it('trims surrounding whitespace', function () {
      expect(normalizeLightwalletdUrl('  na.zec.rocks:443 \n')?.url).equals(
        'https://na.zec.rocks:443'
      )
    })

    it('accepts the edge ports 1 and 65535', function () {
      expect(normalizeLightwalletdUrl('host:1')?.port).equals(1)
      expect(normalizeLightwalletdUrl('host:65535')?.port).equals(65535)
    })

    for (const entry of [
      '',
      '   ',
      'https://host/x',
      'https://host?x=1',
      'https://host#x',
      'na zec.rocks',
      'ftp://host',
      'http://host',
      'http://host/',
      '2001:db8::1',
      'https://[host]:443',
      'https://user@host:443',
      'https://user:secret@host',
      'host:0',
      'host:65536',
      'host:abc',
      'https://host:'
    ]) {
      it(`rejects ${JSON.stringify(entry)}`, function () {
        expect(normalizeLightwalletdUrl(entry)).equals(undefined)
      })
    }
  })

  describe('pickLightwalletdServer', function () {
    it('returns the default rpcNode when custom servers are off', function () {
      expect(
        pickLightwalletdServer(defaultRpcNode, {
          enableCustomServers: false,
          customServers: ['https://na.zec.rocks:443']
        })
      ).deep.equals({ server: defaultRpcNode })
    })

    it('returns the default rpcNode when the list is empty', function () {
      expect(
        pickLightwalletdServer(defaultRpcNode, {
          enableCustomServers: true,
          customServers: []
        })
      ).deep.equals({ server: defaultRpcNode })
    })

    it('uses the first custom server when on', function () {
      expect(
        pickLightwalletdServer(defaultRpcNode, {
          enableCustomServers: true,
          customServers: ['https://na.zec.rocks:443', 'other']
        })
      ).deep.equals({
        server: {
          networkName: 'mainnet',
          defaultHost: 'https://na.zec.rocks:443',
          defaultPort: 443
        }
      })
    })

    it('takes networkName from rpcNode', function () {
      const testnet: ZcashNetworkInfo['rpcNode'] = {
        ...defaultRpcNode,
        networkName: 'testnet'
      }
      expect(
        pickLightwalletdServer(testnet, {
          enableCustomServers: true,
          customServers: ['host:9067']
        }).server
      ).deep.equals({
        networkName: 'testnet',
        defaultHost: 'https://host:9067',
        defaultPort: 9067
      })
    })

    it('returns an info-server override unchanged when custom is off', function () {
      const override: ZcashNetworkInfo['rpcNode'] = {
        networkName: 'mainnet',
        defaultHost: 'override.example',
        defaultPort: 9067
      }
      const result = pickLightwalletdServer(override, {
        enableCustomServers: false,
        customServers: []
      })
      expect(result).deep.equals({ server: override })
      expect(result.server).equals(override)
    })

    it('rejects an invalid first entry without falling back', function () {
      expect(
        pickLightwalletdServer(defaultRpcNode, {
          enableCustomServers: true,
          customServers: ['https://na.zec.rocks/path', 'na.zec.rocks']
        })
      ).deep.equals({ rejectedEntry: 'https://na.zec.rocks/path' })
    })
  })

  describe('describeLightwalletdPick', function () {
    it('describes a chosen server by its URL', function () {
      expect(describeLightwalletdPick({ server: defaultRpcNode })).equals(
        'https://zec.rocks:443'
      )
    })

    it('describes a rejected entry without printing it', function () {
      expect(describeLightwalletdPick({ rejectedEntry: 'bad/path' })).equals(
        'invalid custom server entry'
      )
    })
  })

  describe('describeLightwalletdServer', function () {
    it('prints a host containing :// as is', function () {
      expect(
        describeLightwalletdServer({
          networkName: 'mainnet',
          defaultHost: 'http://10.0.0.5:9067',
          defaultPort: 9067
        })
      ).equals('http://10.0.0.5:9067')
    })

    it('prints a bare host as https://host:port', function () {
      expect(describeLightwalletdServer(defaultRpcNode)).equals(
        'https://zec.rocks:443'
      )
    })
  })

  describe('synchronizerRetryDelay', function () {
    it('waits 2 s after the first failure and doubles per failure', function () {
      expect([1, 2, 3, 4, 5].map(synchronizerRetryDelay)).deep.equals([
        2000, 4000, 8000, 16000, 32000
      ])
    })

    it('waits at most 60 s', function () {
      expect(synchronizerRetryDelay(6)).equals(60000)
      expect(synchronizerRetryDelay(50)).equals(60000)
    })
  })
})
