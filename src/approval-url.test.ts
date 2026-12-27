import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { expectedApprovalUrl, urlContainsToken, validateApprovalJump, validatePairingJump } from './approval-url.ts'
import { isStrictUuid } from './uuid.ts'

const ID = '550e8400-e29b-41d4-a716-446655440000'
const CLOUD = 'https://cloud.example.test'
const AT = String.fromCharCode(64)

function jump(overrides: Partial<Parameters<typeof validateApprovalJump>[0]> = {}) {
  return validateApprovalJump({
    cloudUrl: CLOUD,
    approvalId: ID,
    responseApprovalId: ID,
    approvalUrl: `${CLOUD}/approvals/${ID}`,
    ...overrides
  })
}

describe('approval URL matrix', () => {
  test('accepts exact origin plus /approvals/{id}', () => {
    assert.equal(jump(), `${CLOUD}/approvals/${ID}`)
    assert.equal(expectedApprovalUrl(CLOUD, ID), `${CLOUD}/approvals/${ID}`)
  })

  test('requires matching approvalId and strict UUID', () => {
    assert.equal(isStrictUuid(ID), true)
    assert.equal(isStrictUuid('550e8400e29b41d4a716446655440000xxxx'), false)
    assert.equal(isStrictUuid('not-a-uuid-but-36-characters-long!!'), false)
    assert.equal(isStrictUuid('00000000-0000-0000-0000-000000000000'), false)
    assert.throws(() => jump({ responseApprovalId: '550e8400-e29b-41d4-a716-446655440001' }))
    assert.throws(() => jump({ approvalId: 'zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz' }))
    assert.throws(() =>
      jump({
        approvalId: ID.toUpperCase(),
        responseApprovalId: ID.toUpperCase(),
        approvalUrl: `${CLOUD}/approvals/${ID.toUpperCase()}`
      })
    )
  })

  test('https required; http only on loopback; ports from settings', () => {
    assert.throws(() =>
      jump({
        cloudUrl: 'http://cloud.example.test',
        approvalUrl: `http://cloud.example.test/approvals/${ID}`
      })
    )
    const loop = 'http://127.0.0.1'
    assert.equal(
      validateApprovalJump({
        cloudUrl: loop,
        cloudPort: 4300,
        approvalId: ID,
        responseApprovalId: ID,
        approvalUrl: `http://127.0.0.1:4300/approvals/${ID}`
      }),
      `http://127.0.0.1:4300/approvals/${ID}`
    )
    assert.equal(
      validateApprovalJump({
        cloudUrl: 'http://localhost',
        cloudPort: 4380,
        approvalId: ID,
        responseApprovalId: ID,
        approvalUrl: `http://localhost:4380/approvals/${ID}`
      }),
      `http://localhost:4380/approvals/${ID}`
    )
  })

  test('rejects credentials, query, fragment, encoding, and cross-origin', () => {
    assert.throws(() => jump({ approvalUrl: `https://user:pass${AT}cloud.example.test/approvals/${ID}` }))
    assert.throws(() => jump({ approvalUrl: `${CLOUD}/approvals/${ID}?x=1` }))
    assert.throws(() => jump({ approvalUrl: `${CLOUD}/approvals/${ID}#frag` }))
    assert.throws(() => jump({ approvalUrl: `${CLOUD}/approvals/${ID}%2f..` }))
    assert.throws(() => jump({ approvalUrl: `https://evil.example.test/approvals/${ID}` }))
    assert.equal(urlContainsToken(`${CLOUD}/approvals/${ID}?token=dmb_abc`), true)
  })

  test('pairing jump accepts trusted origin plus /pair or /pilot/nodes', () => {
    assert.equal(validatePairingJump(CLOUD, `${CLOUD}/pair`), `${CLOUD}/pair`)
    assert.equal(validatePairingJump(CLOUD, `${CLOUD}/pilot/nodes`), `${CLOUD}/pilot/nodes`)
    assert.throws(() => validatePairingJump(CLOUD, `${CLOUD}/pilot/nodes?code=ABCD2345`))
    assert.throws(() => validatePairingJump(CLOUD, `${CLOUD}/pilot/nodes#frag`))
    assert.throws(() => validatePairingJump(CLOUD, `${CLOUD}/pilot/nodes/extra`))
    assert.throws(() => validatePairingJump(CLOUD, `${CLOUD}/pair?x=1`))
    assert.throws(() => validatePairingJump(CLOUD, `${CLOUD}/pair#frag`))
    assert.throws(() => validatePairingJump(CLOUD, `https://user:pass${AT}cloud.example.test/pair`))
    assert.throws(() => validatePairingJump(CLOUD, `${CLOUD}/login`))
    assert.throws(() => validatePairingJump(CLOUD, `${CLOUD}/approvals/${ID}`))
    assert.throws(() => validatePairingJump(CLOUD, `${CLOUD}/pair/`))
    assert.throws(() => validatePairingJump(CLOUD, `${CLOUD}/pair/extra`))
    assert.throws(() => validatePairingJump(CLOUD, `${CLOUD}/%70air`))
    assert.throws(() => validatePairingJump(CLOUD, `${CLOUD}/pair%2f`))
    assert.throws(() => validatePairingJump(CLOUD, `https://evil.example.test/pair`))
  })
})
