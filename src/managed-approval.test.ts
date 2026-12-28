import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mockHost, mountWorker } from 'orca/testing'
import { setCloudTransportForTest } from './cloud-client.ts'
import { resetDispatchForTest, setCliRunnerForTest } from './dispatch.ts'
import {
  fixtureBootstrapRes,
  fixtureClaimRes,
  fixtureRegisterPending,
  fixtureRegisterRegistered,
  fixtureResolveRes,
  fixtureReviewTargetHeader,
  fixtureSnapshotFrame,
  fixtureStillValidIso,
  SYNTHETIC
} from './fixtures.ts'
import {
  disableManagedEntry,
  isManagedEntryEnabled,
  isManagedSession,
  managedLookup
} from './managed-sessions.ts'
import { heldTask, rewriteHeldEpochForTest } from './pending.ts'
import { setWsTransportForTest } from './ws-client.ts'
import * as main from './worker.ts'

const CAPABILITIES = ['secrets:own', 'settings:own', 'notifications:show', 'agent:read'] as const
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
const TEST_HOME = mkdtempSync(join(tmpdir(), 'damai-managed-approval-home-'))
mkdirSync(join(TEST_HOME, '.orca', 'bots', 'ceo'), { recursive: true })
writeFileSync(
  join(TEST_HOME, '.orca', 'bots', 'ceo', 'bot.json'),
  JSON.stringify({ id: LOCAL_CEO_ID, name: '大麦 CEO', agent: 'antigravity' }),
  'utf8'
)
process.env.HOME = TEST_HOME
const TASK_A = SYNTHETIC.taskId
const TASK_B = '44444444-4444-4444-8444-444444444445'
const APPROVAL_A = '550e8400-e29b-41d4-a716-446655440001'
const APPROVAL_B = '550e8400-e29b-41d4-a716-446655440002'
const SKILL_BYTES = new TextEncoder().encode('skill-bytes!')
const SKILL_SHA = createHash('sha256').update(SKILL_BYTES).digest('hex')

type ClaimBody = { preferTaskId?: string; storeIds?: string[] }

function claimRes(taskId: string, storeId: string, claimEpoch = 1) {
  const base = fixtureClaimRes(storeId)
  return {
    ...base,
    task: { ...base.task, taskId, storeId, claimEpoch },
    held: [{ taskId, claimEpoch, status: 'running' }]
  }
}

function bootstrapFor(storeId: string, origin: string) {
  const boot = fixtureBootstrapRes(storeId, origin)
  boot.bots[0]!.skills[0]!.sha256 = SKILL_SHA
  return boot
}

function resolveFor() {
  const resolved = fixtureResolveRes()
  resolved.changed[0]!.sha256 = SKILL_SHA
  return resolved
}

function installProductionFixture(
  options: { allowed?: 'us' | 'both'; claimTaskId?: string; fallbackSameStore?: boolean } = {}
) {
  const approvals: { taskId: string; claimEpoch: number; summary: string; storeId: string; approvalId: string }[] = []
  const dispatched: { to?: string; subject?: string; bodyFile?: string }[] = []
  const origin = 'https://cloud.example.test'
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending(origin)
      return fixtureRegisterRegistered(origin, options.allowed ?? 'both')
    },
    async postBootstrap(_origin, storeId) {
      const pending = approvals.find((item) => item.storeId === storeId)
      return {
        body: bootstrapFor(storeId, origin),
        reviewTargetHeader: pending
          ? fixtureReviewTargetHeader({
              storeId,
              taskId: pending.taskId,
              claimEpoch: pending.claimEpoch,
              approvalId: pending.approvalId
            })
          : null,
        idempotentReplay: false
      }
    },
    async postBridge(_origin, path, body) {
      const boot = path.match(/\/api\/bridge\/stores\/([^/]+)\/bootstrap$/)
      if (boot) return bootstrapFor(boot[1] ?? SYNTHETIC.storeUsId, origin)
      if (path.endsWith('/skills/resolve')) return resolveFor()
      if (path.endsWith('/tasks/claim')) {
        const prefer = options.claimTaskId ?? (body as ClaimBody).preferTaskId ?? TASK_A
        if (options.fallbackSameStore) {
          const claimed = claimRes(TASK_B, SYNTHETIC.storeUsId)
          claimed.task.title = '合成回退任务B'
          claimed.task.instruction = '只读回退说明B'
          claimed.task.targetOrcaBot = '巡检日报'
          claimed.task.claimEpoch = 2
          claimed.held = [{ taskId: TASK_B, claimEpoch: 2, status: 'running' }]
          return claimed
        }
        const storeId = prefer === TASK_B ? SYNTHETIC.storeKsaId : SYNTHETIC.storeUsId
        return claimRes(prefer, storeId)
      }
      const match = path.match(/\/api\/bridge\/tasks\/([^/]+)\/approval-request$/)
      if (match) {
        const payload = body as { claimEpoch: number; summary: string }
        const approvalId = match[1] === TASK_B ? APPROVAL_B : APPROVAL_A
        const storeId = match[1] === TASK_B ? SYNTHETIC.storeKsaId : SYNTHETIC.storeUsId
        approvals.push({
          taskId: match[1] ?? '',
          claimEpoch: payload.claimEpoch,
          summary: payload.summary,
          storeId: options.fallbackSameStore ? SYNTHETIC.storeUsId : storeId,
          approvalId
        })
        return {
          approvalId,
          status: 'pending',
          expiresAt: fixtureStillValidIso(),
          approvalUrl: `${origin}/approvals/${approvalId}`
        }
      }
      return {}
    },
    async downloadBytes() {
      return SKILL_BYTES
    }
  })
  setWsTransportForTest({
    async connect(input) {
      await input.onFrame(
        fixtureSnapshotFrame({
          stores: [
            { storeId: SYNTHETIC.storeUsId, configVersion: 1 },
            { storeId: SYNTHETIC.storeKsaId, configVersion: 1 }
          ],
          held: approvals.map((item) => ({
            taskId: item.taskId,
            claimEpoch: item.claimEpoch,
            status: 'awaiting_approval',
            cancelRequested: false,
            approval: {
              approvalId: item.approvalId,
              status: 'pending',
              toolFingerprint: 'a'.repeat(64),
              payloadSha256: 'a'.repeat(64)
            }
          }))
        })
      )
      return { close() {}, send() {} }
    }
  })
  setCliRunnerForTest(async (_path, _command, slots) => {
    if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
    if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
    dispatched.push({ to: slots?.to, subject: slots?.subject, bodyFile: slots?.bodyFile })
    return { stdout: '{}', stderr: '' }
  })
  return { approvals, dispatched }
}

async function readyWorker(allowed: 'us' | 'both' = 'both') {
  const host = mockHost({
    capabilities: [...CAPABILITIES],
    settings: { cloudUrl: 'https://cloud.example.test' },
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
  const worker = await mountWorker(main, { host })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect', { storeId: SYNTHETIC.storeUsId })
  return { host, worker, allowed }
}

async function wakeup(worker: { request(name: string, input?: unknown): Promise<unknown> }, taskId: string, storeId: string) {
  await worker.request('bridge.frame', {
    v: 1,
    id: SYNTHETIC.frameId,
    ts: 3,
    type: 'task.wakeup',
    taskId,
    storeId
  })
}

async function highRisk(
  worker: { hooks: { fire(name: string, event: unknown): Promise<{ kind: string; deny?: string; reason?: string }> } },
  workspaceId: string,
  terminalId = 'term-managed'
) {
  return worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId,
    terminalId,
    tool: 'change_price',
    input: {}
  })
}

function denyText(result: { kind: string; deny?: string; reason?: string }): string {
  return result.reason ?? result.deny ?? ''
}

const ONLINE_DENY = '高风险动作已阻止，审批结果以云端为准，当前不会执行'

function assertOnlineDeny(result: { kind: string; deny?: string; reason?: string }): void {
  assert.equal(result.kind, 'deny')
  const text = denyText(result)
  assert.equal(text, ONLINE_DENY)
  assert.doesNotMatch(text, /尚未提交/)
  assert.doesNotMatch(text, /已提交审批/)
  assert.doesNotMatch(text, /未提交/)
}

function assertOfflineDeny(result: { kind: string; deny?: string; reason?: string }): void {
  assert.equal(result.kind, 'deny')
  const text = denyText(result)
  assert.match(text, /已阻止/)
  assert.match(text, /本次未提交/)
  assert.doesNotMatch(text, /尚未提交/)
  assert.doesNotMatch(text, /已提交审批/)
}

async function waitFor(predicate: () => boolean, timeoutMs = 800): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('production claim managed approval binding', () => {
  test('claim registers workspace and denies high-risk when hook carries terminalId too', async () => {
    const fixture = installProductionFixture()
    const { worker } = await readyWorker()
    assert.equal(isManagedEntryEnabled(), false)
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    assert.equal(isManagedEntryEnabled(), true)
    const session = { terminalId: 'term-live', workspaceId: `task:${TASK_A}` }
    const lookup = managedLookup(session)
    assert.equal(lookup.terminalHit, false)
    assert.equal(lookup.workspaceHit, true)
    assert.equal(isManagedSession(session), true)
    const denied = await highRisk(worker, `task:${TASK_A}`, 'term-live')
    assertOnlineDeny(denied)
    await waitFor(() => fixture.approvals.length === 1)
    assert.equal(fixture.approvals.length, 1)
    assert.equal(fixture.approvals[0]?.taskId, TASK_A)
    assert.match(fixture.approvals[0]?.summary ?? '', /Global Store US/)
    const afterReceipt = await worker.request('sidebar.status')
    assert.equal(heldTask(TASK_A)?.status, 'awaiting_approval')
    assert.equal(heldTask(TASK_A)?.approvalId, APPROVAL_A)
    assert.equal((afterReceipt as { reviewEnabled?: boolean }).reviewEnabled, true)
    assert.equal((afterReceipt as { pendingApprovalId?: string }).pendingApprovalId, APPROVAL_A)
    assert.doesNotMatch(String((afterReceipt as { message?: string }).message ?? ''), /尚未提交审批/)
    const unmanaged = await highRisk(worker, 'ws-unbound', 'term-unbound')
    assert.equal(unmanaged.kind, 'continue')
    await worker.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })

  test('two tasks in reverse hook order submit only the triggering task', async () => {
    const fixture = installProductionFixture()
    const { worker } = await readyWorker()
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    await worker.request('store.select', { storeId: SYNTHETIC.storeKsaId })
    await wakeup(worker, TASK_B, SYNTHETIC.storeKsaId)
    const second = await highRisk(worker, `task:${TASK_B}`, 'term-b')
    assert.equal(second.kind, 'deny')
    await waitFor(() => fixture.approvals.length === 1)
    assert.equal(fixture.approvals[0]?.taskId, TASK_B)
    assert.match(fixture.approvals[0]?.summary ?? '', /Global Store KSA/)
    await worker.request('store.select', { storeId: SYNTHETIC.storeUsId })
    // Hard store fence cleared the previous store's pending cache, so the fresh US task wakes again.
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    const first = await highRisk(worker, `task:${TASK_A}`, 'term-a')
    assert.equal(first.kind, 'deny')
    await waitFor(() => fixture.approvals.length === 2)
    assert.equal(fixture.approvals[1]?.taskId, TASK_A)
    assert.equal(fixture.approvals.some((item) => item.taskId !== TASK_A && item.taskId !== TASK_B), false)
    await worker.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })

  test('store switch refuses approval for the previous store task', async () => {
    const fixture = installProductionFixture()
    const { worker } = await readyWorker()
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    await worker.request('store.select', { storeId: SYNTHETIC.storeKsaId })
    // Hard store fence clears the previous store's dispatch/pending cache and managed bindings.
    assert.equal(heldTask(TASK_A), undefined)
    assert.equal(isManagedSession({ workspaceId: `task:${TASK_A}` }), false)
    assert.equal(isManagedEntryEnabled(), false)
    const afterSwitch = await highRisk(worker, `task:${TASK_A}`, 'term-a')
    assert.equal(afterSwitch.kind, 'continue')
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(fixture.approvals.length, 0)
    const afterDefer = await worker.request('sidebar.status')
    assert.doesNotMatch(String((afterDefer as { message?: string }).message ?? ''), /已提交审批/)
    await worker.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })

  test('old epoch refuses approval and does not submit another task', async () => {
    const fixture = installProductionFixture()
    const { worker } = await readyWorker()
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    rewriteHeldEpochForTest(TASK_A, 2)
    const denied = await highRisk(worker, `task:${TASK_A}`, 'term-a')
    assert.equal(denied.kind, 'deny')
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(fixture.approvals.length, 0)
    await worker.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })

  test('concurrent duplicate hooks submit only once', async () => {
    const fixture = installProductionFixture()
    const { worker } = await readyWorker()
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    const [one, two] = await Promise.all([
      highRisk(worker, `task:${TASK_A}`, 'term-a'),
      highRisk(worker, `task:${TASK_A}`, 'term-a')
    ])
    assert.equal(one.kind, 'deny')
    assert.equal(two.kind, 'deny')
    await waitFor(() => fixture.approvals.length >= 1)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(fixture.approvals.length, 1)
    assert.equal(heldTask(TASK_A)?.status, 'awaiting_approval')
    await worker.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })

  test('same-store fallback holds and dispatches the claimed task under its own identity', async () => {
    resetDispatchForTest()
    const fixture = installProductionFixture({ fallbackSameStore: true })
    const { worker } = await readyWorker()
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    assert.equal(heldTask(TASK_A), undefined)
    assert.equal(heldTask(TASK_B)?.status, 'held')
    assert.equal(heldTask(TASK_B)?.storeId, SYNTHETIC.storeUsId)
    assert.equal(heldTask(TASK_B)?.claimEpoch, 2)
    assert.equal(isManagedSession({ workspaceId: `task:${TASK_B}` }), true)
    assert.equal(isManagedSession({ workspaceId: `task:${TASK_A}` }), false)
    assert.equal(fixture.dispatched.length, 1)
    const dispatchedSubject = fixture.dispatched[0]?.subject ?? ''
    assert.match(dispatchedSubject, /【当前接单店铺上下文 · 云桥动态路由锁定】/)
    assert.match(dispatchedSubject, /Global Store US/)
    assert.match(dispatchedSubject, new RegExp(SYNTHETIC.storeUsId))
    assert.match(dispatchedSubject, /tiktok_us/)
    assert.match(dispatchedSubject, /US/)
    assert.match(dispatchedSubject, /合成回退任务B/)
    const denied = await highRisk(worker, `task:${TASK_B}`, 'term-b')
    assert.equal(denied.kind, 'deny')
    await waitFor(() => fixture.approvals.length === 1)
    assert.equal(fixture.approvals[0]?.taskId, TASK_B)
    assert.equal(fixture.approvals[0]?.claimEpoch, 2)
    await wakeup(worker, TASK_B, SYNTHETIC.storeUsId)
    assert.equal(fixture.dispatched.length, 1)
    await worker.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('claim identity mismatch does not hold, register, or dispatch the wakeup task', async () => {
    const fixture = installProductionFixture({ claimTaskId: TASK_B })
    const { worker } = await readyWorker()
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    assert.equal(isManagedEntryEnabled(), false)
    assert.equal(heldTask(TASK_A), undefined)
    assert.equal(heldTask(TASK_B), undefined)
    const hook = await highRisk(worker, `task:${TASK_A}`, 'term-a')
    assert.equal(hook.kind, 'continue')
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(fixture.approvals.length, 0)
    await worker.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })

  test('pre-connect deny says blocked and not submitted, and approval count stays 0', async () => {
    const fixture = installProductionFixture()
    const { host, worker } = await readyWorker()
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    assert.equal(heldTask(TASK_A)?.status, 'held')
    await worker.deactivate()
    disableManagedEntry()
    const restarted = await mountWorker(main, { host })
    const status = await restarted.request('sidebar.status')
    assert.equal((status as { connected?: boolean }).connected, false)
    const denied = await highRisk(restarted, `task:${TASK_A}`, 'term-offline')
    assertOfflineDeny(denied)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(fixture.approvals.length, 0)
    const after = await restarted.request('sidebar.status')
    assert.doesNotMatch(String((after as { message?: string }).message ?? ''), /已提交审批/)
    const unrelated = await highRisk(restarted, 'ws-unrelated-offline', 'term-unrelated-offline')
    assert.equal(unrelated.kind, 'continue')
    await restarted.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })

  test('connected sync deny does not claim submitted before the receipt, then shows the actual result', async () => {
    const fixture = installProductionFixture()
    const { worker } = await readyWorker()
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    const denied = await highRisk(worker, `task:${TASK_A}`, 'term-live')
    assertOnlineDeny(denied)
    await waitFor(() => fixture.approvals.length === 1)
    assert.equal(fixture.approvals.length, 1)
    const repeat = await highRisk(worker, `task:${TASK_A}`, 'term-live')
    assertOnlineDeny(repeat)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(fixture.approvals.length, 1)
    const afterReceipt = await worker.request('sidebar.status')
    assert.equal(heldTask(TASK_A)?.status, 'awaiting_approval')
    assert.equal(heldTask(TASK_A)?.approvalId, APPROVAL_A)
    assert.equal((afterReceipt as { reviewEnabled?: boolean }).reviewEnabled, true)
    assert.equal((afterReceipt as { pendingApprovalId?: string }).pendingApprovalId, APPROVAL_A)
    assert.doesNotMatch(String((afterReceipt as { message?: string }).message ?? ''), /尚未提交审批/)
    await worker.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })

  test('submit failure does not falsely report submitted', async () => {
    const fixture = installProductionFixture()
    setCloudTransportForTest({
      async postRegister(_origin, body) {
        if (body.mode === 'device_start') return fixtureRegisterPending('https://cloud.example.test')
        return fixtureRegisterRegistered('https://cloud.example.test', 'both')
      },
      async postBootstrap(_origin, storeId) {
        return { body: bootstrapFor(storeId, 'https://cloud.example.test'), reviewTargetHeader: null, idempotentReplay: false }
      },
      async postBridge(_origin, path, body) {
        const boot = path.match(/\/api\/bridge\/stores\/([^/]+)\/bootstrap$/)
        if (boot) return bootstrapFor(boot[1] ?? SYNTHETIC.storeUsId, 'https://cloud.example.test')
        if (path.endsWith('/skills/resolve')) return resolveFor()
        if (path.endsWith('/tasks/claim')) {
          const prefer = (body as ClaimBody).preferTaskId ?? TASK_A
          return claimRes(prefer, SYNTHETIC.storeUsId)
        }
        if (path.endsWith('/approval-request')) {
          throw Object.assign(new Error('approval submit failed'), { code: 'unavailable' })
        }
        return {}
      },
      async downloadBytes() {
        return SKILL_BYTES
      }
    })
    const { host, worker } = await readyWorker()
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    const denied = await highRisk(worker, `task:${TASK_A}`, 'term-fail')
    assertOnlineDeny(denied)
    await new Promise((resolve) => setTimeout(resolve, 160))
    assert.equal(fixture.approvals.length, 0)
    const afterFail = await worker.request('sidebar.status')
    const message = String((afterFail as { message?: string }).message ?? '')
    assert.doesNotMatch(message, /已提交审批/)
    assert.doesNotMatch(message, /未提交/)
    assert.equal(heldTask(TASK_A)?.status, 'held')
    assert.equal(heldTask(TASK_A)?.approvalId, null)
    const retry = await highRisk(worker, `task:${TASK_A}`, 'term-fail')
    assertOnlineDeny(retry)
    await new Promise((resolve) => setTimeout(resolve, 160))
    assert.equal(fixture.approvals.length, 0)
    await worker.deactivate()
    disableManagedEntry()
    const restarted = await mountWorker(main, { host })
    await restarted.request('sync.connect', { storeId: SYNTHETIC.storeUsId })
    const retryAfterRestart = await highRisk(restarted, `task:${TASK_A}`, 'term-fail-restart')
    assertOnlineDeny(retryAfterRestart)
    await new Promise((resolve) => setTimeout(resolve, 160))
    assert.equal(fixture.approvals.length, 0)
    const afterRestart = await restarted.request('sidebar.status')
    const restartMessage = String((afterRestart as { message?: string }).message ?? '')
    assert.doesNotMatch(restartMessage, /已提交审批/)
    assert.doesNotMatch(restartMessage, /未提交/)
    await restarted.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })

  test('store switch, epoch change, and disconnect do not reuse a submitted claim', async () => {
    const fixture = installProductionFixture()
    const { worker } = await readyWorker()
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    const denied = await highRisk(worker, `task:${TASK_A}`, 'term-live')
    assertOnlineDeny(denied)
    await waitFor(() => fixture.approvals.length === 1)
    const submitted = await worker.request('sidebar.status')
    assert.equal((submitted as { reviewEnabled?: boolean }).reviewEnabled, true)
    assert.equal((submitted as { pendingApprovalId?: string }).pendingApprovalId, APPROVAL_A)

    const switched = await worker.request('store.select', { storeId: SYNTHETIC.storeKsaId })
    assert.equal((switched as { reviewEnabled?: boolean }).reviewEnabled, false)
    assert.equal((switched as { pendingApprovalId?: string }).pendingApprovalId, '')
    assert.doesNotMatch(String((switched as { message?: string }).message ?? ''), /已提交审批/)
    // Hard store fence cleared old pending/managed cache: old task hook is no longer managed.
    assert.equal(heldTask(TASK_A), undefined)
    const afterSwitch = await highRisk(worker, `task:${TASK_A}`, 'term-live')
    assert.equal(afterSwitch.kind, 'continue')
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(fixture.approvals.length, 1)

    await worker.request('store.select', { storeId: SYNTHETIC.storeUsId })
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    rewriteHeldEpochForTest(TASK_A, 2)
    const afterEpoch = await highRisk(worker, `task:${TASK_A}`, 'term-live')
    assertOnlineDeny(afterEpoch)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(fixture.approvals.length, 1)
    const epochStatus = await worker.request('sidebar.status')
    assert.doesNotMatch(String((epochStatus as { message?: string }).message ?? ''), /已提交审批/)

    const disconnected = await worker.request('sync.disconnect')
    assert.equal((disconnected as { connected?: boolean }).connected, false)
    assert.equal((disconnected as { reviewEnabled?: boolean }).reviewEnabled, false)
    assert.doesNotMatch(String((disconnected as { message?: string }).message ?? ''), /已提交审批/)
    const afterDisconnect = await highRisk(worker, `task:${TASK_A}`, 'term-live')
    assertOfflineDeny(afterDisconnect)
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(fixture.approvals.length, 1)
    await worker.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })

  test('missing workspace binding denies without submitting the first held task', async () => {
    const fixture = installProductionFixture()
    const { worker } = await readyWorker()
    await wakeup(worker, TASK_A, SYNTHETIC.storeUsId)
    const denied = await highRisk(worker, 'task:not-a-bound-session', 'term-a')
    assert.equal(denied.kind, 'continue')
    await new Promise((resolve) => setTimeout(resolve, 120))
    assert.equal(fixture.approvals.length, 0)
    await worker.deactivate()
    disableManagedEntry()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    setCliRunnerForTest(null)
  })
})
