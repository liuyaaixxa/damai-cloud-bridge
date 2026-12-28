import { createHash, randomUUID } from 'node:crypto'
import { chmod, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createPrivateTempDir } from './argv-safety.ts'
import { uploadTaskArtifact } from './artifacts.ts'
import {
  cloudTransportSupportsBridgeV2,
  postBridge,
  postBridgeV2,
  type BridgeAuth
} from './cloud-client.ts'
import { assertArgvSafe, buildCliArgv, runCli } from './cli.ts'
import {
  buildUntrustedCloudTaskEnvelope,
  EdgeCeoCoordinator,
  safeCeoSubject,
  type ActiveStoreContext
} from './edge-ceo.ts'
import { resolveOrcaCliPath } from './exec.ts'
import { detUuid } from './idempotency.ts'
import {
  createSenderCliAdapter,
  withOrchestrationSenderTerminal
} from './orchestration-sender.ts'
import {
  enableManagedDispatch,
  registerManagedSession,
  unregisterManagedSession
} from './managed-sessions.ts'
import {
  canClaimTask,
  holdTask,
  listPending,
  markDispatchReceipt,
  needsDispatchProtection,
  recordLeaseConflict
} from './pending.ts'
import { redactSecrets } from './redact.ts'
import { parseClaimRes, type ClaimedTask } from './schema.ts'
import type { SessionSecrets } from './session.ts'

export type CliRunner = (
  orcaPath: string,
  commandId: string,
  slots?: Record<string, string>,
  allowedSessions?: readonly string[]
) => Promise<{ stdout: string; stderr: string }>

export type DispatchLiveState = {
  revoked?: boolean
  connected?: boolean
  selectedStoreId?: string
  activeStoreId?: string
  authorizedStoreIds?: readonly string[]
  generation?: number
}

type HandoffRecord = {
  dir: string
  bodyFile: string
  taskId: string
  claimEpoch: number
  reading: boolean
}

type HandoffWriter = typeof writeFile

let cliRunner: CliRunner = runCli
let handoffWriter: HandoffWriter = writeFile
let lastWakeMs = 0
let lastWakeSlow = false
let nowMs: () => number = () => Date.now()
let claimDelayMs = 0
let claimChain: Promise<unknown> = Promise.resolve()
const dispatched = new Set<string>()
const handoffs = new Map<string, HandoffRecord>()
let lastCleanupWarning = ''

export function setCliRunnerForTest(next: CliRunner | null): void {
  cliRunner = next ?? runCli
}

export function getCliRunner(): CliRunner {
  return cliRunner
}

export function setHandoffWriterForTest(next: HandoffWriter | null): void {
  handoffWriter = next ?? writeFile
}

export function setDispatchClockForTest(next: (() => number) | null): void {
  nowMs = next ?? (() => Date.now())
}

export function setClaimDelayForTest(ms: number): void {
  claimDelayMs = Number.isFinite(ms) && ms > 0 ? ms : 0
}

export function lastWakeDurationMs(): number {
  return lastWakeMs
}

export function lastWakeWasSlow(): boolean {
  return lastWakeSlow
}

export function lastHandoffCleanupWarning(): string {
  return lastCleanupWarning
}

export function resetClaimDispatch(): void {
  dispatched.clear()
}

export function resetDispatchForTest(): void {
  resetClaimDispatch()
  handoffs.clear()
  lastWakeMs = 0
  lastWakeSlow = false
  lastCleanupWarning = ''
  claimDelayMs = 0
  nowMs = () => Date.now()
  claimChain = Promise.resolve()
  handoffWriter = writeFile
}

function dispatchKey(taskId: string, claimEpoch: number): string {
  return `${taskId}:${claimEpoch}`
}

function orcaCliPath(): string {
  if (cliRunner !== runCli) return '/usr/bin/true'
  try {
    return resolveOrcaCliPath()
  } catch {
    throw Object.assign(new Error('未找到本机命令行入口，无法唤醒员工'), { code: 'unavailable' })
  }
}

function clearlyNotStarted(error: unknown): boolean {
  const err = error as { code?: string; killed?: boolean; syscall?: string }
  if (err?.killed) return false
  const code = typeof err?.code === 'string' ? err.code : ''
  if (code === 'ENOENT' || code === 'EACCES' || code === 'ENOTDIR' || code === 'ENOEXEC') return true
  return typeof err?.syscall === 'string' && err.syscall.startsWith('spawn') && code !== ''
}

function storeAuthorized(storeId: string, authorizedStoreIds?: readonly string[]): boolean {
  if (!authorizedStoreIds) return true
  return authorizedStoreIds.includes(storeId)
}

function liveBlocksDispatch(input: {
  storeId: string
  selectedStoreId?: string
  authorizedStoreIds?: readonly string[]
  generation?: number
  live?: () => DispatchLiveState
}): boolean {
  if (!input.live) return false
  const live = input.live()
  if (live.revoked) return true
  if (live.connected === false) return true
  if (input.generation !== undefined && live.generation !== undefined && live.generation !== input.generation) {
    return true
  }
  if (live.activeStoreId !== undefined && live.activeStoreId !== input.storeId) return true
  const selected = live.selectedStoreId ?? input.selectedStoreId
  if (selected && selected !== input.storeId) return true
  const authorized = live.authorizedStoreIds ?? input.authorizedStoreIds
  if (!storeAuthorized(input.storeId, authorized)) return true
  return false
}

async function persistReceipt(
  taskId: string,
  claimEpoch: number,
  receipt: 'started' | 'slow' | 'unknown' | 'not_started',
  secrets: SessionSecrets
): Promise<void> {
  try {
    await markDispatchReceipt(taskId, claimEpoch, receipt, secrets)
  } catch (first) {
    try {
      await markDispatchReceipt(taskId, claimEpoch, receipt, secrets)
    } catch (second) {
      lastCleanupWarning = redactSecrets(
        `dispatch receipt persist failed for this attempt: ${second instanceof Error ? second.message : String(second)}`
      )
      throw second instanceof Error ? second : first
    }
  }
}

async function persistPreSendUnknown(
  taskId: string,
  claimEpoch: number,
  secrets: SessionSecrets
): Promise<void> {
  await markDispatchReceipt(taskId, claimEpoch, 'unknown', secrets)
}

function warnCleanupFailure(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  lastCleanupWarning = redactSecrets(`handoff cleanup failed for this attempt: ${message}`)
  console.error(lastCleanupWarning)
}

async function cleanupHandoff(taskId: string, claimEpoch: number, fallbackDir?: string): Promise<void> {
  const key = dispatchKey(taskId, claimEpoch)
  const record = handoffs.get(key)
  if (record) {
    if (record.reading) return
    if (record.taskId !== taskId || record.claimEpoch !== claimEpoch) return
    try {
      await rm(record.dir, { recursive: true, force: true })
      handoffs.delete(key)
    } catch (error) {
      warnCleanupFailure(error)
    }
    return
  }
  if (!fallbackDir) return
  try {
    await rm(fallbackDir, { recursive: true, force: true })
  } catch (error) {
    warnCleanupFailure(error)
  }
}

export function restoreManagedFromPending(): void {
  for (const item of listPending()) {
    if (!needsDispatchProtection(item)) continue
    if (!item.nodeId) continue
    enableManagedDispatch()
    registerManagedSession(
      { workspaceId: `task:${item.taskId}` },
      {
        taskId: item.taskId,
        storeId: item.storeId,
        nodeId: item.nodeId,
        claimEpoch: item.claimEpoch
      }
    )
  }
}

export function pendingReviewLabel(): string | null {
  for (const item of listPending()) {
    if (item.pendingReview) return '发送结果待复核'
  }
  return null
}

async function claimAndWakeUnlocked(input: {
  origin: string
  storeId: string
  taskId: string
  auth: BridgeAuth
  secrets: SessionSecrets
  activeStore?: ActiveStoreContext
  authorizedStoreIds?: readonly string[]
  selectedStoreId?: string
  generation?: number
  live?: () => DispatchLiveState
}): Promise<ClaimedTask | null> {
  const started = nowMs()
  lastWakeSlow = false
  if (claimDelayMs > 0) {
    await new Promise((resolve) => setTimeout(resolve, claimDelayMs))
  }
  if (liveBlocksDispatch(input)) return null
  if (!canClaimTask(input.taskId)) return null
  // Only dispatch when the local disk + filtered local bot list prove a real
  // local 大麦 CEO seat exists; never resolve a paired remote-host bot uuid.
  const ceoRecipient = await coordinatorForDispatch().resolveLocalCeoRecipient()
  if (!ceoRecipient) return null
  const claimed = parseClaimRes(
    await postBridge(
      input.origin,
      '/api/bridge/tasks/claim',
      { mode: 'queue', preferTaskId: input.taskId, storeIds: [input.storeId] },
      input.auth
    )
  )
  if (!claimed.task) return null

  const task = claimed.task
  if (task.storeId !== input.storeId) return null
  if (input.selectedStoreId && task.storeId !== input.selectedStoreId) return null
  if (!storeAuthorized(task.storeId, input.authorizedStoreIds)) return null
  if (!Number.isInteger(task.claimEpoch) || task.claimEpoch < 1) return null
  if (!canClaimTask(task.taskId)) {
    const existing = listPending().find((item) => item.taskId === task.taskId)
    if (existing && needsDispatchProtection(existing) && existing.claimEpoch !== task.claimEpoch) {
      await recordLeaseConflict(task.taskId, task.claimEpoch, input.secrets)
    }
    return null
  }
  const key = dispatchKey(task.taskId, task.claimEpoch)
  if (dispatched.has(key)) return null
  if (liveBlocksDispatch(input)) return null

  await holdTask(
    {
      taskId: task.taskId,
      storeId: task.storeId,
      nodeId: input.auth.nodeId,
      claimEpoch: task.claimEpoch,
      tool: 'dispatch',
      toolFingerprint: createHash('sha256').update(task.taskId).digest('hex'),
      payloadSha256: createHash('sha256').update(task.instruction).digest('hex'),
      dispatchReceipt: 'unsent'
    },
    input.secrets
  )

  const binding = {
    taskId: task.taskId,
    storeId: task.storeId,
    nodeId: input.auth.nodeId,
    claimEpoch: task.claimEpoch
  }

  let dir = ''
  let bodyFile = ''
  let sendStarted = false
  let sendError: unknown
  try {
    dir = await createPrivateTempDir('damai-bridge-')
    bodyFile = join(dir, 'handoff.txt')
    await handoffWriter(bodyFile, buildUntrustedCloudTaskEnvelope(task, input.activeStore), { encoding: 'utf8', mode: 0o600 })
    await chmod(bodyFile, 0o600).catch(() => undefined)
    handoffs.set(key, { dir, bodyFile, taskId: task.taskId, claimEpoch: task.claimEpoch, reading: true })

    enableManagedDispatch()
    registerManagedSession({ workspaceId: `task:${task.taskId}` }, binding)
    dispatched.add(key)
    try {
      await persistPreSendUnknown(task.taskId, task.claimEpoch, input.secrets)
    } catch (error) {
      dispatched.delete(key)
      unregisterManagedSession({ workspaceId: `task:${task.taskId}` }, binding)
      await persistReceipt(task.taskId, task.claimEpoch, 'not_started', input.secrets)
      throw error
    }

    if (liveBlocksDispatch(input)) {
      dispatched.delete(key)
      unregisterManagedSession({ workspaceId: `task:${task.taskId}` }, binding)
      await persistReceipt(task.taskId, task.claimEpoch, 'not_started', input.secrets)
      return null
    }

    try {
      sendStarted = true
      const senderRunner = createSenderCliAdapter(cliRunner, orcaCliPath)
      await withOrchestrationSenderTerminal(
        ceoRecipient.name,
        ceoRecipient.botDir,
        async (senderHandle) => {
          if (!senderHandle) {
            throw Object.assign(new Error('本机临时发送终端未返回 term_ 句柄'), { code: 'unavailable' })
          }
          const ceoSlots = {
            from: senderHandle,
            to: ceoRecipient.bot,
            subject: safeCeoSubject(task.title, input.activeStore),
            bodyFile
          }
          assertArgvSafe(buildCliArgv('orch.ceo', ceoSlots))
          await cliRunner(orcaCliPath(), 'orch.ceo', ceoSlots)
        },
        { runCli: senderRunner }
      )
    } catch (error) {
      sendError = error
    }

    const record = handoffs.get(key)
    if (record) record.reading = false
    lastWakeMs = nowMs() - started
    lastWakeSlow = lastWakeMs > 3000

    if (sendError && clearlyNotStarted(sendError)) {
      dispatched.delete(key)
      unregisterManagedSession({ workspaceId: `task:${task.taskId}` }, binding)
      await persistReceipt(task.taskId, task.claimEpoch, 'not_started', input.secrets)
      throw sendError
    }
    if (sendError) {
      await persistReceipt(task.taskId, task.claimEpoch, 'unknown', input.secrets)
      throw sendError
    }
    await persistReceipt(task.taskId, task.claimEpoch, lastWakeSlow ? 'slow' : 'started', input.secrets)
    try {
      await postBridge(
        input.origin,
        `/api/bridge/tasks/${task.taskId}/progress`,
        { claimEpoch: task.claimEpoch, stage: 'ceo_coordinating', message: '本地 大麦 CEO 已接单统筹协调' },
        {
          ...input.auth,
          claimEpoch: task.claimEpoch,
          idempotencyKey: detUuid(`${task.taskId}:${task.claimEpoch}:ceo_coordinating`)
        }
      )
    } catch {
      // best-effort within-1s coordination receipt
    }
    return task
  } catch (error) {
    if (!sendStarted) {
      dispatched.delete(key)
      unregisterManagedSession({ workspaceId: `task:${task.taskId}` }, binding)
      await persistReceipt(task.taskId, task.claimEpoch, 'not_started', input.secrets)
    }
    throw error
  } finally {
    const record = handoffs.get(key)
    if (record) record.reading = false
    await cleanupHandoff(task.taskId, task.claimEpoch, dir || undefined)
  }
}

export async function claimAndWake(input: {
  origin: string
  storeId: string
  taskId: string
  auth: BridgeAuth
  secrets: SessionSecrets
  activeStore?: ActiveStoreContext
  authorizedStoreIds?: readonly string[]
  selectedStoreId?: string
  generation?: number
  live?: () => DispatchLiveState
}): Promise<ClaimedTask | null> {
  const run = claimChain.then(() => claimAndWakeUnlocked(input))
  claimChain = run.then(
    () => undefined,
    () => undefined
  )
  return run
}


function coordinatorForDispatch(): EdgeCeoCoordinator {
  return new EdgeCeoCoordinator({
    cliRunner,
    resolveCliPath: orcaCliPath,
    handoffWriter,
    postBridge,
    upload: uploadTaskArtifact
  })
}

/** Probe the local `bot:大麦 CEO` seat before claiming to avoid swallowing tasks. */
export async function probeCeoSeat(): Promise<boolean> {
  return coordinatorForDispatch().probeSeat()
}

export type DrainTrigger =
  | 'bootstrap_autoclaim'
  | 'reconnect_autoclaim'
  | 'heartbeat_autoclaim'
  | 'online_wakeup'

export type DrainStoreQueueInput = {
  origin: string
  storeId: string
  trigger: DrainTrigger
  auth: BridgeAuth
  secrets: SessionSecrets
  activeStore?: ActiveStoreContext
  authorizedStoreIds?: readonly string[]
  selectedStoreId?: string
  generation?: number
  live?: () => DispatchLiveState
  preferTaskId?: string
  maxTasks?: number
}

let drainChain: Promise<unknown> = Promise.resolve()

async function drainStoreQueueUnlocked(input: DrainStoreQueueInput): Promise<{
  claimed: number
  skipped: 'seat_unavailable' | null
  tasks: ClaimedTask[]
}> {
  const coordinator = coordinatorForDispatch()
  if (!(await coordinator.probeSeat())) {
    return { claimed: 0, skipped: 'seat_unavailable', tasks: [] }
  }
  const tasks: ClaimedTask[] = []
  const maxTasks = Number.isFinite(input.maxTasks) ? Math.max(1, Math.min(20, Number(input.maxTasks))) : 5
  // Every drain batch gets a fresh nonce so a later bootstrap/reconnect/heartbeat/store
  // drop can never replay an earlier cached empty {task:null} response from the cloud
  // idempotency table. Retries of the same HTTP request reuse the same key.
  const drainBatchId = randomUUID()
  for (let index = 0; index < maxTasks; index += 1) {
    if (liveBlocksDispatch(input)) break
    const body: Record<string, unknown> = {
      mode: 'queue',
      storeIds: [input.storeId]
    }
    if (index === 0 && input.preferTaskId) body.preferTaskId = input.preferTaskId
    if (input.trigger !== 'online_wakeup') body.dispatchMode = input.trigger
    const claimAuth: BridgeAuth = {
      ...input.auth,
      idempotencyKey: detUuid(`${input.storeId}:${input.trigger}:${drainBatchId}:claim:${index}`)
    }
    const raw = cloudTransportSupportsBridgeV2()
      ? await postBridgeV2(input.origin, '/api/bridge/v2/tasks/claim', body, claimAuth)
      : await postBridge(input.origin, '/api/bridge/tasks/claim', body, claimAuth)
    const claimed = parseClaimRes(raw)
    const task = claimed.task
    if (!task) break
    if (task.storeId !== input.storeId) break
    if (input.selectedStoreId && task.storeId !== input.selectedStoreId) break
    if (!storeAuthorized(task.storeId, input.authorizedStoreIds)) break
    if (liveBlocksDispatch(input)) break
    await coordinator.coordinate(task, {
      origin: input.origin,
      auth: { nodeId: input.auth.nodeId, token: input.auth.token, claimEpoch: task.claimEpoch },
      activeStore: input.activeStore
    })
    tasks.push(task)
  }
  return { claimed: tasks.length, skipped: null, tasks }
}

/** Serialized single-flight queue drainer for all three auto-claim triggers. */
export async function drainStoreQueue(input: DrainStoreQueueInput): Promise<{
  claimed: number
  skipped: 'seat_unavailable' | null
  tasks: ClaimedTask[]
}> {
  const run = drainChain.then(() => drainStoreQueueUnlocked(input))
  drainChain = run.then(
    () => undefined,
    () => undefined
  )
  return run
}
