export type EngineKind = 'claude' | 'codex' | 'antigravity' | 'other'

const HIGH_RISK_TOOLS = new Set([
  'publish_content',
  'change_price',
  'mass_message',
  'paid_api_call',
  'write',
  'shell',
  'bash'
])

const READ_ONLY_TOOLS = new Set([
  'Read',
  'read',
  'Grep',
  'grep',
  'Glob',
  'glob',
  'LS',
  'ls',
  'NotebookRead',
  'WebSearch',
  'search',
  'list_dir'
])

/** Offline or identity-unverified sync deny. This attempt was not submitted. */
export const HIGH_RISK_OFFLINE_PROMPT = '高风险动作已阻止，本次未提交。当前不会执行。'

/** Online sync deny. The approval result stays with the cloud; this hook does not execute. */
export const HIGH_RISK_ONLINE_PROMPT = '高风险动作已阻止，审批结果以云端为准，当前不会执行'

/** decideToolBefore cannot see connection state. The production hook replaces this text. */
export const HIGH_RISK_BLOCKED_PROMPT = HIGH_RISK_OFFLINE_PROMPT

export const DEFAULT_UNKNOWN_TOOL = 'deny' as const

export function engineCanWrite(_engine: EngineKind): boolean {
  return false
}

export function engineMode(_engine: EngineKind): 'read-only-draft' {
  return 'read-only-draft'
}

export function highRiskEligible(_engine: EngineKind): boolean {
  return false
}

export function isHighRiskTool(tool: string): boolean {
  return HIGH_RISK_TOOLS.has(tool)
}

export function isKnownReadOnlyTool(tool: string): boolean {
  return READ_ONLY_TOOLS.has(tool)
}

export function isolateWriteAttempt(engine: EngineKind, action: string): { allowed: false; reason: string } {
  return {
    allowed: false,
    reason: `${engine} remains read-only and draft; ${action} is not available in this release`
  }
}

export type HookDecision = { deny: string } | { pass: true }

export function decideToolBefore(input: {
  engine: string
  managed: boolean
  tool: string
}): HookDecision {
  if (!input.managed) return { pass: true }
  if (isHighRiskTool(input.tool)) return { deny: HIGH_RISK_BLOCKED_PROMPT }
  if (isKnownReadOnlyTool(input.tool)) return { pass: true }
  if (DEFAULT_UNKNOWN_TOOL === 'deny') return { deny: HIGH_RISK_BLOCKED_PROMPT }
  return { pass: true }
}

export function normalizeEngine(agent: string): EngineKind {
  if (agent === 'claude' || agent === 'claude-code') return 'claude'
  if (agent === 'codex') return 'codex'
  if (agent === 'antigravity') return 'antigravity'
  return 'other'
}

export function verifyApprovalDecidedDryRun(frame: {
  decision: string
  payloadSha256: string
  expectedSha256: string
}): { execute: false; status: 'pending_confirmation' | 'rejected' | 'expired' } {
  if (frame.decision === 'expired') return { execute: false, status: 'expired' }
  if (frame.decision !== 'approved') return { execute: false, status: 'rejected' }
  if (frame.payloadSha256 !== frame.expectedSha256) return { execute: false, status: 'rejected' }
  return { execute: false, status: 'pending_confirmation' }
}

export function hasRealWritePath(): boolean {
  return false
}

const consumedApprovals = new Set<string>()

export function resetConsumedApprovals(): void {
  consumedApprovals.clear()
}

export function consumeApprovalOnce(approvalId: string, payloadSha256: string, expectedSha256: string): { execute: false } {
  if (payloadSha256 !== expectedSha256) {
    throw Object.assign(new Error('内容哈希不匹配，已阻止'), { code: 'unavailable' })
  }
  if (consumedApprovals.has(approvalId)) {
    throw Object.assign(new Error('审批授权已消费'), { code: 'unavailable' })
  }
  consumedApprovals.add(approvalId)
  return { execute: false }
}

export function isWriteSkillSlug(slug: string): boolean {
  return /(^|-)(write|publish|price|pay|exec|shell|bash)(-|$)/i.test(slug)
}
