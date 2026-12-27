import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { parseBootstrapRes, parseRegisterPending, parseRegisterRegistered, parseSnapshotHeld } from './schema.ts'
import {
  fixtureBootstrapRes,
  fixtureRegisterPending,
  fixtureRegisterRegistered,
  fixtureReviewTargetHeader,
  fixtureRevokedFrame,
  fixtureSnapshotFrame,
  fixtureTaskWakeupFrame,
  SYNTHETIC
} from './fixtures.ts'
import {
  applyBootstrap,
  applyReviewTargetHeader,
  applyServerFrame,
  beginPairing,
  beginReconnect,
  completeRegistration,
  connectCloud,
  currentNodeId,
  disconnectCloud,
  finishReconnect,
  rejectIdempotentReplay,
  rememberDisplayedReviewTarget,
  resetSession,
  reusableConfigVersion,
  selectStore,
  sessionView,
  verifyReviewTarget,
  type SessionSecrets
} from './session.ts'
import { fixtureBootstrapNotModified } from './fixtures.ts'
import { REVIEW_SAFETY_MARGIN_MS, setReviewNowForTest } from './review-target.ts'

function memorySecrets(): SessionSecrets {
  const data: Record<string, string> = {}
  return {
    async set(key, value) {
      data[key] = value
    },
    async delete(key) {
      delete data[key]
    },
    async get(key) {
      return data[key] ?? null
    }
  }
}

async function readySession(allowed: 'us' | 'both' = 'us') {
  resetSession()
  const secrets = memorySecrets()
  beginPairing(parseRegisterPending(fixtureRegisterPending('https://cloud.example.test')))
  await completeRegistration(
    parseRegisterRegistered(fixtureRegisterRegistered('https://cloud.example.test', allowed)),
    secrets
  )
  connectCloud(SYNTHETIC.storeUsId)
  applyBootstrap(parseBootstrapRes(fixtureBootstrapRes(SYNTHETIC.storeUsId, 'https://cloud.example.test'), SYNTHETIC.storeUsId))
  return secrets
}

function pendingHeld(options: { cancelRequested?: boolean; claimEpoch?: number; approvalStatus?: 'pending' | 'expired' } = {}) {
  return parseSnapshotHeld(
    fixtureSnapshotFrame({
      includePending: true,
      cancelRequested: options.cancelRequested,
      claimEpoch: options.claimEpoch,
      approvalStatus: options.approvalStatus
    }).held
  )
}

describe('review target fail-closed', () => {
  test('matching header and fresh held open a same-store pending target', async () => {
    const secrets = await readySession('us')
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true }), secrets)
    applyReviewTargetHeader(fixtureReviewTargetHeader())
    const view = sessionView()
    assert.equal(view.reviewEnabled, true)
    assert.equal(view.pendingApprovalId, SYNTHETIC.pendingApprovalId)
    rememberDisplayedReviewTarget()
    const pending = verifyReviewTarget(SYNTHETIC.pendingApprovalId)
    assert.equal(pending.storeId, SYNTHETIC.storeUsId)
    assert.equal(pending.taskId, SYNTHETIC.taskId)
    assert.equal(pending.claimEpoch, 1)
  })

  test('v1 pending held without a review-target header is not a review target', async () => {
    const secrets = await readySession('us')
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true }), secrets)
    applyReviewTargetHeader(null)
    const view = sessionView()
    assert.equal(view.reviewEnabled, false)
    assert.equal(view.pendingApprovalId, '')
    assert.match(view.reviewGap, /未返回审阅目标|无法/)
    assert.throws(() => verifyReviewTarget(SYNTHETIC.pendingApprovalId), /未返回审阅目标|没有有效待审目标/)
  })

  test('single allowed store is not used to guess a missing held store', async () => {
    const secrets = await readySession('us')
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true }), secrets)
    assert.equal(sessionView().stores.length, 1)
    applyReviewTargetHeader(null)
    await applyServerFrame(fixtureTaskWakeupFrame(SYNTHETIC.storeUsId), secrets)
    assert.equal(sessionView().reviewEnabled, false)
    assert.equal(sessionView().pendingApprovalId, '')
  })

  test('malformed or expired header disables review', async () => {
    const secrets = await readySession('us')
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true }), secrets)
    applyReviewTargetHeader('v1.not-a-target')
    assert.equal(sessionView().reviewEnabled, false)
    assert.match(sessionView().reviewGap, /不规范/)
    applyReviewTargetHeader(fixtureReviewTargetHeader({ expiresAtUnixMs: Date.now() - 120_000 }))
    assert.equal(sessionView().reviewEnabled, false)
    assert.match(sessionView().reviewGap, /过期/)
  })

  test('expired unreaped pending held is not a valid review target', async () => {
    const secrets = await readySession('us')
    await applyServerFrame(
      fixtureSnapshotFrame({ includePending: true, approvalStatus: 'pending' }),
      secrets
    )
    applyReviewTargetHeader(fixtureReviewTargetHeader({ expiresAtUnixMs: Date.now() - 120_000 }))
    assert.equal(pendingHeld()[0]?.approval?.status, 'pending')
    assert.equal(sessionView().reviewEnabled, false)
    await applyServerFrame(
      fixtureSnapshotFrame({ includePending: true, approvalStatus: 'expired' }),
      secrets
    )
    applyReviewTargetHeader(fixtureReviewTargetHeader())
    assert.equal(sessionView().reviewEnabled, false)
    assert.equal(sessionView().pendingApprovalId, '')
  })

  test('other-store pending is not the current store review target', async () => {
    const secrets = await readySession('both')
    await applyServerFrame(
      fixtureSnapshotFrame({
        includePending: true,
        stores: [
          { storeId: SYNTHETIC.storeUsId, configVersion: 1 },
          { storeId: SYNTHETIC.storeKsaId, configVersion: 1 }
        ]
      }),
      secrets
    )
    applyReviewTargetHeader(fixtureReviewTargetHeader({ storeId: SYNTHETIC.storeKsaId }))
    assert.equal(sessionView().selectedStoreId, SYNTHETIC.storeUsId)
    assert.equal(sessionView().reviewEnabled, false)
    assert.equal(sessionView().pendingApprovalId, '')
    selectStore(SYNTHETIC.storeKsaId)
    applyBootstrap(
      parseBootstrapRes(fixtureBootstrapRes(SYNTHETIC.storeKsaId, 'https://cloud.example.test'), SYNTHETIC.storeKsaId)
    )
    await applyServerFrame(
      fixtureSnapshotFrame({
        includePending: true,
        stores: [
          { storeId: SYNTHETIC.storeUsId, configVersion: 1 },
          { storeId: SYNTHETIC.storeKsaId, configVersion: 1 }
        ]
      }),
      secrets
    )
    applyReviewTargetHeader(fixtureReviewTargetHeader({ storeId: SYNTHETIC.storeKsaId }))
    assert.equal(sessionView().selectedStoreId, SYNTHETIC.storeKsaId)
    assert.equal(sessionView().reviewEnabled, true)
  })

  test('cancelRequested pending is not a review target', async () => {
    const secrets = await readySession('us')
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true, cancelRequested: true }), secrets)
    applyReviewTargetHeader(fixtureReviewTargetHeader())
    assert.equal(pendingHeld({ cancelRequested: true })[0]?.cancelRequested, true)
    assert.equal(sessionView().reviewEnabled, false)
    assert.equal(sessionView().pendingApprovalId, '')
    assert.match(sessionView().reviewGap, /取消/)
    assert.throws(() => verifyReviewTarget(SYNTHETIC.pendingApprovalId), /取消|没有有效待审目标|无法/)
  })

  test('unprovable or mismatched task epoch disables review', async () => {
    const secrets = await readySession('us')
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true, claimEpoch: 2 }), secrets)
    applyReviewTargetHeader(fixtureReviewTargetHeader({ claimEpoch: 1 }))
    assert.equal(pendingHeld({ claimEpoch: 2 })[0]?.claimEpoch, 2)
    assert.equal(sessionView().reviewEnabled, false)
  })

  test('approved held is not treated as pending', async () => {
    const secrets = await readySession('us')
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true, approvalStatus: 'approved' }), secrets)
    applyReviewTargetHeader(fixtureReviewTargetHeader())
    assert.equal(sessionView().reviewEnabled, false)
    assert.equal(sessionView().pendingApprovalId, '')
  })

  test('disconnect, reconnect, and revoke clear pending targets and disable review', async () => {
    const secrets = await readySession('us')
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true }), secrets)
    applyReviewTargetHeader(fixtureReviewTargetHeader())
    assert.equal(sessionView().reviewEnabled, true)
    disconnectCloud()
    assert.equal(sessionView().connected, false)
    assert.equal(sessionView().reviewEnabled, false)
    assert.equal(sessionView().pendingApprovalId, '')
    assert.throws(() => verifyReviewTarget(SYNTHETIC.pendingApprovalId), /云端未连接/)

    connectCloud(SYNTHETIC.storeUsId)
    applyBootstrap(parseBootstrapRes(fixtureBootstrapRes(SYNTHETIC.storeUsId, 'https://cloud.example.test'), SYNTHETIC.storeUsId))
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true }), secrets)
    applyReviewTargetHeader(fixtureReviewTargetHeader())
    beginReconnect()
    const reconnecting = sessionView()
    assert.equal(reconnecting.reconnecting, true)
    assert.equal(reconnecting.connected, false)
    assert.equal(reconnecting.reviewEnabled, false)
    assert.equal(reconnecting.pendingApprovalId, '')
    finishReconnect()
    assert.equal(sessionView().reviewEnabled, false)
    assert.equal(sessionView().pendingApprovalId, '')

    await applyServerFrame(fixtureSnapshotFrame({ includePending: true }), secrets)
    applyReviewTargetHeader(fixtureReviewTargetHeader())
    await applyServerFrame(fixtureRevokedFrame(), secrets)
    const revoked = sessionView()
    assert.equal(revoked.loggedIn, false)
    assert.equal(revoked.reviewEnabled, false)
    assert.equal(revoked.pendingApprovalId, '')
    assert.deepEqual(revoked.stores, [])
  })

  test('reconnect does not reuse old store, old epoch, cancelled, or unproven pending', async () => {
    const secrets = await readySession('both')
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true, claimEpoch: 1 }), secrets)
    applyReviewTargetHeader(fixtureReviewTargetHeader())
    beginReconnect()
    finishReconnect()
    assert.equal(sessionView().pendingApprovalId, '')
    assert.equal(sessionView().reviewEnabled, false)
    await applyServerFrame(
      fixtureSnapshotFrame({ includePending: true, cancelRequested: true, claimEpoch: 1 }),
      secrets
    )
    applyReviewTargetHeader(fixtureReviewTargetHeader())
    assert.equal(sessionView().reviewEnabled, false)
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true, claimEpoch: 9 }), secrets)
    applyReviewTargetHeader(fixtureReviewTargetHeader({ claimEpoch: 1 }))
    assert.equal(sessionView().reviewEnabled, false)
    selectStore(SYNTHETIC.storeKsaId)
    assert.equal(sessionView().selectedStoreId, SYNTHETIC.storeKsaId)
    assert.equal(sessionView().pendingApprovalId, '')
    assert.equal(sessionView().reviewEnabled, false)
  })

  test('notModified reuses only a still-bound assembly and still needs a fresh header', async () => {
    const secrets = await readySession('us')
    const nodeId = currentNodeId()
    assert.equal(typeof nodeId, 'string')
    assert.equal(reusableConfigVersion(nodeId as string, SYNTHETIC.storeUsId), 1)
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true }), secrets)
    applyReviewTargetHeader(fixtureReviewTargetHeader())
    applyBootstrap(parseBootstrapRes(fixtureBootstrapNotModified(1), SYNTHETIC.storeUsId))
    assert.equal(sessionView().knowledgeReady, '已授权')
    applyReviewTargetHeader(null)
    assert.equal(sessionView().reviewEnabled, false)
    applyBootstrap(parseBootstrapRes(fixtureBootstrapNotModified(2), SYNTHETIC.storeUsId))
    assert.equal(sessionView().knowledgeReady, '不可用')
    assert.equal(reusableConfigVersion(nodeId as string, SYNTHETIC.storeUsId), null)
  })

  test('idempotent replay disables review even after a matching header', async () => {
    const secrets = await readySession('us')
    await applyServerFrame(fixtureSnapshotFrame({ includePending: true }), secrets)
    applyReviewTargetHeader(fixtureReviewTargetHeader())
    assert.equal(sessionView().reviewEnabled, true)
    rejectIdempotentReplay()
    assert.equal(sessionView().reviewEnabled, false)
    assert.equal(sessionView().pendingApprovalId, '')
    assert.match(sessionView().reviewGap, /重放/)
    assert.throws(() => verifyReviewTarget(SYNTHETIC.pendingApprovalId), /重放|没有有效待审目标/)
  })

  test('display and click share the same fixed-now safety margin', async () => {
    const now = 2_000_000_000_000
    const cases: { name: string; expiresAtUnixMs: number; enabled: boolean }[] = [
      { name: 'expired-1ms', expiresAtUnixMs: now - 1, enabled: false },
      { name: 'exactly-due', expiresAtUnixMs: now, enabled: false },
      { name: 'within-margin', expiresAtUnixMs: now + 15_000, enabled: false },
      { name: 'margin-boundary', expiresAtUnixMs: now + REVIEW_SAFETY_MARGIN_MS, enabled: false },
      { name: 'outside-margin', expiresAtUnixMs: now + REVIEW_SAFETY_MARGIN_MS + 1, enabled: true }
    ]
    setReviewNowForTest(() => now)
    try {
      for (const item of cases) {
        const secrets = await readySession('us')
        await applyServerFrame(fixtureSnapshotFrame({ includePending: true }), secrets)
        applyReviewTargetHeader(fixtureReviewTargetHeader({ expiresAtUnixMs: item.expiresAtUnixMs }))
        const view = sessionView()
        assert.equal(view.reviewEnabled, item.enabled, item.name)
        assert.equal(view.pendingApprovalId, item.enabled ? SYNTHETIC.pendingApprovalId : '', item.name)
        rememberDisplayedReviewTarget()
        if (item.enabled) {
          const pending = verifyReviewTarget(SYNTHETIC.pendingApprovalId)
          assert.equal(pending.approvalId, SYNTHETIC.pendingApprovalId)
        } else {
          assert.throws(() => verifyReviewTarget(SYNTHETIC.pendingApprovalId), /过期|没有有效待审目标|无法/)
        }
      }
    } finally {
      setReviewNowForTest(null)
    }
  })
})
