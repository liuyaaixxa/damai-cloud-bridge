/** Synthetic fixtures matching the shared W1 contract. No real store or token data. */

export const SYNTHETIC = {
  enterpriseName: 'Global Commerce Co',
  storeLabel: 'Global Store US',
  demoStore: 'Global Store US',
  otherStore: 'Global Store KSA',
  approvalId: '550e8400-e29b-41d4-a716-446655440000',
  pendingApprovalId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  userCode: 'BCDFGHJK',
  nodeId: '123e4567-e89b-42d3-a456-426614174000',
  tenantId: '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab',
  storeUsId: '11111111-1111-4111-8111-111111111111',
  storeKsaId: '22222222-2222-4222-8222-222222222222',
  frameId: '33333333-3333-4333-8333-333333333333',
  taskId: '44444444-4444-4444-8444-444444444444',
  botId: '55555555-5555-4555-8555-555555555555',
  deviceCode: `dmd_${'C'.repeat(43)}`,
  nodeToken: `dmb_${'A'.repeat(43)}`,
  kbToken: `dmk_${'B'.repeat(43)}`
} as const

export const SYNTHETIC_STORES = {
  us: {
    storeId: SYNTHETIC.storeUsId,
    name: 'Global Store US',
    platform: 'tiktok_us' as const,
    region: 'US',
    currency: 'USD',
    timezone: 'America/Los_Angeles'
  },
  ksa: {
    storeId: SYNTHETIC.storeKsaId,
    name: 'Global Store KSA',
    platform: 'noon_ksa' as const,
    region: 'SA',
    currency: 'SAR',
    timezone: 'Asia/Riyadh'
  }
}

const FIXTURE_SHA = 'a'.repeat(64)
export const SYNTHETIC_KB_TOKEN = SYNTHETIC.kbToken
export const SYNTHETIC_BOT_ID = SYNTHETIC.botId
export const SYNTHETIC_SKILL_SHA = 'c'.repeat(64)

const FIXTURE_HOUR_MS = 60 * 60 * 1000

export function fixtureStillValidIso(offsetMs = FIXTURE_HOUR_MS): string {
  return new Date(Date.now() + offsetMs).toISOString()
}

export function fixtureProgressPendingApproval(overrides?: {
  approvalId?: string
  status?: string
  toolFingerprint?: string
  payloadSha256?: string
  comment?: string | null
}): Record<string, unknown> {
  return {
    approvalId: overrides?.approvalId ?? SYNTHETIC.pendingApprovalId,
    status: overrides?.status ?? 'pending',
    toolFingerprint: overrides?.toolFingerprint ?? FIXTURE_SHA,
    payloadSha256: overrides?.payloadSha256 ?? 'b'.repeat(64),
    comment: overrides?.comment === undefined ? null : overrides.comment
  }
}

export function fixtureProgressResV2(overrides?: {
  leaseExpiresAt?: string
  taskStatus?: string
  cancelRequested?: boolean
  pendingApproval?: unknown
  recovery?: unknown
  draftOnly?: unknown
  contractVersion?: unknown
}): Record<string, unknown> {
  return {
    contractVersion: overrides?.contractVersion === undefined ? 2 : overrides.contractVersion,
    leaseExpiresAt: overrides?.leaseExpiresAt ?? fixtureStillValidIso(),
    taskStatus: overrides?.taskStatus ?? 'running',
    cancelRequested: overrides?.cancelRequested ?? false,
    pendingApproval: overrides?.pendingApproval === undefined ? null : overrides.pendingApproval,
    recovery: overrides?.recovery === undefined ? null : overrides.recovery,
    draftOnly: overrides?.draftOnly === undefined ? true : overrides.draftOnly
  }
}

export function fixtureAlreadyExpiredIso(offsetMs = FIXTURE_HOUR_MS): string {
  return new Date(Date.now() - offsetMs).toISOString()
}

export function fixtureApprovalRes(cloudOrigin: string) {
  return {
    approvalId: SYNTHETIC.approvalId,
    status: 'pending' as const,
    expiresAt: fixtureStillValidIso(),
    approvalUrl: `${cloudOrigin}/approvals/${SYNTHETIC.approvalId}`
  }
}

export function fixturePairingUrl(cloudOrigin: string): string {
  return `${cloudOrigin}/pair`
}

export function fixtureRegisterPending(cloudOrigin: string) {
  return {
    status: 'device_pending' as const,
    deviceCode: SYNTHETIC.deviceCode,
    userCode: SYNTHETIC.userCode,
    verificationUrl: fixturePairingUrl(cloudOrigin),
    intervalSec: 5 as const,
    expiresAt: fixtureStillValidIso()
  }
}

export function fixtureRegisterRegistered(cloudOrigin: string, allowed: 'us' | 'both' | 'none' = 'us') {
  const allowedStores =
    allowed === 'none' ? [] : allowed === 'both' ? [SYNTHETIC_STORES.us, SYNTHETIC_STORES.ksa] : [SYNTHETIC_STORES.us]
  const wsOrigin = cloudOrigin.startsWith('https:')
    ? `wss:${cloudOrigin.slice('https:'.length)}`
    : `ws:${cloudOrigin.slice('http:'.length)}`
  return {
    status: 'registered' as const,
    nodeId: SYNTHETIC.nodeId,
    nodeToken: SYNTHETIC.nodeToken,
    tenant: { id: SYNTHETIC.tenantId, name: SYNTHETIC.enterpriseName },
    allowedStores,
    heartbeatIntervalSec: 30 as const,
    leaseSec: 300 as const,
    protocolVersion: 1 as const,
    wsUrl: `${wsOrigin}/api/bridge/ws`
  }
}

export function fixtureBootstrapRes(
  storeId: string = SYNTHETIC.storeUsId,
  cloudOrigin: string = 'https://cloud.example.test',
  options: { staff?: number; skills?: number; knowledgeExpiresAt?: string } = {}
) {
  const store = storeId === SYNTHETIC.storeKsaId ? SYNTHETIC_STORES.ksa : SYNTHETIC_STORES.us
  const staff = options.staff ?? 1
  const skillCount = options.skills ?? 1
  const bots = Array.from({ length: staff }, (_, index) => ({
    botId: index === 0 ? SYNTHETIC.botId : `55555555-5555-4555-8555-55555555555${index}`,
    slug: index === 0 ? 'daily-watch' : `sample-bot-${index + 1}`,
    displayName: index === 0 ? '巡检日报' : `Sample Bot ${index + 1}`,
    orcaBotName: index === 0 ? '巡检日报' : `Sample Bot ${index + 1}`,
    rolePrompt: '只读巡店并起草日报',
    skills:
      skillCount > 0
        ? [{ slug: index === 0 ? 'readonly-watch' : 'sample-skill', version: '1.0.0', sha256: index === 0 ? SYNTHETIC_SKILL_SHA : FIXTURE_SHA }]
        : [],
    kbScope: { folderPaths: ['01-商品SKU与卖点真值'] },
    schedule: null,
    triggerModes: ['manual'],
    riskPolicy: {
      highRiskTools: [],
      defaultUnknownTool: 'deny' as const,
      requireClaudeCodeForHighRisk: true as const
    },
    highRiskEligible: false
  }))
  return {
    notModified: false as const,
    storeId,
    configVersion: 1,
    store,
    bots,
    provisioning: { create: staff > 0 ? ['巡检日报'] : ([] as string[]), update: [] as string[], retire: [] as string[] },
    kbCredential: {
      token: SYNTHETIC.kbToken,
      expiresAt: options.knowledgeExpiresAt ?? fixtureStillValidIso(),
      scope: { storeId, folderPaths: ['01-商品SKU与卖点真值'] },
      searchUrl: `${cloudOrigin}/api/bridge/knowledge/search`
    },
    sync: {
      edgeSessionCapture: 'manual',
      knowledgeWriteback: 'proposal' as const,
      conflictPolicy: 'cloud_wins' as const
    }
  }
}

export function fixtureHelloFrame() {
  return {
    v: 1 as const,
    id: SYNTHETIC.frameId,
    ts: 1,
    type: 'hello' as const,
    nodeId: SYNTHETIC.nodeId,
    heartbeatIntervalSec: 30 as const
  }
}

export function fixtureSnapshotFrame(
  options: {
    held?: unknown[]
    stores?: { storeId: string; configVersion: number }[]
    approvalId?: string
    approvalStatus?: 'pending' | 'approved' | 'rejected' | 'expired'
    taskStatus?: string
    includePending?: boolean
    cancelRequested?: boolean
    claimEpoch?: number
  } = {}
) {
  const held =
    options.held ??
    (options.includePending
      ? [
          {
            taskId: SYNTHETIC.taskId,
            claimEpoch: options.claimEpoch ?? 1,
            status: options.taskStatus ?? 'awaiting_approval',
            cancelRequested: options.cancelRequested ?? false,
            approval: {
              approvalId: options.approvalId ?? SYNTHETIC.pendingApprovalId,
              status: options.approvalStatus ?? 'pending',
              toolFingerprint: FIXTURE_SHA,
              payloadSha256: FIXTURE_SHA
            }
          }
        ]
      : [])
  return {
    v: 1 as const,
    id: SYNTHETIC.frameId,
    ts: 5,
    type: 'sync.snapshot' as const,
    held,
    stores: options.stores ?? [{ storeId: SYNTHETIC.storeUsId, configVersion: 1 }],
    queuedHint: 0
  }
}

export function fixtureRevokedFrame() {
  return {
    v: 1 as const,
    id: SYNTHETIC.frameId,
    ts: 2,
    type: 'node.revoked' as const
  }
}

export function fixtureReviewTargetHeader(
  options: {
    storeId?: string
    taskId?: string
    claimEpoch?: number
    approvalId?: string
    expiresAtUnixMs?: number
  } = {}
): string {
  const storeId = options.storeId ?? SYNTHETIC.storeUsId
  const taskId = options.taskId ?? SYNTHETIC.taskId
  const claimEpoch = options.claimEpoch ?? 1
  const approvalId = options.approvalId ?? SYNTHETIC.pendingApprovalId
  const expiresAtUnixMs = options.expiresAtUnixMs ?? Date.now() + 60 * 60 * 1000
  return `v1.${storeId}.${taskId}.${claimEpoch}.${approvalId}.${expiresAtUnixMs}`
}

export function fixtureBootstrapHttp(
  storeId: string,
  cloudOrigin: string,
  reviewTargetHeader: string | null = null
) {
  return {
    body: fixtureBootstrapRes(storeId, cloudOrigin),
    reviewTargetHeader,
    idempotentReplay: false
  }
}

export function fixtureBootstrapNotModified(configVersion = 1) {
  return {
    notModified: true as const,
    configVersion
  }
}

export function fixtureResolveRes() {
  return {
    changed: [
      {
        slug: 'readonly-watch',
        version: '1.0.0',
        sha256: SYNTHETIC_SKILL_SHA,
        sizeBytes: 12,
        downloadUrl: 'https://cloud.example.test/api/app/skill-packages/sample',
        expiresAt: fixtureStillValidIso(),
        manifest: { files: [] }
      }
    ],
    removed: [],
    unchanged: 0
  }
}

export function fixtureClaimRes(storeId = SYNTHETIC.storeUsId) {
  return {
    task: {
      taskId: SYNTHETIC.taskId,
      storeId,
      botId: SYNTHETIC_BOT_ID,
      targetOrcaBot: '巡检日报',
      claimEpoch: 1,
      leaseExpiresAt: fixtureStillValidIso(),
      title: '合成巡店日报',
      instruction: '起草只读日报',
      inputPayload: {
        targetBotSlug: 'fixture-post',
        targetBotId: '55555555-5555-4555-8555-555555555556',
        coordinatorBotSlug: 'ceo'
      },
      requiredSkills: [],
      kbScope: { folderPaths: ['01-商品SKU与卖点真值'] },
      kbCredential: { token: SYNTHETIC_KB_TOKEN, expiresAt: fixtureStillValidIso() },
      prevStepArtifacts: [],
      pipeline: null,
      riskPolicy: {
        highRiskTools: [],
        defaultUnknownTool: 'deny',
        requireClaudeCodeForHighRisk: true
      }
    },
    held: [{ taskId: SYNTHETIC.taskId, claimEpoch: 1, status: 'running' }]
  }
}

export function fixtureApprovalRecoveryAck(storeId = SYNTHETIC.storeUsId) {
  void storeId
  return {
    contractVersion: 2 as const,
    approvalId: SYNTHETIC.approvalId,
    taskId: SYNTHETIC.taskId,
    claimEpoch: 1,
    taskStatus: 'awaiting_approval',
    recoveryState: 'awaiting_confirmation' as const,
    confirmationRequired: true as const,
    executable: false as const,
    executed: false as const,
    dryRun: true as const,
    autoExecute: false as const,
    draftOnly: true as const,
    payloadSha256: 'e'.repeat(64),
    toolFingerprint: 'd'.repeat(64),
    decidedAt: '2026-12-20T00:01:00+08:00',
    decisionExpiresAt: fixtureStillValidIso(),
    recoveredAt: '2026-12-20T00:01:01+08:00',
    recoveryMs: 12,
    signature: 'f'.repeat(64),
    kid: 'v1'
  }
}

export function fixtureApprovalDecidedFrame(storeId = SYNTHETIC.storeUsId) {
  return {
    v: 1 as const,
    id: SYNTHETIC.frameId,
    ts: 5,
    type: 'approval.decided' as const,
    approvalId: SYNTHETIC.approvalId,
    taskId: SYNTHETIC.taskId,
    claimEpoch: 1,
    tenantId: SYNTHETIC.tenantId,
    storeId,
    decision: 'approved',
    toolFingerprint: 'd'.repeat(64),
    payloadSha256: 'e'.repeat(64),
    actionType: 'change_price',
    riskLevel: 'high',
    decidedAt: '2026-12-20T00:01:00+08:00',
    expiresAt: fixtureStillValidIso(),
    decidedBy: SYNTHETIC.tenantId,
    signature: 'f'.repeat(64),
    kid: 'v1',
    confirmationRequired: true,
    comment: null
  }
}

export function fixtureApprovalConfirmedInfo(storeId = SYNTHETIC.storeUsId) {
  return {
    approvalId: SYNTHETIC.approvalId,
    taskId: SYNTHETIC.taskId,
    claimEpoch: 1,
    tenantId: SYNTHETIC.tenantId,
    storeId,
    approvalStatus: 'approved' as const,
    executionState: 'dry_run_confirmed' as const,
    taskStatus: 'done' as const,
    consumedAt: '2026-12-20T00:02:00+08:00',
    confirmedAt: '2026-12-20T00:02:00+08:00',
    payloadSha256: 'e'.repeat(64),
    confirmationRequired: false as const,
    autoExecute: false as const,
    draftOnly: true as const,
    executable: false as const,
    executed: false as const,
    dryRun: true as const,
    uiLabel: '模拟已确认、未执行' as const
  }
}

export function fixtureApprovalConfirmedFrame(storeId = SYNTHETIC.storeUsId) {
  return {
    v: 2 as const,
    id: SYNTHETIC.frameId,
    ts: 6,
    type: 'approval.confirmed' as const,
    ...fixtureApprovalConfirmedInfo(storeId)
  }
}

export function fixtureSnapshotV2(recentConfirmations: ReturnType<typeof fixtureApprovalConfirmedInfo>[] = []) {
  return {
    v: 2 as const,
    id: SYNTHETIC.frameId,
    ts: 7,
    type: 'sync.snapshot' as const,
    held: [],
    stores: [{ storeId: SYNTHETIC.storeUsId, configVersion: 1 }],
    queuedHint: 0,
    recentConfirmations,
    contractVersion: 2 as const,
    policy: {
      draftOnly: true as const,
      executionOpen: false as const,
      approvalRequiresConfirmation: true as const,
      writeSkillsAllowed: false as const,
      recoverySlaSec: 5 as const,
      leaseSec: 300,
      maxAttempts: 3
    }
  }
}

export function fixtureTaskWakeupFrame(storeId: string) {
  return {
    v: 1 as const,
    id: SYNTHETIC.frameId,
    ts: 3,
    type: 'task.wakeup' as const,
    taskId: SYNTHETIC.taskId,
    storeId
  }
}
