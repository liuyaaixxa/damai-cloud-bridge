import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { parseRegisterPending, parseRegisterRegistered } from './schema.ts'
import {
  fixtureApprovalConfirmedFrame,
  fixtureApprovalConfirmedInfo,
  fixtureHelloFrame,
  fixtureRegisterPending,
  fixtureRegisterRegistered,
  fixtureRevokedFrame,
  fixtureSnapshotV2,
  fixtureTaskWakeupFrame,
  SYNTHETIC
} from './fixtures.ts'
import {
  applyServerFrame,
  beginPairing,
  completeRegistration,
  connectCloud,
  disconnectCloud,
  isIdentityVerified,
  readStoredNodeId,
  readStoredNodeToken,
  requireConnected,
  resetSession,
  restoreStoredRegistration,
  selectStore,
  sessionView,
  type SessionSecrets
} from './session.ts'
import {
  currentDryRunConfirmLabel,
  holdTask,
  inferConfirmSuccessFromAbsence,
  markAwaitingApproval,
  resetPending,
  verifyAndStageDecision
} from './pending.ts'
import { parseClientFrame, parseServerFrame } from './frames.ts'

function memorySecrets(): SessionSecrets & { data: Record<string, string> } {
  const data: Record<string, string> = {}
  return {
    data,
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

async function registerUs(secrets: SessionSecrets) {
  beginPairing(parseRegisterPending(fixtureRegisterPending('https://cloud.example.test')))
  await completeRegistration(parseRegisterRegistered(fixtureRegisterRegistered('https://cloud.example.test', 'us')), secrets)
}

describe('session contract', () => {
  test('revoke cleanup clears secrets, stores, and connection', async () => {
    resetSession()
    const secrets = memorySecrets()
    await registerUs(secrets)
    connectCloud(SYNTHETIC.storeUsId)
    assert.equal(await readStoredNodeToken(secrets), SYNTHETIC.nodeToken)
    assert.equal(sessionView().connected, true)
    await applyServerFrame(fixtureRevokedFrame(), secrets)
    assert.equal(await readStoredNodeToken(secrets), null)
    assert.equal(await readStoredNodeId(secrets), null)
    assert.equal(sessionView().loggedIn, false)
    assert.equal(sessionView().connected, false)
    assert.deepEqual(sessionView().stores, [])
    assert.equal(sessionView().revoked, true)
  })

  test('store isolation refuses a store outside allowedStores', async () => {
    resetSession()
    const secrets = memorySecrets()
    await registerUs(secrets)
    connectCloud(SYNTHETIC.storeUsId)
    assert.equal(selectStore(SYNTHETIC.storeUsId).name, 'Global Store US')
    assert.throws(() => selectStore(SYNTHETIC.storeKsaId), /未授权/)
    await assert.rejects(() => applyServerFrame(fixtureTaskWakeupFrame(SYNTHETIC.storeKsaId), secrets), /未授权/)
    await applyServerFrame(fixtureTaskWakeupFrame(SYNTHETIC.storeUsId), secrets)
    assert.equal(sessionView().lastFrameType, 'task.wakeup')
  })

  test('empty allowedStores is default deny', async () => {
    resetSession()
    const secrets = memorySecrets()
    beginPairing(parseRegisterPending(fixtureRegisterPending('https://cloud.example.test')))
    await completeRegistration(
      parseRegisterRegistered(fixtureRegisterRegistered('https://cloud.example.test', 'none')),
      secrets
    )
    assert.throws(() => connectCloud(), /没有已授权店铺/)
  })

  test('disconnect-from-cloud refuses further cloud actions', async () => {
    resetSession()
    const secrets = memorySecrets()
    await registerUs(secrets)
    connectCloud()
    disconnectCloud()
    assert.equal(sessionView().connected, false)
    assert.equal(sessionView().reviewEnabled, false)
    assert.equal(sessionView().pendingApprovalId, '')
    assert.throws(() => requireConnected(), /云端未连接/)
    assert.throws(() => selectStore(SYNTHETIC.storeUsId), /云端未连接/)
    await assert.rejects(() => applyServerFrame(fixtureHelloFrame(), secrets), /云端未连接/)
  })

  test('WS frames stay strict and heartbeat matches the client contract', () => {
    const hello = parseServerFrame(fixtureHelloFrame())
    assert.equal(hello.type, 'hello')
    assert.throws(() => parseServerFrame({ ...fixtureHelloFrame(), extra: true }))
    const heartbeat = parseClientFrame({
      v: 1,
      id: SYNTHETIC.frameId,
      ts: 4,
      type: 'heartbeat',
      activeRuns: 0,
      onlineBots: [],
      pluginVersion: '0.1.0'
    })
    assert.equal(heartbeat.type, 'heartbeat')
    const v2Heartbeat = parseClientFrame({
      v: 2,
      id: SYNTHETIC.frameId,
      ts: 4,
      type: 'heartbeat',
      activeRuns: 0,
      onlineBots: [],
      pluginVersion: '0.1.0'
    })
    assert.equal(v2Heartbeat.v, 2)
  })

  test('v2 approval.confirmed marks simulated confirm and never executes', async () => {
    resetSession()
    resetPending()
    const secrets = memorySecrets()
    await registerUs(secrets)
    connectCloud(SYNTHETIC.storeUsId)
    await holdTask(
      {
        taskId: SYNTHETIC.taskId,
        storeId: SYNTHETIC.storeUsId,
        claimEpoch: 1,
        tool: 'change_price',
        toolFingerprint: 'd'.repeat(64),
        payloadSha256: 'e'.repeat(64)
      },
      secrets
    )
    await markAwaitingApproval(SYNTHETIC.taskId, SYNTHETIC.approvalId, secrets)
    await verifyAndStageDecision({
      approvalId: SYNTHETIC.approvalId,
      taskId: SYNTHETIC.taskId,
      claimEpoch: 1,
      payloadSha256: 'e'.repeat(64),
      expectedSha256: 'e'.repeat(64),
      decision: 'approved'
    })
    const frame = parseServerFrame(fixtureApprovalConfirmedFrame())
    assert.equal(frame.type, 'approval.confirmed')
    await applyServerFrame(fixtureApprovalConfirmedFrame(), secrets)
    assert.equal(currentDryRunConfirmLabel(), '模拟已确认、未执行')
    await applyServerFrame(fixtureApprovalConfirmedFrame(), secrets)
    assert.equal(currentDryRunConfirmLabel(), '模拟已确认、未执行')
    assert.throws(() => parseServerFrame({ ...fixtureApprovalConfirmedFrame(), signature: 'f'.repeat(64) }))
  })

  test('wrong epoch confirmation is refused and absence is not success', async () => {
    resetSession()
    resetPending()
    const secrets = memorySecrets()
    await registerUs(secrets)
    connectCloud(SYNTHETIC.storeUsId)
    await holdTask(
      {
        taskId: SYNTHETIC.taskId,
        storeId: SYNTHETIC.storeUsId,
        claimEpoch: 2,
        tool: 'change_price',
        toolFingerprint: 'd'.repeat(64),
        payloadSha256: 'e'.repeat(64)
      },
      secrets
    )
    await markAwaitingApproval(SYNTHETIC.taskId, SYNTHETIC.approvalId, secrets)
    await verifyAndStageDecision({
      approvalId: SYNTHETIC.approvalId,
      taskId: SYNTHETIC.taskId,
      claimEpoch: 2,
      payloadSha256: 'e'.repeat(64),
      expectedSha256: 'e'.repeat(64),
      decision: 'approved'
    })
    await assert.rejects(() => applyServerFrame(fixtureApprovalConfirmedFrame(), secrets), /旧 epoch/)
    assert.equal(currentDryRunConfirmLabel(), null)
    await applyServerFrame(fixtureSnapshotV2([]), secrets)
    assert.equal(inferConfirmSuccessFromAbsence([]), false)
    assert.equal(currentDryRunConfirmLabel(), null)
    await assert.rejects(() => applyServerFrame(fixtureSnapshotV2([fixtureApprovalConfirmedInfo()]), secrets), /旧 epoch/)
    assert.equal(currentDryRunConfirmLabel(), null)
  })

  test('stored registration restores without connecting or verifying identity', async () => {
    resetSession()
    const secrets = memorySecrets()
    await registerUs(secrets)
    assert.equal(typeof secrets.data.sessionIdentity, 'string')
    resetSession()
    assert.equal(sessionView().loggedIn, false)
    assert.equal(await restoreStoredRegistration(secrets), true)
    assert.equal(sessionView().loggedIn, true)
    assert.equal(sessionView().connected, false)
    assert.equal(isIdentityVerified(), false)
    assert.equal(sessionView().stores[0]?.storeId, SYNTHETIC.storeUsId)
  })

  test('node secrets without a session snapshot do not fake login', async () => {
    resetSession()
    const secrets = memorySecrets()
    await secrets.set('nodeId', SYNTHETIC.nodeId)
    await secrets.set('nodeToken', SYNTHETIC.nodeToken)
    assert.equal(await restoreStoredRegistration(secrets), false)
    assert.equal(sessionView().loggedIn, false)
    assert.equal(sessionView().connected, false)
  })
})
