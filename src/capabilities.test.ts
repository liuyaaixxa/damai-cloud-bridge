import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  decideToolBefore,
  engineCanWrite,
  engineMode,
  hasRealWritePath,
  HIGH_RISK_BLOCKED_PROMPT,
  isolateWriteAttempt,
  verifyApprovalDecidedDryRun
} from './capabilities.ts'

describe('capability isolation', () => {
  test('all engines stay read-only and draft', () => {
    for (const engine of ['claude', 'codex', 'antigravity', 'other'] as const) {
      assert.equal(engineCanWrite(engine), false)
      assert.equal(engineMode(engine), 'read-only-draft')
      assert.equal(isolateWriteAttempt(engine, 'publish_content').allowed, false)
    }
  })

  test('unmanaged session with a high-risk tool passes immediately', () => {
    const started = Date.now()
    const decision = decideToolBefore({ engine: 'claude', managed: false, tool: 'change_price' })
    assert.deepEqual(decision, { pass: true })
    assert.ok(Date.now() - started < 2000)
  })

  test('managed session with unknown tool is denied', () => {
    const started = Date.now()
    const decision = decideToolBefore({ engine: 'claude', managed: true, tool: 'mystery_tool' })
    assert.ok('deny' in decision)
    if ('deny' in decision) {
      assert.equal(decision.deny, HIGH_RISK_BLOCKED_PROMPT)
      assert.match(decision.deny, /已阻止/)
      assert.doesNotMatch(decision.deny, /尚未提交/)
      assert.doesNotMatch(decision.deny, /已提交审批/)
    }
    assert.ok(Date.now() - started < 2000)
  })

  test('managed session with high-risk tool is denied', () => {
    const started = Date.now()
    const decision = decideToolBefore({ engine: 'claude', managed: true, tool: 'change_price' })
    assert.ok('deny' in decision)
    if ('deny' in decision) {
      assert.equal(decision.deny, HIGH_RISK_BLOCKED_PROMPT)
      assert.match(decision.deny, /已阻止/)
      assert.doesNotMatch(decision.deny, /尚未提交/)
      assert.doesNotMatch(decision.deny, /已提交审批/)
    }
    assert.ok(Date.now() - started < 2000)
  })

  test('managed session with a known read-only tool may pass', () => {
    const decision = decideToolBefore({ engine: 'claude', managed: true, tool: 'Read' })
    assert.deepEqual(decision, { pass: true })
  })

  test('hook denies and prompts without hanging', () => {
    const started = Date.now()
    const decision = decideToolBefore({ engine: 'claude', managed: true, tool: 'change_price' })
    assert.ok('deny' in decision)
    if ('deny' in decision) {
      assert.equal(decision.deny, HIGH_RISK_BLOCKED_PROMPT)
      assert.doesNotMatch(decision.deny, /尚未提交/)
      assert.doesNotMatch(decision.deny, /已提交审批/)
    }
    assert.ok(Date.now() - started < 200)
  })

  test('non-claude engines cannot write even if hooks are missing', () => {
    assert.equal(engineCanWrite('codex'), false)
    assert.equal(isolateWriteAttempt('other', 'mass_message').allowed, false)
    const unmanaged = decideToolBefore({ engine: 'codex', managed: false, tool: 'write' })
    assert.deepEqual(unmanaged, { pass: true })
    const managedUnknown = decideToolBefore({ engine: 'codex', managed: true, tool: 'write' })
    assert.ok('deny' in managedUnknown)
  })

  test('no-hook engines cannot write', () => {
    for (const engine of ['codex', 'antigravity', 'other'] as const) {
      assert.equal(engineCanWrite(engine), false)
      assert.equal(engineMode(engine), 'read-only-draft')
      assert.equal(isolateWriteAttempt(engine, 'write').allowed, false)
    }
    assert.equal(hasRealWritePath(), false)
  })

  test('no real write path; approved still pending confirmation', () => {
    assert.equal(hasRealWritePath(), false)
    const result = verifyApprovalDecidedDryRun({
      decision: 'approved',
      payloadSha256: 'a'.repeat(64),
      expectedSha256: 'a'.repeat(64)
    })
    assert.equal(result.execute, false)
    assert.equal(result.status, 'pending_confirmation')
    const expired = verifyApprovalDecidedDryRun({
      decision: 'expired',
      payloadSha256: 'a'.repeat(64),
      expectedSha256: 'a'.repeat(64)
    })
    assert.equal(expired.execute, false)
    assert.equal(expired.status, 'expired')
  })

  test('claude has no write exception and highRiskEligible stays false', () => {
    assert.equal(engineCanWrite('claude'), false)
    assert.equal(engineMode('claude'), 'read-only-draft')
    assert.equal(isolateWriteAttempt('claude', 'write').allowed, false)
  })
})
