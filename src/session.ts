import { verifyApprovalDecidedDryRun } from './capabilities.ts'
import { frameStoreIds, parseServerFrame, type ServerFrame } from './frames.ts'
import { applyConfirmNotification, heldTask } from './pending.ts'
import {
  parseReviewTargetHeader,
  reviewTargetExpired,
  type ReviewTargetHeader
} from './review-target.ts'
import type {
  AllowedStore,
  ApprovalConfirmedInfo,
  BootstrapSnapshot,
  RegisterPending,
  RegisterRegistered,
  SnapshotHeldItem
} from './schema.ts'

export type SessionSecrets = {
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
  get(key: string): Promise<string | null>
}

export type PendingTarget = {
  approvalId: string
  taskId: string
  storeId: string
  status: 'pending'
  expiresAt: string
  claimEpoch: number
}

type SyncEvidence = {
  storeId: string
  staffCount: number
  skillCount: number
  knowledgeAuthorized: boolean
  knowledgeExpiresAt: string | null
}

type AssemblyBinding = {
  nodeId: string
  storeId: string
  configVersion: number
}

type SessionState = {
  pairing: RegisterPending | null
  pairingAdd: boolean
  registered: boolean
  connected: boolean
  reconnecting: boolean
  wantConnected: boolean
  revoked: boolean
  tenantName: string
  tenantId: string
  nodeId: string | null
  allowedStores: AllowedStore[]
  selectedStoreId: string
  lastFrameType: string
  wsUrl: string
  snapshotSeq: number
  lastSyncAt: number | null
  evidence: SyncEvidence | null
  held: SnapshotHeldItem[]
  connectionGeneration: number
  reviewHeader: ReviewTargetHeader | null
  reviewHeaderGeneration: number
  displayedTarget: PendingTarget | null
  assembly: AssemblyBinding | null
  reviewGap: string
  identityVerified: boolean
}

const MISSING_HEADER_GAP = '旧服务未返回审阅目标，已禁用审阅'
const MALFORMED_HEADER_GAP = '审阅目标头不规范，已禁用审阅'
const EXPIRED_HEADER_GAP = '审批目标已过期，已禁用审阅'
const CANCELLED_REVIEW_GAP = '当前待审任务已取消，已禁用审阅'
const UNPROVEN_REVIEW_GAP = '当前待审目标无法与新鲜快照核对，已禁用审阅'
const DISPLAY_MISMATCH_GAP = '审阅目标与展示目标不一致，已禁用审阅'
const REPLAY_HEADER_GAP = '幂等重放响应不能作为新鲜审阅证明，已禁用审阅'

const SECRET_NODE_TOKEN = 'nodeToken'
const SECRET_NODE_ID = 'nodeId'
const SECRET_SESSION = 'sessionIdentity'
const UNAVAILABLE = '不可用'

const state: SessionState = emptyState()

function emptyState(): SessionState {
  return {
    pairing: null,
    pairingAdd: false,
    registered: false,
    connected: false,
    reconnecting: false,
    wantConnected: false,
    revoked: false,
    tenantName: '',
    tenantId: '',
    nodeId: null,
    allowedStores: [],
    selectedStoreId: '',
    lastFrameType: '',
    wsUrl: '',
    snapshotSeq: 0,
    lastSyncAt: null,
    evidence: null,
    held: [],
    connectionGeneration: 0,
    reviewHeader: null,
    reviewHeaderGeneration: 0,
    displayedTarget: null,
    assembly: null,
    reviewGap: '',
    identityVerified: false
  }
}

function fail(message: string, code = 'action_failed'): never {
  throw Object.assign(new Error(message), { code })
}

function bumpGeneration(): void {
  state.connectionGeneration += 1
  state.reviewHeader = null
  state.reviewHeaderGeneration = 0
}

function clearPendingTargets(): void {
  state.held = []
  state.reviewHeader = null
  state.reviewHeaderGeneration = 0
}

function clearStoreView(): void {
  clearPendingTargets()
  state.evidence = null
  state.lastSyncAt = null
  state.displayedTarget = null
  state.assembly = null
  state.reviewGap = ''
}

function authorizedStoreId(storeId: string): boolean {
  return state.allowedStores.some((store) => store.storeId === storeId)
}

function pendingLookingHeld(): SnapshotHeldItem[] {
  return state.held.filter(
    (item) => item.status === 'awaiting_approval' && item.approval?.status === 'pending'
  )
}

function matchingHeld(header: ReviewTargetHeader): SnapshotHeldItem | null {
  const matches = state.held.filter((item) => item.taskId === header.taskId)
  if (matches.length !== 1) return null
  return matches[0] ?? null
}

function pendingFromHeld(): PendingTarget | null {
  if (!state.connected || state.reconnecting || state.revoked || !state.registered) return null
  if (!state.selectedStoreId) return null
  if (!authorizedStoreId(state.selectedStoreId)) return null
  if (!state.evidence || state.evidence.storeId !== state.selectedStoreId) return null
  if (!state.assembly || state.assembly.storeId !== state.selectedStoreId) return null
  if (state.nodeId && state.assembly.nodeId !== state.nodeId) return null
  const header = state.reviewHeader
  if (!header || state.reviewHeaderGeneration !== state.connectionGeneration) return null
  if (header.storeId !== state.selectedStoreId) return null
  if (reviewTargetExpired(header.expiresAtUnixMs)) return null
  const item = matchingHeld(header)
  if (!item) return null
  if (item.cancelRequested) return null
  if (item.status !== 'awaiting_approval' || !item.approval) return null
  if (item.approval.status !== 'pending') return null
  if (item.claimEpoch !== header.claimEpoch) return null
  if (item.approval.approvalId !== header.approvalId) return null
  return {
    approvalId: header.approvalId,
    taskId: header.taskId,
    storeId: header.storeId,
    status: 'pending',
    expiresAt: new Date(header.expiresAtUnixMs).toISOString(),
    claimEpoch: header.claimEpoch
  }
}

function reviewGapForView(pending: PendingTarget | null): string {
  if (pending) return ''
  if (state.reviewGap) return state.reviewGap
  const looking = pendingLookingHeld()
  if (looking.some((item) => item.cancelRequested)) return CANCELLED_REVIEW_GAP
  if (!state.reviewHeader) return looking.length > 0 ? MISSING_HEADER_GAP : '当前店铺没有有效待审目标'
  if (looking.length > 0) return UNPROVEN_REVIEW_GAP
  return '当前店铺没有有效待审目标'
}

export function resetSession(): void {
  Object.assign(state, emptyState())
}

export function sessionView() {
  const pending = pendingFromHeld()
  const evidence = state.evidence && state.evidence.storeId === state.selectedStoreId ? state.evidence : null
  const connected = state.connected && state.registered && !state.revoked && !state.reconnecting
  const reviewGap = connected ? reviewGapForView(pending) : state.reviewGap
  return {
    loggedIn: state.registered && !state.revoked,
    pairingPending: state.pairing !== null,
    addingAccount: state.pairingAdd,
    connected,
    reconnecting: state.reconnecting && state.registered && !state.revoked,
    wantConnected: state.wantConnected && state.registered && !state.revoked,
    enterpriseName: state.registered ? state.tenantName : '',
    stores: state.allowedStores.map((store) => ({ storeId: store.storeId, name: store.name })),
    selectedStoreId: state.selectedStoreId,
    storeLabel: state.allowedStores.find((store) => store.storeId === state.selectedStoreId)?.name ?? '',
    revoked: state.revoked,
    lastFrameType: state.lastFrameType,
    lastSyncAt: evidence ? state.lastSyncAt : null,
    staffReady: evidence ? `${evidence.staffCount} 位已就绪` : UNAVAILABLE,
    skillsReady: evidence ? `${evidence.skillCount} 项已同步` : UNAVAILABLE,
    knowledgeReady: evidence ? (evidence.knowledgeAuthorized ? '已授权' : UNAVAILABLE) : UNAVAILABLE,
    pendingApprovalId: pending?.approvalId ?? '',
    reviewEnabled: Boolean(pending),
    reviewGap,
    identityVerified: state.identityVerified && connected
  }
}

export function beginPairing(pending: RegisterPending): void {
  resetSession()
  state.pairing = pending
  state.pairingAdd = false
}

/** Starts pairing a new account while keeping the current registered session untouched. */
export function beginAddPairing(pending: RegisterPending): void {
  state.pairing = pending
  state.pairingAdd = true
}

export function pairingDeviceCode(): string | null {
  return state.pairing?.deviceCode ?? null
}

/** The 8-character user code shown while pairing is pending. */
export function pairingUserCode(): string | null {
  return state.pairing?.userCode ?? null
}

export function clearPairing(): void {
  state.pairing = null
  state.pairingAdd = false
}

export function sessionWsUrl(): string {
  return state.wsUrl
}

export function sessionSnapshotSeq(): number {
  return state.snapshotSeq
}

export function currentStoreId(): string {
  return state.selectedStoreId
}

export function currentNodeId(): string | null {
  return state.nodeId
}

export function connectionGeneration(): number {
  return state.connectionGeneration
}

export function reusableConfigVersion(nodeId: string, storeId: string): number | null {
  if (!state.assembly) return null
  if (state.assembly.nodeId !== nodeId || state.assembly.storeId !== storeId) return null
  if (!state.evidence || state.evidence.storeId !== storeId) return null
  return state.assembly.configVersion
}

export async function completeRegistration(
  registered: RegisterRegistered,
  secrets: SessionSecrets
): Promise<void> {
  if (!state.pairing) fail('请先开始配对')
  if (registered.protocolVersion !== 1) fail('协议版本不受支持', 'unavailable')
  state.registered = true
  state.revoked = false
  state.connected = false
  state.reconnecting = false
  state.wantConnected = false
  state.tenantName = registered.tenant.name
  state.tenantId = registered.tenant.id
  state.nodeId = registered.nodeId
  state.allowedStores = registered.allowedStores
  state.selectedStoreId = registered.allowedStores[0]?.storeId ?? ''
  state.wsUrl = registered.wsUrl
  state.pairing = null
  state.pairingAdd = false
  clearStoreView()
  await secrets.set(SECRET_NODE_ID, registered.nodeId)
  if (registered.nodeToken) await secrets.set(SECRET_NODE_TOKEN, registered.nodeToken)
  await secrets.set(
    SECRET_SESSION,
    JSON.stringify({
      nodeId: registered.nodeId,
      tenantId: registered.tenant.id,
      tenantName: registered.tenant.name,
      allowedStores: registered.allowedStores,
      selectedStoreId: state.selectedStoreId,
      wsUrl: registered.wsUrl,
      protocolVersion: 1
    })
  )
}

export async function restoreStoredRegistration(secrets: SessionSecrets): Promise<boolean> {
  const nodeId = await secrets.get(SECRET_NODE_ID)
  const token = await secrets.get(SECRET_NODE_TOKEN)
  const raw = await secrets.get(SECRET_SESSION)
  if (!nodeId || !token || !raw) return false
  try {
    const parsed = JSON.parse(raw) as {
      nodeId?: string
      tenantId?: string
      tenantName?: string
      allowedStores?: AllowedStore[]
      selectedStoreId?: string
      wsUrl?: string
      protocolVersion?: number
    }
    if (parsed.nodeId !== nodeId) return false
    if (parsed.protocolVersion !== 1) return false
    if (!parsed.tenantId || !parsed.tenantName || !parsed.wsUrl) return false
    if (!Array.isArray(parsed.allowedStores) || parsed.allowedStores.length === 0) return false
    state.registered = true
    state.revoked = false
    state.connected = false
    state.reconnecting = false
    state.wantConnected = false
    state.identityVerified = false
    state.tenantName = parsed.tenantName
    state.tenantId = parsed.tenantId
    state.nodeId = nodeId
    state.allowedStores = parsed.allowedStores
    state.selectedStoreId = parsed.selectedStoreId || parsed.allowedStores[0]?.storeId || ''
    state.wsUrl = parsed.wsUrl
    state.pairing = null
    state.pairingAdd = false
    return true
  } catch {
    return false
  }
}

export function adoptAccountIdentity(identity: {
  nodeId: string
  tenantId?: string
  tenantName?: string
  allowedStores?: AllowedStore[]
  selectedStoreId?: string
  wsUrl: string
}): void {
  state.registered = true
  state.revoked = false
  state.connected = false
  state.reconnecting = false
  state.wantConnected = false
  state.identityVerified = false
  state.tenantName = identity.tenantName ?? ''
  state.tenantId = identity.tenantId ?? ''
  state.nodeId = identity.nodeId
  state.allowedStores = (identity.allowedStores ?? []).map((store) => ({ ...store }))
  state.selectedStoreId =
    identity.selectedStoreId || state.allowedStores[0]?.storeId || ''
  state.wsUrl = identity.wsUrl
  state.pairing = null
  state.pairingAdd = false
  state.revoked = false
  clearStoreView()
}

/** Copies the current authorized store metadata without leaking internal state. */
export function allowedStoresSnapshot(): AllowedStore[] {
  return state.allowedStores.map((store) => ({ ...store }))
}

/**
 * V4.7 dynamic store-scope sync: additions from heartbeat/snapshot/scope events
 * are merged without requiring re-pairing, while removals stay fail-closed.
 */
export function syncAllowedStores(stores: AllowedStore[]): {
  added: AllowedStore[]
  removed: string[]
  changed: boolean
} {
  if (!Array.isArray(stores) || stores.length === 0) {
    return { added: [], removed: [], changed: false }
  }
  const previous = state.allowedStores
  const previousIds = new Set(previous.map((store) => store.storeId))
  const next = stores.map((store) => ({ ...store }))
  const nextIds = new Set(next.map((store) => store.storeId))
  const added = next.filter((store) => !previousIds.has(store.storeId))
  const removed = previous.filter((store) => !nextIds.has(store.storeId)).map((store) => store.storeId)
  const previousSignature = JSON.stringify(previous)
  const nextSignature = JSON.stringify(next)
  if (previousSignature !== nextSignature) {
    state.allowedStores = next
    if (!state.allowedStores.some((store) => store.storeId === state.selectedStoreId)) {
      state.selectedStoreId = state.allowedStores[0]?.storeId ?? ''
    }
  }
  return { added, removed, changed: previousSignature !== nextSignature }
}

export function markIdentityVerified(): void {
  if (state.registered && !state.revoked) state.identityVerified = true
}

export function isIdentityVerified(): boolean {
  return state.identityVerified && state.registered && !state.revoked
}

export function requireRegistered(): void {
  if (state.revoked) fail('节点已吊销，请重新配对', 'unavailable')
  if (!state.registered) fail('请先完成云端配对')
}

export function requireConnected(): void {
  requireRegistered()
  if (state.reconnecting) fail('云端重连中，已拒绝继续', 'unavailable')
  if (!state.connected) fail('云端未连接，已拒绝继续', 'unavailable')
}

function authorizedStore(storeId: string): AllowedStore {
  const store = state.allowedStores.find((item) => item.storeId === storeId)
  if (!store) fail('店铺未授权', 'unavailable')
  return store
}

export function connectCloud(storeId?: string): void {
  requireRegistered()
  if (state.allowedStores.length === 0) fail('当前节点没有已授权店铺', 'unavailable')
  const next = storeId ?? state.selectedStoreId ?? state.allowedStores[0]?.storeId ?? ''
  const store = authorizedStore(next)
  if (state.selectedStoreId && state.selectedStoreId !== store.storeId) {
    bumpGeneration()
    clearStoreView()
  }
  state.selectedStoreId = store.storeId
  state.connected = true
  state.reconnecting = false
  state.wantConnected = true
}

export function beginReconnect(): void {
  requireRegistered()
  state.reconnecting = true
  bumpGeneration()
  clearPendingTargets()
  state.reviewGap = '云端重连中，已禁用审阅'
}

export function finishReconnect(): void {
  state.reconnecting = false
  if (state.reviewGap === '云端重连中，已禁用审阅') state.reviewGap = ''
}

export function disconnectCloud(): void {
  state.connected = false
  state.reconnecting = false
  state.wantConnected = false
  state.identityVerified = false
  bumpGeneration()
  clearStoreView()
}

export function markReconnecting(): void {
  if (!state.wantConnected || state.revoked) return
  state.connected = false
  state.reconnecting = true
  bumpGeneration()
  clearPendingTargets()
  state.reviewGap = '云端重连中，已禁用审阅'
}

export function markReconnected(): void {
  if (!state.wantConnected || state.revoked) return
  state.connected = true
  state.reconnecting = false
}

export function selectStore(storeId: string): AllowedStore {
  requireConnected()
  const store = authorizedStore(storeId)
  if (state.selectedStoreId !== store.storeId) {
    bumpGeneration()
    clearStoreView()
  }
  state.selectedStoreId = store.storeId
  return store
}

export function applyBootstrap(snapshot: BootstrapSnapshot): void {
  requireRegistered()
  if (!state.connected) fail('云端未连接，已拒绝继续', 'unavailable')
  if (snapshot.storeId !== state.selectedStoreId) fail('同步店铺与当前店铺不一致', 'unavailable')
  if (!state.nodeId) fail('云端连接凭证不完整', 'unavailable')
  if (snapshot.notModified) {
    if (
      !state.evidence ||
      state.evidence.storeId !== snapshot.storeId ||
      !state.assembly ||
      state.assembly.nodeId !== state.nodeId ||
      state.assembly.storeId !== snapshot.storeId ||
      state.assembly.configVersion !== snapshot.configVersion
    ) {
      state.evidence = null
      state.assembly = null
      state.reviewGap = '当前店铺同步证据不足'
      return
    }
    state.lastSyncAt = Date.now()
    markIdentityVerified()
    return
  }
  state.evidence = {
    storeId: snapshot.storeId,
    staffCount: snapshot.bots.length,
    skillCount: snapshot.skillCount,
    knowledgeAuthorized: snapshot.knowledgeAuthorized,
    knowledgeExpiresAt: snapshot.knowledgeExpiresAt
  }
  state.assembly = {
    nodeId: state.nodeId,
    storeId: snapshot.storeId,
    configVersion: snapshot.configVersion
  }
  state.lastSyncAt = Date.now()
  state.reviewGap = ''
  markIdentityVerified()
}

export function applyReviewTargetHeader(raw: string | null): void {
  state.reviewHeader = null
  state.reviewHeaderGeneration = 0
  if (raw === null || raw === '') {
    if (pendingLookingHeld().length > 0) state.reviewGap = MISSING_HEADER_GAP
    return
  }
  let parsed: ReviewTargetHeader | null
  try {
    parsed = parseReviewTargetHeader(raw)
  } catch {
    state.reviewGap = MALFORMED_HEADER_GAP
    return
  }
  if (!parsed) {
    if (pendingLookingHeld().length > 0) state.reviewGap = MISSING_HEADER_GAP
    return
  }
  if (reviewTargetExpired(parsed.expiresAtUnixMs)) {
    state.reviewGap = EXPIRED_HEADER_GAP
    return
  }
  if (parsed.storeId !== state.selectedStoreId || !authorizedStoreId(parsed.storeId)) {
    state.reviewGap = UNPROVEN_REVIEW_GAP
    return
  }
  state.reviewHeader = parsed
  state.reviewHeaderGeneration = state.connectionGeneration
  state.reviewGap = ''
}

export function rejectIdempotentReplay(): void {
  state.reviewHeader = null
  state.reviewHeaderGeneration = 0
  state.reviewGap = REPLAY_HEADER_GAP
}

export function rememberDisplayedReviewTarget(): void {
  state.displayedTarget = pendingFromHeld()
}

export function markSyncGap(message: string): void {
  state.evidence = null
  state.lastSyncAt = null
  state.assembly = null
  clearPendingTargets()
  state.reviewGap = message
}

export function verifyReviewTarget(approvalId: string): PendingTarget {
  requireConnected()
  const pending = pendingFromHeld()
  if (!pending) {
    fail(reviewGapForView(null) || state.reviewGap || '当前店铺没有有效待审目标', 'unavailable')
  }
  if (state.displayedTarget) {
    if (
      state.displayedTarget.approvalId !== pending.approvalId ||
      state.displayedTarget.taskId !== pending.taskId ||
      state.displayedTarget.storeId !== pending.storeId ||
      state.displayedTarget.claimEpoch !== pending.claimEpoch
    ) {
      fail(DISPLAY_MISMATCH_GAP, 'unavailable')
    }
  }
  if (pending.approvalId !== approvalId) {
    fail('审批目标与当前待审任务不一致', 'unavailable')
  }
  if (pending.storeId !== state.selectedStoreId) {
    fail('审批目标不属于当前店铺', 'unavailable')
  }
  if (!pending.expiresAt) {
    fail('审批目标有效期无法证明', 'unavailable')
  }
  const header = state.reviewHeader
  if (!header || reviewTargetExpired(header.expiresAtUnixMs)) {
    fail('审批目标已过期', 'unavailable')
  }
  return pending
}

async function applyConfirmedInfo(
  info: ApprovalConfirmedInfo,
  secrets: SessionSecrets
): Promise<void> {
  if (info.tenantId !== state.tenantId) fail('租户不匹配', 'unavailable')
  if (!state.allowedStores.some((store) => store.storeId === info.storeId)) {
    fail('店铺未授权', 'unavailable')
  }
  const held = heldTask(info.taskId)
  if (held && held.claimEpoch !== info.claimEpoch) fail('旧 epoch 禁止写入', 'unavailable')
  if (held && held.payloadSha256 && held.payloadSha256 !== info.payloadSha256) fail('内容哈希不匹配，已阻止')
  if (info.executed || info.executable || info.autoExecute || !info.dryRun) fail('本阶段不执行写入')
  await applyConfirmNotification(info, secrets)
}

export async function applyServerFrame(raw: unknown, secrets: SessionSecrets): Promise<ServerFrame> {
  const frame = parseServerFrame(raw)
  if (frame.type === 'node.revoked') {
    await revokeCleanup(secrets)
    state.lastFrameType = frame.type
    return frame
  }
  requireRegistered()
  if (!state.connected && !state.reconnecting) fail('云端未连接，已拒绝继续', 'unavailable')
  if (frame.type === 'node.event') {
    if (frame.tenantId !== state.tenantId) fail('租户不匹配', 'unavailable')
    if (frame.nodeId === state.nodeId && frame.event === 'node.scope_updated') {
      const remaining = new Set(frame.storeIds)
      state.allowedStores = state.allowedStores.filter((store) => remaining.has(store.storeId))
      if (!state.allowedStores.some((store) => store.storeId === state.selectedStoreId)) {
        state.selectedStoreId = state.allowedStores[0]?.storeId ?? ''
      }
    }
    state.lastFrameType = frame.type
    return frame
  }
  for (const storeId of frameStoreIds(frame)) {
    if (!state.allowedStores.some((store) => store.storeId === storeId)) {
      fail('店铺未授权', 'unavailable')
    }
  }
  if (frame.type === 'sync.snapshot') {
    state.held = frame.held
    state.snapshotSeq += 1
    state.lastSyncAt = Date.now()
    // Absence or truncation is not success. Only listed recentConfirmations entries count.
    for (const item of frame.recentConfirmations ?? []) {
      await applyConfirmedInfo(item, secrets)
    }
  }
  if (frame.type === 'approval.decided') {
    const held = heldTask(frame.taskId)
    const dry = verifyApprovalDecidedDryRun({
      decision: frame.decision,
      payloadSha256: frame.payloadSha256,
      expectedSha256:
        held && !(held.tool === 'dispatch' && held.status === 'held') ? held.payloadSha256 : frame.payloadSha256
    })
    if (dry.execute) fail('本阶段不执行写入')
    if (held && held.claimEpoch !== frame.claimEpoch) fail('旧 epoch 禁止写入', 'unavailable')
    if (frame.storeId !== state.selectedStoreId) {
      // Keep other-store decisions from mutating the current store view.
    } else {
      state.held = state.held.filter((item) => item.approval?.approvalId !== frame.approvalId)
      if (state.reviewHeader?.approvalId === frame.approvalId) {
        state.reviewHeader = null
        state.reviewHeaderGeneration = 0
      }
    }
  }
  if (frame.type === 'approval.confirmed') {
    await applyConfirmedInfo(frame, secrets)
  }
  if (frame.type === 'task.cancel') {
    state.held = state.held.filter((item) => item.taskId !== frame.taskId)
    if (state.reviewHeader?.taskId === frame.taskId) {
      state.reviewHeader = null
      state.reviewHeaderGeneration = 0
    }
  }
  if (frame.type === 'store.updated') {
    if (
      frame.storeId === state.selectedStoreId &&
      state.assembly &&
      state.assembly.configVersion !== frame.configVersion
    ) {
      state.assembly = null
      state.evidence = null
      clearPendingTargets()
      state.reviewGap = '店铺配置已变化，需重新装配'
    }
  }
  if (frame.type === 'task.wakeup' || frame.type === 'task.cancel') {
    // Managed-session entry stays closed: record the frame, do not launch work from review.
    // task.wakeup is not a review-target source.
  }
  state.lastFrameType = frame.type
  return frame
}

export async function revokeCleanup(secrets: SessionSecrets): Promise<void> {
  await secrets.delete(SECRET_NODE_TOKEN)
  await secrets.delete(SECRET_NODE_ID)
  await secrets.delete(SECRET_SESSION)
  resetSession()
  state.revoked = true
}

export async function clearInvalidCredentials(secrets: SessionSecrets): Promise<void> {
  await secrets.delete(SECRET_NODE_TOKEN)
  await secrets.delete(SECRET_NODE_ID)
  await secrets.delete(SECRET_SESSION)
  resetSession()
}

export async function readStoredNodeId(secrets: SessionSecrets): Promise<string | null> {
  return secrets.get(SECRET_NODE_ID)
}

export async function readStoredNodeToken(secrets: SessionSecrets): Promise<string | null> {
  return secrets.get(SECRET_NODE_TOKEN)
}
