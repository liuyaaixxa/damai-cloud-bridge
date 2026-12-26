import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { setCloudTransportForTest } from './cloud-client'
import { setWsTransportForTest } from './ws-client'
import {
  fixtureBootstrapNotModified,
  fixtureBootstrapRes,
  fixtureRegisterPending,
  fixtureRegisterRegistered,
  fixtureReviewTargetHeader,
  fixtureSnapshotFrame,
  SYNTHETIC
} from './fixtures'
import type { BridgeWsCloseInfo } from './ws-client'
import { REVIEW_SAFETY_MARGIN_MS, setReviewNowForTest } from './review-target'
import {
  clearManagedSessions,
  disableManagedEntry,
  enableManagedEntryForTest,
  isManagedEntryEnabled,
  isManagedSession,
  managedSessionCount,
  registerManagedSession
} from './managed-sessions'
import * as main from './worker'

type FixtureOptions = {
  origin?: string
  allowed?: 'us' | 'both' | 'none'
  snapshot?: ReturnType<typeof fixtureSnapshotFrame>
  bootstrap?: (storeId: string) => unknown
  reviewTargetHeader?: string | null | ((storeId: string) => string | null)
  idempotentReplay?: boolean | (() => boolean)
  onBootstrap?: (storeId: string, body: { ifConfigVersion?: number }) => void
  closeInfo?: { code: number; reason: string }
  closeEveryConnect?: BridgeWsCloseInfo
}

type FixtureControl = {
  triggerClose(info: BridgeWsCloseInfo): void
  connectCount(): number
}

function installFixtureTransport(options: FixtureOptions = {}): FixtureControl {
  const origin = options.origin ?? 'https://cloud.example.test'
  let activeClose: ((info: BridgeWsCloseInfo) => void) | null = null
  let connects = 0
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending(origin)
      return fixtureRegisterRegistered(origin, options.allowed ?? 'us')
    },
    async postBootstrap(_origin, storeId, _auth, body) {
      options.onBootstrap?.(storeId, body)
      const payload = options.bootstrap ? options.bootstrap(storeId) : fixtureBootstrapRes(storeId, origin)
      const header =
        typeof options.reviewTargetHeader === 'function'
          ? options.reviewTargetHeader(storeId)
          : (options.reviewTargetHeader ?? null)
      const replay =
        typeof options.idempotentReplay === 'function'
          ? options.idempotentReplay()
          : (options.idempotentReplay ?? false)
      return { body: payload, reviewTargetHeader: header, idempotentReplay: replay }
    }
  })
  setWsTransportForTest({
    async connect(input) {
      if (input.wsUrl.includes('dmb_') || input.wsUrl.includes('token=')) {
        throw new Error('fixture wsUrl must not carry a token')
      }
      connects += 1
      await input.onFrame(options.snapshot ?? fixtureSnapshotFrame())
      let closed = false
      const finish = (info: BridgeWsCloseInfo) => {
        if (closed) return
        closed = true
        if (activeClose === finish) activeClose = null
        input.onClose(info)
      }
      activeClose = finish
      if (options.closeEveryConnect) {
        setTimeout(() => finish(options.closeEveryConnect as BridgeWsCloseInfo), 10)
      }
      return {
        close() {
          finish(options.closeInfo ?? { code: 1000, reason: '' })
        }
      }
    }
  })
  return {
    triggerClose(info) {
      activeClose?.(info)
    },
    connectCount() {
      return connects
    }
  }
}

const CAPABILITIES = ['secrets:own', 'settings:own', 'notifications:show', 'agent:read'] as const
const workerSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'worker.ts'), 'utf8')

function hostWithSecrets(options: FixtureOptions = {}) {
  installFixtureTransport(options)
  return mockHost({
    capabilities: [...CAPABILITIES],
    settings: { cloudUrl: 'https://cloud.example.test' },
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
}

function hostWithControl(options: FixtureOptions = {}) {
  const control = installFixtureTransport(options)
  const host = mockHost({
    capabilities: [...CAPABILITIES],
    settings: { cloudUrl: 'https://cloud.example.test' },
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
  return { host, control }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 800): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function refuseReview(worker: { request(name: string, input?: unknown): Promise<unknown> }, approvalId: string) {
  let refused = false
  try {
    await worker.request('review.open', { approvalId })
  } catch {
    refused = true
  }
  assert.equal(refused, true)
}

test('sidebar status stays secret-free and unproven pending stays disabled', async () => {
  const worker = await mountWorker(main, {
    host: hostWithSecrets({ snapshot: fixtureSnapshotFrame({ includePending: true }) })
  })
  const status = await worker.request('sidebar.status')
  assert.equal(JSON.stringify(status).includes('dmb_'), false)
  await worker.request('login.start')
  await worker.request('login.poll')
  const connected = await worker.request('sync.connect')
  assert.equal(connected.reviewEnabled, false)
  assert.equal(connected.pendingApprovalId, '')
  assert.equal(connected.staffReady, '1 位已就绪')
  assert.equal(connected.skillsReady, '1 项已同步')
  assert.equal(connected.knowledgeReady, '已授权')
  assert.equal(connected.lastSyncLabel.includes('完成同步'), true)
  assert.equal(connected.lastSyncLabel.includes('10:32'), false)
  assert.match(String(connected.message), /无法证明|已禁用审阅/)
  await refuseReview(worker, SYNTHETIC.pendingApprovalId)
  await refuseReview(worker, SYNTHETIC.approvalId)
  const after = await worker.request('sidebar.status')
  assert.equal(JSON.stringify(after).includes('dmb_'), false)
  assert.equal(JSON.stringify(after).includes('dmd_'), false)
  assert.equal(JSON.stringify(after).includes('dmk_'), false)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('revoke cleanup removes node secrets and authorized stores', async () => {
  const host = hostWithSecrets()
  const worker = await mountWorker(main, { host })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  assert.equal(typeof host.data().secrets.nodeToken, 'string')
  await worker.request('bridge.frame', {
    v: 1,
    id: '33333333-3333-4333-8333-333333333333',
    ts: 2,
    type: 'node.revoked'
  })
  const status = await worker.request('sidebar.status')
  assert.equal(status.loggedIn, false)
  assert.equal(status.connected, false)
  assert.deepEqual(status.stores, [])
  assert.equal(host.data().secrets.nodeToken, undefined)
  assert.equal(host.data().secrets.nodeId, undefined)
  await worker.deactivate()
})

test('store isolation refuses an unauthorized store', async () => {
  const worker = await mountWorker(main, { host: hostWithSecrets() })
  await worker.request('login.start')
  const paired = await worker.request('login.poll')
  assert.deepEqual(
    paired.stores.map((store: { name: string }) => store.name),
    ['Global Store US']
  )
  await worker.request('sync.connect', { storeId: '11111111-1111-4111-8111-111111111111' })
  let refused = false
  try {
    await worker.request('store.select', { storeId: '22222222-2222-4222-8222-222222222222' })
  } catch {
    refused = true
  }
  assert.equal(refused, true)
  await worker.deactivate()
})

test('reconnect ignores a delayed close from the previous websocket', async () => {
  const worker = await mountWorker(main, { host: hostWithSecrets() })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  await worker.request('sync.disconnect')
  await worker.request('sync.connect')
  await new Promise((resolve) => setTimeout(resolve, 20))
  const status = await worker.request('sidebar.status')
  assert.equal(status.connected, true)
  await refuseReview(worker, SYNTHETIC.approvalId)
  await worker.deactivate()
})

test('disconnect-from-cloud refuses review jump and store select', async () => {
  const worker = await mountWorker(main, { host: hostWithSecrets() })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  await worker.request('sync.disconnect')
  const status = await worker.request('sidebar.status')
  assert.equal(status.connected, false)
  let reviewRefused = false
  let storeRefused = false
  try {
    await worker.request('review.open', { approvalId: SYNTHETIC.pendingApprovalId })
  } catch {
    reviewRefused = true
  }
  try {
    await worker.request('store.select', { storeId: '11111111-1111-4111-8111-111111111111' })
  } catch {
    storeRefused = true
  }
  assert.equal(reviewRefused, true)
  assert.equal(storeRefused, true)
  await worker.deactivate()
})

test('review.open rejects fixture, empty, expired, decided, consumed, and malformed targets', async () => {
  const cases: { name: string; snapshot: ReturnType<typeof fixtureSnapshotFrame>; approvalId: string }[] = [
    {
      name: 'fixture',
      snapshot: fixtureSnapshotFrame({ includePending: true }),
      approvalId: SYNTHETIC.approvalId
    },
    {
      name: 'empty',
      snapshot: fixtureSnapshotFrame(),
      approvalId: SYNTHETIC.pendingApprovalId
    },
    {
      name: 'expired',
      snapshot: fixtureSnapshotFrame({ includePending: true, approvalStatus: 'expired' }),
      approvalId: SYNTHETIC.pendingApprovalId
    },
    {
      name: 'decided',
      snapshot: fixtureSnapshotFrame({ includePending: true, approvalStatus: 'rejected' }),
      approvalId: SYNTHETIC.pendingApprovalId
    },
    {
      name: 'consumed',
      snapshot: fixtureSnapshotFrame({ includePending: true, approvalStatus: 'approved' }),
      approvalId: SYNTHETIC.pendingApprovalId
    }
  ]
  for (const item of cases) {
    const worker = await mountWorker(main, { host: hostWithSecrets({ snapshot: item.snapshot }) })
    await worker.request('login.start')
    await worker.request('login.poll')
    const status = await worker.request('sync.connect')
    assert.equal(status.reviewEnabled, false)
    assert.equal(status.pendingApprovalId, '')
    await refuseReview(worker, item.approvalId)
    await worker.deactivate()
  }

  const worker = await mountWorker(main, {
    host: hostWithSecrets({ snapshot: fixtureSnapshotFrame({ includePending: true }) })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  await refuseReview(worker, SYNTHETIC.pendingApprovalId.toUpperCase())
  await worker.deactivate()
})

test('store switch clears the previous store pending approval', async () => {
  const worker = await mountWorker(main, {
    host: hostWithSecrets({
      allowed: 'both',
      snapshot: fixtureSnapshotFrame({
        includePending: true,
        stores: [
          { storeId: SYNTHETIC.storeUsId, configVersion: 1 },
          { storeId: SYNTHETIC.storeKsaId, configVersion: 1 }
        ]
      })
    })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect', { storeId: SYNTHETIC.storeUsId })
  await worker.request('bridge.frame', {
    v: 1,
    id: SYNTHETIC.frameId,
    ts: 3,
    type: 'task.wakeup',
    taskId: SYNTHETIC.taskId,
    storeId: SYNTHETIC.storeUsId
  })
  const before = await worker.request('sidebar.status')
  assert.equal(before.pendingApprovalId, '')
  assert.equal(before.reviewEnabled, false)
  const switched = await worker.request('store.select', { storeId: SYNTHETIC.storeKsaId })
  assert.equal(switched.selectedStoreId, SYNTHETIC.storeKsaId)
  assert.equal(switched.pendingApprovalId, '')
  assert.equal(switched.reviewEnabled, false)
  await refuseReview(worker, SYNTHETIC.pendingApprovalId)
  await worker.deactivate()
})

test('cancelRequested pending and single-store guess stay disabled', async () => {
  const worker = await mountWorker(main, {
    host: hostWithSecrets({ snapshot: fixtureSnapshotFrame({ includePending: true, cancelRequested: true }) })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  const cancelled = await worker.request('sync.connect')
  assert.equal(cancelled.reviewEnabled, false)
  assert.equal(cancelled.pendingApprovalId, '')
  await refuseReview(worker, SYNTHETIC.pendingApprovalId)
  await worker.deactivate()

  const single = await mountWorker(main, {
    host: hostWithSecrets({ allowed: 'us', snapshot: fixtureSnapshotFrame({ includePending: true }) })
  })
  await single.request('login.start')
  await single.request('login.poll')
  const guessed = await single.request('sync.connect')
  assert.equal(guessed.stores.length, 1)
  assert.equal(guessed.reviewEnabled, false)
  assert.equal(guessed.pendingApprovalId, '')
  await refuseReview(single, SYNTHETIC.pendingApprovalId)
  await single.deactivate()
})

test('revoke and disconnect disable review and clear pending targets', async () => {
  const host = hostWithSecrets({ snapshot: fixtureSnapshotFrame({ includePending: true }) })
  const worker = await mountWorker(main, { host })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  await worker.request('sync.disconnect')
  const disconnected = await worker.request('sidebar.status')
  assert.equal(disconnected.connected, false)
  assert.equal(disconnected.reviewEnabled, false)
  assert.equal(disconnected.pendingApprovalId, '')
  await refuseReview(worker, SYNTHETIC.pendingApprovalId)
  await worker.request('sync.connect')
  await worker.request('bridge.frame', {
    v: 1,
    id: SYNTHETIC.frameId,
    ts: 2,
    type: 'node.revoked'
  })
  const revoked = await worker.request('sidebar.status')
  assert.equal(revoked.loggedIn, false)
  assert.equal(revoked.reviewEnabled, false)
  assert.equal(revoked.pendingApprovalId, '')
  await refuseReview(worker, SYNTHETIC.pendingApprovalId)
  await worker.deactivate()
})

test('missing live evidence shows 不可用 and does not invent sync labels', async () => {
  const worker = await mountWorker(main, {
    host: hostWithSecrets({
      bootstrap: () => {
        throw new Error('bootstrap unavailable')
      }
    })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  let failed = false
  try {
    await worker.request('sync.connect')
  } catch {
    failed = true
  }
  assert.equal(failed, true)
  const status = await worker.request('sidebar.status')
  assert.equal(status.staffReady, '不可用')
  assert.equal(status.skillsReady, '不可用')
  assert.equal(status.knowledgeReady, '不可用')
  assert.equal(status.lastSyncLabel.includes('10:32'), false)
  assert.equal(workerSource.includes('10:32 完成同步'), false)
  assert.equal(workerSource.includes('4 位已就绪'), false)
  assert.equal(workerSource.includes('6 项已同步'), false)
  await worker.deactivate()
})

test('refuses to continue when secrets.protection is unavailable', async () => {
  const host = mockHost({
    capabilities: [...CAPABILITIES],
    results: { 'secrets.protection': { status: 'unavailable' } }
  })
  let failed = false
  try {
    await mountWorker(main, { host })
  } catch {
    failed = true
  }
  assert.equal(failed, true)
})

test('test host exposes Host API 1.10', async () => {
  let api: { major: number; minor: number } | undefined
  const host = mockHost({
    capabilities: [...CAPABILITIES],
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
  const worker = await mountWorker(
    {
      default(orca: { api: { major: number; minor: number } }) {
        api = orca.api
      }
    },
    { host }
  )
  assert.equal(api?.major, 1)
  assert.equal((api?.minor ?? 0) >= 10, true)
  await worker.deactivate()
})

test('production activate disables the managed entry and does not register sessions', async () => {
  enableManagedEntryForTest()
  registerManagedSession({ terminalId: 'term-stale', workspaceId: 'ws-stale' })
  const worker = await mountWorker(main, { host: hostWithSecrets() })
  assert.equal(isManagedEntryEnabled(), false)
  assert.equal(managedSessionCount(), 0)
  assert.equal(isManagedSession({ terminalId: 'term-stale', workspaceId: 'ws-stale' }), false)
  assert.equal(workerSource.includes('registerManagedSession'), false)
  assert.equal(workerSource.includes('enableManagedEntryForTest'), false)
  assert.equal(/agent\.launch|workspace\.create|launchManaged/.test(workerSource), false)
  await worker.deactivate()
})

test('unmanaged session with a high-risk tool passes immediately', async () => {
  disableManagedEntry()
  const worker = await mountWorker(main, { host: hostWithSecrets() })
  const started = Date.now()
  const result = await worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId: 'ws-unmanaged',
    terminalId: 'term-unmanaged',
    tool: 'change_price',
    input: {}
  })
  assert.equal(result.kind, 'continue')
  assert.ok(Date.now() - started < 2000)
  await worker.deactivate()
})

test('activate restores related-session deny from persisted pending before the first hook', async () => {
  const pending = [
    {
      taskId: SYNTHETIC.taskId,
      storeId: SYNTHETIC.storeUsId,
      nodeId: SYNTHETIC.nodeId,
      claimEpoch: 1,
      tool: 'dispatch',
      toolFingerprint: 'd'.repeat(64),
      payloadSha256: 'e'.repeat(64),
      approvalId: null,
      status: 'held',
      leaseReleased: false,
      holderCleared: false,
      expiresAt: null,
      decidedAt: null,
      uiLabel: null,
      dispatchReceipt: 'unknown'
    }
  ]
  const host = mockHost({
    capabilities: [...CAPABILITIES],
    settings: { cloudUrl: 'https://cloud.example.test' },
    results: { 'secrets.protection': { status: 'os-keyring' } },
    secrets: {
      nodeId: SYNTHETIC.nodeId,
      nodeToken: SYNTHETIC.nodeToken,
      pendingTasks: JSON.stringify(pending)
    }
  })
  installFixtureTransport()
  const worker = await mountWorker(main, { host })
  const status = await worker.request('sidebar.status')
  assert.equal(status.loggedIn, false)
  assert.equal(status.connected, false)
  const related = await worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId: `task:${SYNTHETIC.taskId}`,
    terminalId: 'term-related-restart',
    tool: 'change_price',
    input: {}
  })
  assert.equal(related.kind, 'deny')
  if (related.kind === 'deny') {
    assert.match(related.reason, /已阻止/)
    assert.match(related.reason, /本次未提交/)
    assert.doesNotMatch(related.reason, /尚未提交/)
    assert.doesNotMatch(related.reason, /已提交审批/)
  }
  const unrelated = await worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId: 'ws-unrelated-restart',
    terminalId: 'term-unrelated-restart',
    tool: 'change_price',
    input: {}
  })
  assert.equal(unrelated.kind, 'continue')
  await new Promise((resolve) => setTimeout(resolve, 80))
  await worker.deactivate()
})

test('activate restores stored registration without connecting', async () => {
  const host = hostWithSecrets()
  const first = await mountWorker(main, { host })
  await first.request('login.start')
  await first.request('login.poll')
  await first.deactivate()
  const second = await mountWorker(main, { host })
  const status = await second.request('sidebar.status')
  assert.equal(status.loggedIn, true)
  assert.equal(status.connected, false)
  const connected = await second.request('sync.connect')
  assert.equal(connected.connected, true)
  await second.deactivate()
})

test('empty map after activate treats high-risk tools as unmanaged pass-through', async () => {
  const worker = await mountWorker(main, { host: hostWithSecrets() })
  assert.equal(managedSessionCount(), 0)
  const result = await worker.hooks.fire('agent.tool.before', {
    agent: 'codex',
    workspaceId: 'ws-empty',
    terminalId: 'term-empty',
    tool: 'shell',
    input: { command: 'echo' }
  })
  assert.equal(result.kind, 'continue')
  await worker.deactivate()
})

test('registration failure while disabled leaves sessions unmanaged', async () => {
  const worker = await mountWorker(main, { host: hostWithSecrets() })
  assert.equal(isManagedEntryEnabled(), false)
  let failed = false
  try {
    registerManagedSession({ terminalId: 'term-failed', workspaceId: 'ws-failed' })
  } catch {
    failed = true
  }
  assert.equal(failed, true)
  assert.equal(managedSessionCount(), 0)
  const result = await worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId: 'ws-failed',
    terminalId: 'term-failed',
    tool: 'publish_content',
    input: {}
  })
  assert.equal(result.kind, 'continue')
  await worker.deactivate()
})

test('simulated restart clears the map and does not intercept unmanaged tools', async () => {
  const worker = await mountWorker(main, { host: hostWithSecrets() })
  enableManagedEntryForTest()
  registerManagedSession({ terminalId: 'term-restart', workspaceId: 'ws-restart' })
  assert.equal(isManagedSession({ terminalId: 'term-restart', workspaceId: 'ws-restart' }), true)
  clearManagedSessions()
  disableManagedEntry()
  assert.equal(managedSessionCount(), 0)
  const result = await worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId: 'ws-restart',
    terminalId: 'term-restart',
    tool: 'change_price',
    input: {}
  })
  assert.equal(result.kind, 'continue')
  await worker.deactivate()
})

test('managed session with unknown tool is denied', async () => {
  const worker = await mountWorker(main, { host: hostWithSecrets() })
  enableManagedEntryForTest()
  registerManagedSession({ terminalId: 'term-managed', workspaceId: 'ws-managed' })
  const started = Date.now()
  const result = await worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId: 'ws-managed',
    terminalId: 'term-managed',
    tool: 'mystery_tool',
    input: {}
  })
  assert.equal(result.kind, 'deny')
  if (result.kind === 'deny') {
    assert.match(result.reason, /已阻止/)
    assert.match(result.reason, /本次未提交/)
    assert.doesNotMatch(result.reason, /尚未提交/)
    assert.doesNotMatch(result.reason, /已提交审批/)
  }
  assert.ok(Date.now() - started < 2000)
  await worker.deactivate()
  disableManagedEntry()
})

test('managed session with high-risk tool is denied', async () => {
  const worker = await mountWorker(main, { host: hostWithSecrets() })
  enableManagedEntryForTest()
  registerManagedSession({ terminalId: 'term-managed-risk', workspaceId: 'ws-managed-risk' })
  const started = Date.now()
  const result = await worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId: 'ws-managed-risk',
    terminalId: 'term-managed-risk',
    tool: 'publish_content',
    input: {}
  })
  assert.equal(result.kind, 'deny')
  if (result.kind === 'deny') {
    assert.match(result.reason, /已阻止/)
    assert.match(result.reason, /本次未提交/)
    assert.doesNotMatch(result.reason, /尚未提交/)
    assert.doesNotMatch(result.reason, /已提交审批/)
  }
  assert.ok(Date.now() - started < 2000)
  await worker.deactivate()
  disableManagedEntry()
})

test('hook returns in under 2 seconds', async () => {
  const worker = await mountWorker(main, { host: hostWithSecrets() })
  const started = Date.now()
  const unmanaged = await worker.hooks.fire('agent.tool.before', {
    agent: 'codex',
    workspaceId: 'ws-fast',
    terminalId: 'term-fast',
    tool: 'shell',
    input: { command: 'echo' }
  })
  assert.equal(unmanaged.kind, 'continue')
  enableManagedEntryForTest()
  registerManagedSession({ terminalId: 'term-fast-managed', workspaceId: 'ws-fast-managed' })
  const managed = await worker.hooks.fire('agent.tool.before', {
    agent: 'claude',
    workspaceId: 'ws-fast-managed',
    terminalId: 'term-fast-managed',
    tool: 'bash',
    input: {}
  })
  assert.equal(managed.kind, 'deny')
  assert.ok(Date.now() - started < 2000)
  await worker.deactivate()
  disableManagedEntry()
})

test('no-hook engines cannot write', async () => {
  const { engineCanWrite, isolateWriteAttempt, hasRealWritePath } = await import('./capabilities')
  assert.equal(engineCanWrite('codex'), false)
  assert.equal(engineCanWrite('antigravity'), false)
  assert.equal(engineCanWrite('other'), false)
  assert.equal(isolateWriteAttempt('codex', 'write').allowed, false)
  assert.equal(hasRealWritePath(), false)
})

test('same-store review-target header opens review and review.open', async () => {
  const worker = await mountWorker(main, {
    host: hostWithSecrets({
      snapshot: fixtureSnapshotFrame({ includePending: true }),
      reviewTargetHeader: fixtureReviewTargetHeader()
    })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  const connected = await worker.request('sync.connect')
  assert.equal(connected.reviewEnabled, true)
  assert.equal(connected.pendingApprovalId, SYNTHETIC.pendingApprovalId)
  const opened = await worker.request('review.open', { approvalId: SYNTHETIC.pendingApprovalId })
  assert.equal(opened.url, `https://cloud.example.test/approvals/${SYNTHETIC.pendingApprovalId}`)
  await worker.deactivate()
})

test('missing, malformed, expired, cancelled, and other-store headers disable review', async () => {
  const pending = fixtureSnapshotFrame({ includePending: true })
  const cases: { name: string; header: string | null; snapshot?: ReturnType<typeof fixtureSnapshotFrame> }[] = [
    { name: 'missing', header: null },
    { name: 'malformed', header: 'v1.not-a-target' },
    { name: 'expired', header: fixtureReviewTargetHeader({ expiresAtUnixMs: Date.now() - 120_000 }) },
    {
      name: 'cancelled',
      header: fixtureReviewTargetHeader(),
      snapshot: fixtureSnapshotFrame({ includePending: true, cancelRequested: true })
    },
    { name: 'other-store', header: fixtureReviewTargetHeader({ storeId: SYNTHETIC.storeKsaId }) }
  ]
  for (const item of cases) {
    const worker = await mountWorker(main, {
      host: hostWithSecrets({
        allowed: item.name === 'other-store' ? 'both' : 'us',
        snapshot: item.snapshot ?? pending,
        reviewTargetHeader: item.header
      })
    })
    await worker.request('login.start')
    await worker.request('login.poll')
    const status = await worker.request('sync.connect')
    assert.equal(status.reviewEnabled, false, item.name)
    assert.equal(status.pendingApprovalId, '', item.name)
    await refuseReview(worker, SYNTHETIC.pendingApprovalId)
    await worker.deactivate()
  }
})

test('display and click reuse ifConfigVersion after the first full assembly', async () => {
  const versions: Array<number | undefined> = []
  let boots = 0
  const worker = await mountWorker(main, {
    host: hostWithSecrets({
      snapshot: fixtureSnapshotFrame({ includePending: true }),
      reviewTargetHeader: fixtureReviewTargetHeader(),
      bootstrap: (storeId) => {
        boots += 1
        if (boots === 1) return fixtureBootstrapRes(storeId, 'https://cloud.example.test')
        return fixtureBootstrapNotModified(1)
      },
      onBootstrap: (_storeId, body) => {
        versions.push(body.ifConfigVersion)
      }
    })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  const connected = await worker.request('sync.connect')
  assert.equal(connected.reviewEnabled, true)
  assert.equal(connected.knowledgeReady, '已授权')
  assert.equal(versions[0], undefined)
  const displayed = await worker.request('sidebar.status')
  assert.equal(displayed.reviewEnabled, true)
  assert.equal(displayed.knowledgeReady, '已授权')
  assert.equal(versions[1], 1)
  const opened = await worker.request('review.open', { approvalId: SYNTHETIC.pendingApprovalId })
  assert.equal(opened.url, `https://cloud.example.test/approvals/${SYNTHETIC.pendingApprovalId}`)
  assert.equal(versions[2], 1)
  await worker.deactivate()
})

test('notModified without a fresh review-target header disables review', async () => {
  let boots = 0
  const worker = await mountWorker(main, {
    host: hostWithSecrets({
      snapshot: fixtureSnapshotFrame({ includePending: true }),
      bootstrap: (storeId) => {
        boots += 1
        if (boots === 1) return fixtureBootstrapRes(storeId, 'https://cloud.example.test')
        return fixtureBootstrapNotModified(1)
      },
      reviewTargetHeader: () => (boots <= 1 ? fixtureReviewTargetHeader() : null)
    })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  const connected = await worker.request('sync.connect')
  assert.equal(connected.reviewEnabled, true)
  const displayed = await worker.request('sidebar.status')
  assert.equal(displayed.reviewEnabled, false)
  assert.equal(displayed.pendingApprovalId, '')
  await refuseReview(worker, SYNTHETIC.pendingApprovalId)
  await worker.deactivate()
})

test('store config change forces a fresh assembly before review', async () => {
  const versions: Array<number | undefined> = []
  const worker = await mountWorker(main, {
    host: hostWithSecrets({
      snapshot: fixtureSnapshotFrame({ includePending: true }),
      reviewTargetHeader: fixtureReviewTargetHeader(),
      onBootstrap: (_storeId, body) => {
        versions.push(body.ifConfigVersion)
      }
    })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  const changed = await worker.request('bridge.frame', {
    v: 1,
    id: SYNTHETIC.frameId,
    ts: 6,
    type: 'store.updated',
    storeId: SYNTHETIC.storeUsId,
    configVersion: 2
  })
  assert.equal(changed.reviewEnabled, false)
  assert.equal(changed.pendingApprovalId, '')
  const refreshed = await worker.request('sidebar.status')
  assert.equal(versions.at(-1), undefined)
  assert.equal(refreshed.reviewEnabled, true)
  await worker.deactivate()
})

test('failed new-store assembly cannot review or keep the previous target', async () => {
  const worker = await mountWorker(main, {
    host: hostWithSecrets({
      allowed: 'both',
      snapshot: fixtureSnapshotFrame({
        includePending: true,
        stores: [
          { storeId: SYNTHETIC.storeUsId, configVersion: 1 },
          { storeId: SYNTHETIC.storeKsaId, configVersion: 1 }
        ]
      }),
      reviewTargetHeader: (storeId) =>
        storeId === SYNTHETIC.storeUsId ? fixtureReviewTargetHeader() : fixtureReviewTargetHeader({ storeId }),
      bootstrap: (storeId) => {
        if (storeId === SYNTHETIC.storeKsaId) throw new Error('ksa bootstrap unavailable')
        return fixtureBootstrapRes(storeId, 'https://cloud.example.test')
      }
    })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  const connected = await worker.request('sync.connect', { storeId: SYNTHETIC.storeUsId })
  assert.equal(connected.reviewEnabled, true)
  let refused = false
  try {
    await worker.request('store.select', { storeId: SYNTHETIC.storeKsaId })
  } catch {
    refused = true
  }
  assert.equal(refused, true)
  const status = await worker.request('sidebar.status')
  assert.equal(status.reviewEnabled, false)
  assert.equal(status.pendingApprovalId, '')
  await refuseReview(worker, SYNTHETIC.pendingApprovalId)
  await worker.deactivate()
})

test('4401 unauthenticated clears secrets and stops retry', async () => {
  const { host, control } = hostWithControl({
    snapshot: fixtureSnapshotFrame({ includePending: true }),
    reviewTargetHeader: fixtureReviewTargetHeader()
  })
  const worker = await mountWorker(main, { host })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  const before = control.connectCount()
  control.triggerClose({ code: 4401, reason: 'unauthenticated' })
  await waitUntil(() => host.data().secrets.nodeToken === undefined)
  assert.equal(host.data().secrets.nodeToken, undefined)
  assert.equal(host.data().secrets.nodeId, undefined)
  const status = await worker.request('sidebar.status')
  assert.equal(status.loggedIn, false)
  assert.equal(status.reviewEnabled, false)
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(control.connectCount(), before)
  await worker.deactivate()
})

test('4401 without a revoke reason keeps secrets and does not treat the close as permanent revoke', async () => {
  const { host, control } = hostWithControl({
    snapshot: fixtureSnapshotFrame({ includePending: true }),
    reviewTargetHeader: fixtureReviewTargetHeader()
  })
  const worker = await mountWorker(main, { host })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  control.triggerClose({ code: 4401, reason: '' })
  await waitUntil(() => control.connectCount() >= 2)
  assert.equal(typeof host.data().secrets.nodeToken, 'string')
  const status = await worker.request('sidebar.status')
  assert.equal(status.loggedIn, true)
  await worker.deactivate()
})

test('ordinary disconnect keeps credentials and retries within a bound', async () => {
  const { host, control } = hostWithControl({
    snapshot: fixtureSnapshotFrame({ includePending: true }),
    reviewTargetHeader: fixtureReviewTargetHeader()
  })
  const worker = await mountWorker(main, { host })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  control.triggerClose({ code: 1006, reason: '' })
  await waitUntil(() => control.connectCount() >= 2)
  assert.equal(typeof host.data().secrets.nodeToken, 'string')
  const status = await worker.request('sidebar.status')
  assert.equal(status.loggedIn, true)
  assert.equal(status.connected, true)
  await worker.deactivate()
})

test('scope_reauth_required keeps secrets and reassembles', async () => {
  const versions: Array<number | undefined> = []
  const { host, control } = hostWithControl({
    snapshot: fixtureSnapshotFrame({ includePending: true }),
    reviewTargetHeader: fixtureReviewTargetHeader(),
    onBootstrap: (_storeId, body) => {
      versions.push(body.ifConfigVersion)
    }
  })
  const worker = await mountWorker(main, { host })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  control.triggerClose({ code: 4401, reason: 'scope_reauth_required' })
  await waitUntil(() => control.connectCount() >= 2 && versions.length >= 2)
  assert.equal(typeof host.data().secrets.nodeToken, 'string')
  assert.equal(versions.at(-1), undefined)
  const status = await worker.request('sidebar.status')
  assert.equal(status.loggedIn, true)
  await worker.deactivate()
})

test('scope_empty keeps secrets and disables further review', async () => {
  const { host, control } = hostWithControl({
    snapshot: fixtureSnapshotFrame({ includePending: true }),
    reviewTargetHeader: fixtureReviewTargetHeader()
  })
  const worker = await mountWorker(main, { host })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  const before = control.connectCount()
  control.triggerClose({ code: 4401, reason: 'scope_empty' })
  await new Promise((resolve) => setTimeout(resolve, 80))
  assert.equal(typeof host.data().secrets.nodeToken, 'string')
  assert.equal(control.connectCount(), before)
  const status = await worker.request('sidebar.status')
  assert.equal(status.loggedIn, true)
  assert.equal(status.connected, false)
  assert.equal(status.reviewEnabled, false)
  await refuseReview(worker, SYNTHETIC.pendingApprovalId)
  await worker.deactivate()
})

test('lost revoke frame with node_revoked close clears secrets', async () => {
  const { host, control } = hostWithControl()
  const worker = await mountWorker(main, { host })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  control.triggerClose({ code: 4401, reason: 'node_revoked' })
  await waitUntil(() => host.data().secrets.nodeToken === undefined)
  assert.equal(host.data().secrets.nodeToken, undefined)
  const status = await worker.request('sidebar.status')
  assert.equal(status.loggedIn, false)
  assert.equal(status.connected, false)
  await worker.deactivate()
})

test('automatic reconnect stops after the retry bound', async () => {
  const { host, control } = hostWithControl({
    closeEveryConnect: { code: 1006, reason: '' }
  })
  const worker = await mountWorker(main, { host })
  await worker.request('login.start')
  await worker.request('login.poll')
  try {
    await worker.request('sync.connect')
  } catch {
    // The first live snapshot may race the forced close.
  }
  await waitUntil(() => control.connectCount() >= 4, 1200)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(control.connectCount() <= 4, true)
  assert.equal(typeof host.data().secrets.nodeToken, 'string')
  await worker.deactivate()
})

test('Idempotent-Replay true disables display and click even with a valid review-target header', async () => {
  const worker = await mountWorker(main, {
    host: hostWithSecrets({
      snapshot: fixtureSnapshotFrame({ includePending: true }),
      reviewTargetHeader: fixtureReviewTargetHeader(),
      idempotentReplay: true
    })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  const displayed = await worker.request('sidebar.status')
  assert.equal(displayed.reviewEnabled, false)
  assert.equal(displayed.pendingApprovalId, '')
  assert.match(String(displayed.message), /重放|已禁用审阅/)
  await refuseReview(worker, SYNTHETIC.pendingApprovalId)
  await worker.deactivate()
})

test('a later Idempotent-Replay response cannot keep a previously opened review target', async () => {
  let boots = 0
  const worker = await mountWorker(main, {
    host: hostWithSecrets({
      snapshot: fixtureSnapshotFrame({ includePending: true }),
      reviewTargetHeader: fixtureReviewTargetHeader(),
      onBootstrap: () => {
        boots += 1
      },
      idempotentReplay: () => boots > 1
    })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  const connected = await worker.request('sync.connect')
  assert.equal(connected.reviewEnabled, true)
  const displayed = await worker.request('sidebar.status')
  assert.equal(displayed.reviewEnabled, false)
  assert.equal(displayed.pendingApprovalId, '')
  await refuseReview(worker, SYNTHETIC.pendingApprovalId)
  await worker.deactivate()
})

test('missing or non-true Idempotent-Replay still follows the fresh review-target header', async () => {
  for (const replay of [false, undefined] as const) {
    const worker = await mountWorker(main, {
      host: hostWithSecrets({
        snapshot: fixtureSnapshotFrame({ includePending: true }),
        reviewTargetHeader: fixtureReviewTargetHeader(),
        ...(replay === undefined ? {} : { idempotentReplay: replay })
      })
    })
    await worker.request('login.start')
    await worker.request('login.poll')
    const connected = await worker.request('sync.connect')
    assert.equal(connected.reviewEnabled, true)
    const opened = await worker.request('review.open', { approvalId: SYNTHETIC.pendingApprovalId })
    assert.equal(opened.url, `https://cloud.example.test/approvals/${SYNTHETIC.pendingApprovalId}`)
    await worker.deactivate()
  }
})

test('display and click disable inside the 30s safety margin with a fixed now', async () => {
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
      const worker = await mountWorker(main, {
        host: hostWithSecrets({
          snapshot: fixtureSnapshotFrame({ includePending: true }),
          reviewTargetHeader: fixtureReviewTargetHeader({ expiresAtUnixMs: item.expiresAtUnixMs })
        })
      })
      await worker.request('login.start')
      await worker.request('login.poll')
      await worker.request('sync.connect')
      const displayed = await worker.request('sidebar.status')
      assert.equal(displayed.reviewEnabled, item.enabled, item.name)
      assert.equal(displayed.pendingApprovalId, item.enabled ? SYNTHETIC.pendingApprovalId : '', item.name)
      if (item.enabled) {
        const opened = await worker.request('review.open', { approvalId: SYNTHETIC.pendingApprovalId })
        assert.equal(opened.url, `https://cloud.example.test/approvals/${SYNTHETIC.pendingApprovalId}`)
      } else {
        await refuseReview(worker, SYNTHETIC.pendingApprovalId)
      }
      await worker.deactivate()
    }
  } finally {
    setReviewNowForTest(null)
  }
})

test('paired restart restores one socket, panel reads reuse it and explicit pause persists', async () => {
  const { host, control } = hostWithControl()
  const first = await mountWorker(main, { host })
  await first.request('login.start')
  await first.request('login.poll')
  await first.deactivate()
  const second = await mountWorker(main, { host })
  await waitUntil(() => control.connectCount() === 1)
  for (let i = 0; i < 3; i++) assert.equal((await second.request('sidebar.status')).connected, true)
  assert.equal(control.connectCount(), 1)
  await second.request('sync.disconnect')
  await second.deactivate()
  const third = await mountWorker(main, { host })
  await third.request('sidebar.status')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(control.connectCount(), 1)
  await third.deactivate()
})
