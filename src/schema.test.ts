import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  parseApprovalConfirmedInfo,
  parseApprovalRecoveryAckRes,
  parseApprovalRes,
  parseBootstrapRes,
  parseClaimRes,
  parseDryRunConfirmEvidence,
  parseProgressRes,
  parseRegisterPending,
  parseRegisterRegistered,
  parseReviewOpenInput,
  parseSnapshotHeld
} from './schema.ts'
import {
  fixtureApprovalConfirmedInfo,
  fixtureApprovalRecoveryAck,
  fixtureBootstrapRes,
  fixtureClaimRes,
  fixtureProgressPendingApproval,
  fixtureProgressResV2,
  fixtureRegisterPending,
  fixtureRegisterRegistered,
  fixtureSnapshotFrame,
  SYNTHETIC
} from './fixtures.ts'

describe('schema validation', () => {
  test('review.open and ApprovalRes reject extra fields', () => {
    assert.deepEqual(parseReviewOpenInput({ approvalId: '550e8400-e29b-41d4-a716-446655440000' }), {
      approvalId: '550e8400-e29b-41d4-a716-446655440000'
    })
    assert.throws(() => parseReviewOpenInput({ approvalId: 'x', extra: true }))
    assert.throws(() =>
      parseApprovalRes({
        approvalId: '550e8400-e29b-41d4-a716-446655440000',
        status: 'pending',
        expiresAt: '2026-12-20T00:00:00+08:00',
        approvalUrl: 'https://cloud.example.test/approvals/550e8400-e29b-41d4-a716-446655440000',
        token: 'nope'
      })
    )
  })

  test('pairing fixtures follow RegisterRes', () => {
    const pending = parseRegisterPending(fixtureRegisterPending('https://cloud.example.test'))
    assert.equal(pending.intervalSec, 5)
    assert.equal(pending.userCode, 'BCDFGHJK')
    const registered = parseRegisterRegistered(fixtureRegisterRegistered('https://cloud.example.test'))
    assert.equal(registered.protocolVersion, 1)
    assert.equal(registered.heartbeatIntervalSec, 30)
    assert.equal(registered.allowedStores[0]?.name, 'Global Store US')
    assert.throws(() => parseRegisterRegistered({ ...registered, tenantId: registered.tenant.id }))
  })

  test('claim keeps risk policy and designated post without credential fields', () => {
    const claimed = parseClaimRes(fixtureClaimRes())
    assert.equal(claimed.task?.riskPolicy.requireClaudeCodeForHighRisk, true)
    assert.equal(claimed.task?.designatedPost.targetBotSlug, 'fixture-post')
    assert.equal(claimed.task ? 'kbCredential' in claimed.task : true, false)
    assert.equal(claimed.task ? 'inputPayload' in claimed.task : true, false)
  })

  test('recovery ack stays dry-run and awaiting confirmation', () => {
    const ack = parseApprovalRecoveryAckRes(fixtureApprovalRecoveryAck())
    assert.equal(ack.executable, false)
    assert.equal(ack.executed, false)
    assert.equal(ack.autoExecute, false)
    assert.equal(ack.taskStatus, 'awaiting_approval')
    assert.throws(() => parseApprovalRecoveryAckRes({ ...fixtureApprovalRecoveryAck(), executable: true }))
  })

  test('dry-run confirm label needs evidence and never treats done as execution', () => {
    assert.throws(() => parseDryRunConfirmEvidence({ taskStatus: 'done' }))
    assert.throws(() => parseDryRunConfirmEvidence({ taskStatus: 'done', executed: true, executionState: 'dry_run_confirmed' }))
    const fromSummary = parseDryRunConfirmEvidence({
      taskStatus: 'done',
      resultSummary: '模拟已确认、未执行（人工确认 dry-run，无真实执行授权）'
    })
    assert.equal(fromSummary.uiLabel, '模拟已确认、未执行')
    assert.equal(fromSummary.execute, false)
    const fromState = parseDryRunConfirmEvidence({ executionState: 'dry_run_confirmed', executed: false })
    assert.equal(fromState.uiLabel, '模拟已确认、未执行')
    const fromEvent = parseDryRunConfirmEvidence({
      completedEvent: {
        kind: 'completed',
        data: {
          terminal: 'dry_run_confirmed',
          dryRunConfirmed: true,
          uiLabel: '模拟已确认、未执行',
          taskStatus: 'done',
          executed: false,
          dryRun: true,
          executable: false
        }
      }
    })
    assert.equal(fromEvent.dryRun, true)
    assert.equal(fromEvent.executed, false)
  })

  test('approval.confirmed info stays dry-run and rejects admin or signature fields', () => {
    const info = parseApprovalConfirmedInfo(fixtureApprovalConfirmedInfo())
    assert.equal(info.uiLabel, '模拟已确认、未执行')
    assert.equal(info.executed, false)
    assert.equal(info.dryRun, true)
    assert.throws(() => parseApprovalConfirmedInfo({ ...fixtureApprovalConfirmedInfo(), executed: true }))
    assert.throws(() => parseApprovalConfirmedInfo({ ...fixtureApprovalConfirmedInfo(), signature: 'f'.repeat(64) }))
    assert.throws(() => parseApprovalConfirmedInfo({ ...fixtureApprovalConfirmedInfo(), decidedBy: info.tenantId }))
  })

  test('bootstrap and snapshot held stay store-bound and pending-aware', () => {
    const boot = parseBootstrapRes(fixtureBootstrapRes(SYNTHETIC.storeUsId, 'https://cloud.example.test'), SYNTHETIC.storeUsId)
    assert.equal(boot.bots.length, 1)
    assert.equal(boot.skillCount, 1)
    assert.equal(boot.knowledgeAuthorized, true)
    assert.throws(() => parseBootstrapRes(fixtureBootstrapRes(SYNTHETIC.storeKsaId, 'https://cloud.example.test'), SYNTHETIC.storeUsId))
    const held = parseSnapshotHeld(fixtureSnapshotFrame({ includePending: true }).held)
    assert.equal(held[0]?.approval?.approvalId, SYNTHETIC.pendingApprovalId)
    assert.equal(held[0]?.approval?.status, 'pending')
  })

  test('ProgressResV2 accepts the live return and rejects legacy or illegal bodies', () => {
    const accepted = parseProgressRes(fixtureProgressResV2())
    assert.equal(accepted.contractVersion, 2)
    assert.equal(accepted.draftOnly, true)
    assert.equal(accepted.taskStatus, 'running')
    assert.equal(accepted.pendingApproval, null)
    assert.equal(accepted.recovery, null)
    const pending = parseProgressRes(fixtureProgressResV2({ pendingApproval: fixtureProgressPendingApproval() }))
    assert.equal(pending.pendingApproval?.approvalId, SYNTHETIC.pendingApprovalId)
    assert.equal(pending.pendingApproval?.status, 'pending')
    assert.throws(() =>
      parseProgressRes({
        leaseExpiresAt: fixtureProgressResV2().leaseExpiresAt,
        taskStatus: 'running',
        cancelRequested: false,
        pendingApproval: null
      })
    )
    assert.throws(() => parseProgressRes({ ...fixtureProgressResV2(), extra: true }))
    assert.throws(() => parseProgressRes(fixtureProgressResV2({ contractVersion: 1 })))
    assert.throws(() => parseProgressRes(fixtureProgressResV2({ draftOnly: false })))
    assert.throws(() => parseProgressRes(fixtureProgressResV2({ taskStatus: 'cancelled' })))
    const missingRecovery = fixtureProgressResV2()
    delete missingRecovery.recovery
    assert.throws(() => parseProgressRes(missingRecovery))
    assert.throws(() =>
      parseProgressRes(
        fixtureProgressResV2({
          pendingApproval: {
            approvalId: SYNTHETIC.pendingApprovalId,
            status: 'pending',
            payloadSha256: 'b'.repeat(64)
          }
        })
      )
    )
    assert.throws(() =>
      parseProgressRes(fixtureProgressResV2({ pendingApproval: fixtureProgressPendingApproval({ status: 'superseded' }) }))
    )
  })
})
