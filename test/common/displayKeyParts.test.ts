import { assert } from 'chai'
import { describe, it } from 'mocha'

import { makeKeyParts } from '../../src/common/displayKeyParts'

describe('makeKeyParts', function () {
  it('leaves out undefined and empty values', function () {
    assert.deepEqual(
      makeKeyParts([
        { name: 'mnemonic', value: undefined, secret: true },
        { name: 'passphrase', value: '', secret: true },
        { name: 'derivationPath', secret: false }
      ]),
      []
    )
  })

  it('turns numbers into strings and keeps zero', function () {
    assert.deepEqual(
      makeKeyParts([
        { name: 'birthdayHeight', value: 0, secret: false },
        { name: 'other', value: 2000000, secret: false }
      ]),
      [
        { name: 'birthdayHeight', value: '0', secret: false },
        { name: 'other', value: '2000000', secret: false }
      ]
    )
  })

  it('keeps the order and the secret flags', function () {
    const parts = [
      { name: 'b', value: '1', secret: false },
      { name: 'a', value: '2', secret: true },
      { name: 'c', value: '3', secret: false }
    ]
    assert.deepEqual(makeKeyParts(parts), parts)
  })
})
