/**
 * WS frame parsers for GET /api/bridge/ws.
 * Shapes follow the shared ServerFrame / ClientFrame contract. Not a second protocol.
 * v1 frames stay unchanged. v2 adds approval.confirmed and snapshot recentConfirmations.
 */

import {
  assertExactKeys,
  assertIsoTime,
  assertSha256,
  assertString,
  assertUuid,
  isPlainObject,
  parseApprovalConfirmedInfo,
  parseSnapshotHeld,
  type ApprovalConfirmedInfo,
  type SnapshotHeldItem
} from './schema.ts'

const DECISION = new Set(['approved', 'rejected', 'expired'])
const ACTION = new Set(['publish_content', 'change_price', 'mass_message', 'paid_api_call', 'other_external'])
const RISK = new Set(['high', 'critical'])
const CANCEL_REASON_V1 = new Set(['manual_takeover', 'store_revoked', 'admin_cancel'])
const CANCEL_REASON_V2 = new Set(['manual_takeover', 'store_revoked', 'admin_cancel', 'node_revoked'])
const DECIDED_VIA = new Set(['web', 'pwa', 'wecom', 'feishu'])
const SKILL_LAYER = new Set(['official', 'private'])
const NODE_EVENT = new Set([
  'node.paired',
  'node.pairing_approved',
  'node.pairing_denied',
  'node.pairing_expired',
  'node.online',
  'node.offline',
  'node.scope_updated',
  'node.revoked'
])
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/
const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/
const BOT_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,47}$/u

function fail(message: string): never {
  throw Object.assign(new Error(message), { code: 'invalid_params' })
}

function parseEnvelope(value: Record<string, unknown>, version: 1 | 2): { v: 1 | 2; id: string; ts: number } {
  if (value.v !== version) fail(`frame.v must be ${version}`)
  if (typeof value.ts !== 'number' || !Number.isInteger(value.ts) || value.ts < 0) fail('frame.ts is invalid')
  return { v: version, id: assertUuid(value.id, 'frame.id'), ts: value.ts }
}

export type RecoveryPolicy = {
  draftOnly: true
  executionOpen: false
  approvalRequiresConfirmation: true
  writeSkillsAllowed: false
  recoverySlaSec: 5
  leaseSec: number
  maxAttempts: number
}

export type ServerFrame =
  | { v: 1 | 2; id: string; ts: number; type: 'hello'; nodeId: string; heartbeatIntervalSec: 30; contractVersion?: 2 }
  | {
      v: 1 | 2
      id: string
      ts: number
      type: 'sync.snapshot'
      held: SnapshotHeldItem[]
      stores: { storeId: string; configVersion: number }[]
      queuedHint: number
      recentConfirmations?: ApprovalConfirmedInfo[]
      contractVersion?: 2
      policy?: RecoveryPolicy
    }
  | { v: 1 | 2; id: string; ts: number; type: 'task.wakeup'; taskId: string; storeId: string }
  | {
      v: 1 | 2
      id: string
      ts: number
      type: 'approval.decided'
      approvalId: string
      taskId: string
      claimEpoch: number
      tenantId: string
      storeId: string
      decision: string
      toolFingerprint: string
      payloadSha256: string
      actionType: string
      riskLevel: string
      decidedAt: string
      expiresAt: string
      decidedBy: string | null
      signature: string | null
      kid: string | null
      confirmationRequired: boolean
      comment: string | null
      decidedVia?: string | null
      autoExecute?: false
      draftOnly?: true
      executed?: false
      dryRun?: true
      recoverySlaSec?: 5
    }
  | ({ v: 2; id: string; ts: number; type: 'approval.confirmed' } & ApprovalConfirmedInfo)
  | {
      v: 2
      id: string
      ts: number
      type: 'approval.recovered'
      approvalId: string
      taskId: string
      claimEpoch: number
      approvalStatus: 'approved'
      recoveryState: 'awaiting_confirmation'
      payloadSha256: string
      recoveredAt: string
      recoveryMs: number
    }
  | {
      v: 1 | 2
      id: string
      ts: number
      type: 'skill.updated'
      slug: string
      version: string
      sha256: string
      storeIds: string[]
      layer?: 'official' | 'private'
    }
  | { v: 1 | 2; id: string; ts: number; type: 'store.updated'; storeId: string; configVersion: number }
  | {
      v: 1 | 2
      id: string
      ts: number
      type: 'store.team.updated'
      storeId: string
      configVersion: number
      enabledBotCount?: number
      teamSha256?: string
      reason?: string
      sourceNodeId?: string | null
      at?: string
    }
  | { v: 1 | 2; id: string; ts: number; type: 'task.cancel'; taskId: string; claimEpoch: number; reason: string }
  | { v: 1 | 2; id: string; ts: number; type: 'node.revoked' }
  | {
      v: 2
      id: string
      ts: number
      type: 'node.event'
      event: string
      nodeId: string
      tenantId: string
      storeIds: string[]
      actorUserId: string | null
      at: string
    }

export type ClientFrame =
  | { v: 1 | 2; id: string; ts: number; type: 'heartbeat'; activeRuns: number; onlineBots: string[]; pluginVersion: string }
  | { v: 1 | 2; id: string; ts: number; type: 'ack'; frameId: string }

function parseStores(value: unknown): { storeId: string; configVersion: number }[] {
  if (!Array.isArray(value) || value.length > 200) fail('stores is invalid')
  return value.map((item) => {
    if (!isPlainObject(item)) fail('snapshot store is invalid')
    assertExactKeys(item, ['storeId', 'configVersion'], 'snapshot store')
    if (typeof item.configVersion !== 'number' || !Number.isInteger(item.configVersion)) fail('configVersion is invalid')
    return { storeId: assertUuid(item.storeId, 'storeId'), configVersion: item.configVersion }
  })
}

function parseHeldV2(value: unknown): SnapshotHeldItem[] {
  return parseSnapshotHeld(value)
}

function parsePolicy(value: unknown): RecoveryPolicy {
  if (!isPlainObject(value)) fail('policy is invalid')
  assertExactKeys(
    value,
    [
      'draftOnly',
      'executionOpen',
      'approvalRequiresConfirmation',
      'writeSkillsAllowed',
      'recoverySlaSec',
      'leaseSec',
      'maxAttempts'
    ],
    'policy'
  )
  if (value.draftOnly !== true) fail('draftOnly must stay true')
  if (value.executionOpen !== false) fail('executionOpen must stay false')
  if (value.approvalRequiresConfirmation !== true) fail('approvalRequiresConfirmation must stay true')
  if (value.writeSkillsAllowed !== false) fail('writeSkillsAllowed must stay false')
  if (value.recoverySlaSec !== 5) fail('recoverySlaSec must be 5')
  if (typeof value.leaseSec !== 'number' || !Number.isInteger(value.leaseSec) || value.leaseSec < 1 || value.leaseSec > 3600) {
    fail('leaseSec is invalid')
  }
  if (
    typeof value.maxAttempts !== 'number' ||
    !Number.isInteger(value.maxAttempts) ||
    value.maxAttempts < 1 ||
    value.maxAttempts > 10
  ) {
    fail('maxAttempts is invalid')
  }
  return {
    draftOnly: true,
    executionOpen: false,
    approvalRequiresConfirmation: true,
    writeSkillsAllowed: false,
    recoverySlaSec: 5,
    leaseSec: value.leaseSec,
    maxAttempts: value.maxAttempts
  }
}

function parseApprovalDecided(
  value: Record<string, unknown>,
  env: { v: 1 | 2; id: string; ts: number },
  version: 1 | 2
): Extract<ServerFrame, { type: 'approval.decided' }> {
  const keys = [
    'v',
    'id',
    'ts',
    'type',
    'approvalId',
    'taskId',
    'claimEpoch',
    'tenantId',
    'storeId',
    'decision',
    'toolFingerprint',
    'payloadSha256',
    'actionType',
    'riskLevel',
    'decidedAt',
    'expiresAt',
    'decidedBy',
    'signature',
    'kid',
    'confirmationRequired',
    'comment'
  ]
  if (version === 2) {
    keys.push('decidedVia', 'autoExecute', 'draftOnly', 'executed', 'dryRun', 'recoverySlaSec')
  }
  assertExactKeys(value, keys, 'approval.decided')
  if (typeof value.claimEpoch !== 'number' || !Number.isInteger(value.claimEpoch) || value.claimEpoch < 1) {
    fail('claimEpoch is invalid')
  }
  if (typeof value.decision !== 'string' || !DECISION.has(value.decision)) fail('decision is invalid')
  if (typeof value.actionType !== 'string' || !ACTION.has(value.actionType)) fail('actionType is invalid')
  if (typeof value.riskLevel !== 'string' || !RISK.has(value.riskLevel)) fail('riskLevel is invalid')
  if (typeof value.confirmationRequired !== 'boolean') fail('confirmationRequired is invalid')
  if (value.decidedBy !== null) assertUuid(value.decidedBy, 'decidedBy')
  if (value.signature !== null) assertSha256(value.signature, 'signature')
  if (value.kid !== null) {
    if (typeof value.kid !== 'string' || !/^[A-Za-z0-9._-]{1,32}$/.test(value.kid)) fail('kid is invalid')
  }
  if (value.comment !== null && (typeof value.comment !== 'string' || value.comment.length > 1000)) {
    fail('comment is invalid')
  }
  const frame: Extract<ServerFrame, { type: 'approval.decided' }> = {
    ...env,
    type: 'approval.decided',
    approvalId: assertUuid(value.approvalId, 'approvalId'),
    taskId: assertUuid(value.taskId, 'taskId'),
    claimEpoch: value.claimEpoch,
    tenantId: assertUuid(value.tenantId, 'tenantId'),
    storeId: assertUuid(value.storeId, 'storeId'),
    decision: value.decision,
    toolFingerprint: assertSha256(value.toolFingerprint, 'toolFingerprint'),
    payloadSha256: assertSha256(value.payloadSha256, 'payloadSha256'),
    actionType: value.actionType,
    riskLevel: value.riskLevel,
    decidedAt: assertIsoTime(value.decidedAt, 'decidedAt'),
    expiresAt: assertIsoTime(value.expiresAt, 'expiresAt'),
    decidedBy: value.decidedBy as string | null,
    signature: value.signature as string | null,
    kid: value.kid as string | null,
    confirmationRequired: value.confirmationRequired,
    comment: value.comment as string | null
  }
  if (version === 2) {
    if (value.decidedVia !== null && (typeof value.decidedVia !== 'string' || !DECIDED_VIA.has(value.decidedVia))) {
      fail('decidedVia is invalid')
    }
    if (value.autoExecute !== false) fail('autoExecute must stay false')
    if (value.draftOnly !== true) fail('draftOnly must stay true')
    if (value.executed !== false) fail('executed must stay false')
    if (value.dryRun !== true) fail('dryRun must stay true')
    if (value.recoverySlaSec !== 5) fail('recoverySlaSec must be 5')
    frame.decidedVia = value.decidedVia as string | null
    frame.autoExecute = false
    frame.draftOnly = true
    frame.executed = false
    frame.dryRun = true
    frame.recoverySlaSec = 5
  }
  return frame
}

function parseServerFrameV1(value: Record<string, unknown>): ServerFrame {
  const env = parseEnvelope(value, 1)
  const type = value.type
  if (type === 'hello') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'nodeId', 'heartbeatIntervalSec'], 'hello')
    if (value.heartbeatIntervalSec !== 30) fail('heartbeatIntervalSec must be 30')
    return { ...env, v: 1, type, nodeId: assertUuid(value.nodeId, 'nodeId'), heartbeatIntervalSec: 30 }
  }
  if (type === 'sync.snapshot') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'held', 'stores', 'queuedHint'], 'sync.snapshot')
    if (typeof value.queuedHint !== 'number' || !Number.isInteger(value.queuedHint) || value.queuedHint < 0) {
      fail('queuedHint is invalid')
    }
    return {
      ...env,
      v: 1,
      type,
      held: parseSnapshotHeld(value.held),
      stores: parseStores(value.stores),
      queuedHint: value.queuedHint
    }
  }
  if (type === 'task.wakeup') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'taskId', 'storeId'], 'task.wakeup')
    return { ...env, v: 1, type, taskId: assertUuid(value.taskId, 'taskId'), storeId: assertUuid(value.storeId, 'storeId') }
  }
  if (type === 'approval.decided') return parseApprovalDecided(value, { ...env, v: 1 }, 1)
  if (type === 'skill.updated') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'slug', 'version', 'sha256', 'storeIds'], 'skill.updated')
    if (typeof value.slug !== 'string' || !SLUG_RE.test(value.slug)) fail('slug is invalid')
    if (typeof value.version !== 'string' || !SEMVER_RE.test(value.version)) fail('version is invalid')
    if (!Array.isArray(value.storeIds) || value.storeIds.length > 200) fail('storeIds is invalid')
    return {
      ...env,
      v: 1,
      type,
      slug: value.slug,
      version: value.version,
      sha256: assertSha256(value.sha256, 'sha256'),
      storeIds: value.storeIds.map((id) => assertUuid(id, 'storeId'))
    }
  }
  if (type === 'store.updated' || type === 'store.team.updated') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'storeId', 'configVersion'], type)
    if (typeof value.configVersion !== 'number' || !Number.isInteger(value.configVersion)) fail('configVersion is invalid')
    return {
      ...env,
      v: 1,
      type,
      storeId: assertUuid(value.storeId, 'storeId'),
      configVersion: value.configVersion
    }
  }
  if (type === 'task.cancel') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'taskId', 'claimEpoch', 'reason'], 'task.cancel')
    if (typeof value.claimEpoch !== 'number' || !Number.isInteger(value.claimEpoch) || value.claimEpoch < 1) {
      fail('claimEpoch is invalid')
    }
    if (typeof value.reason !== 'string' || !CANCEL_REASON_V1.has(value.reason)) fail('reason is invalid')
    return {
      ...env,
      v: 1,
      type,
      taskId: assertUuid(value.taskId, 'taskId'),
      claimEpoch: value.claimEpoch,
      reason: value.reason
    }
  }
  if (type === 'node.revoked') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type'], 'node.revoked')
    return { ...env, v: 1, type }
  }
  fail('unknown server frame')
}

function parseServerFrameV2(value: Record<string, unknown>): ServerFrame {
  const env = parseEnvelope(value, 2)
  const type = value.type
  if (type === 'hello') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'nodeId', 'heartbeatIntervalSec', 'contractVersion'], 'hello')
    if (value.heartbeatIntervalSec !== 30) fail('heartbeatIntervalSec must be 30')
    if (value.contractVersion !== 2) fail('contractVersion must be 2')
    return {
      ...env,
      v: 2,
      type,
      nodeId: assertUuid(value.nodeId, 'nodeId'),
      heartbeatIntervalSec: 30,
      contractVersion: 2
    }
  }
  if (type === 'sync.snapshot') {
    assertExactKeys(
      value,
      ['v', 'id', 'ts', 'type', 'held', 'stores', 'queuedHint', 'recentConfirmations', 'contractVersion', 'policy'],
      'sync.snapshot'
    )
    if (typeof value.queuedHint !== 'number' || !Number.isInteger(value.queuedHint) || value.queuedHint < 0) {
      fail('queuedHint is invalid')
    }
    if (value.contractVersion !== 2) fail('contractVersion must be 2')
    if (!Array.isArray(value.recentConfirmations) || value.recentConfirmations.length > 50) {
      fail('recentConfirmations is invalid')
    }
    return {
      ...env,
      v: 2,
      type,
      held: parseHeldV2(value.held),
      stores: parseStores(value.stores),
      queuedHint: value.queuedHint,
      recentConfirmations: value.recentConfirmations.map((item, index) =>
        parseApprovalConfirmedInfo(item, `recentConfirmations[${index}]`)
      ),
      contractVersion: 2,
      policy: parsePolicy(value.policy)
    }
  }
  if (type === 'task.wakeup') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'taskId', 'storeId'], 'task.wakeup')
    return { ...env, v: 2, type, taskId: assertUuid(value.taskId, 'taskId'), storeId: assertUuid(value.storeId, 'storeId') }
  }
  if (type === 'approval.decided') return parseApprovalDecided(value, { ...env, v: 2 }, 2)
  if (type === 'approval.confirmed') {
    const info = parseApprovalConfirmedInfo(
      {
        approvalId: value.approvalId,
        taskId: value.taskId,
        claimEpoch: value.claimEpoch,
        tenantId: value.tenantId,
        storeId: value.storeId,
        approvalStatus: value.approvalStatus,
        executionState: value.executionState,
        taskStatus: value.taskStatus,
        consumedAt: value.consumedAt,
        confirmedAt: value.confirmedAt,
        payloadSha256: value.payloadSha256,
        confirmationRequired: value.confirmationRequired,
        autoExecute: value.autoExecute,
        draftOnly: value.draftOnly,
        executable: value.executable,
        executed: value.executed,
        dryRun: value.dryRun,
        uiLabel: value.uiLabel
      },
      'approval.confirmed'
    )
    assertExactKeys(
      value,
      [
        'v',
        'id',
        'ts',
        'type',
        'approvalId',
        'taskId',
        'claimEpoch',
        'tenantId',
        'storeId',
        'approvalStatus',
        'executionState',
        'taskStatus',
        'consumedAt',
        'confirmedAt',
        'payloadSha256',
        'confirmationRequired',
        'autoExecute',
        'draftOnly',
        'executable',
        'executed',
        'dryRun',
        'uiLabel'
      ],
      'approval.confirmed'
    )
    return { ...env, v: 2, type, ...info }
  }
  if (type === 'approval.recovered') {
    assertExactKeys(
      value,
      [
        'v',
        'id',
        'ts',
        'type',
        'approvalId',
        'taskId',
        'claimEpoch',
        'approvalStatus',
        'recoveryState',
        'payloadSha256',
        'recoveredAt',
        'recoveryMs'
      ],
      'approval.recovered'
    )
    if (typeof value.claimEpoch !== 'number' || !Number.isInteger(value.claimEpoch) || value.claimEpoch < 1) {
      fail('claimEpoch is invalid')
    }
    if (value.approvalStatus !== 'approved') fail('approvalStatus must be approved')
    if (value.recoveryState !== 'awaiting_confirmation') fail('recoveryState is invalid')
    if (typeof value.recoveryMs !== 'number' || !Number.isInteger(value.recoveryMs) || value.recoveryMs < 0) {
      fail('recoveryMs is invalid')
    }
    return {
      ...env,
      v: 2,
      type,
      approvalId: assertUuid(value.approvalId, 'approvalId'),
      taskId: assertUuid(value.taskId, 'taskId'),
      claimEpoch: value.claimEpoch,
      approvalStatus: 'approved',
      recoveryState: 'awaiting_confirmation',
      payloadSha256: assertSha256(value.payloadSha256, 'payloadSha256'),
      recoveredAt: assertIsoTime(value.recoveredAt, 'recoveredAt'),
      recoveryMs: value.recoveryMs
    }
  }
  if (type === 'skill.updated') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'slug', 'version', 'sha256', 'storeIds', 'layer'], 'skill.updated')
    if (typeof value.slug !== 'string' || !SLUG_RE.test(value.slug)) fail('slug is invalid')
    if (typeof value.version !== 'string' || !SEMVER_RE.test(value.version)) fail('version is invalid')
    if (!Array.isArray(value.storeIds) || value.storeIds.length > 200) fail('storeIds is invalid')
    if (typeof value.layer !== 'string' || !SKILL_LAYER.has(value.layer)) fail('layer is invalid')
    return {
      ...env,
      v: 2,
      type,
      slug: value.slug,
      version: value.version,
      sha256: assertSha256(value.sha256, 'sha256'),
      storeIds: value.storeIds.map((id) => assertUuid(id, 'storeId')),
      layer: value.layer as 'official' | 'private'
    }
  }
  if (type === 'store.updated') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'storeId', 'configVersion'], type)
    if (typeof value.configVersion !== 'number' || !Number.isInteger(value.configVersion)) fail('configVersion is invalid')
    return {
      ...env,
      v: 2,
      type,
      storeId: assertUuid(value.storeId, 'storeId'),
      configVersion: value.configVersion
    }
  }
  if (type === 'store.team.updated') {
    const allowedKeys = ['v', 'id', 'ts', 'type', 'storeId', 'configVersion']
    for (const key of ['enabledBotCount', 'teamSha256', 'reason', 'sourceNodeId', 'at']) {
      if (value[key] !== undefined) allowedKeys.push(key)
    }
    assertExactKeys(value, allowedKeys, type)
    if (typeof value.configVersion !== 'number' || !Number.isInteger(value.configVersion)) fail('configVersion is invalid')
    const frame: Extract<ServerFrame, { type: 'store.team.updated' }> = {
      ...env,
      v: 2,
      type,
      storeId: assertUuid(value.storeId, 'storeId'),
      configVersion: value.configVersion
    }
    if (value.enabledBotCount !== undefined) {
      if (
        typeof value.enabledBotCount !== 'number' ||
        !Number.isInteger(value.enabledBotCount) ||
        value.enabledBotCount < 0
      ) {
        fail('enabledBotCount is invalid')
      }
      frame.enabledBotCount = value.enabledBotCount
    }
    if (value.teamSha256 !== undefined) frame.teamSha256 = assertSha256(value.teamSha256, 'teamSha256')
    if (value.reason !== undefined) frame.reason = assertString(value.reason, 'reason', 64)
    if (value.sourceNodeId !== undefined) {
      frame.sourceNodeId = value.sourceNodeId === null ? null : assertUuid(value.sourceNodeId, 'sourceNodeId')
    }
    if (value.at !== undefined) frame.at = assertString(value.at, 'at', 64)
    return frame
  }
  if (type === 'task.cancel') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'taskId', 'claimEpoch', 'reason'], 'task.cancel')
    if (typeof value.claimEpoch !== 'number' || !Number.isInteger(value.claimEpoch) || value.claimEpoch < 1) {
      fail('claimEpoch is invalid')
    }
    if (typeof value.reason !== 'string' || !CANCEL_REASON_V2.has(value.reason)) fail('reason is invalid')
    return {
      ...env,
      v: 2,
      type,
      taskId: assertUuid(value.taskId, 'taskId'),
      claimEpoch: value.claimEpoch,
      reason: value.reason
    }
  }
  if (type === 'node.revoked') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type'], 'node.revoked')
    return { ...env, v: 2, type }
  }
  if (type === 'node.event') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'event', 'nodeId', 'tenantId', 'storeIds', 'actorUserId', 'at'], 'node.event')
    if (typeof value.event !== 'string' || !NODE_EVENT.has(value.event)) fail('event is invalid')
    if (!Array.isArray(value.storeIds) || value.storeIds.length > 200) fail('storeIds is invalid')
    if (value.actorUserId !== null) assertUuid(value.actorUserId, 'actorUserId')
    return {
      ...env,
      v: 2,
      type,
      event: value.event,
      nodeId: assertUuid(value.nodeId, 'nodeId'),
      tenantId: assertUuid(value.tenantId, 'tenantId'),
      storeIds: value.storeIds.map((id) => assertUuid(id, 'storeId')),
      actorUserId: value.actorUserId as string | null,
      at: assertIsoTime(value.at, 'at')
    }
  }
  fail('unknown server frame')
}

export function parseServerFrame(value: unknown): ServerFrame {
  if (!isPlainObject(value)) fail('ServerFrame must be an object')
  if (value.v === 2) return parseServerFrameV2(value)
  return parseServerFrameV1(value)
}

export function parseClientFrame(value: unknown): ClientFrame {
  if (!isPlainObject(value)) fail('ClientFrame must be an object')
  const version = value.v === 2 ? 2 : 1
  const env = parseEnvelope(value, version)
  if (value.type === 'heartbeat') {
    const keys = ['v', 'id', 'ts', 'type', 'activeRuns', 'onlineBots', 'pluginVersion']
    if (version === 2 && 'heldTaskIds' in value) keys.push('heldTaskIds')
    assertExactKeys(value, keys, 'heartbeat')
    if (typeof value.activeRuns !== 'number' || !Number.isInteger(value.activeRuns) || value.activeRuns < 0 || value.activeRuns > 50) {
      fail('activeRuns is invalid')
    }
    if (!Array.isArray(value.onlineBots) || value.onlineBots.length > 50) fail('onlineBots is invalid')
    const pluginVersion = assertString(value.pluginVersion, 'pluginVersion', 64)
    if (!SEMVER_RE.test(pluginVersion)) fail('pluginVersion is invalid')
    if (version === 2 && value.heldTaskIds !== undefined) {
      if (!Array.isArray(value.heldTaskIds) || value.heldTaskIds.length > 50) fail('heldTaskIds is invalid')
      value.heldTaskIds.forEach((id) => assertUuid(id, 'heldTaskId'))
    }
    return {
      ...env,
      type: 'heartbeat',
      activeRuns: value.activeRuns,
      onlineBots: value.onlineBots.map((name) => {
        if (typeof name !== 'string' || !BOT_RE.test(name)) fail('online bot name is invalid')
        return name
      }),
      pluginVersion
    }
  }
  if (value.type === 'ack') {
    assertExactKeys(value, ['v', 'id', 'ts', 'type', 'frameId'], 'ack')
    return { ...env, type: 'ack', frameId: assertUuid(value.frameId, 'frameId') }
  }
  fail('unknown client frame')
}

export function frameStoreIds(frame: ServerFrame): string[] {
  if (
    frame.type === 'task.wakeup' ||
    frame.type === 'approval.decided' ||
    frame.type === 'store.updated' ||
    frame.type === 'store.team.updated' ||
    frame.type === 'approval.confirmed'
  ) {
    return [frame.storeId]
  }
  if (frame.type === 'skill.updated') return frame.storeIds
  if (frame.type === 'sync.snapshot') {
    const ids = frame.stores.map((item) => item.storeId)
    for (const item of frame.recentConfirmations ?? []) ids.push(item.storeId)
    return ids
  }
  return []
}
