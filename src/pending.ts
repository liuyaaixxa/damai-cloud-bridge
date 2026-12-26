import type { ApprovalConfirmedInfo } from './schema.ts'
import type { SessionSecrets } from './session.ts'

export type PendingStatus =
  | 'held'
  | 'awaiting_approval'
  | 'pending_confirmation'
  | 'rejected'
  | 'expired'
  | 'failed'
  | 'consumed'

export type DispatchReceipt = 'none' | 'unsent' | 'started' | 'slow' | 'unknown' | 'not_started'

export type PendingTask = {
  taskId: string
  storeId: string
  nodeId: string | null
  claimEpoch: number
  tool: string
  toolFingerprint: string
  payloadSha256: string
  approvalId: string | null
  status: PendingStatus
  leaseReleased: boolean
  holderCleared: boolean
  expiresAt: string | null
  decidedAt: string | null
  uiLabel: string | null
  dispatchReceipt: DispatchReceipt
  conflictClaimEpoch: number | null
  pendingReview: boolean
}

const SECRET_PENDING = 'pendingTasks'
const pending = new Map<string, PendingTask>()
const consumed = new Set<string>()
const confirmations = new Map<string, ApprovalConfirmedInfo>()
const TERMINAL = new Set<PendingStatus>(['rejected', 'expired', 'failed', 'consumed'])

function fail(message: string): never {
  throw Object.assign(new Error(message), { code: 'unavailable' })
}

export function resetPending(): void {
  pending.clear()
  consumed.clear()
  confirmations.clear()
}

export function listPending(): PendingTask[] {
  return [...pending.values()]
}

export function currentPendingApprovalId(): string | null {
  for (const item of pending.values()) {
    if (item.approvalId && (item.status === 'awaiting_approval' || item.status === 'pending_confirmation')) {
      return item.approvalId
    }
  }
  return null
}

export function currentDryRunConfirmLabel(): string | null {
  for (const item of pending.values()) {
    if (item.status === 'consumed' && item.uiLabel) return item.uiLabel
  }
  for (const item of confirmations.values()) {
    if (item.uiLabel) return item.uiLabel
  }
  return null
}

export function confirmedApproval(approvalId: string): ApprovalConfirmedInfo | undefined {
  return confirmations.get(approvalId)
}

export function listConfirmations(): ApprovalConfirmedInfo[] {
  return [...confirmations.values()]
}

export function heldTask(taskId: string): PendingTask | undefined {
  return pending.get(taskId)
}

/** Test-only. Production claim keeps the epoch issued by the cloud. */
export function rewriteHeldEpochForTest(taskId: string, claimEpoch: number): void {
  const current = pending.get(taskId)
  if (!current) return
  current.claimEpoch = claimEpoch
}

const RECEIPTS = new Set<DispatchReceipt>(['none', 'unsent', 'started', 'slow', 'unknown', 'not_started'])

export function isClearlyUnsentReceipt(receipt: DispatchReceipt | undefined): boolean {
  return receipt === 'unsent' || receipt === 'not_started'
}

export function isUncertainReceipt(receipt: DispatchReceipt | undefined): boolean {
  if (receipt === undefined) return true
  if (isClearlyUnsentReceipt(receipt)) return false
  return true
}

function clearlyUnsent(item: PendingTask): boolean {
  return item.status === 'held' && isClearlyUnsentReceipt(item.dispatchReceipt)
}

export function needsDispatchProtection(item: PendingTask): boolean {
  if (item.status !== 'held') return false
  return !clearlyUnsent(item)
}

export function needsPendingReview(item: PendingTask): boolean {
  if (item.status !== 'held') return false
  if (item.conflictClaimEpoch != null) return true
  return item.dispatchReceipt === 'unknown' || item.dispatchReceipt === 'none'
}

export function canClaimTask(taskId: string): boolean {
  const current = pending.get(taskId)
  if (!current) return true
  return clearlyUnsent(current)
}

function normalizeReceipt(item: { status?: string; dispatchReceipt?: unknown }): DispatchReceipt {
  const raw = item.dispatchReceipt
  if (typeof raw === 'string' && RECEIPTS.has(raw as DispatchReceipt)) {
    return raw as DispatchReceipt
  }
  // Missing or unrecognized receipts stay uncertain. They are neither definitely sent nor definitely unsent.
  return item.status === 'held' ? 'unknown' : 'none'
}

export function assertWritableEpoch(taskId: string, claimEpoch: number): PendingTask {
  const current = pending.get(taskId)
  if (!current) fail('没有对应的持有任务')
  if (current.claimEpoch !== claimEpoch) fail('旧 epoch 禁止写入')
  if (current.leaseReleased || current.holderCleared || current.status !== 'held') {
    fail('租约已释放，禁止写入')
  }
  return current
}

export async function persistPending(secrets: SessionSecrets): Promise<void> {
  await secrets.set(SECRET_PENDING, JSON.stringify(listPending()))
}

export async function restorePending(secrets: SessionSecrets): Promise<void> {
  const raw = await secrets.get(SECRET_PENDING)
  pending.clear()
  consumed.clear()
  confirmations.clear()
  if (!raw) return
  try {
    const parsed = JSON.parse(raw) as PendingTask[]
    if (!Array.isArray(parsed)) return
    for (const item of parsed) {
      if (item && typeof item.taskId === 'string') {
        const restored: PendingTask = {
          ...item,
          nodeId: typeof item.nodeId === 'string' ? item.nodeId : null,
          holderCleared: item.holderCleared ?? item.leaseReleased ?? false,
          expiresAt: item.expiresAt ?? null,
          decidedAt: item.decidedAt ?? null,
          uiLabel: item.uiLabel ?? null,
          dispatchReceipt: normalizeReceipt(item),
          conflictClaimEpoch: typeof item.conflictClaimEpoch === 'number' ? item.conflictClaimEpoch : null,
          pendingReview: false
        }
        restored.pendingReview = needsPendingReview(restored)
        pending.set(item.taskId, restored)
        if (item.status === 'consumed' && item.approvalId) consumed.add(item.approvalId)
      }
    }
  } catch {
    pending.clear()
    consumed.clear()
    confirmations.clear()
  }
}

export async function holdTask(
  task: Omit<
    PendingTask,
    | 'status'
    | 'leaseReleased'
    | 'approvalId'
    | 'holderCleared'
    | 'expiresAt'
    | 'decidedAt'
    | 'uiLabel'
    | 'nodeId'
    | 'dispatchReceipt'
    | 'conflictClaimEpoch'
    | 'pendingReview'
  > & {
    approvalId?: string | null
    nodeId?: string | null
    dispatchReceipt?: DispatchReceipt
  },
  secrets: SessionSecrets
): Promise<PendingTask> {
  if (!canClaimTask(task.taskId)) fail('旧任务不可重领')
  const record: PendingTask = {
    ...task,
    nodeId: task.nodeId ?? null,
    approvalId: task.approvalId ?? null,
    status: 'held',
    leaseReleased: false,
    holderCleared: false,
    expiresAt: null,
    decidedAt: null,
    uiLabel: null,
    dispatchReceipt: task.dispatchReceipt ?? 'unsent',
    conflictClaimEpoch: null,
    pendingReview: false
  }
  pending.set(record.taskId, record)
  await persistPending(secrets)
  return record
}

export async function markDispatchReceipt(
  taskId: string,
  claimEpoch: number,
  dispatchReceipt: DispatchReceipt,
  secrets: SessionSecrets
): Promise<PendingTask> {
  const current = pending.get(taskId)
  if (!current) fail('没有对应的持有任务')
  if (current.claimEpoch !== claimEpoch) fail('旧 epoch 禁止写入')
  const next = {
    ...current,
    dispatchReceipt,
    pendingReview: needsPendingReview({ ...current, dispatchReceipt })
  }
  pending.set(taskId, next)
  await persistPending(secrets)
  return next
}

export async function recordLeaseConflict(
  taskId: string,
  conflictClaimEpoch: number,
  secrets: SessionSecrets
): Promise<PendingTask> {
  const current = pending.get(taskId)
  if (!current) fail('没有对应的持有任务')
  const next = {
    ...current,
    conflictClaimEpoch,
    pendingReview: true
  }
  pending.set(taskId, next)
  await persistPending(secrets)
  return next
}

export async function markAwaitingApproval(
  taskId: string,
  approvalId: string,
  secrets: SessionSecrets,
  expiresAt?: string,
  binding?: { payloadSha256: string; toolFingerprint: string }
): Promise<PendingTask> {
  const current = pending.get(taskId)
  if (!current) fail('没有可挂起的任务')
  if (TERMINAL.has(current.status) || current.status === 'pending_confirmation') fail('旧任务不可重领')
  const next: PendingTask = {
    ...current,
    approvalId,
    payloadSha256: binding?.payloadSha256 ?? current.payloadSha256,
    toolFingerprint: binding?.toolFingerprint ?? current.toolFingerprint,
    status: 'awaiting_approval',
    leaseReleased: true,
    holderCleared: false,
    expiresAt: expiresAt ?? current.expiresAt,
    uiLabel: null,
    pendingReview: false
  }
  pending.set(taskId, next)
  await persistPending(secrets)
  return next
}

export async function verifyAndStageDecision(
  input: {
    approvalId: string
    taskId: string
    claimEpoch: number
    payloadSha256: string
    expectedSha256: string
    toolFingerprint?: string
    decision: string
    expiresAt?: string
    decidedAt?: string
  },
  secrets?: SessionSecrets
): Promise<PendingTask> {
  const current = pending.get(input.taskId)
  if (!current) fail('没有对应的挂起任务')
  if (consumed.has(input.approvalId) || current.status === 'consumed') fail('审批授权已消费')
  if (TERMINAL.has(current.status)) fail('过期、撤权或上下文失效，已拒绝')
  if (current.approvalId && current.approvalId !== input.approvalId) fail('审批与当前任务不匹配')
  if (current.claimEpoch !== input.claimEpoch) fail('旧 epoch 禁止写入')
  const unboundDispatch = current.tool === 'dispatch' && current.status === 'held'
  if (!unboundDispatch && input.toolFingerprint && current.toolFingerprint !== input.toolFingerprint) {
    fail('授权指纹不匹配，已阻止')
  }
  if (!unboundDispatch && (current.payloadSha256 !== input.payloadSha256 || input.payloadSha256 !== input.expectedSha256)) {
    fail('内容哈希不匹配，已阻止')
  }
  if (unboundDispatch) {
    current.payloadSha256 = input.payloadSha256
    if (input.toolFingerprint) current.toolFingerprint = input.toolFingerprint
    current.approvalId = input.approvalId
  }
  if (input.expiresAt && Date.parse(input.expiresAt) <= Date.now() && input.decision === 'approved') {
    fail('审批已过期，已拒绝')
  }

  let next: PendingTask
  if (input.decision === 'expired') {
    next = {
      ...current,
      approvalId: input.approvalId,
      status: 'expired',
      leaseReleased: true,
      holderCleared: true,
      expiresAt: input.expiresAt ?? current.expiresAt,
      decidedAt: input.decidedAt ?? new Date().toISOString(),
      uiLabel: null
    }
  } else if (input.decision !== 'approved') {
    next = {
      ...current,
      approvalId: input.approvalId,
      status: 'rejected',
      leaseReleased: true,
      holderCleared: true,
      expiresAt: input.expiresAt ?? current.expiresAt,
      decidedAt: input.decidedAt ?? new Date().toISOString(),
      uiLabel: null
    }
  } else {
    next = {
      ...current,
      approvalId: input.approvalId,
      status: 'pending_confirmation',
      leaseReleased: true,
      holderCleared: false,
      expiresAt: input.expiresAt ?? current.expiresAt,
      decidedAt: input.decidedAt ?? new Date().toISOString(),
      uiLabel: null
    }
  }
  pending.set(input.taskId, next)
  if (secrets) await persistPending(secrets)
  return next
}

export async function consumeOnce(
  approvalId: string,
  payloadSha256: string,
  secrets?: SessionSecrets
): Promise<PendingTask> {
  if (consumed.has(approvalId)) fail('审批授权已消费')
  const current = [...pending.values()].find((item) => item.approvalId === approvalId)
  if (!current) fail('没有对应的审批')
  if (current.status === 'expired' || current.status === 'rejected' || current.status === 'failed') {
    fail('过期、撤权或上下文失效，已拒绝')
  }
  if (current.status === 'held' || current.status === 'awaiting_approval') {
    fail('尚未到达待人工确认')
  }
  if (current.payloadSha256 !== payloadSha256) fail('内容哈希不匹配，已阻止')
  if (current.status !== 'pending_confirmation') fail('尚未到达待人工确认')
  consumed.add(approvalId)
  const next = {
    ...current,
    status: 'consumed' as const,
    leaseReleased: true,
    holderCleared: true,
    uiLabel: current.uiLabel
  }
  pending.set(current.taskId, next)
  if (secrets) await persistPending(secrets)
  return next
}

export async function applyConfirmNotification(
  info: ApprovalConfirmedInfo,
  secrets?: SessionSecrets
): Promise<{ applied: boolean; duplicate: boolean; execute: false }> {
  if (info.executed || info.executable || info.autoExecute || !info.dryRun || info.taskStatus !== 'done') {
    fail('不得把确认收尾当成真实执行')
  }
  const existing = confirmations.get(info.approvalId)
  if (existing) {
    if (existing.claimEpoch !== info.claimEpoch || existing.payloadSha256 !== info.payloadSha256) {
      fail('旧 epoch 禁止写入')
    }
    return { applied: false, duplicate: true, execute: false }
  }
  const current = pending.get(info.taskId) ?? [...pending.values()].find((item) => item.approvalId === info.approvalId)
  if (current) {
    if (current.claimEpoch !== info.claimEpoch) fail('旧 epoch 禁止写入')
    if (current.approvalId && current.approvalId !== info.approvalId) fail('审批与当前任务不匹配')
    if (current.payloadSha256 && current.payloadSha256 !== info.payloadSha256) fail('内容哈希不匹配，已阻止')
    if (current.status === 'expired' || current.status === 'rejected' || current.status === 'failed') {
      fail('过期、撤权或上下文失效，已拒绝')
    }
    if (current.status === 'held') fail('尚未到达待人工确认')
    await markDryRunConfirmed(info.approvalId, info.uiLabel, secrets)
  }
  confirmations.set(info.approvalId, info)
  consumed.add(info.approvalId)
  return { applied: true, duplicate: false, execute: false }
}

export async function markDryRunConfirmed(
  approvalId: string,
  uiLabel: string,
  secrets?: SessionSecrets
): Promise<PendingTask> {
  const current = [...pending.values()].find((item) => item.approvalId === approvalId)
  if (!current) fail('没有对应的审批')
  if (current.status === 'expired' || current.status === 'rejected' || current.status === 'failed') {
    fail('过期、撤权或上下文失效，已拒绝')
  }
  if (current.status !== 'pending_confirmation' && current.status !== 'consumed' && current.status !== 'awaiting_approval') {
    fail('尚未到达待人工确认')
  }
  if (current.approvalId) consumed.add(current.approvalId)
  const next = {
    ...current,
    status: 'consumed' as const,
    leaseReleased: true,
    holderCleared: true,
    uiLabel
  }
  pending.set(current.taskId, next)
  if (secrets) await persistPending(secrets)
  return next
}

export async function clearPending(secrets: SessionSecrets): Promise<void> {
  resetPending()
  await secrets.delete(SECRET_PENDING)
}

export function inferConfirmSuccessFromAbsence(_recentConfirmations: unknown): false {
  return false
}
