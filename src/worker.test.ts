import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import {
  CLOUD_TIMEOUT_RETRY_DELAY_MS,
  CLOUD_TIMEOUT_MESSAGE,
  DEFAULT_CLOUD_TIMEOUT_MS,
  MIN_RETRY_RESERVE_MS,
  PANEL_RPC_BUDGET_MS,
  setCloudTransportForTest,
  setPanelRpcTestOverridesForTest
} from './cloud-client'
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
import { hasShellMeta } from './argv-safety'
import { assertArgvSafe } from './cli'
import { resetTeamState, setTeamCliRunnerForTest, setTeamManifest, setTeamSkillContents, skillContentSha256 } from './team'
import { OFFICIAL_CLIENT_SKILL_SLUGS } from './sanitizer'
import type { TeamBotManifestItem } from './schema'
import { parseServerFrame } from './frames'
import { LOCAL_REGISTRY_ERROR_MESSAGE } from './local-bots'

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

/**
 * Orca 1.4.308 host sentinel: every `orca.panels.handle` answer must be a strict JSON value.
 * Rejects Set/Map/Date/RegExp/Error/BigInt/Symbol/Function, non-finite numbers, undefined
 * properties/values, sparse arrays, cycles and any non-plain prototype object, like the real host.
 */
function assertStrictJsonValue(value: unknown, method: string, path = '$', seen = new WeakSet<object>()): void {
  const reject = (reason: string): never => {
    throw new Error(`answered ${method} with a non-JSON value at ${path}: ${reason}`)
  }
  if (value === null) return
  const kind = typeof value
  if (kind === 'boolean' || kind === 'string') return
  if (kind === 'number') {
    if (!Number.isFinite(value)) reject(`non-finite number ${String(value)}`)
    return
  }
  if (kind === 'undefined') reject('undefined is not JSON')
  if (kind === 'bigint') reject('BigInt is not JSON')
  if (kind === 'function') reject('Function is not JSON')
  if (kind === 'symbol') reject('Symbol is not JSON')
  const object = value as object
  if (seen.has(object)) reject('circular reference is not JSON')
  seen.add(object)
  try {
    if (Array.isArray(object)) {
      for (let index = 0; index < object.length; index += 1) {
        if (!Object.prototype.hasOwnProperty.call(object, index)) reject(`sparse array slot ${index}`)
        assertStrictJsonValue(object[index], method, `${path}[${index}]`, seen)
      }
      return
    }
    const prototype = Object.getPrototypeOf(object)
    if (prototype !== Object.prototype && prototype !== null) {
      const name = (prototype as { constructor?: { name?: string } } | null)?.constructor?.name ?? 'unknown'
      reject(`${name} instance is not a plain object`)
    }
    for (const key of Object.keys(object as Record<string, unknown>)) {
      const item = (object as Record<string, unknown>)[key]
      if (item === undefined) reject(`undefined property ${key}`)
      assertStrictJsonValue(item, method, `${path}.${key}`, seen)
    }
  } finally {
    seen.delete(object)
  }
}

/** Mounts the worker with the mock `panels.handle` registry wrapped by assertStrictJsonValue. */
function mountStrictWorker(options: Parameters<typeof mountWorker>[1] = {}) {
  const strictModule = {
    ...main,
    default: async (orca: Parameters<typeof main.default>[0]) => {
      const panels = orca.panels
      const strictPanels = {
        ...panels,
        handle(name: string, handler: (input: unknown, context: unknown) => unknown) {
          const register = panels.handle as (
            method: string,
            wrapped: (input: unknown, context: unknown) => unknown
          ) => unknown
          return register(name, async (input: unknown, context: unknown) => {
            const value = await handler(input, context)
            assertStrictJsonValue(value, name)
            return value
          })
        }
      }
      return main.default({ ...orca, panels: strictPanels } as Parameters<typeof main.default>[0])
    }
  }
  return mountWorker(strictModule as typeof main, options)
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
  const worker = await mountStrictWorker({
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
  const worker = await mountStrictWorker({ host })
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
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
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

test('r6 pairing poll throttles rapid polls and keeps pendingPairing across 429 then recovers', async () => {
  let now = 1_000_000
  main.setPairingPollClockForTest(() => now)
  let pollCalls = 0
  let mode: 'pending' | 'rate' | 'approved' = 'pending'
  const origin = 'https://cloud.example.test'
  const originalTransport = {
    postRegister: async (_origin: string, body: any) => {
      if (body.mode === 'device_start') return fixtureRegisterPending(origin)
      pollCalls += 1
      if (mode === 'rate') {
        throw Object.assign(new Error('slow_down'), { status: 429, code: 'rate_limited' })
      }
      if (mode === 'pending') return { status: 'pending' }
      return fixtureRegisterRegistered(origin, 'us')
    },
    postBootstrap: async (_origin: string, storeId: string) => ({ body: fixtureBootstrapRes(storeId, origin), reviewTargetHeader: null, idempotentReplay: false })
  }
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
  setCloudTransportForTest(originalTransport as any)
  try {
    await worker.request('login.start')
    assert.equal(pollCalls, 0)
    const first = await worker.request('login.poll')
    assert.equal(first.pairingPending, true)
    assert.equal(pollCalls, 1)
    // Rapid second poll within 5.6s returns memory pending without hitting upstream.
    now += 1000
    const throttled = await worker.request('login.poll')
    assert.equal(throttled.pairingPending, true)
    assert.equal(pollCalls, 1)
    // 429 rejects upstream but must not clear pendingPairing.
    now += 5000
    mode = 'rate'
    let rateError: any = null
    try {
      await worker.request('login.poll')
    } catch (error) {
      rateError = error
    }
    assert.ok(rateError)
    assert.equal(pollCalls, 2)
    const statusAfter429 = await worker.request('sidebar.status')
    assert.equal(statusAfter429.pairingPending, true)
    // Even after the throttle window expires, after 429 the pairing is still pending; next poll recovers.
    now += 5600
    mode = 'approved'
    const paired = await worker.request('login.poll')
    assert.equal(pollCalls, 3)
    assert.equal(paired.pairingPending, false)
    assert.equal(paired.loggedIn, true)
    assert.equal(paired.activeProfileId !== '', true)
  } finally {
    main.setPairingPollClockForTest(null)
    await worker.deactivate()
    resetTeamState()
  }
})

test('reconnect ignores a delayed close from the previous websocket', async () => {
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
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
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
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
    const worker = await mountStrictWorker({ host: hostWithSecrets({ snapshot: item.snapshot }) })
    await worker.request('login.start')
    await worker.request('login.poll')
    const status = await worker.request('sync.connect')
    assert.equal(status.reviewEnabled, false)
    assert.equal(status.pendingApprovalId, '')
    await refuseReview(worker, item.approvalId)
    await worker.deactivate()
  }

  const worker = await mountStrictWorker({
    host: hostWithSecrets({ snapshot: fixtureSnapshotFrame({ includePending: true }) })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  await worker.request('sync.connect')
  await refuseReview(worker, SYNTHETIC.pendingApprovalId.toUpperCase())
  await worker.deactivate()
})

test('store switch clears the previous store pending approval', async () => {
  const worker = await mountStrictWorker({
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
  const worker = await mountStrictWorker({
    host: hostWithSecrets({ snapshot: fixtureSnapshotFrame({ includePending: true, cancelRequested: true }) })
  })
  await worker.request('login.start')
  await worker.request('login.poll')
  const cancelled = await worker.request('sync.connect')
  assert.equal(cancelled.reviewEnabled, false)
  assert.equal(cancelled.pendingApprovalId, '')
  await refuseReview(worker, SYNTHETIC.pendingApprovalId)
  await worker.deactivate()

  const single = await mountStrictWorker({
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
  const worker = await mountStrictWorker({ host })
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
  const worker = await mountStrictWorker({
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
    await mountStrictWorker({ host })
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
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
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
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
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
  const worker = await mountStrictWorker({ host })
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
  const first = await mountStrictWorker({ host })
  await first.request('login.start')
  await first.request('login.poll')
  await first.deactivate()
  const second = await mountStrictWorker({ host })
  const status = await second.request('sidebar.status')
  assert.equal(status.loggedIn, true)
  assert.equal(status.connected, false)
  const connected = await second.request('sync.connect')
  assert.equal(connected.connected, true)
  await second.deactivate()
})

test('empty map after activate treats high-risk tools as unmanaged pass-through', async () => {
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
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
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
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
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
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
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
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
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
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
  const worker = await mountStrictWorker({ host: hostWithSecrets() })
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
  const worker = await mountStrictWorker({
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
    const worker = await mountStrictWorker({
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
  const worker = await mountStrictWorker({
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
  const worker = await mountStrictWorker({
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
  const worker = await mountStrictWorker({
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
  const worker = await mountStrictWorker({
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
  const worker = await mountStrictWorker({ host })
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
  const worker = await mountStrictWorker({ host })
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
  const worker = await mountStrictWorker({ host })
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
  const worker = await mountStrictWorker({ host })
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
  const worker = await mountStrictWorker({ host })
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
  const worker = await mountStrictWorker({ host })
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
  const worker = await mountStrictWorker({ host })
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
  const worker = await mountStrictWorker({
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
  const worker = await mountStrictWorker({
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
    const worker = await mountStrictWorker({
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
      const worker = await mountStrictWorker({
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
  const first = await mountStrictWorker({ host })
  await first.request('login.start')
  await first.request('login.poll')
  await first.deactivate()
  const second = await mountStrictWorker({ host })
  await waitUntil(() => control.connectCount() === 1)
  for (let i = 0; i < 3; i++) assert.equal((await second.request('sidebar.status')).connected, true)
  assert.equal(control.connectCount(), 1)
  await second.request('sync.disconnect')
  await second.deactivate()
  const third = await mountStrictWorker({ host })
  await third.request('sidebar.status')
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(control.connectCount(), 1)
  await third.deactivate()
})

test('team.syncBots handler drives real assertArgvSafe with hostile bootstrap names and store labels', async () => {
  const uuid = '198e6640-cba3-4dab-9c32-1d982d229d36'
  const manifest: TeamBotManifestItem[] = [
    {
      botId: '00000000-0000-4000-8000-000000000011',
      slug: 'ceo',
      name: '大麦 CEO',
      displayName: '大麦 CEO',
      roleGroup: '统筹',
      purpose: '统筹店铺只读核对。',
      recommendedAgent: 'claude',
      skills: [
        {
          slug: 'skill-ceo',
          version: '1.1.0',
          bundleSha256: 'b'.repeat(64),
          skillMdSha256: 'c'.repeat(64)
        }
      ]
    }
  ]
  const home = await fs.mkdtemp(join(os.tmpdir(), 'damai-worker-team-'))
  const previousHome = process.env.HOME
  const hostBotsDir = join(home, '.orca', 'bots', 'mybot-dev')
  await fs.mkdir(hostBotsDir, { recursive: true })
  await fs.writeFile(join(hostBotsDir, 'bot.json'), JSON.stringify({ id: uuid, name: 'mybot (dev)', agent: 'claude' }), 'utf8')
  const calls: string[][] = []
  setTeamCliRunnerForTest(async (args) => {
    assertArgvSafe([...args])
    for (const part of args) assert.equal(hasShellMeta(part), false)
    calls.push([...args])
    if (args[0] === 'bot' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: { bots: [{ id: uuid, name: 'mybot (dev)' }] }
      })
    }
    if (args[0] === 'bot' && args[1] === 'chats' && args[2] !== 'open') {
      return JSON.stringify({ ok: true, result: { chats: [{ id: '11111111-1111-4111-8111-111111111111', home: true, closed: false }] } })
    }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          terminals: [
            { handle: 'term_team_worker_1', connected: true, orphaned: false, executionHostId: 'local' }
          ]
        }
      })
    }
    if (args[0] === 'terminal' && args[1] === 'create') {
      return JSON.stringify({ ok: true, result: { terminal: { handle: 'term_team_worker_new' } } })
    }
    if (args[0] === 'terminal' && args[1] === 'close') {
      return JSON.stringify({ ok: true })
    }
    if (args[0] === 'orchestration') {
      return JSON.stringify({ ok: true, result: { chatId: 'chat-worker-001' } })
    }
    return JSON.stringify({ ok: true })
  })
  process.env.HOME = home
  try {
    const worker = await mountStrictWorker({ host: hostWithSecrets() })
    setTeamManifest(manifest, `(US) $498.94 [VIP] 'test' & "demo"`)
    const payload = await worker.request('team.syncBots', { selectedAgent: 'claude' })
    assert.equal(payload.teamSync.mode, 'handoff')
    assert.equal(payload.teamSync.delivered, true)
    assert.equal(payload.teamSync.bootstrapBot, 'mybot (dev)')
    assert.equal(payload.teamSync.chatId, 'chat-worker-001')
    const send = calls.find((args) => args[0] === 'orchestration')
    assert.ok(send)
    assert.equal(send[send.indexOf('--to') + 1], `bot:${uuid}`)
    assert.equal(send[send.indexOf('--from') + 1], 'term_team_worker_1')
    assert.equal(send[send.indexOf('--chat') + 1], 'new')
    assert.equal(send.includes('--body'), false)
    const subject = send[send.indexOf('--subject') + 1] ?? ''
    assert.equal(hasShellMeta(subject), false)
    assert.match(subject, /（US）/)
    assert.match(subject, /【VIP】/)
    const focus = calls.find((args) => args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open')
    assert.ok(focus)
    assert.equal(focus[focus.indexOf('--bot') + 1], uuid)
    assert.equal(calls.every((args) => args.every((part) => !hasShellMeta(part))), true)
    await worker.request('team.stopWatch')
    await worker.deactivate()
  } finally {
    setTeamCliRunnerForTest(null)
    resetTeamState()
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('team.syncBots, team.mountSkills, team.inspect and team.status answer strict plain JSON', async () => {
  const home = await fs.mkdtemp(join(os.tmpdir(), 'damai-worker-strict-json-'))
  const previousHome = process.env.HOME
  const skillMd = '---\nname: skill-ceo\ndescription: "只读岗位技能"\n---\n\n# 大麦 CEO\n\n只读执行说明。\n'
  const skillMdSha256 = skillContentSha256(skillMd)
  const manifest: TeamBotManifestItem[] = [
    {
      botId: '00000000-0000-4000-8000-000000000021',
      slug: 'ceo',
      name: '大麦 CEO',
      displayName: '大麦 CEO',
      roleGroup: '统筹',
      purpose: '统筹店铺只读核对。',
      recommendedAgent: 'claude',
      skills: [
        {
          slug: 'skill-ceo',
          version: '1.1.0',
          bundleSha256: 'b'.repeat(64),
          skillMdSha256
        }
      ]
    }
  ]
  const botDir = join(home, '.orca', 'bots', 'ceo')
  await fs.mkdir(botDir, { recursive: true })
  await fs.writeFile(
    join(botDir, 'bot.json'),
    JSON.stringify({ name: '大麦 CEO', agent: 'claude', id: '198e6640-cba3-4dab-9c32-1d982d229d36' }),
    'utf8'
  )
  let cliBots: { id: string; name: string }[] = [
    { id: '198e6640-cba3-4dab-9c32-1d982d229d36', name: '大麦 CEO' }
  ]
  // The sentinel itself must reject every value class Orca 1.4.308 refuses.
  const nonJsonValues: unknown[] = [
    new Set(['seat']),
    new Map([['seat', 'id']]),
    new Date(),
    /seat/,
    new Error('seat'),
    1n,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    () => 'seat',
    new (class NonPlain { value = 'seat' })(),
    { nested: undefined },
    { nested: new Set(['seat']) },
    [new Map([['seat', 'id']])]
  ]
  for (const nonJson of nonJsonValues) {
    let rejected = false
    try {
      assertStrictJsonValue(nonJson, 'team.syncBots')
    } catch (error) {
      rejected = true
      assert.match(String((error as Error).message), /answered team\.syncBots with a non-JSON value/)
    }
    assert.equal(rejected, true)
  }
  assertStrictJsonValue({ plain: [1, true, null, 'seat'], nested: { ok: false } }, 'team.syncBots')
  setTeamCliRunnerForTest(async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { bots: cliBots } })
    }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          terminals: [
            { handle: 'term_team_worker_strict_1', connected: true, orphaned: false, executionHostId: 'local' }
          ]
        }
      })
    }
    if (args[0] === 'terminal' && args[1] === 'create') {
      return JSON.stringify({ ok: true, result: { terminal: { handle: 'term_team_worker_strict_new' } } })
    }
    if (args[0] === 'terminal' && args[1] === 'close') {
      return JSON.stringify({ ok: true })
    }
    return JSON.stringify({ ok: true })
  })
  process.env.HOME = home
  try {
    const worker = await mountStrictWorker({ host: hostWithSecrets() })
    const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<Record<string, any>>
    setTeamManifest(manifest, 'strict-json-store')
    setTeamSkillContents(
      new Map([['skill-ceo', { skillMd, skillMdSha256, bundleSha256: 'b'.repeat(64) }]])
    )

    const inspected = await request('team.inspect')
    assertStrictJsonValue(inspected, 'team.inspect')
    const statusAlias = await request('team.status')
    assertStrictJsonValue(statusAlias, 'team.status')
    assert.deepEqual(statusAlias, inspected)

    const synced = await request('team.syncBots', { selectedAgent: 'claude' })
    assertStrictJsonValue(synced, 'team.syncBots')
    assert.equal(synced.teamSync.mode, 'already_ready')
    assert.equal(synced.teamSync.selectedAgent, 'claude')
    assert.equal(synced.teamSync.inspection.localMatchedCount, 1)
    assert.equal('cliBotNames' in synced.teamSync.inspection, false)
    assert.equal('botIds' in synced.teamSync.inspection, false)
    assert.equal('localBotDirs' in synced.teamSync.inspection, false)
    assert.equal(synced.teamSync.mount.inspection.localMatchedCount, 1)
    assert.equal('cliBotNames' in synced.teamSync.mount.inspection, false)

    const aliasSynced = await request('team.syncBots', { agent: 'codex' })
    assertStrictJsonValue(aliasSynced, 'team.syncBots')
    assert.equal(aliasSynced.teamSync.mode, 'already_ready')
    assert.equal(aliasSynced.teamSync.selectedAgent, 'codex')

    for (const invalid of [{ agent: 'not-an-agent' }, { selectedAgent: 'claude', agent: 'codex' }, { unknown: 'claude' }]) {
      let rejected = false
      try {
        await request('team.syncBots', invalid)
      } catch {
        rejected = true
      }
      assert.equal(rejected, true)
    }

    const mounted = await request('team.mountSkills', {})
    assertStrictJsonValue(mounted, 'team.mountSkills')
    assert.equal(mounted.teamMount.inspection.localMatchedCount, 1)
    assert.equal('cliBotNames' in mounted.teamMount.inspection, false)
    assert.equal('botIds' in mounted.teamMount.inspection, false)
    assert.equal('localBotDirs' in mounted.teamMount.inspection, false)
    assert.equal(mounted.teamMount.skipped, 1)
    assert.equal(mounted.teamMount.mounted, 0)

    // zero_bot_guide mode also serializes its inspection without Set/Map leakage
    cliBots = []
    await fs.rm(botDir, { recursive: true, force: true })
    const guided = await request('team.syncBots', { agent: 'opencode' })
    assertStrictJsonValue(guided, 'team.syncBots')
    assert.equal(guided.teamSync.mode, 'zero_bot_guide')
    assert.equal(guided.teamSync.selectedAgent, 'opencode')
    assert.equal(guided.teamSync.inspection.localMatchedCount, 0)
    assert.equal(guided.teamSync.inspection.missingCount, 1)
    assert.equal(guided.teamSync.zeroBotGuide.mode, 'zero_bot_guide')
    assert.equal('cliBotNames' in guided.teamSync.inspection, false)

    await worker.request('team.stopWatch')
    await worker.deactivate()
  } finally {
    setTeamCliRunnerForTest(null)
    resetTeamState()
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
})


test('V5.0 market + bidirectional sync RPCs answer strict plain JSON and use safe sanitized payloads', async () => {
  const home = await fs.mkdtemp(join(os.tmpdir(), 'damai-worker-v50-'))
  const previousHome = process.env.HOME
  const origin = 'https://cloud.example.test'
  const storeId = SYNTHETIC.storeUsId
  const sha = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex')
  const skillDocs: Record<string, { skillMd: string; sha256: string; version: string; title: string }> = {}
  for (const slug of OFFICIAL_CLIENT_SKILL_SLUGS) {
    const content = `---\nname: ${slug}\ndescription: "只读岗位技能 ${slug}"\n---\n\n# ${slug}\n\n仅作只读核对，不执行外部写入。\n`
    skillDocs[slug] = { skillMd: content, sha256: sha(content), version: '1.0.0', title: slug }
  }
  const seatNames: [string, string, string][] = [
    ['ceo', '大麦 CEO', '统筹'],
    ['product', '大麦-选品商品', '运营'],
    ['traffic', '大麦-流量内容', '运营'],
    ['bd', '大麦-达人BD与竞品', '运营'],
    ['writer', '大麦-内容编剧', '运营'],
    ['visual', '大麦-视觉生成', '运营'],
    ['post-qc', '大麦-后期质检', '运营'],
    ['ads', '大麦-广告投流', '运营'],
    ['service', '大麦-客服口碑', '运营'],
    ['account', '大麦-客户经理', '支持'],
    ['assistant', '大秘 CEO助理', '支持'],
    ['hr', '大麦-HR', '支持'],
    ['strategy', '大麦-战略参谋部', '支持']
  ]
  const soulFor = (name: string) =>
    `# ${name}\n\n${'负责店铺只读分析、交付核对与四维职责边界。'.repeat(16)}\n\n## How I work\n\n1. **主要负责什么**：负责对客 13 席岗位职责只读分析。\n2. **核心交付是什么**：输出带证据的只读报告。\n3. **汇报对象**：统一向 大麦 CEO 汇报。\n4. **目前不做什么**：不执行外部写入。\n\n## Never\n\n- 只读执行。\n`
  const seats = seatNames.map(([slug, name, roleGroup], index) => {
    const soul = soulFor(name)
    const seatSkillSlugs = slug === 'ceo' ? [...OFFICIAL_CLIENT_SKILL_SLUGS] : [OFFICIAL_CLIENT_SKILL_SLUGS[index % OFFICIAL_CLIENT_SKILL_SLUGS.length]!]
    const skills = seatSkillSlugs.map((skillSlug) => ({
      slug: skillSlug,
      title: skillDocs[skillSlug]!.title,
      summary: `${skillSlug} 只读说明`,
      version: skillDocs[skillSlug]!.version,
      sha256: skillDocs[skillSlug]!.sha256,
      skillMd: skillDocs[skillSlug]!.skillMd,
      sizeBytes: Buffer.byteLength(skillDocs[skillSlug]!.skillMd, 'utf8'),
      source: 'official_market'
    }))
    return {
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      slug,
      name,
      displayName: name,
      roleGroup,
      summary: `${name} 只读职责`,
      purposeSummary: `${name} 负责只读核对。`,
      watchesSummary: '持续监测经营与内容风险。',
      doesSummary: '输出只读报告与待补清单。',
      reportsSummary: '统一向 大麦 CEO 汇报。',
      effectiveSoulMarkdown: soul,
      soulMarkdown: soul,
      storeSoulAppendix: '',
      soulSha256: sha(soul),
      soulVersion: '1.0.0',
      skillSlugs: seatSkillSlugs,
      skills,
      sourceKind: 'official_market',
      marketPackSlug: 'tts-us-13-standard',
      marketPackVersion: '1.0.0',
      sortOrder: index + 1,
      tierGroup: slug === 'ceo' ? 'core' : roleGroup === '支持' ? 'support' : 'operations',
      defaultAgent: 'antigravity',
      isRequired: slug === 'ceo',
      isStarter5: ['ceo', 'product', 'traffic', 'service', 'account'].includes(slug),
      isEnabled: true
    }
  })
  for (let i = 0; i < seats.length; i += 1) {
    const seat = seats[i]!
    const dir = join(home, '.orca', 'bots', seat.slug)
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(join(dir, 'bot.json'), JSON.stringify({ id: seat.id, name: seat.name, agent: 'antigravity' }), 'utf8')
    await fs.writeFile(join(dir, 'SOUL.md'), seat.effectiveSoulMarkdown, 'utf8')
    if (seat.slug === 'ceo') {
      for (const skill of seat.skills) {
        const skillDir = join(dir, 'skills', skill.slug)
        await fs.mkdir(skillDir, { recursive: true })
        await fs.writeFile(join(skillDir, 'SKILL.md'), skill.skillMd, 'utf8')
      }
    }
  }
  const teamFixture = {
    storeId,
    storeName: '示例店铺',
    storeSlug: 'demo-store',
    marketplaceRegion: 'US',
    workspaceSlug: 'demo-store',
    clientGroupName: '示例企业客户运营群',
    internalGroupName: '示例企业内部协作群',
    packSlug: 'tts-us-13-standard',
    packVersion: '1.0.0',
    packName: 'TikTok Shop 美区全托管 13 席标准战队',
    seats,
    allStoreBotNames: seats.map((seat) => seat.name),
    generatedAt: new Date().toISOString()
  }
  const meFixture = {
    ok: true,
    nodeId: SYNTHETIC.nodeId,
    tenantId: SYNTHETIC.tenantId,
    tenantName: '示例企业',
    canPublishOfficialMarket: true,
    publisherUserId: '99999999-9999-4999-8999-999999999999',
    publisherEmailMasked: 'ops***@example.test',
    publisherRole: 'ops_admin',
    storeIds: [storeId],
    pluginVersion: '0.4.2'
  }
  let pushedPayload: any = null
  let pushError: any = null
  const host = hostWithSecrets()
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending(origin)
      return fixtureRegisterRegistered(origin, 'us')
    },
    async postBootstrap(_origin, id) {
      return { body: fixtureBootstrapRes(id, origin), reviewTargetHeader: null, idempotentReplay: false }
    },
    async getBridge(_origin, path) {
      if (path === '/api/bridge/me') return meFixture
      if (path.startsWith('/api/bridge/team')) return teamFixture
      throw new Error(`unexpected get ${path}`)
    },
    async postBridge(_origin, path, body) {
      if (path.includes('/bootstrap')) return fixtureBootstrapRes(storeId, origin)
      if (path === '/api/bridge/skills/resolve') return { changed: [], removed: [], unchanged: 0 }
      if (path === '/api/bridge/team/push') {
        if (pushError) throw pushError
        pushedPayload = body
        return {
          ok: true,
          storeId,
          createdBots: ['大麦-中东站新BD'],
          updatedBots: [],
          upsertedSkills: [{ slug: 'saber-compliance', version: '1.0.0', sha256: 'a'.repeat(64) }],
          skipped: [],
          rejected: [],
          configVersion: 7
        }
      }
      if (path === '/api/bridge/market/publish') {
        const version = String((body as Record<string, unknown>)?.version ?? '1.1.0')
        return {
          ok: true,
          packSlug: 'tts-us-13-standard',
          packVersion: version,
          packName: 'TikTok Shop 美区全托管 13 席标准战队',
          templateCount: 13,
          skillCount: 9,
          soulTotalBytes: 12345,
          auditId: 'audit-1',
          isDefault: true
        }
      }
      throw new Error(`unexpected post ${path}`)
    }
  })
  setWsTransportForTest({
    async connect(input) {
      await input.onFrame(fixtureSnapshotFrame())
      return { close() { input.onClose({ code: 1000, reason: '' }) } }
    }
  })
  process.env.HOME = home
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  const soulWatchTimers = new Set<ReturnType<typeof setInterval>>()
  globalThis.setInterval = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const handle = realSetInterval(fn, ms, ...args)
    if (ms === 2000) soulWatchTimers.add(handle)
    return handle
  }) as typeof setInterval
  globalThis.clearInterval = ((handle?: ReturnType<typeof setInterval>) => {
    if (handle) soulWatchTimers.delete(handle)
    return realClearInterval(handle as Parameters<typeof clearInterval>[0])
  }) as typeof clearInterval
  const extraLiveBots: { id: string; name: string }[] = []
  setTeamCliRunnerForTest(async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { bots: [...seats.map((seat) => ({ id: seat.id, name: seat.name })), ...extraLiveBots] } })
    }
    return JSON.stringify({ ok: true })
  })
  try {
    const worker = await mountStrictWorker({ host })
    const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<Record<string, any>>
    await request('login.start')
    await request('login.poll')
    const connected = await request('sync.connect')
    assertStrictJsonValue(connected, 'sync.connect')
    assert.equal(connected.cloudTeam && connected.cloudTeam.seatCount, 13)
    assert.equal(connected.canPublishOfficialMarket, true)

    const teamFrame = {
      v: 2,
      id: '33333333-3333-4333-8333-333333333333',
      ts: Date.now(),
      type: 'store.team.updated',
      storeId,
      configVersion: 7,
      enabledBotCount: 13,
      teamSha256: 'b'.repeat(64),
      reason: 'edge_reverse_push',
      sourceNodeId: '44444444-4444-4444-8444-444444444444',
      at: new Date().toISOString()
    }
    assert.equal(parseServerFrame(teamFrame).type, 'store.team.updated')
    const framed = await request('bridge.frame', teamFrame)
    assertStrictJsonValue(framed, 'bridge.frame')
    assert.equal(framed.team?.allReady, true)
    assert.equal(framed.team?.localMatchedCount, 13)
    const deadline = Date.now() + 3500
    while (soulWatchTimers.size > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    assert.equal(soulWatchTimers.size, 0, 'soulWatchTimer must stop after full hydration alignment')

    const marketInspect = await request('market.inspectLocal')
    assertStrictJsonValue(marketInspect, 'market.inspectLocal')
    assert.equal(marketInspect.marketInspect.clientSeats, 13)
    assert.equal(marketInspect.marketInspect.excludedInternalSeats, 0)
    assert.equal(marketInspect.marketInspect.gatePassed, true)
    const customPreview = await request('market.inspectLocal', {
      customReplacements: { '大麦 CEO': '{{store_name}}' }
    })
    assertStrictJsonValue(customPreview, 'market.inspectLocal')
    const defaultCeoSeat = marketInspect.marketInspect.seats.find((seat: any) => seat.name === '大麦 CEO')
    const customCeoSeat = customPreview.marketInspect.seats.find((seat: any) => seat.name === '大麦 CEO')
    assert.ok(defaultCeoSeat && customCeoSeat)
    assert.notEqual(customCeoSeat.soulSha256, defaultCeoSeat.soulSha256)

    const hydrated = await request('team.hydrateSouls')
    assertStrictJsonValue(hydrated, 'team.hydrateSouls')
    assert.equal(hydrated.hydration.missing, 0)
    assert.equal(hydrated.hydration.conflicts, 0)

    const inspected = await request('team.inspectLocalChanges')
    assertStrictJsonValue(inspected, 'team.inspectLocalChanges')
    assert.equal(inspected.localChanges.privacy.clean, true)

    // Differing local SOUL is silently preserved (no conflict wall) and overwrite requires confirmed:true.
    const ceoDir = join(home, '.orca', 'bots', 'ceo')
    await fs.writeFile(join(ceoDir, 'SOUL.md'), `# 大麦 CEO\n\n${'本机手工长期演化章程。'.repeat(60)}\n\n## 手工扩展\n\n保留本机改动。\n`, 'utf8')
    const conflict = await request('team.hydrateSouls')
    assertStrictJsonValue(conflict, 'team.hydrateSouls')
    assert.equal(conflict.hydration.conflicts, 0)
    assert.equal(conflict.hydration.diffs, 1)
    assert.equal(conflict.soulDiffs[0]?.name, '大麦 CEO')
    assert.equal(Array.isArray(conflict.soulConflicts) ? conflict.soulConflicts.length : 0, 0)
    const evolvedLocal = await fs.readFile(join(ceoDir, 'SOUL.md'), 'utf8')
    const keptLocal = await request('team.resolveSoulConflict', { name: '大麦 CEO', choice: 'keep_local' })
    assertStrictJsonValue(keptLocal, 'team.resolveSoulConflict')
    assert.equal(keptLocal.localPush, undefined)
    assert.equal('localPush' in keptLocal, false)
    assert.equal(keptLocal.hydration.keptLocal, 1)
    assert.equal(pushedPayload, null)
    assert.equal(await fs.readFile(join(ceoDir, 'SOUL.md'), 'utf8'), evolvedLocal)
    assert.equal(await fs.access(join(ceoDir, '.SOUL.local.bak')).then(() => true, () => false), false)
    const keptRehydrate = await request('team.hydrateSouls')
    assertStrictJsonValue(keptRehydrate, 'team.hydrateSouls')
    assert.equal(keptRehydrate.hydration.conflicts, 0)
    assert.equal(keptRehydrate.hydration.keptLocal, 1)
    assert.equal(keptRehydrate.hydration.actions.find((action: any) => action.name === '大麦 CEO')?.kind, 'kept_local')
    assert.equal(await fs.readFile(join(ceoDir, 'SOUL.md'), 'utf8'), evolvedLocal)
    assert.equal(pushedPayload, null)
    let unconfirmed: any = null
    try {
      await request('team.resolveSoulConflict', { name: '大麦 CEO', choice: 'use_cloud' })
    } catch (error) {
      unconfirmed = error
    }
    assert.ok(unconfirmed)
    assert.equal(unconfirmed.code, 'confirmation_required')
    assert.equal(await fs.readFile(join(ceoDir, 'SOUL.md'), 'utf8'), evolvedLocal)
    const resolved = await request('team.resolveSoulConflict', { name: '大麦 CEO', choice: 'use_cloud', confirmed: true })
    assertStrictJsonValue(resolved, 'team.resolveSoulConflict')
    assert.equal(resolved.localPush, undefined)
    assert.equal('localPush' in resolved, false)
    assert.equal(resolved.hydration.conflicts, 0)
    assert.equal(resolved.hydration.diffs, 0)
    assert.equal(await fs.readFile(join(ceoDir, '.SOUL.local.bak'), 'utf8').then((text) => text.includes('本机手工长期演化章程')), true)

    // Reverse sync new local bot with a custom read-only skill.
    const newDir = join(home, '.orca', 'bots', 'bd-me')
    const newBotId = '77777777-7777-4777-8777-777777777777'
    await fs.mkdir(join(newDir, 'skills', 'saber-compliance'), { recursive: true })
    await fs.writeFile(join(newDir, 'bot.json'), JSON.stringify({ id: newBotId, name: '大麦-中东站新BD', agent: 'antigravity' }), 'utf8')
    extraLiveBots.push({ id: newBotId, name: '大麦-中东站新BD' })
    await fs.writeFile(join(newDir, 'SOUL.md'), soulFor('大麦-中东站新BD') + '\n## 本地扩展\n\n只读核对，不执行外部写入。\n', 'utf8')
    await fs.writeFile(join(newDir, 'skills', 'saber-compliance', 'SKILL.md'), '---\nname: saber-compliance\ndescription: "本店只读合规技能"\n---\n\n# 合规检查\n\n仅作只读核对，不执行外部写入。\n', 'utf8')
    const pushed = await request('team.pushLocalChanges', { storeId })
    assertStrictJsonValue(pushed, 'team.pushLocalChanges')
    assert.equal(pushed.localPush.ok, true)
    assert.equal(pushed.localPush.privacy, 'PASS · 0 凭据泄漏')
    assert.equal(pushed.localPush.createdBots.includes('大麦-中东站新BD'), true)
    assert.ok(pushedPayload && Array.isArray(pushedPayload.bots) && pushedPayload.bots.some((bot: any) => bot.name === '大麦-中东站新BD'))
    assert.ok(Array.isArray(pushedPayload.skills) && pushedPayload.skills.some((skill: any) => skill.slug === 'saber-compliance'))

    // Structured 409 bot_quota_exceeded keeps its error code and server message.
    pushError = Object.assign(new Error('当前套餐已购 Bots 席位配额已满，请先停用其他席位或升级席位配额。'), {
      code: 'bot_quota_exceeded',
      status: 409
    })
    let caughtPush: any = null
    try {
      await request('team.pushLocalChanges', { storeId })
    } catch (error) {
      caughtPush = error
    }
    assert.ok(caughtPush)
    assert.equal(caughtPush.code, 'bot_quota_exceeded')
    assert.match(caughtPush.message, /当前套餐已购 Bots 席位配额已满/)
    assert.equal(String(caughtPush.message).includes('请求被拒绝'), false)
    const errorStatus = await request('sidebar.status')
    assertStrictJsonValue(errorStatus, 'sidebar.status')
    assert.equal(errorStatus.localPush?.ok, false)
    assert.equal(errorStatus.localPush?.code, 'bot_quota_exceeded')
    assert.match(errorStatus.localPush?.message, /当前套餐已购 Bots 席位配额已满/)
    pushError = null

    // Old success receipt is cleared by keep_local / use_cloud / new pending inspection / store.select.
    const afterKeepClear = await request('team.resolveSoulConflict', { name: '大麦 CEO', choice: 'keep_local' })
    assertStrictJsonValue(afterKeepClear, 'team.resolveSoulConflict')
    assert.equal('localPush' in afterKeepClear, false)
    const afterCloudClear = await request('team.resolveSoulConflict', { name: '大麦 CEO', choice: 'use_cloud', confirmed: true })
    assertStrictJsonValue(afterCloudClear, 'team.resolveSoulConflict')
    assert.equal('localPush' in afterCloudClear, false)
    const afterInspectClear = await request('team.inspectLocalChanges')
    assertStrictJsonValue(afterInspectClear, 'team.inspectLocalChanges')
    assert.equal('localPush' in afterInspectClear, false)
    const pushedBeforeSelect = await request('team.pushLocalChanges', { storeId })
    assertStrictJsonValue(pushedBeforeSelect, 'team.pushLocalChanges')
    assert.equal(pushedBeforeSelect.localPush?.ok, true)
    const afterStoreSelect = await request('store.select', { storeId })
    assertStrictJsonValue(afterStoreSelect, 'store.select')
    assert.equal('localPush' in afterStoreSelect, false)

    // Authorized official market publish builds full 13 templates + 9 skills and answers strict JSON.
    const preview = await request('market.previewPack')
    assertStrictJsonValue(preview, 'market.previewPack')
    assert.equal(preview.marketInspect.clientSeats >= 13, true)
    const diffAlias = await request('team.diffLocalChanges')
    assertStrictJsonValue(diffAlias, 'team.diffLocalChanges')
    assert.equal(diffAlias.localChanges.privacy.clean, true)
    const published = await request('market.publishFromLocal', { version: '1.1.0' })
    assertStrictJsonValue(published, 'market.publishFromLocal')
    assert.equal(published.marketPublish.ok, true)
    assert.equal(published.marketPublish.packVersion, '1.1.0')
    assert.equal(published.marketPublish.templateCount, 13)
    assert.equal(published.marketPublish.skillCount, 9)
    const publishAlias = await request('market.publishPack', { version: '1.1.0' })
    assertStrictJsonValue(publishAlias, 'market.publishPack')
    assert.equal(publishAlias.marketPublish.ok, true)
    assert.equal(publishAlias.marketPublish.packVersion, '1.1.0')

    const pushedBeforeDisconnect = await request('team.pushLocalChanges', { storeId })
    assertStrictJsonValue(pushedBeforeDisconnect, 'team.pushLocalChanges')
    assert.equal(pushedBeforeDisconnect.localPush?.ok, true)
    const disconnected = await request('sync.disconnect')
    assertStrictJsonValue(disconnected, 'sync.disconnect')
    assert.equal('localPush' in disconnected, false)

    await request('team.stopWatch')
    await worker.deactivate()
  } finally {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
    resetTeamState()
    setTeamCliRunnerForTest(null)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('v0.4.2 registry failure returns strict JSON conservative error and hard-blocks team writes/delivery', async () => {
  const home = await fs.mkdtemp(join(os.tmpdir(), 'damai-worker-registry-error-'))
  const previousHome = process.env.HOME
  let worker: any = null
  try {
    const ghostDir = join(home, '.orca', 'bots', 'ceo-2')
    await fs.mkdir(join(ghostDir, 'skills', 'skill-ceo'), { recursive: true })
    await fs.writeFile(
      join(ghostDir, 'bot.json'),
      JSON.stringify({ id: 'd1b0f89a-aba6-4275-94ac-0cb35c89621d', name: '大麦 CEO', agent: 'claude' }),
      'utf8'
    )
    await fs.writeFile(join(ghostDir, 'SOUL.md'), '# 大麦 CEO\n\nGHOST_WORKER_UNTOUCHED\n', 'utf8')
    await fs.writeFile(join(ghostDir, 'skills', 'skill-ceo', 'SKILL.md'), 'GHOST_SKILL_FILE\n', 'utf8')
    const ghostSoulBefore = await fs.readFile(join(ghostDir, 'SOUL.md'))
    const ghostSkillBefore = await fs.readFile(join(ghostDir, 'skills', 'skill-ceo', 'SKILL.md'))
    const calls: string[][] = []
    setTeamCliRunnerForTest(async (args) => {
      assertArgvSafe([...args])
      calls.push([...args])
      if (args[0] === 'bot' && args[1] === 'list') {
        throw Object.assign(new Error('Command failed with exit code 1'), { code: 1 })
      }
      return JSON.stringify({ ok: true, result: { agents: [] } })
    })
    process.env.HOME = home
    worker = await mountStrictWorker({ host: hostWithSecrets() })
    const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<Record<string, any>>
    const manifest: TeamBotManifestItem[] = [
      {
        botId: '00000000-0000-4000-8000-000000000001',
        slug: 'ceo',
        name: '大麦 CEO',
        displayName: '大麦 CEO',
        roleGroup: '统筹',
        purpose: '统筹店铺只读核对。',
        recommendedAgent: 'claude',
        skills: [
          { slug: 'skill-ceo', version: '1.1.0', bundleSha256: 'b'.repeat(64), skillMdSha256: 'c'.repeat(64) }
        ]
      }
    ]
    setTeamManifest(manifest, 'registry-error-store')
    const inspected = await request('team.inspect')
    assertStrictJsonValue(inspected, 'team.inspect')
    assert.equal(inspected.localRegistryError, LOCAL_REGISTRY_ERROR_MESSAGE)
    assert.equal(inspected.team.localRegistryError, LOCAL_REGISTRY_ERROR_MESSAGE)
    assert.equal(inspected.team.localMatchedCount, 0)
    assert.equal(inspected.team.missingCount, 1)
    assert.equal(inspected.team.localBotCount, 0)
    assert.equal(inspected.teamInspection.localRegistryError, LOCAL_REGISTRY_ERROR_MESSAGE)
    const status = await request('sidebar.status')
    assertStrictJsonValue(status, 'sidebar.status')
    assert.equal(status.localRegistryError, LOCAL_REGISTRY_ERROR_MESSAGE)
    for (const [method, input] of [
      ['team.syncBots', { selectedAgent: 'claude' }],
      ['team.mountSkills', {}],
      ['team.copyBootstrapPrompt', { selectedAgent: 'claude' }]
    ] as const) {
      let caught: any = null
      try {
        await request(method, input)
      } catch (error) {
        caught = error
      }
      assert.ok(caught, `${method} must reject`)
      assert.equal(caught.message, LOCAL_REGISTRY_ERROR_MESSAGE)
    }
    assert.equal(calls.some((args) => args[0] === 'orchestration' || args[0] === 'terminal'), false)
    assert.deepEqual(await fs.readFile(join(ghostDir, 'SOUL.md')), ghostSoulBefore)
    assert.deepEqual(await fs.readFile(join(ghostDir, 'skills', 'skill-ceo', 'SKILL.md')), ghostSkillBefore)
    await worker.deactivate()
  } finally {
    if (worker) await worker.deactivate().catch(() => undefined)
    resetTeamState()
    setTeamCliRunnerForTest(null)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
})

function abortableHangingFetch(signal?: AbortSignal | null): Promise<Response> {
  return new Promise<Response>((_, reject) => {
    const abortError = () => {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      reject(error)
    }
    if (signal?.aborted) {
      abortError()
      return
    }
    signal?.addEventListener('abort', abortError, { once: true })
  })
}

test('B-549-V042-01 login.start panel RPC returns Chinese timeout before host 30s cutoff and succeeds when retry fits budget', async () => {
  const home = await fs.mkdtemp(join(os.tmpdir(), 'damai-worker-panel-budget-'))
  const previousHome = process.env.HOME
  const originalFetch = globalThis.fetch
  let worker: any = null
  try {
    assert.equal(DEFAULT_CLOUD_TIMEOUT_MS, 20_000)
    assert.equal(CLOUD_TIMEOUT_RETRY_DELAY_MS, 800)
    assert.equal(MIN_RETRY_RESERVE_MS, 6_000)
    assert.equal(PANEL_RPC_BUDGET_MS, 26_800)
    assert.equal(DEFAULT_CLOUD_TIMEOUT_MS + CLOUD_TIMEOUT_RETRY_DELAY_MS + MIN_RETRY_RESERVE_MS, 26_800)
    assert.equal(PANEL_RPC_BUDGET_MS < 30_000, true)
    assert.equal(30_000 - PANEL_RPC_BUDGET_MS, 3_200)

    process.env.HOME = home
    worker = await mountStrictWorker({ host: hostWithSecrets() })
    setCloudTransportForTest(null)
    // Scaled proxy timing: 268ms panel budget, 200ms base timeout, 8ms retry delay, 60ms retry reserve.
    setPanelRpcTestOverridesForTest({
      panelBudgetMs: 268,
      timeoutMs: 200,
      retryDelayMs: 8,
      minRetryReserveMs: 60
    })
    const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<Record<string, any>>

    // 4② two dead hangs: exactly 2 upstream attempts, returns the Chinese timeout before the scaled budget.
    let calls = 0
    const signals: AbortSignal[] = []
    globalThis.fetch = ((_url: RequestInfo | URL, init?: RequestInit) => {
      calls += 1
      const signal = init?.signal ?? null
      if (signal) signals.push(signal)
      return abortableHangingFetch(signal)
    }) as typeof fetch
    const started = Date.now()
    let caught: any = null
    try {
      await request('login.start', { cloudUrl: 'https://cloud.example.test' })
    } catch (error) {
      caught = error
    }
    const elapsed = Date.now() - started
    assert.equal(calls, 2)
    assert.equal(signals.length, 2)
    assert.equal(signals[0]!.aborted, true)
    assert.equal(signals[1]!.aborted, true)
    assert.ok(caught, 'login.start must reject with the Chinese timeout')
    assert.equal(caught.message, '连接云端超时（请检查本机系统代理如 10808 节点延迟后重试）')
    assert.equal(String(caught.message).includes('timed out'), false)
    assert.equal(elapsed < 28_500, true)
    assert.equal(elapsed < 500, true)

    // 4① first dead hang then a slow-but-valid 200 OK inside the reserved retry window succeeds.
    calls = 0
    const retrySignals: AbortSignal[] = []
    globalThis.fetch = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      calls += 1
      const signal = init?.signal ?? null
      if (signal) retrySignals.push(signal)
      if (calls === 1) return await abortableHangingFetch(signal)
      await new Promise((resolve) => setTimeout(resolve, 40))
      return new Response(JSON.stringify(fixtureRegisterPending('https://cloud.example.test')), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof fetch
    const retryStarted = Date.now()
    const startedLogin = await request('login.start', { cloudUrl: 'https://cloud.example.test' })
    const retryElapsed = Date.now() - retryStarted
    assert.equal(calls, 2)
    assert.equal(retrySignals.length, 2)
    assert.equal(retrySignals[0]!.aborted, true)
    assert.equal(retrySignals[1]!.aborted, false)
    assert.equal(typeof startedLogin.userCode, 'string')
    assert.equal(String(startedLogin.userCode).length > 0, true)
    assert.equal(startedLogin.openExternal, true)
    assert.equal(retryElapsed < 28_500, true)
    assert.equal(retryElapsed < 400, true)
    assert.equal(CLOUD_TIMEOUT_MESSAGE, '连接云端超时（请检查本机系统代理如 10808 节点延迟后重试）')
    await worker.deactivate()
  } finally {
    setPanelRpcTestOverridesForTest(null)
    globalThis.fetch = originalFetch
    setCloudTransportForTest(null)
    if (worker) await worker.deactivate().catch(() => undefined)
    resetTeamState()
    setTeamCliRunnerForTest(null)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
})
