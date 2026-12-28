import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { hostApiAtLeast, requireHostApi } from './host-api.ts'

describe('Host API floor', () => {
  test('requires Host API 1.10 from orca.api major and minor', () => {
    assert.equal(hostApiAtLeast({ major: 1, minor: 10 }), true)
    assert.equal(hostApiAtLeast({ major: 1, minor: 11 }), true)
    assert.equal(hostApiAtLeast({ major: 2, minor: 0 }), true)
    assert.equal(hostApiAtLeast({ major: 1, minor: 9 }), false)
    assert.equal(hostApiAtLeast({ major: 0, minor: 99 }), false)
    assert.equal(hostApiAtLeast(undefined), false)
    requireHostApi({ major: 1, minor: 10 })
    assert.throws(() => requireHostApi({ major: 1, minor: 9 }), /1\.10/)
  })
})
