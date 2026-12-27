import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mockHost, mountWorker } from 'orca/testing'
import { assembleStore, assemblyView, resetAssembly } from './bootstrap.ts'
import { consumeApprovalOnce, hasRealWritePath, resetConsumedApprovals } from './capabilities.ts'
import { setCloudTransportForTest } from './cloud-client.ts'
import {
  claimAndWake,
  lastWakeDurationMs,
  lastWakeWasSlow,
  resetDispatchForTest,
  setCliRunnerForTest,
  setDispatchClockForTest
} from './dispatch.ts'
import { parseServerFrame } from './frames.ts'
import {
  fixtureApprovalDecidedFrame,
  fixtureApprovalRecoveryAck,
  fixtureBootstrapRes,
  fixtureClaimRes,
  fixtureAlreadyExpiredIso,
  fixtureRegisterPending,
  fixtureRegisterRegistered,
  fixtureResolveRes,
  fixtureStillValidIso,
  SYNTHETIC
} from './fixtures.ts'
import { hostCapabilityGaps } from './host-gaps.ts'
import { disableManagedEntry } from './managed-sessions.ts'
import {
  consumeOnce,
  currentDryRunConfirmLabel,
  heldTask,
  holdTask,
  markAwaitingApproval,
  markDryRunConfirmed,
  resetPending,
  verifyAndStageDecision
} from './pending.ts'
import {
  parseApprovalRecoveryAckRes,
  parseBootstrapRes,
  parseClaimRes,
  parseDryRunConfirmEvidence,
  parseResolveRes
} from './schema.ts'
import { setWsTransportForTest } from './ws-client.ts'
import * as main from './worker.ts'

const LOCAL_CEO_ID = '198e6640-cba3-4dab-9c32-1d982d229d36'
const LOCAL_CEO_BOT_LIST = JSON.stringify({
  ok: true,
  result: { bots: [{ id: LOCAL_CEO_ID, name: '大麦 CEO', agent: 'antigravity', paused: false }] }
})
const LOCAL_TERMINALS = JSON.stringify({
  ok: true,
  result: {
    terminals: [
      { handle: 'term_local_fixture_1', connected: true, orphaned: false, executionHostId: 'local' }
    ]
  }
})
const TEST_HOME = mkdtempSync(join(tmpdir(), 'damai-v1-bridge-home-'))
mkdirSync(join(TEST_HOME, '.orca', 'bots', 'ceo'), { recursive: true })
writeFileSync(
  join(TEST_HOME, '.orca', 'bots', 'ceo', 'bot.json'),
  JSON.stringify({ id: LOCAL_CEO_ID, name: '大麦 CEO', agent: 'antigravity' }),
  'utf8'
)
process.env.HOME = TEST_HOME

const CAPABILITIES = ['secrets:own', 'settings:own', 'notifications:show', 'agent:read'] as const
const SKILL_BYTES = new TextEncoder().encode('skill-bytes!')
const SKILL_SHA = createHash('sha256').update(SKILL_BYTES).digest('hex')

function memorySecrets() {
  const data: Record<string, string> = {}
  return {
    data,
    async set(key: string, value: string) {
      data[key] = value
    },
    async delete(key: string) {
      delete data[key]
    },
    async get(key: string) {
      return data[key] ?? null
    }
  }
}

function installBridgeFixture() {
  const skillBody = SKILL_BYTES
  const skillSha = SKILL_SHA
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending('https://cloud.example.test')
      return fixtureRegisterRegistered('https://cloud.example.test', 'us')
    },
    async postBridge(_origin, path) {
      if (path.endsWith('/bootstrap')) {
        const boot = fixtureBootstrapRes()
        boot.bots[0]!.skills[0]!.sha256 = skillSha
        return boot
      }
      if (path.endsWith('/skills/resolve')) {
        const resolved = fixtureResolveRes()
        resolved.changed[0]!.sha256 = skillSha
        return resolved
      }
      if (path.endsWith('/tasks/claim')) return fixtureClaimRes()
      if (path.endsWith('/approval-request')) {
        return {
          approvalId: SYNTHETIC.approvalId,
          status: 'pending',
          expiresAt: fixtureStillValidIso(),
          approvalUrl: `https://cloud.example.test/approvals/${SYNTHETIC.approvalId}`
        }
      }
      if (path.endsWith('/artifacts')) {
        return { artifactId: SYNTHETIC.approvalId, uploadStatus: 'verified', upload: null }
      }
      return {}
    },
    async postBridgeV2(_origin, path) {
      if (path.endsWith('/approval-recovery')) return fixtureApprovalRecoveryAck()
      return {}
    },
    async downloadBytes() {
      return skillBody
    }
  })
  setWsTransportForTest({
    async connect() {
      return { close() {}, send() {} }
    }
  })
  setCliRunnerForTest(async (_path, commandId) => {
    if (commandId === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
    if (commandId === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
    return { stdout: '{}', stderr: '' }
  })
}

describe('v1 bridge plugin', () => {
  test('bootstrap and skill resolve follow the shared contract', () => {
    const boot = parseBootstrapRes(fixtureBootstrapRes())
    assert.equal(boot.notModified, false)
    if (!boot.notModified) {
      assert.equal(boot.bots[0]?.orcaBotName, '巡检日报')
      assert.equal(boot.sync.knowledgeWriteback, 'proposal')
    }
    const resolved = parseResolveRes(fixtureResolveRes())
    assert.equal(resolved.changed[0]?.slug, 'readonly-watch')
    const claimed = parseClaimRes(fixtureClaimRes())
    assert.equal(claimed.task?.targetOrcaBot, '巡检日报')
    assert.equal(claimed.task?.riskPolicy.defaultUnknownTool, 'deny')
    assert.equal(claimed.task?.designatedPost.coordinatorBotSlug, 'ceo')
    assert.equal(claimed.task ? 'kbCredential' in claimed.task : true, false)
  })

  test('approval.decided requires kid and stays dry-run', () => {
    const frame = parseServerFrame(fixtureApprovalDecidedFrame())
    assert.equal(frame.type, 'approval.decided')
    if (frame.type === 'approval.decided') assert.equal(frame.kid, 'v1')
    assert.throws(() => parseServerFrame({ ...fixtureApprovalDecidedFrame(), kid: undefined }))
  })

  test('assemble store verifies skill hash and keeps kb token out of the view', async () => {
    resetAssembly()
    installBridgeFixture()
    const secrets = memorySecrets()
    const assembled = await assembleStore({
      origin: 'https://cloud.example.test',
      storeId: SYNTHETIC.storeUsId,
      auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
      secrets
    })
    assert.equal(assembled.botCount, 1)
    assert.equal(assembled.knowledgeReady, true)
    assert.equal(JSON.stringify(assemblyView()).includes('dmk_'), false)
    assert.equal(secrets.data.kbToken?.startsWith('dmk_'), true)
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })

  test('wakeup claim wakes the bot within 3 seconds', async () => {
    resetPending()
    resetDispatchForTest()
    installBridgeFixture()
    const secrets = memorySecrets()
    const started = Date.now()
    const task = await claimAndWake({
      origin: 'https://cloud.example.test',
      storeId: SYNTHETIC.storeUsId,
      taskId: SYNTHETIC.taskId,
      auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
      secrets
    })
    assert.equal(task?.taskId, SYNTHETIC.taskId)
    assert.ok(Date.now() - started < 3000)
    assert.ok(lastWakeDurationMs() < 3000)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('slow success over the total time limit is recorded and not failed', async () => {
    resetPending()
    resetDispatchForTest()
    installBridgeFixture()
    let now = 1_000
    setDispatchClockForTest(() => now)
    setCliRunnerForTest(async (_path, commandId) => {
      if (commandId === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (commandId === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      now = 4_200
      return { stdout: '{}', stderr: '' }
    })
    const secrets = memorySecrets()
    const task = await claimAndWake({
      origin: 'https://cloud.example.test',
      storeId: SYNTHETIC.storeUsId,
      taskId: SYNTHETIC.taskId,
      auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
      secrets
    })
    assert.equal(task?.taskId, SYNTHETIC.taskId)
    assert.equal(lastWakeDurationMs() > 3000, true)
    assert.equal(lastWakeWasSlow(), true)
    assert.equal(heldTask(SYNTHETIC.taskId)?.status, 'held')
    assert.equal(heldTask(SYNTHETIC.taskId)?.dispatchReceipt, 'slow')
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('approval recovery rechecks hash, waits for confirmation, and consumes once', async () => {
    resetPending()
    resetConsumedApprovals()
    const secrets = memorySecrets()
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
    const started = Date.now()
    const staged = await verifyAndStageDecision({
      approvalId: SYNTHETIC.approvalId,
      taskId: SYNTHETIC.taskId,
      claimEpoch: 1,
      payloadSha256: 'e'.repeat(64),
      expectedSha256: 'e'.repeat(64),
      decision: 'approved'
    })
    assert.equal(staged.status, 'pending_confirmation')
    assert.equal(staged.leaseReleased, true)
    assert.equal(staged.holderCleared, false)
    assert.ok(Date.now() - started < 5000)
    assert.equal(hasRealWritePath(), false)
    const ack = parseApprovalRecoveryAckRes(fixtureApprovalRecoveryAck())
    assert.equal(ack.executable, false)
    assert.equal(ack.taskStatus, 'awaiting_approval')
    await consumeOnce(SYNTHETIC.approvalId, 'e'.repeat(64), secrets)
    await assert.rejects(() => consumeOnce(SYNTHETIC.approvalId, 'e'.repeat(64), secrets))
    consumeApprovalOnce(SYNTHETIC.approvalId, 'e'.repeat(64), 'e'.repeat(64))
    assert.throws(() => consumeApprovalOnce(SYNTHETIC.approvalId, 'e'.repeat(64), 'e'.repeat(64)))
    assert.throws(() => parseDryRunConfirmEvidence({ taskStatus: 'done' }))
    const evidence = parseDryRunConfirmEvidence({
      taskStatus: 'done',
      resultSummary: '模拟已确认、未执行（人工确认 dry-run，无真实执行授权）',
      executionState: 'dry_run_confirmed',
      executed: false
    })
    const closed = await markDryRunConfirmed(SYNTHETIC.approvalId, evidence.uiLabel, secrets)
    assert.equal(closed.status, 'consumed')
    assert.equal(closed.holderCleared, true)
    assert.equal(closed.leaseReleased, true)
    assert.equal(currentDryRunConfirmLabel(), '模拟已确认、未执行')
    assert.equal(hasRealWritePath(), false)
  })

  test('confirm refuses a running task and does not consume', async () => {
    resetPending()
    const secrets = memorySecrets()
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
    await assert.rejects(() => consumeOnce(SYNTHETIC.approvalId, 'e'.repeat(64), secrets))
    assert.equal(heldTask(SYNTHETIC.taskId)?.status, 'held')
  })

  test('expired approval fails the old task and refuses reclaim or write', async () => {
    resetPending()
    const secrets = memorySecrets()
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
    const expiredAt = fixtureAlreadyExpiredIso()
    const decidedAt = new Date(Date.parse(expiredAt) + 1000).toISOString()
    await markAwaitingApproval(SYNTHETIC.taskId, SYNTHETIC.approvalId, secrets, expiredAt)
    const expired = await verifyAndStageDecision({
      approvalId: SYNTHETIC.approvalId,
      taskId: SYNTHETIC.taskId,
      claimEpoch: 1,
      payloadSha256: 'e'.repeat(64),
      expectedSha256: 'e'.repeat(64),
      decision: 'expired',
      expiresAt: expiredAt,
      decidedAt
    })
    assert.equal(expired.status, 'expired')
    assert.equal(expired.leaseReleased, true)
    assert.equal(expired.holderCleared, true)
    assert.equal(expired.expiresAt, expiredAt)
    assert.equal(expired.decidedAt, decidedAt)
    assert.ok(Date.parse(expiredAt) <= Date.now())
    await assert.rejects(() =>
      holdTask(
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
    )
    await assert.rejects(() => consumeOnce(SYNTHETIC.approvalId, 'e'.repeat(64), secrets))
  })

  test('approved decision with a past expiresAt is rejected', async () => {
    resetPending()
    const secrets = memorySecrets()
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
    const expiredAt = fixtureAlreadyExpiredIso()
    await markAwaitingApproval(SYNTHETIC.taskId, SYNTHETIC.approvalId, secrets, expiredAt)
    await assert.rejects(
      () =>
        verifyAndStageDecision({
          approvalId: SYNTHETIC.approvalId,
          taskId: SYNTHETIC.taskId,
          claimEpoch: 1,
          payloadSha256: 'e'.repeat(64),
          expectedSha256: 'e'.repeat(64),
          decision: 'approved',
          expiresAt: expiredAt,
          decidedAt: new Date().toISOString()
        }),
      /审批已过期，已拒绝/
    )
    assert.equal(heldTask(SYNTHETIC.taskId)?.status, 'awaiting_approval')
  })

  test('bootstrap rejects high-risk eligibility and write skills', async () => {
    const boot = fixtureBootstrapRes()
    boot.bots[0]!.highRiskEligible = true
    const parsed = parseBootstrapRes(boot)
    assert.equal(parsed.notModified, false)
    if (!parsed.notModified) assert.equal(parsed.bots[0]?.highRiskEligible, false)
    installBridgeFixture()
    const writeBoot = fixtureBootstrapRes()
    writeBoot.bots[0]!.skills[0]!.slug = 'publish-write'
    setCloudTransportForTest({
      async postRegister() {
        return fixtureRegisterRegistered('https://cloud.example.test', 'us')
      },
      async postBridge(_origin, path) {
        if (path.endsWith('/bootstrap')) return writeBoot
        if (path.endsWith('/skills/resolve')) return fixtureResolveRes()
        return {}
      },
      async downloadBytes() {
        return SKILL_BYTES
      }
    })
    await assert.rejects(() =>
      assembleStore({
        origin: 'https://cloud.example.test',
        storeId: SYNTHETIC.storeUsId,
        auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
        secrets: memorySecrets()
      })
    )
    setCloudTransportForTest(null)
  })

  test('worker connect assembles the selected store and reports host gaps', async () => {
    installBridgeFixture()
    const host = mockHost({
      capabilities: [...CAPABILITIES],
      settings: { cloudUrl: 'https://cloud.example.test' },
      results: { 'secrets.protection': { status: 'os-keyring' } }
    })
    const worker = await mountWorker(main, { host })
    await worker.request('login.start')
    await worker.request('login.poll')
    const status = await worker.request('sync.connect')
    assert.equal(status.connected, true)
    assert.match(status.staffReady, /待本机确认|尚未雇佣员工/)
    assert.equal(JSON.stringify(status).includes('dmb_'), false)
    assert.equal(JSON.stringify(status).includes('dmk_'), false)
    const gaps = await worker.request('bridge.gaps')
    assert.ok(Array.isArray(gaps.gaps) && gaps.gaps.length >= 3)
    assert.deepEqual(hostCapabilityGaps().length > 0, true)
    await holdTask(
      {
        taskId: SYNTHETIC.taskId,
        storeId: SYNTHETIC.storeUsId,
        claimEpoch: 1,
        tool: 'dispatch',
        toolFingerprint: 'd'.repeat(64),
        payloadSha256: 'e'.repeat(64)
      },
      {
        async set() {},
        async delete() {},
        async get() {
          return null
        }
      }
    )
    await worker.request('bridge.frame', fixtureApprovalDecidedFrame())
    await worker.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })
})
