import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { fixtureReviewTargetHeader, SYNTHETIC } from './fixtures.ts'
import {
  parseReviewTargetHeader,
  REVIEW_SAFETY_MARGIN_MS,
  reviewTargetExpired,
  setReviewNowForTest
} from './review-target.ts'

describe('review target header', () => {
  test('accepts canonical v1 header fields', () => {
    const raw = fixtureReviewTargetHeader({ expiresAtUnixMs: 2_000_000_000_000 })
    const parsed = parseReviewTargetHeader(raw)
    assert.equal(parsed?.storeId, SYNTHETIC.storeUsId)
    assert.equal(parsed?.taskId, SYNTHETIC.taskId)
    assert.equal(parsed?.claimEpoch, 1)
    assert.equal(parsed?.approvalId, SYNTHETIC.pendingApprovalId)
    assert.equal(parsed?.expiresAtUnixMs, 2_000_000_000_000)
  })

  test('rejects missing, malformed, uppercase, and non-positive fields', () => {
    assert.equal(parseReviewTargetHeader(null), null)
    assert.equal(parseReviewTargetHeader(''), null)
    assert.throws(() => parseReviewTargetHeader('v1.bad'), /不规范|invalid/)
    assert.throws(
      () =>
        parseReviewTargetHeader(
          `v1.${SYNTHETIC.pendingApprovalId.toUpperCase()}.${SYNTHETIC.taskId}.1.${SYNTHETIC.pendingApprovalId}.2000000000000`
        ),
      /invalid/
    )
    assert.throws(
      () => parseReviewTargetHeader(`v1.${SYNTHETIC.storeUsId}.${SYNTHETIC.taskId}.0.${SYNTHETIC.pendingApprovalId}.2000000000000`),
      /invalid/
    )
  })

  test('disables review at the safety margin with a fixed now', () => {
    const now = 2_000_000_000_000
    setReviewNowForTest(() => now)
    try {
      assert.equal(REVIEW_SAFETY_MARGIN_MS, 30_000)
      assert.equal(reviewTargetExpired(now - 1), true)
      assert.equal(reviewTargetExpired(now), true)
      assert.equal(reviewTargetExpired(now + 15_000), true)
      assert.equal(reviewTargetExpired(now + REVIEW_SAFETY_MARGIN_MS), true)
      assert.equal(reviewTargetExpired(now + REVIEW_SAFETY_MARGIN_MS + 1), false)
    } finally {
      setReviewNowForTest(null)
    }
  })
})
