/**
 * Local validators for the shared W1 contract.
 * Field names and frames follow packages/protocol. This is not a second public protocol.
 */

import { createHash } from 'node:crypto'
import { isStrictUuid } from './uuid.ts'

const USER_CODE_RE = /^[BCDFGHJKLMNPQRSTVWXZ2-9]{8}$/
const NODE_TOKEN_RE = /^dmb_[A-Za-z0-9_-]{43}$/
const DEVICE_CODE_RE = /^dmd_[A-Za-z0-9_-]{43}$/
const ISO_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/
const SHA256_RE = /^[a-f0-9]{64}$/
const KB_TOKEN_RE = /^dmk_[A-Za-z0-9_-]{43}$/
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/
const SEMVER_RE = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/
const PLATFORM = new Set(['tiktok_us', 'amazon_us', 'noon_ksa', 'dtc'])
const REGION_RE = /^[A-Z]{2}$/
const CURRENCY_RE = /^[A-Z]{3}$/
const TASK_STATUS = new Set(['todo', 'running', 'awaiting_approval', 'done', 'failed', 'cancelled'])
const PROGRESS_TASK_STATUS = new Set(['todo', 'running', 'awaiting_approval', 'done', 'failed'])
const APPROVAL_STATUS = new Set(['pending', 'approved', 'rejected', 'expired'])

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function assertExactKeys(value: Record<string, unknown>, keys: string[], label: string): void {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i])) {
    throw Object.assign(new Error(`${label} has unexpected fields`), { code: 'invalid_params' })
  }
}

export function assertString(value: unknown, label: string, max = 300): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) {
    throw Object.assign(new Error(`${label} is invalid`), { code: 'invalid_params' })
  }
  return value
}

function fail(message: string): never {
  throw Object.assign(new Error(message), { code: 'invalid_params' })
}

export function assertUuid(value: unknown, label: string): string {
  if (!isStrictUuid(value)) fail(`${label} is not a UUID`)
  return value
}

export function assertIsoTime(value: unknown, label: string): string {
  const text = assertString(value, label, 64)
  if (!ISO_TIME_RE.test(text)) fail(`${label} is not an ISO time`)
  return text
}

export function assertUserCode(value: unknown): string {
  if (typeof value !== 'string' || !USER_CODE_RE.test(value)) fail('userCode is invalid')
  return value
}

export function parseReviewOpenInput(input: unknown): { approvalId: string } {
  if (!isPlainObject(input)) {
    throw Object.assign(new Error('review.open input must be an object'), { code: 'invalid_params' })
  }
  assertExactKeys(input, ['approvalId'], 'review.open')
  return { approvalId: assertUuid(input.approvalId, 'approvalId') }
}

export function parseSyncConnectInput(input: unknown): { storeId?: string } {
  if (input === undefined || input === null) return {}
  if (!isPlainObject(input)) fail('sync.connect input must be an object')
  const keys = Object.keys(input)
  if (keys.length === 0) return {}
  assertExactKeys(input, ['storeId'], 'sync.connect')
  return { storeId: assertUuid(input.storeId, 'storeId') }
}

export function parseStoreSelectInput(input: unknown): { storeId: string } {
  if (!isPlainObject(input)) fail('store.select input must be an object')
  assertExactKeys(input, ['storeId'], 'store.select')
  return { storeId: assertUuid(input.storeId, 'storeId') }
}

export type ApprovalRes = {
  approvalId: string
  status: 'pending'
  expiresAt: string
  approvalUrl: string
}

export function parseApprovalRes(value: unknown): ApprovalRes {
  if (!isPlainObject(value)) {
    throw Object.assign(new Error('ApprovalRes must be an object'), { code: 'invalid_params' })
  }
  assertExactKeys(value, ['approvalId', 'status', 'expiresAt', 'approvalUrl'], 'ApprovalRes')
  if (value.status !== 'pending') {
    throw Object.assign(new Error('ApprovalRes.status must be pending'), { code: 'invalid_params' })
  }
  return {
    approvalId: assertUuid(value.approvalId, 'approvalId'),
    status: 'pending',
    expiresAt: assertIsoTime(value.expiresAt, 'expiresAt'),
    approvalUrl: assertString(value.approvalUrl, 'approvalUrl', 500)
  }
}

export type SnapshotHeldItem = {
  taskId: string
  claimEpoch: number
  status: string
  cancelRequested: boolean
  approval: {
    approvalId: string
    status: 'pending' | 'approved' | 'rejected' | 'expired'
    toolFingerprint: string
    payloadSha256: string
  } | null
}

export function parseSnapshotHeld(value: unknown): SnapshotHeldItem[] {
  if (!Array.isArray(value) || value.length > 50) fail('held is invalid')
  return value.map((item) => {
    if (!isPlainObject(item)) fail('held item is invalid')
    assertExactKeys(item, ['taskId', 'claimEpoch', 'status', 'cancelRequested', 'approval'], 'held item')
    if (typeof item.claimEpoch !== 'number' || !Number.isInteger(item.claimEpoch) || item.claimEpoch < 1) {
      fail('claimEpoch is invalid')
    }
    if (typeof item.status !== 'string' || !TASK_STATUS.has(item.status)) fail('held status is invalid')
    if (typeof item.cancelRequested !== 'boolean') fail('cancelRequested is invalid')
    let approval: SnapshotHeldItem['approval'] = null
    if (item.approval !== null) {
      if (!isPlainObject(item.approval)) fail('held approval is invalid')
      assertExactKeys(
        item.approval,
        ['approvalId', 'status', 'toolFingerprint', 'payloadSha256'],
        'held approval'
      )
      if (typeof item.approval.status !== 'string' || !APPROVAL_STATUS.has(item.approval.status)) {
        fail('held approval status is invalid')
      }
      approval = {
        approvalId: assertUuid(item.approval.approvalId, 'approvalId'),
        status: item.approval.status as NonNullable<SnapshotHeldItem['approval']>['status'],
        toolFingerprint: assertSha256(item.approval.toolFingerprint, 'toolFingerprint'),
        payloadSha256: assertSha256(item.approval.payloadSha256, 'payloadSha256')
      }
    }
    return {
      taskId: assertUuid(item.taskId, 'taskId'),
      claimEpoch: item.claimEpoch,
      status: item.status,
      cancelRequested: item.cancelRequested,
      approval
    }
  })
}

export type BootstrapBot = {
  botId: string
  slug: string
  displayName: string
  orcaBotName: string
  skills: { slug: string; version: string; sha256: string }[]
  kbFolderPaths: string[]
}

export type BootstrapSnapshot = {
  notModified: boolean
  storeId: string
  configVersion: number
  bots: BootstrapBot[]
  skillCount: number
  knowledgeAuthorized: boolean
  knowledgeExpiresAt: string | null
  teamManifest?: TeamBotManifestItem[]
}

export function parseBootstrapSnapshot(value: unknown, expectedStoreId: string): BootstrapSnapshot {
  if (!isPlainObject(value)) fail('BootstrapRes must be an object')
  if (value.notModified === true) {
    assertExactKeys(value, ['notModified', 'configVersion'], 'BootstrapRes.notModified')
    if (typeof value.configVersion !== 'number' || !Number.isInteger(value.configVersion)) {
      fail('configVersion is invalid')
    }
    return {
      notModified: true,
      storeId: expectedStoreId,
      configVersion: value.configVersion,
      bots: [],
      skillCount: 0,
      knowledgeAuthorized: false,
      knowledgeExpiresAt: null
    }
  }
  assertExactKeys(
    value,
    ['notModified', 'storeId', 'configVersion', 'store', 'bots', 'provisioning', 'kbCredential', 'sync'],
    'BootstrapRes'
  )
  if (value.notModified !== false) fail('notModified is invalid')
  const storeId = assertUuid(value.storeId, 'storeId')
  if (storeId !== expectedStoreId) fail('bootstrap storeId does not match the current store')
  if (typeof value.configVersion !== 'number' || !Number.isInteger(value.configVersion)) {
    fail('configVersion is invalid')
  }
  parseAllowedStore(value.store)
  if (!Array.isArray(value.bots) || value.bots.length > 50) fail('bots is invalid')
  const skillSlugs = new Set<string>()
  const bots = value.bots.map((bot) => {
    if (!isPlainObject(bot)) fail('bot is invalid')
    if (!Array.isArray(bot.skills) || bot.skills.length > 50) fail('bot skills is invalid')
    const skills = bot.skills.map((skill) => {
      if (!isPlainObject(skill)) fail('skill is invalid')
      assertExactKeys(skill, ['slug', 'version', 'sha256'], 'skill')
      const slug = assertString(skill.slug, 'slug', 64)
      const version = assertString(skill.version, 'version', 64)
      if (!SLUG_RE.test(slug) || !SEMVER_RE.test(version)) fail('skill is invalid')
      skillSlugs.add(slug)
      return { slug, version, sha256: assertSha256(skill.sha256, 'sha256') }
    })
    if (!isPlainObject(bot.kbScope) || !Array.isArray(bot.kbScope.folderPaths)) fail('kbScope is invalid')
    return {
      botId: assertUuid(bot.botId, 'botId'),
      slug: assertString(bot.slug, 'slug', 64),
      displayName: assertString(bot.displayName, 'displayName', 40),
      orcaBotName: assertString(bot.orcaBotName, 'orcaBotName', 48),
      skills,
      kbFolderPaths: bot.kbScope.folderPaths.map((path) => assertString(path, 'folderPath', 200))
    }
  })
  if (!isPlainObject(value.kbCredential)) fail('kbCredential is invalid')
  if (typeof value.kbCredential.token !== 'string' || !KB_TOKEN_RE.test(value.kbCredential.token)) {
    fail('kbCredential is invalid')
  }
  const knowledgeExpiresAt = assertIsoTime(value.kbCredential.expiresAt, 'kbCredential.expiresAt')
  if (!isPlainObject(value.kbCredential.scope)) fail('kbCredential.scope is invalid')
  if (assertUuid(value.kbCredential.scope.storeId, 'kbCredential.scope.storeId') !== storeId) {
    fail('kbCredential store does not match the current store')
  }
  if (!isPlainObject(value.sync)) fail('sync is invalid')
  return {
    notModified: false,
    storeId,
    configVersion: value.configVersion,
    bots,
    skillCount: skillSlugs.size,
    knowledgeAuthorized: Date.parse(knowledgeExpiresAt) > Date.now(),
    knowledgeExpiresAt
  }
}

export type AllowedStore = {
  storeId: string
  name: string
  platform: 'tiktok_us' | 'amazon_us' | 'noon_ksa' | 'dtc'
  region: string
  currency: string
  timezone: string
}

export function parseAllowedStore(value: unknown): AllowedStore {
  if (!isPlainObject(value)) fail('AllowedStore must be an object')
  assertExactKeys(value, ['storeId', 'name', 'platform', 'region', 'currency', 'timezone'], 'AllowedStore')
  const platform = assertString(value.platform, 'platform', 32)
  if (!PLATFORM.has(platform)) fail('platform is invalid')
  const region = assertString(value.region, 'region', 2)
  const currency = assertString(value.currency, 'currency', 3)
  if (!REGION_RE.test(region) || !CURRENCY_RE.test(currency)) fail('region or currency is invalid')
  return {
    storeId: assertUuid(value.storeId, 'storeId'),
    name: assertString(value.name, 'name', 80),
    platform: platform as AllowedStore['platform'],
    region,
    currency,
    timezone: assertString(value.timezone, 'timezone', 64)
  }
}

export const TEAM_ROLE_GROUPS = ['统筹', '运营', '支持'] as const
export const TEAM_AGENTS = ['antigravity', 'claude', 'codex', 'other'] as const
export type TeamBotSkillRef = {
  slug: string
  version: string
  bundleSha256: string
  skillMdSha256: string
}
export type TeamBotManifestItem = {
  botId: string
  slug: string
  name: string
  displayName: string
  roleGroup: (typeof TEAM_ROLE_GROUPS)[number]
  purpose: string
  recommendedAgent: (typeof TEAM_AGENTS)[number]
  skills: TeamBotSkillRef[]
}

export function parseTeamManifestItem(value: unknown): TeamBotManifestItem {
  if (!isPlainObject(value)) fail('teamManifest item must be an object')
  assertExactKeys(
    value,
    ['botId', 'slug', 'name', 'displayName', 'roleGroup', 'purpose', 'recommendedAgent', 'skills'],
    'teamManifest item'
  )
  const roleGroup = assertString(value.roleGroup, 'roleGroup', 8)
  if (!(TEAM_ROLE_GROUPS as readonly string[]).includes(roleGroup)) fail('roleGroup is invalid')
  const recommendedAgent = assertString(value.recommendedAgent, 'recommendedAgent', 16)
  if (!(TEAM_AGENTS as readonly string[]).includes(recommendedAgent)) fail('recommendedAgent is invalid')
  const purpose = assertString(value.purpose, 'purpose', 160)
  if (/[\u0000-\u001f\u007f]/.test(purpose)) fail('purpose is invalid')
  if (!Array.isArray(value.skills) || value.skills.length > 50) fail('teamManifest skills is invalid')
  return {
    botId: assertUuid(value.botId, 'botId'),
    slug: assertSlug(value.slug, 'slug'),
    name: assertBotName(value.name, 'name'),
    displayName: assertString(value.displayName, 'displayName', 40),
    roleGroup: roleGroup as TeamBotManifestItem['roleGroup'],
    purpose,
    recommendedAgent: recommendedAgent as TeamBotManifestItem['recommendedAgent'],
    skills: value.skills.map((skill) => {
      if (!isPlainObject(skill)) fail('teamManifest skill is invalid')
      assertExactKeys(skill, ['slug', 'version', 'bundleSha256', 'skillMdSha256'], 'teamManifest skill')
      const version = assertString(skill.version, 'version', 64)
      if (!SEMVER_RE.test(version)) fail('version is invalid')
      return {
        slug: assertSlug(skill.slug, 'slug'),
        version,
        bundleSha256: assertSha256(skill.bundleSha256, 'bundleSha256'),
        skillMdSha256: assertSha256(skill.skillMdSha256, 'skillMdSha256')
      }
    })
  }
}

export function parseTeamManifest(value: unknown): TeamBotManifestItem[] {
  if (!Array.isArray(value) || value.length > 64) fail('teamManifest is invalid')
  return value.map(parseTeamManifestItem)
}

export type RegisterPending = {
  status: 'device_pending'
  deviceCode: string
  userCode: string
  verificationUrl: string
  intervalSec: 5
  expiresAt: string
}

export type RegisterRegistered = {
  status: 'registered'
  nodeId: string
  nodeToken?: string
  tenant: { id: string; name: string }
  allowedStores: AllowedStore[]
  heartbeatIntervalSec: 30
  leaseSec: 300
  protocolVersion: 1
  wsUrl: string
}

export function parseRegisterPending(value: unknown): RegisterPending {
  if (!isPlainObject(value)) fail('RegisterRes must be an object')
  assertExactKeys(
    value,
    ['status', 'deviceCode', 'userCode', 'verificationUrl', 'intervalSec', 'expiresAt'],
    'RegisterRes.device_pending'
  )
  if (value.status !== 'device_pending') fail('RegisterRes.status must be device_pending')
  if (typeof value.deviceCode !== 'string' || !DEVICE_CODE_RE.test(value.deviceCode)) fail('deviceCode is invalid')
  if (value.intervalSec !== 5) fail('intervalSec must be 5')
  return {
    status: 'device_pending',
    deviceCode: value.deviceCode,
    userCode: assertUserCode(value.userCode),
    verificationUrl: assertString(value.verificationUrl, 'verificationUrl', 500),
    intervalSec: 5,
    expiresAt: assertIsoTime(value.expiresAt, 'expiresAt')
  }
}

export type RegisterPollStatus =
  | { status: 'pending' }
  | { status: 'denied' }
  | { status: 'expired' }
  | RegisterRegistered

export function parseRegisterPoll(value: unknown): RegisterPollStatus {
  if (!isPlainObject(value)) fail('RegisterRes must be an object')
  if (value.status === 'pending' || value.status === 'denied' || value.status === 'expired') {
    assertExactKeys(value, ['status'], `RegisterRes.${value.status}`)
    return { status: value.status }
  }
  return parseRegisterRegistered(value)
}

export function parseRegisterRegistered(value: unknown): RegisterRegistered {
  if (!isPlainObject(value)) fail('RegisterRes must be an object')
  const keys = Object.keys(value)
  const required = [
    'status',
    'nodeId',
    'tenant',
    'allowedStores',
    'heartbeatIntervalSec',
    'leaseSec',
    'protocolVersion',
    'wsUrl'
  ]
  const allowed = new Set([...required, 'nodeToken'])
  if (keys.some((key) => !allowed.has(key)) || required.some((key) => !keys.includes(key))) {
    fail('RegisterRes.registered has unexpected fields')
  }
  if (value.status !== 'registered') fail('RegisterRes.status must be registered')
  if (value.heartbeatIntervalSec !== 30) fail('heartbeatIntervalSec must be 30')
  if (value.leaseSec !== 300) fail('leaseSec must be 300')
  if (value.protocolVersion !== 1) fail('protocolVersion must be 1')
  if (!isPlainObject(value.tenant)) fail('tenant is invalid')
  assertExactKeys(value.tenant, ['id', 'name'], 'tenant')
  if (!Array.isArray(value.allowedStores) || value.allowedStores.length > 200) fail('allowedStores is invalid')
  const registered: RegisterRegistered = {
    status: 'registered',
    nodeId: assertUuid(value.nodeId, 'nodeId'),
    tenant: {
      id: assertUuid(value.tenant.id, 'tenant.id'),
      name: assertString(value.tenant.name, 'tenant.name', 80)
    },
    allowedStores: value.allowedStores.map(parseAllowedStore),
    heartbeatIntervalSec: 30,
    leaseSec: 300,
    protocolVersion: 1,
    wsUrl: assertString(value.wsUrl, 'wsUrl', 500)
  }
  if (value.nodeToken !== undefined) {
    if (typeof value.nodeToken !== 'string' || !NODE_TOKEN_RE.test(value.nodeToken)) fail('nodeToken is invalid')
    registered.nodeToken = value.nodeToken
  }
  return registered
}

export function parseEmptyInput(input: unknown, label: string): void {
  if (input === undefined || input === null) return
  if (!isPlainObject(input) || Object.keys(input).length > 0) {
    throw Object.assign(new Error(`${label} takes no fields`), { code: 'invalid_params' })
  }
}

export function assertSha256(value: unknown, label: string): string {
  if (typeof value !== 'string' || !SHA256_RE.test(value)) fail(`${label} is invalid`)
  return value
}

const BOT_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,47}$/u
const FOLDER_RE = /^0[1-9]-[^/\\\u0000]{1,60}(\/[^/\\\u0000]{1,60}){0,4}$/
const TRIGGER = new Set(['manual', 'mention', 'schedule'])

export function assertSlug(value: unknown, label: string): string {
  const text = assertString(value, label, 63)
  if (!SLUG_RE.test(text)) fail(`${label} is invalid`)
  return text
}

export function assertBotName(value: unknown, label: string): string {
  const text = assertString(value, label, 48)
  if (!BOT_RE.test(text) || text.startsWith('-')) fail(`${label} is invalid`)
  return text
}

export function assertFolderPath(value: unknown, label: string): string {
  const text = assertString(value, label, 200)
  if (!FOLDER_RE.test(text) || text.split('/').some((segment) => segment === '.' || segment === '..')) {
    fail(`${label} is invalid`)
  }
  return text
}

export function assertKbToken(value: unknown, label: string): string {
  if (typeof value !== 'string' || !KB_TOKEN_RE.test(value)) fail(`${label} is invalid`)
  return value
}

export type BotSpec = {
  botId: string
  slug: string
  displayName: string
  orcaBotName: string
  rolePrompt: string
  skills: { slug: string; version: string; sha256: string }[]
  kbScope: { folderPaths: string[] }
  schedule: { cron: string; timezone: string } | null
  triggerModes: string[]
  riskPolicy: { highRiskTools: unknown[]; defaultUnknownTool: 'deny'; requireClaudeCodeForHighRisk: true }
  highRiskEligible: false
}

export type BootstrapModified = {
  notModified: false
  storeId: string
  configVersion: number
  store: AllowedStore
  bots: BotSpec[]
  provisioning: { create: string[]; update: string[]; retire: string[] }
  kbCredential: {
    token: string
    expiresAt: string
    scope: { storeId: string; folderPaths: string[] }
    searchUrl: string
  }
  sync: { edgeSessionCapture: string; knowledgeWriteback: 'proposal'; conflictPolicy: 'cloud_wins' }
}

export type BootstrapRes = { notModified: true; configVersion: number } | BootstrapModified

function parseBotSpec(value: unknown): BotSpec {
  if (!isPlainObject(value)) fail('BotSpec must be an object')
  assertExactKeys(
    value,
    [
      'botId',
      'slug',
      'displayName',
      'orcaBotName',
      'rolePrompt',
      'skills',
      'kbScope',
      'schedule',
      'triggerModes',
      'riskPolicy',
      'highRiskEligible'
    ],
    'BotSpec'
  )
  if (!Array.isArray(value.skills) || value.skills.length > 50) fail('skills is invalid')
  if (!isPlainObject(value.kbScope)) fail('kbScope is invalid')
  assertExactKeys(value.kbScope, ['folderPaths'], 'kbScope')
  if (!Array.isArray(value.kbScope.folderPaths) || value.kbScope.folderPaths.length > 20) fail('folderPaths is invalid')
  if (value.schedule !== null) {
    if (!isPlainObject(value.schedule)) fail('schedule is invalid')
    assertExactKeys(value.schedule, ['cron', 'timezone'], 'schedule')
  }
  if (!Array.isArray(value.triggerModes) || value.triggerModes.length > 3) fail('triggerModes is invalid')
  if (typeof value.highRiskEligible !== 'boolean') fail('highRiskEligible is invalid')
  const riskPolicy = parseRiskPolicy(value.riskPolicy)
  if (typeof value.rolePrompt !== 'string' || value.rolePrompt.length > 32_000) fail('rolePrompt is invalid')
  return {
    botId: assertUuid(value.botId, 'botId'),
    slug: assertSlug(value.slug, 'slug'),
    displayName: assertString(value.displayName, 'displayName', 40),
    orcaBotName: assertBotName(value.orcaBotName, 'orcaBotName'),
    rolePrompt: value.rolePrompt,
    skills: value.skills.map((item) => {
      if (!isPlainObject(item)) fail('skill binding is invalid')
      assertExactKeys(item, ['slug', 'version', 'sha256'], 'skill binding')
      const version = assertString(item.version, 'version', 64)
      if (!SEMVER_RE.test(version)) fail('version is invalid')
      return { slug: assertSlug(item.slug, 'slug'), version, sha256: assertSha256(item.sha256, 'sha256') }
    }),
    kbScope: { folderPaths: value.kbScope.folderPaths.map((path) => assertFolderPath(path, 'folderPath')) },
    schedule:
      value.schedule === null
        ? null
        : {
            cron: assertString((value.schedule as { cron: unknown }).cron, 'cron', 64),
            timezone: assertString((value.schedule as { timezone: unknown }).timezone, 'timezone', 64)
          },
    triggerModes: value.triggerModes.map((mode) => {
      if (typeof mode !== 'string' || !TRIGGER.has(mode)) fail('triggerMode is invalid')
      return mode
    }),
    riskPolicy,
    highRiskEligible: false
  }
}

export function parseBootstrapResV1(value: unknown): BootstrapRes {
  if (!isPlainObject(value)) fail('BootstrapRes must be an object')
  if (value.notModified === true) {
    assertExactKeys(value, ['notModified', 'configVersion'], 'BootstrapRes.notModified')
    if (typeof value.configVersion !== 'number' || !Number.isInteger(value.configVersion)) fail('configVersion is invalid')
    return { notModified: true, configVersion: value.configVersion }
  }
  assertExactKeys(
    value,
    ['notModified', 'storeId', 'configVersion', 'store', 'bots', 'provisioning', 'kbCredential', 'sync'],
    'BootstrapRes'
  )
  if (value.notModified !== false) fail('notModified is invalid')
  if (typeof value.configVersion !== 'number' || !Number.isInteger(value.configVersion)) fail('configVersion is invalid')
  if (!Array.isArray(value.bots) || value.bots.length > 50) fail('bots is invalid')
  if (!isPlainObject(value.provisioning)) fail('provisioning is invalid')
  assertExactKeys(value.provisioning, ['create', 'update', 'retire'], 'provisioning')
  if (!isPlainObject(value.kbCredential)) fail('kbCredential is invalid')
  assertExactKeys(value.kbCredential, ['token', 'expiresAt', 'scope', 'searchUrl'], 'kbCredential')
  if (!isPlainObject(value.kbCredential.scope)) fail('kbCredential.scope is invalid')
  assertExactKeys(value.kbCredential.scope, ['storeId', 'folderPaths'], 'kbCredential.scope')
  if (!Array.isArray(value.kbCredential.scope.folderPaths) || value.kbCredential.scope.folderPaths.length > 100) {
    fail('kbCredential.scope.folderPaths is invalid')
  }
  if (!isPlainObject(value.sync)) fail('sync is invalid')
  assertExactKeys(value.sync, ['edgeSessionCapture', 'knowledgeWriteback', 'conflictPolicy'], 'sync')
  if (value.sync.knowledgeWriteback !== 'proposal') fail('knowledgeWriteback is invalid')
  if (value.sync.conflictPolicy !== 'cloud_wins') fail('conflictPolicy is invalid')
  const names = (list: unknown, label: string): string[] => {
    if (!Array.isArray(list) || list.length > 50) fail(`${label} is invalid`)
    return list.map((name) => assertBotName(name, label))
  }
  return {
    notModified: false,
    storeId: assertUuid(value.storeId, 'storeId'),
    configVersion: value.configVersion,
    store: parseAllowedStore(value.store),
    bots: value.bots.map(parseBotSpec),
    provisioning: {
      create: names(value.provisioning.create, 'provisioning.create'),
      update: names(value.provisioning.update, 'provisioning.update'),
      retire: names(value.provisioning.retire, 'provisioning.retire')
    },
    kbCredential: {
      token: assertKbToken(value.kbCredential.token, 'kbCredential.token'),
      expiresAt: assertIsoTime(value.kbCredential.expiresAt, 'kbCredential.expiresAt'),
      scope: {
        storeId: assertUuid(value.kbCredential.scope.storeId, 'kbCredential.scope.storeId'),
        folderPaths: value.kbCredential.scope.folderPaths.map((path) => assertFolderPath(path, 'folderPath'))
      },
      searchUrl: assertString(value.kbCredential.searchUrl, 'searchUrl', 500)
    },
    sync: {
      edgeSessionCapture: assertString(value.sync.edgeSessionCapture, 'edgeSessionCapture', 16),
      knowledgeWriteback: 'proposal',
      conflictPolicy: 'cloud_wins'
    }
  }
}

export function parseBootstrapRes(value: unknown): BootstrapRes
export function parseBootstrapRes(value: unknown, expectedStoreId: string): BootstrapSnapshot
export function parseBootstrapRes(value: unknown, expectedStoreId?: string): BootstrapRes | BootstrapSnapshot {
  if (isPlainObject(value) && value.contractVersion === 2 && isPlainObject(value.result)) {
    const v2 = parseBootstrapResV2(value, expectedStoreId)
    if (typeof expectedStoreId === 'string') {
      const snapshot = parseBootstrapSnapshot(value.result, expectedStoreId)
      snapshot.teamManifest = v2.teamManifest
      return snapshot
    }
    return v2.result
  }
  if (typeof expectedStoreId === 'string') return parseBootstrapSnapshot(value, expectedStoreId)
  return parseBootstrapResV1(value)
}

export type BootstrapResV2 = {
  result: BootstrapRes
  teamManifest: TeamBotManifestItem[]
}

export function parseBootstrapResV2(value: unknown, expectedStoreId?: string): BootstrapResV2 {
  if (!isPlainObject(value)) fail('BootstrapResV2 must be an object')
  const allowed = ['contractVersion', 'result', 'skillDistribution', 'policy', 'teamManifest']
  const keys = Object.keys(value)
  if (keys.some((key) => !allowed.includes(key))) fail('BootstrapResV2 has unexpected fields')
  for (const key of ['contractVersion', 'result', 'skillDistribution', 'policy']) {
    if (!(key in value)) fail(`BootstrapResV2.${key} is missing`)
  }
  if (value.contractVersion !== 2) fail('contractVersion must be 2')
  if (!Array.isArray(value.skillDistribution)) fail('skillDistribution is invalid')
  if (!isPlainObject(value.policy)) fail('policy is invalid')
  if (expectedStoreId !== undefined && isPlainObject(value.result) && value.result.notModified !== true) {
    const storeId = assertUuid(value.result.storeId, 'storeId')
    if (storeId !== expectedStoreId) fail('bootstrap storeId does not match the current store')
  }
  const result = parseBootstrapResV1(value.result)
  const teamManifest = value.teamManifest === undefined ? [] : parseTeamManifest(value.teamManifest)
  return { result, teamManifest }
}

export type ClaimRiskPolicy = {
  highRiskTools: unknown[]
  defaultUnknownTool: 'deny'
  requireClaudeCodeForHighRisk: true
}

export type ClaimDesignatedPost = {
  targetBotSlug?: string
  targetBotId?: string
  coordinatorBotSlug?: string
}

export type ClaimedTask = {
  taskId: string
  storeId: string
  botId: string
  targetOrcaBot: string
  claimEpoch: number
  leaseExpiresAt: string
  title: string
  instruction: string
  riskPolicy: ClaimRiskPolicy
  designatedPost: ClaimDesignatedPost
}

function parseRiskPolicy(value: unknown): ClaimRiskPolicy {
  if (!isPlainObject(value)) fail('riskPolicy is invalid')
  assertExactKeys(value, ['highRiskTools', 'defaultUnknownTool', 'requireClaudeCodeForHighRisk'], 'riskPolicy')
  if (!Array.isArray(value.highRiskTools) || value.highRiskTools.length > 200) {
    fail('riskPolicy.highRiskTools is invalid')
  }
  if (value.defaultUnknownTool !== 'deny') fail('defaultUnknownTool must stay deny')
  if (value.requireClaudeCodeForHighRisk !== true) fail('requireClaudeCodeForHighRisk must stay true')
  return {
    highRiskTools: value.highRiskTools,
    defaultUnknownTool: 'deny',
    requireClaudeCodeForHighRisk: true
  }
}

function parseDesignatedPost(value: unknown): ClaimDesignatedPost {
  if (!isPlainObject(value)) fail('inputPayload is invalid')
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > 65_536) fail('inputPayload is invalid')
  const designated: ClaimDesignatedPost = {}
  if ('targetBotSlug' in value) designated.targetBotSlug = assertSlug(value.targetBotSlug, 'targetBotSlug')
  if ('targetBotId' in value) designated.targetBotId = assertUuid(value.targetBotId, 'targetBotId')
  if ('coordinatorBotSlug' in value) {
    designated.coordinatorBotSlug = assertSlug(value.coordinatorBotSlug, 'coordinatorBotSlug')
  }
  return designated
}

export type ClaimRes = {
  task: ClaimedTask | null
  held: { taskId: string; claimEpoch: number; status: string }[]
  contractVersion?: string | number
  policy?: Record<string, unknown> | null
}

export function parseClaimRes(value: unknown): ClaimRes {
  if (!isPlainObject(value)) fail('ClaimRes must be an object')
  const allowedKeys = ['task', 'held', 'contractVersion', 'policy']
  const actualKeys = Object.keys(value)
  if (actualKeys.some((key) => !allowedKeys.includes(key))) fail('ClaimRes has unexpected fields')
  if (!('task' in value) || !('held' in value)) fail('ClaimRes is missing required fields')
  let contractVersion: string | number | undefined
  if (value.contractVersion !== undefined) {
    if (typeof value.contractVersion !== 'string' && typeof value.contractVersion !== 'number') {
      fail('contractVersion is invalid')
    }
    if (typeof value.contractVersion === 'number' && !Number.isFinite(value.contractVersion)) {
      fail('contractVersion is invalid')
    }
    contractVersion = value.contractVersion
  }
  let policy: Record<string, unknown> | null | undefined
  if (value.policy !== undefined) {
    if (value.policy === null) policy = null
    else if (isPlainObject(value.policy)) policy = value.policy
    else fail('policy is invalid')
  }
  // ClaimResV2 mirrors ClaimRes.extend({contractVersion, policy}); `held`
  // remains the strict v1 array. Tolerate an explicit boolean `false` as the
  // "no held tasks" shorthand used by some v2 responses.
  const rawHeld = value.held
  if (rawHeld !== false && (!Array.isArray(rawHeld) || rawHeld.length > 50)) fail('held is invalid')
  const held = rawHeld === false
    ? []
    : rawHeld.map((item) => {
        if (!isPlainObject(item)) fail('held item is invalid')
        assertExactKeys(item, ['taskId', 'claimEpoch', 'status'], 'held')
        if (typeof item.claimEpoch !== 'number' || !Number.isInteger(item.claimEpoch) || item.claimEpoch < 1) {
          fail('claimEpoch is invalid')
        }
        if (typeof item.status !== 'string' || !TASK_STATUS.has(item.status)) fail('status is invalid')
        return { taskId: assertUuid(item.taskId, 'taskId'), claimEpoch: item.claimEpoch, status: item.status }
      })
  const extras: Pick<ClaimRes, 'contractVersion' | 'policy'> = {}
  if (contractVersion !== undefined) extras.contractVersion = contractVersion
  if (policy !== undefined) extras.policy = policy
  if (value.task === null) return { task: null, held, ...extras }
  if (!isPlainObject(value.task)) fail('task is invalid')
  const task = value.task
  if (typeof task.claimEpoch !== 'number' || !Number.isInteger(task.claimEpoch) || task.claimEpoch < 1) {
    fail('claimEpoch is invalid')
  }
  return {
    task: {
      taskId: assertUuid(task.taskId, 'taskId'),
      storeId: assertUuid(task.storeId, 'storeId'),
      botId: assertUuid(task.botId, 'botId'),
      targetOrcaBot: assertBotName(task.targetOrcaBot, 'targetOrcaBot'),
      claimEpoch: task.claimEpoch,
      leaseExpiresAt: assertIsoTime(task.leaseExpiresAt, 'leaseExpiresAt'),
      title: assertString(task.title, 'title', 200),
      instruction:
        typeof task.instruction === 'string' && task.instruction.length <= 8_000 ? task.instruction : fail('instruction is invalid'),
      riskPolicy: parseRiskPolicy(task.riskPolicy),
      designatedPost: parseDesignatedPost(task.inputPayload)
    },
    held,
    ...extras
  }
}

export type ResolveChangedSkill = {
  slug: string
  version: string
  sha256: string
  downloadUrl: string
  expiresAt: string
  layer?: 'official' | 'private'
  skillMd?: string
  skillMdSha256?: string
  bundleSha256?: string
}
export type ResolveRes = {
  changed: ResolveChangedSkill[]
  removed: string[]
  unchanged: number
}

export type ResolveResV2 = {
  changed: ResolveChangedSkill[]
  removed: { slug: string; layer: 'official' | 'private'; reason: 'unbound' | 'revoked' | 'missing' }[]
  unchanged: number
  unchangedByLayer: { official: number; private: number }
}

export function parseResolveResV2(value: unknown): ResolveResV2 {
  if (!isPlainObject(value)) fail('ResolveResV2 must be an object')
  assertExactKeys(
    value,
    ['contractVersion', 'changed', 'removed', 'unchanged', 'unchangedByLayer'],
    'ResolveResV2'
  )
  if (value.contractVersion !== 2) fail('contractVersion must be 2')
  if (!Array.isArray(value.changed) || value.changed.length > 200) fail('changed is invalid')
  if (!Array.isArray(value.removed) || value.removed.length > 200) fail('removed is invalid')
  if (typeof value.unchanged !== 'number' || !Number.isInteger(value.unchanged) || value.unchanged < 0) {
    fail('unchanged is invalid')
  }
  if (!isPlainObject(value.unchangedByLayer)) fail('unchangedByLayer is invalid')
  assertExactKeys(value.unchangedByLayer, ['official', 'private'], 'unchangedByLayer')
  const layerCounts = value.unchangedByLayer as { official?: unknown; private?: unknown }
  for (const count of [layerCounts.official, layerCounts.private]) {
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) fail('unchangedByLayer is invalid')
  }
  return {
    changed: value.changed.map((item) => {
      if (!isPlainObject(item)) fail('changed skill is invalid')
      const version = assertString(item.version, 'version', 64)
      if (!SEMVER_RE.test(version)) fail('version is invalid')
      const layer = item.layer
      if (layer !== 'official' && layer !== 'private') fail('layer is invalid')
      const hasMd = item.skillMd !== undefined
      const hasMdSha = item.skillMdSha256 !== undefined
      if (hasMd !== hasMdSha) fail('skillMd and skillMdSha256 must be provided together')
      let skillMd: string | undefined
      let skillMdSha256: string | undefined
      if (hasMd && hasMdSha) {
        if (typeof item.skillMd !== 'string' || item.skillMd.length < 1 || item.skillMd.length > 262_144) {
          fail('skillMd is invalid')
        }
        const bytes = Buffer.from(item.skillMd, 'utf8')
        if (bytes.length < 1 || bytes.length > 262_144) fail('skillMd is too large')
        skillMd = item.skillMd
        skillMdSha256 = assertSha256(item.skillMdSha256, 'skillMdSha256')
        const digest = createHash('sha256').update(bytes).digest('hex')
        if (digest !== skillMdSha256) fail('skillMd sha256 does not match')
      }
      return {
        slug: assertSlug(item.slug, 'slug'),
        version,
        sha256: assertSha256(item.sha256, 'sha256'),
        downloadUrl: assertString(item.downloadUrl, 'downloadUrl', 500),
        expiresAt: assertIsoTime(item.expiresAt, 'expiresAt'),
        layer,
        ...(skillMd !== undefined ? { skillMd, skillMdSha256 } : {}),
        bundleSha256: assertSha256(item.sha256, 'sha256')
      }
    }),
    removed: value.removed.map((item) => {
      if (!isPlainObject(item)) fail('removed skill is invalid')
      assertExactKeys(item, ['slug', 'layer', 'reason'], 'removed skill')
      if (item.layer !== 'official' && item.layer !== 'private') fail('removed layer is invalid')
      if (item.reason !== 'unbound' && item.reason !== 'revoked' && item.reason !== 'missing') {
        fail('removed reason is invalid')
      }
      return {
        slug: assertSlug(item.slug, 'slug'),
        layer: item.layer,
        reason: item.reason
      }
    }),
    unchanged: value.unchanged,
    unchangedByLayer: {
      official: layerCounts.official as number,
      private: layerCounts.private as number
    }
  }
}

export function parseResolveRes(value: unknown): ResolveRes {
  if (!isPlainObject(value)) fail('ResolveRes must be an object')
  if (value.contractVersion === 2) {
    const v2 = parseResolveResV2(value)
    return {
      changed: v2.changed,
      removed: v2.removed.map((item) => item.slug),
      unchanged: v2.unchanged
    }
  }
  assertExactKeys(value, ['changed', 'removed', 'unchanged'], 'ResolveRes')
  if (!Array.isArray(value.changed) || value.changed.length > 200) fail('changed is invalid')
  if (!Array.isArray(value.removed) || value.removed.length > 200) fail('removed is invalid')
  if (typeof value.unchanged !== 'number' || !Number.isInteger(value.unchanged) || value.unchanged < 0) {
    fail('unchanged is invalid')
  }
  return {
    changed: value.changed.map((item) => {
      if (!isPlainObject(item)) fail('changed skill is invalid')
      const version = assertString(item.version, 'version', 64)
      if (!SEMVER_RE.test(version)) fail('version is invalid')
      return {
        slug: assertSlug(item.slug, 'slug'),
        version,
        sha256: assertSha256(item.sha256, 'sha256'),
        downloadUrl: assertString(item.downloadUrl, 'downloadUrl', 500),
        expiresAt: assertIsoTime(item.expiresAt, 'expiresAt')
      }
    }),
    removed: value.removed.map((slug) => assertSlug(slug, 'removed')),
    unchanged: value.unchanged
  }
}

export type SearchRes = {
  results: { chunkId: string; title: string; snippet: string; folderPath: string }[]
  tookMs: number
}

export function parseSearchRes(value: unknown): SearchRes {
  if (!isPlainObject(value)) fail('SearchRes must be an object')
  assertExactKeys(value, ['results', 'tookMs'], 'SearchRes')
  if (!Array.isArray(value.results) || value.results.length > 20) fail('results is invalid')
  if (typeof value.tookMs !== 'number' || !Number.isInteger(value.tookMs) || value.tookMs < 0) fail('tookMs is invalid')
  return {
    tookMs: value.tookMs,
    results: value.results.map((item) => {
      if (!isPlainObject(item)) fail('search hit is invalid')
      return {
        chunkId: assertUuid(item.chunkId, 'chunkId'),
        title: assertString(item.title, 'title', 200),
        snippet: typeof item.snippet === 'string' && item.snippet.length <= 1200 ? item.snippet : fail('snippet is invalid'),
        folderPath: assertFolderPath(item.folderPath, 'folderPath')
      }
    })
  }
}

const PROGRESS_APPROVAL_STATUS = new Set(['pending', 'approved', 'rejected', 'expired'])
const RECOVERY_APPROVAL_STATUS = new Set(['pending', 'approved', 'rejected', 'expired', 'superseded'])
const EXECUTION_STATE = new Set([
  'not_executed',
  'awaiting_confirmation',
  'dry_run_confirmed',
  'rejected',
  'expired',
  'superseded'
])

export type ProgressPendingApproval = {
  approvalId: string
  status: string
  toolFingerprint: string
  payloadSha256: string
  comment: string | null
}

export type ProgressRecoveryInfo = {
  approvalId: string
  status: string
  executionState: string
  confirmationRequired: boolean
  autoExecute: false
  draftOnly: true
  dryRun: true
  executed: false
  payloadSha256: string
  toolFingerprint: string
  claimEpoch: number
  decidedAt: string | null
  decisionExpiresAt: string | null
  consumedAt: string | null
  recoveredAt: string | null
  recoveryMs: number | null
  decisionSignature: string | null
  kid: string | null
}

export type ProgressRes = {
  contractVersion: 2
  leaseExpiresAt: string
  taskStatus: string
  cancelRequested: boolean
  pendingApproval: ProgressPendingApproval | null
  recovery: ProgressRecoveryInfo | null
  draftOnly: true
}

function parseNullableIso(value: unknown, label: string): string | null {
  if (value === null) return null
  return assertIsoTime(value, label)
}

function parseProgressPendingApproval(value: unknown): ProgressPendingApproval | null {
  if (value === null) return null
  if (!isPlainObject(value)) fail('pendingApproval is invalid')
  assertExactKeys(value, ['approvalId', 'status', 'toolFingerprint', 'payloadSha256', 'comment'], 'pendingApproval')
  if (typeof value.status !== 'string' || !PROGRESS_APPROVAL_STATUS.has(value.status)) fail('pendingApproval status is invalid')
  if (value.comment !== null && (typeof value.comment !== 'string' || value.comment.length > 1000)) {
    fail('pendingApproval comment is invalid')
  }
  return {
    approvalId: assertUuid(value.approvalId, 'approvalId'),
    status: value.status,
    toolFingerprint: assertSha256(value.toolFingerprint, 'toolFingerprint'),
    payloadSha256: assertSha256(value.payloadSha256, 'payloadSha256'),
    comment: value.comment
  }
}

function parseProgressRecovery(value: unknown): ProgressRecoveryInfo | null {
  if (value === null) return null
  if (!isPlainObject(value)) fail('recovery is invalid')
  assertExactKeys(
    value,
    [
      'approvalId',
      'status',
      'executionState',
      'confirmationRequired',
      'autoExecute',
      'draftOnly',
      'dryRun',
      'executed',
      'payloadSha256',
      'toolFingerprint',
      'claimEpoch',
      'decidedAt',
      'decisionExpiresAt',
      'consumedAt',
      'recoveredAt',
      'recoveryMs',
      'decisionSignature',
      'kid'
    ],
    'recovery'
  )
  if (typeof value.status !== 'string' || !RECOVERY_APPROVAL_STATUS.has(value.status)) fail('recovery status is invalid')
  if (typeof value.executionState !== 'string' || !EXECUTION_STATE.has(value.executionState)) {
    fail('recovery executionState is invalid')
  }
  if (typeof value.confirmationRequired !== 'boolean') fail('recovery confirmationRequired is invalid')
  if (value.autoExecute !== false) fail('recovery autoExecute must stay false')
  if (value.draftOnly !== true) fail('recovery draftOnly must stay true')
  if (value.dryRun !== true) fail('recovery dryRun must stay true')
  if (value.executed !== false) fail('recovery executed must stay false')
  if (typeof value.claimEpoch !== 'number' || !Number.isInteger(value.claimEpoch) || value.claimEpoch < 1) {
    fail('recovery claimEpoch is invalid')
  }
  if (value.recoveryMs !== null && (typeof value.recoveryMs !== 'number' || !Number.isInteger(value.recoveryMs) || value.recoveryMs < 0)) {
    fail('recovery recoveryMs is invalid')
  }
  if (value.decisionSignature !== null) assertSha256(value.decisionSignature, 'decisionSignature')
  if (value.kid !== null && (typeof value.kid !== 'string' || !/^[A-Za-z0-9._-]{1,32}$/.test(value.kid))) {
    fail('recovery kid is invalid')
  }
  return {
    approvalId: assertUuid(value.approvalId, 'approvalId'),
    status: value.status,
    executionState: value.executionState,
    confirmationRequired: value.confirmationRequired,
    autoExecute: false,
    draftOnly: true,
    dryRun: true,
    executed: false,
    payloadSha256: assertSha256(value.payloadSha256, 'payloadSha256'),
    toolFingerprint: assertSha256(value.toolFingerprint, 'toolFingerprint'),
    claimEpoch: value.claimEpoch,
    decidedAt: parseNullableIso(value.decidedAt, 'decidedAt'),
    decisionExpiresAt: parseNullableIso(value.decisionExpiresAt, 'decisionExpiresAt'),
    consumedAt: parseNullableIso(value.consumedAt, 'consumedAt'),
    recoveredAt: parseNullableIso(value.recoveredAt, 'recoveredAt'),
    recoveryMs: value.recoveryMs,
    decisionSignature: value.decisionSignature,
    kid: value.kid
  }
}

export function parseProgressRes(value: unknown): ProgressRes {
  if (!isPlainObject(value)) fail('ProgressRes must be an object')
  assertExactKeys(
    value,
    ['contractVersion', 'leaseExpiresAt', 'taskStatus', 'cancelRequested', 'pendingApproval', 'recovery', 'draftOnly'],
    'ProgressRes'
  )
  if (value.contractVersion !== 2) fail('contractVersion must be 2')
  if (value.draftOnly !== true) fail('draftOnly must stay true')
  if (typeof value.taskStatus !== 'string' || !PROGRESS_TASK_STATUS.has(value.taskStatus)) fail('taskStatus is invalid')
  if (typeof value.cancelRequested !== 'boolean') fail('cancelRequested is invalid')
  return {
    contractVersion: 2,
    leaseExpiresAt: assertIsoTime(value.leaseExpiresAt, 'leaseExpiresAt'),
    taskStatus: value.taskStatus,
    cancelRequested: value.cancelRequested,
    pendingApproval: parseProgressPendingApproval(value.pendingApproval),
    recovery: parseProgressRecovery(value.recovery),
    draftOnly: true
  }
}

export type ArtifactsRes = {
  artifactId: string
  uploadStatus: 'pending' | 'uploaded' | 'verified' | 'rejected'
  upload: { method: 'POST'; mode: 'multipart' } | null
}

export function parseArtifactsRes(value: unknown): ArtifactsRes {
  if (!isPlainObject(value)) fail('ArtifactsRes must be an object')
  assertExactKeys(value, ['artifactId', 'uploadStatus', 'upload'], 'ArtifactsRes')
  const status = value.uploadStatus
  if (status !== 'pending' && status !== 'uploaded' && status !== 'verified' && status !== 'rejected') {
    fail('uploadStatus is invalid')
  }
  if (value.upload !== null) {
    if (!isPlainObject(value.upload)) fail('upload is invalid')
    assertExactKeys(value.upload, ['method', 'mode'], 'upload')
    if (value.upload.method !== 'POST' || value.upload.mode !== 'multipart') fail('upload is invalid')
  }
  return {
    artifactId: assertUuid(value.artifactId, 'artifactId'),
    uploadStatus: status,
    upload: value.upload === null ? null : { method: 'POST', mode: 'multipart' }
  }
}

export type ApprovalRecoveryAckRes = {
  contractVersion: 2
  approvalId: string
  taskId: string
  claimEpoch: number
  taskStatus: string
  recoveryState: 'awaiting_confirmation'
  confirmationRequired: true
  executable: false
  executed: false
  dryRun: true
  autoExecute: false
  draftOnly: true
  payloadSha256: string
  toolFingerprint: string
  decidedAt: string
  decisionExpiresAt: string
  recoveredAt: string
  recoveryMs: number
  signature: string
  kid: string
}

export function parseApprovalRecoveryAckRes(value: unknown): ApprovalRecoveryAckRes {
  if (!isPlainObject(value)) fail('ApprovalRecoveryAckRes must be an object')
  assertExactKeys(
    value,
    [
      'contractVersion',
      'approvalId',
      'taskId',
      'claimEpoch',
      'taskStatus',
      'recoveryState',
      'confirmationRequired',
      'executable',
      'executed',
      'dryRun',
      'autoExecute',
      'draftOnly',
      'payloadSha256',
      'toolFingerprint',
      'decidedAt',
      'decisionExpiresAt',
      'recoveredAt',
      'recoveryMs',
      'signature',
      'kid'
    ],
    'ApprovalRecoveryAckRes'
  )
  if (value.contractVersion !== 2) fail('contractVersion must be 2')
  if (typeof value.claimEpoch !== 'number' || !Number.isInteger(value.claimEpoch) || value.claimEpoch < 1) {
    fail('claimEpoch is invalid')
  }
  if (typeof value.taskStatus !== 'string' || !TASK_STATUS.has(value.taskStatus)) fail('taskStatus is invalid')
  if (value.taskStatus !== 'awaiting_approval') fail('recovery must keep awaiting_approval')
  if (value.recoveryState !== 'awaiting_confirmation') fail('recoveryState is invalid')
  if (value.confirmationRequired !== true) fail('confirmationRequired must stay true')
  if (value.executable !== false) fail('executable must stay false')
  if (value.executed !== false) fail('executed must stay false')
  if (value.dryRun !== true) fail('dryRun must stay true')
  if (value.autoExecute !== false) fail('autoExecute must stay false')
  if (value.draftOnly !== true) fail('draftOnly must stay true')
  if (typeof value.recoveryMs !== 'number' || !Number.isInteger(value.recoveryMs) || value.recoveryMs < 0) {
    fail('recoveryMs is invalid')
  }
  if (typeof value.kid !== 'string' || !/^[A-Za-z0-9._-]{1,32}$/.test(value.kid)) fail('kid is invalid')
  return {
    contractVersion: 2,
    approvalId: assertUuid(value.approvalId, 'approvalId'),
    taskId: assertUuid(value.taskId, 'taskId'),
    claimEpoch: value.claimEpoch,
    taskStatus: value.taskStatus,
    recoveryState: 'awaiting_confirmation',
    confirmationRequired: true,
    executable: false,
    executed: false,
    dryRun: true,
    autoExecute: false,
    draftOnly: true,
    payloadSha256: assertSha256(value.payloadSha256, 'payloadSha256'),
    toolFingerprint: assertSha256(value.toolFingerprint, 'toolFingerprint'),
    decidedAt: assertIsoTime(value.decidedAt, 'decidedAt'),
    decisionExpiresAt: assertIsoTime(value.decisionExpiresAt, 'decisionExpiresAt'),
    recoveredAt: assertIsoTime(value.recoveredAt, 'recoveredAt'),
    recoveryMs: value.recoveryMs,
    signature: assertSha256(value.signature, 'signature'),
    kid: value.kid
  }
}

export const DRY_RUN_CONFIRM_LABEL = '模拟已确认、未执行'

export type ApprovalConfirmedInfo = {
  approvalId: string
  taskId: string
  claimEpoch: number
  tenantId: string
  storeId: string
  approvalStatus: 'approved'
  executionState: 'dry_run_confirmed'
  taskStatus: 'done'
  consumedAt: string
  confirmedAt: string
  payloadSha256: string
  confirmationRequired: false
  autoExecute: false
  draftOnly: true
  executable: false
  executed: false
  dryRun: true
  uiLabel: typeof DRY_RUN_CONFIRM_LABEL
}

const APPROVAL_CONFIRMED_KEYS = [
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
] as const

export function parseApprovalConfirmedInfo(value: unknown, label = 'ApprovalConfirmedInfo'): ApprovalConfirmedInfo {
  if (!isPlainObject(value)) fail(`${label} must be an object`)
  assertExactKeys(value, [...APPROVAL_CONFIRMED_KEYS], label)
  if (typeof value.claimEpoch !== 'number' || !Number.isInteger(value.claimEpoch) || value.claimEpoch < 1) {
    fail('claimEpoch is invalid')
  }
  if (value.approvalStatus !== 'approved') fail('approvalStatus must be approved')
  if (value.executionState !== 'dry_run_confirmed') fail('executionState must be dry_run_confirmed')
  if (value.taskStatus !== 'done') fail('taskStatus must be done')
  if (value.confirmationRequired !== false) fail('confirmationRequired must stay false')
  if (value.autoExecute !== false) fail('autoExecute must stay false')
  if (value.draftOnly !== true) fail('draftOnly must stay true')
  if (value.executable !== false) fail('executable must stay false')
  if (value.executed !== false) fail('executed must stay false')
  if (value.dryRun !== true) fail('dryRun must stay true')
  if (value.uiLabel !== DRY_RUN_CONFIRM_LABEL) fail('uiLabel must stay 模拟已确认、未执行')
  return {
    approvalId: assertUuid(value.approvalId, 'approvalId'),
    taskId: assertUuid(value.taskId, 'taskId'),
    claimEpoch: value.claimEpoch,
    tenantId: assertUuid(value.tenantId, 'tenantId'),
    storeId: assertUuid(value.storeId, 'storeId'),
    approvalStatus: 'approved',
    executionState: 'dry_run_confirmed',
    taskStatus: 'done',
    consumedAt: assertIsoTime(value.consumedAt, 'consumedAt'),
    confirmedAt: assertIsoTime(value.confirmedAt, 'confirmedAt'),
    payloadSha256: assertSha256(value.payloadSha256, 'payloadSha256'),
    confirmationRequired: false,
    autoExecute: false,
    draftOnly: true,
    executable: false,
    executed: false,
    dryRun: true,
    uiLabel: DRY_RUN_CONFIRM_LABEL
  }
}

export type DryRunConfirmEvidence = {
  uiLabel: typeof DRY_RUN_CONFIRM_LABEL
  execute: false
  executed: false
  dryRun: true
}

export function parseDryRunConfirmEvidence(value: unknown): DryRunConfirmEvidence {
  if (!isPlainObject(value)) fail('确认收尾证据无效')
  if (value.executed === true) fail('不得把确认收尾当成真实执行')
  const summary = typeof value.resultSummary === 'string' ? value.resultSummary : ''
  const executionState = typeof value.executionState === 'string' ? value.executionState : ''
  const event = isPlainObject(value.completedEvent) ? value.completedEvent : null
  const data = event && isPlainObject(event.data) ? event.data : event
  const fromSummary = summary.includes(DRY_RUN_CONFIRM_LABEL)
  const fromState = executionState === 'dry_run_confirmed'
  const fromEvent = Boolean(
    data &&
      (data.terminal === 'dry_run_confirmed' ||
        data.dryRunConfirmed === true ||
        data.uiLabel === DRY_RUN_CONFIRM_LABEL) &&
      data.executed !== true &&
      data.executionState === undefined
  )
  if (!fromSummary && !fromState && !fromEvent) fail('确认收尾缺少模拟未执行证据')
  return {
    uiLabel: DRY_RUN_CONFIRM_LABEL,
    execute: false,
    executed: false,
    dryRun: true
  }
}

export type HeartbeatRes = {
  contractVersion: 2
  nodeId: string
  status: 'online' | 'offline'
  heartbeatIntervalSec: 30
  leaseSec: 300
  serverTime: string
  pendingEvents: number
  queuedTaskCount?: number
  allowedStores?: AllowedStore[]
}

export function parseHeartbeatRes(value: unknown): HeartbeatRes {
  if (!isPlainObject(value)) fail('HeartbeatRes must be an object')
  const allowedKeys = [
    'contractVersion',
    'nodeId',
    'status',
    'heartbeatIntervalSec',
    'leaseSec',
    'serverTime',
    'pendingEvents',
    'queuedTaskCount',
    'allowedStores'
  ]
  if (Object.keys(value).some((key) => !allowedKeys.includes(key))) fail('HeartbeatRes has unexpected fields')
  for (const key of ['contractVersion', 'nodeId', 'status', 'heartbeatIntervalSec', 'leaseSec', 'serverTime', 'pendingEvents']) {
    if (!(key in value)) fail(`HeartbeatRes.${key} is missing`)
  }
  if (value.contractVersion !== 2) fail('contractVersion must be 2')
  if (value.status !== 'online' && value.status !== 'offline') fail('status is invalid')
  if (value.heartbeatIntervalSec !== 30) fail('heartbeatIntervalSec must be 30')
  if (value.leaseSec !== 300) fail('leaseSec must be 300')
  if (typeof value.pendingEvents !== 'number' || !Number.isInteger(value.pendingEvents) || value.pendingEvents < 0) {
    fail('pendingEvents is invalid')
  }
  const parsed: HeartbeatRes = {
    contractVersion: 2,
    nodeId: assertUuid(value.nodeId, 'nodeId'),
    status: value.status,
    heartbeatIntervalSec: 30,
    leaseSec: 300,
    serverTime: assertIsoTime(value.serverTime, 'serverTime'),
    pendingEvents: value.pendingEvents
  }
  if (value.queuedTaskCount !== undefined) {
    if (
      typeof value.queuedTaskCount !== 'number' ||
      !Number.isInteger(value.queuedTaskCount) ||
      value.queuedTaskCount < 0
    ) {
      fail('queuedTaskCount is invalid')
    }
    parsed.queuedTaskCount = value.queuedTaskCount
  }
  if (value.allowedStores !== undefined) {
    if (!Array.isArray(value.allowedStores) || value.allowedStores.length > 200) fail('allowedStores is invalid')
    parsed.allowedStores = value.allowedStores.map(parseAllowedStore)
  }
  return parsed
}

export type FinishRes = { status: 'done' | 'failed'; nextTaskId: string | null }

export function parseFinishRes(value: unknown): FinishRes {
  if (!isPlainObject(value)) fail('FinishRes must be an object')
  assertExactKeys(value, ['status', 'nextTaskId'], 'FinishRes')
  if (value.status !== 'done' && value.status !== 'failed') fail('status is invalid')
  return {
    status: value.status,
    nextTaskId: value.nextTaskId === null ? null : assertUuid(value.nextTaskId, 'nextTaskId')
  }
}

// ---------------------------------------------------------------------------
// V5.0 official market + bidirectional team sync wire parsers
// ---------------------------------------------------------------------------

export type BridgeMe = {
  ok: true
  nodeId: string
  tenantId: string
  tenantName: string
  canPublishOfficialMarket: boolean
  publisherUserId: string | null
  publisherEmailMasked: string | null
  publisherRole: 'super_admin' | 'ops_admin' | null
  storeIds: string[]
  pluginVersion: string | null
}

export function parseBridgeMe(value: unknown): BridgeMe {
  if (!isPlainObject(value)) fail('BridgeMe must be an object')
  if (value.ok !== undefined && value.ok !== true) fail('BridgeMe.ok must be true')
  if (typeof value.canPublishOfficialMarket !== 'boolean') fail('canPublishOfficialMarket is invalid')
  const role = value.publisherRole
  if (role !== null && role !== undefined && role !== 'super_admin' && role !== 'ops_admin' && role !== 'market_publisher') {
    fail('publisherRole is invalid')
  }
  const nestedTenant = isPlainObject(value.tenant) ? value.tenant : null
  const nestedStores = Array.isArray(value.allowedStores) ? value.allowedStores : null
  const rawStoreIds = Array.isArray(value.storeIds)
    ? value.storeIds
    : nestedStores
      ? nestedStores.map((item) => (isPlainObject(item) ? item.storeId : null)).filter((item): item is string => typeof item === 'string')
      : []
  if (rawStoreIds.length > 200) fail('storeIds is invalid')
  const rawPublisherUserId = value.publisherUserId ?? null
  if (rawPublisherUserId !== null && typeof rawPublisherUserId !== 'string') fail('publisherUserId is invalid')
  const rawEmailMasked = value.publisherEmailMasked ?? null
  if (rawEmailMasked !== null && typeof rawEmailMasked !== 'string') fail('publisherEmailMasked is invalid')
  return {
    ok: true,
    nodeId: assertUuid(value.nodeId, 'nodeId'),
    tenantId: assertUuid(value.tenantId ?? nestedTenant?.id, 'tenantId'),
    tenantName: assertString(value.tenantName ?? nestedTenant?.name, 'tenantName', 120),
    canPublishOfficialMarket: value.canPublishOfficialMarket,
    publisherUserId: rawPublisherUserId === null ? null : assertUuid(rawPublisherUserId, 'publisherUserId'),
    publisherEmailMasked: rawEmailMasked === null ? null : assertString(rawEmailMasked, 'publisherEmailMasked', 254),
    publisherRole: role ?? null,
    storeIds: rawStoreIds.map((id) => assertUuid(id, 'storeId')),
    pluginVersion: value.pluginVersion === null || value.pluginVersion === undefined ? null : assertString(value.pluginVersion, 'pluginVersion', 64)
  }
}

export type CloudTeamSkill = {
  slug: string
  title: string
  summary: string
  version: string
  layer?: 'official' | 'store_custom'
  sha256: string
  skillMdSha256: string
  bundleSha256: string
  skillMd: string
  sizeBytes: number
  source: 'official_market' | 'store_custom'
}

export type CloudTeamSeat = {
  id: string
  slug: string
  name: string
  displayName: string
  roleGroup: string
  summary: string
  purposeSummary: string
  watchesSummary: string
  doesSummary: string
  reportsSummary: string
  effectiveSoulMarkdown: string
  soulMarkdown: string
  storeSoulAppendix: string
  soulSha256: string
  soulVersion: string
  skillSlugs: string[]
  skills: CloudTeamSkill[]
  sourceKind: 'official_market' | 'local_custom'
  marketPackSlug: string | null
  marketPackVersion: string | null
  sortOrder: number
  tierGroup: string
  defaultAgent: string
  isRequired: boolean
  isStarter5: boolean
  isEnabled: boolean
}

export type CloudTeamSnapshot = {
  storeId: string
  storeName: string
  storeSlug: string
  marketplaceRegion: string
  workspaceSlug: string
  clientGroupName: string
  internalGroupName: string
  packSlug: string
  packVersion: string
  packName: string
  seats: CloudTeamSeat[]
  allStoreBotNames: string[]
  generatedAt: string
}

function parseCloudTeamSkill(value: unknown): CloudTeamSkill {
  if (!isPlainObject(value)) fail('team skill must be an object')
  const layer = value.layer === 'store_custom' ? 'store_custom' : value.layer === 'official' ? 'official' : undefined
  const source = value.source ?? (layer === 'store_custom' ? 'store_custom' : 'official_market')
  if (source !== 'official_market' && source !== 'store_custom') fail('team skill source is invalid')
  const skillMd = assertString(value.skillMd, 'skillMd', 262_144)
  const mdSha = createHash('sha256').update(skillMd, 'utf8').digest('hex')
  const claimedMdSha = value.skillMdSha256 !== undefined ? assertSha256(value.skillMdSha256, 'skillMdSha256') : mdSha
  if (claimedMdSha !== mdSha) fail('team skill sha mismatch')
  const claimedBundle = value.bundleSha256 !== undefined
    ? assertSha256(value.bundleSha256, 'bundleSha256')
    : (value.sha256 !== undefined ? assertSha256(value.sha256, 'sha256') : mdSha)
  return {
    slug: assertSlug(value.slug, 'slug'),
    title: assertString(value.title, 'title', 120),
    summary: typeof value.summary === 'string' ? value.summary.slice(0, 1000) : '',
    version: assertString(value.version, 'version', 64),
    ...(layer ? { layer } : {}),
    sha256: mdSha,
    skillMdSha256: mdSha,
    bundleSha256: claimedBundle,
    skillMd,
    sizeBytes: typeof value.sizeBytes === 'number' && Number.isInteger(value.sizeBytes) ? value.sizeBytes : Buffer.byteLength(skillMd, 'utf8'),
    source
  }
}

function parseCloudTeamSeat(value: unknown): CloudTeamSeat {
  if (!isPlainObject(value)) fail('team seat must be an object')
  const sourceKind = value.sourceKind === 'local_custom' ? 'local_custom' : value.sourceKind === 'official_market' ? 'official_market' : null
  if (!sourceKind) fail('sourceKind is invalid')
  const rawSkills = Array.isArray(value.skills) ? value.skills : []
  if (rawSkills.length > 50) fail('team seat skills is invalid')
  if (!Array.isArray(value.skillSlugs) || value.skillSlugs.length > 50) fail('team seat skillSlugs is invalid')
  const effectiveSoulMarkdown = assertString(value.effectiveSoulMarkdown, 'effectiveSoulMarkdown', 64_000)
  const soulSha256 = assertSha256(value.soulSha256, 'soulSha256')
  if (createHash('sha256').update(effectiveSoulMarkdown, 'utf8').digest('hex') !== soulSha256) {
    fail('team seat soul sha mismatch')
  }
  return {
    id: assertUuid(value.id ?? value.botId, 'id'),
    slug: assertSlug(value.slug, 'slug'),
    name: assertBotName(value.name ?? value.orcaBotName, 'name'),
    displayName: assertString(value.displayName, 'displayName', 40),
    roleGroup: assertString(value.roleGroup, 'roleGroup', 16),
    summary: typeof value.summary === 'string' ? value.summary.slice(0, 1000) : '',
    purposeSummary: typeof value.purposeSummary === 'string' ? value.purposeSummary.slice(0, 500) : '',
    watchesSummary: typeof value.watchesSummary === 'string' ? value.watchesSummary.slice(0, 500) : '',
    doesSummary: typeof value.doesSummary === 'string' ? value.doesSummary.slice(0, 800) : '',
    reportsSummary: typeof value.reportsSummary === 'string' ? value.reportsSummary.slice(0, 500) : '',
    effectiveSoulMarkdown,
    soulMarkdown: typeof value.soulMarkdown === 'string' ? value.soulMarkdown.slice(0, 64_000) : '',
    storeSoulAppendix: typeof value.storeSoulAppendix === 'string' ? value.storeSoulAppendix.slice(0, 16_000) : '',
    soulSha256,
    soulVersion: typeof value.soulVersion === 'number' ? String(value.soulVersion) : assertString(value.soulVersion, 'soulVersion', 32),
    skillSlugs: value.skillSlugs.map((item) => assertSlug(item, 'skillSlug')),
    skills: rawSkills.map(parseCloudTeamSkill),
    sourceKind,
    marketPackSlug: value.marketPackSlug === null ? null : assertSlug(value.marketPackSlug, 'marketPackSlug'),
    marketPackVersion: value.marketPackVersion === null ? null : assertString(value.marketPackVersion, 'marketPackVersion', 64),
    sortOrder: typeof value.sortOrder === 'number' && Number.isFinite(value.sortOrder) ? Math.trunc(value.sortOrder) : 100,
    tierGroup: assertString(value.tierGroup, 'tierGroup', 32),
    defaultAgent: assertString(value.defaultAgent, 'defaultAgent', 32),
    isRequired: value.isRequired === true,
    isStarter5: value.isStarter5 === true,
    isEnabled: value.isEnabled !== false
  }
}

export function parseTeamSnapshot(value: unknown): CloudTeamSnapshot {
  if (!isPlainObject(value)) fail('TeamSnapshot must be an object')
  const rawSeats = Array.isArray(value.seats) ? value.seats : Array.isArray(value.enabledBots) ? value.enabledBots : null
  if (!rawSeats || rawSeats.length > 64) fail('seats is invalid')
  if (!Array.isArray(value.allStoreBotNames) || value.allStoreBotNames.length > 100) fail('allStoreBotNames is invalid')
  const store = isPlainObject(value.store) ? value.store : null
  const marketPack = isPlainObject(value.marketPack) ? value.marketPack : null
  return {
    storeId: assertUuid(value.storeId ?? store?.storeId, 'storeId'),
    storeName: assertString(value.storeName ?? store?.name, 'storeName', 120),
    storeSlug: assertString(value.storeSlug ?? store?.slug ?? 'store', 'storeSlug', 80),
    marketplaceRegion: assertString(value.marketplaceRegion ?? store?.region ?? 'US', 'marketplaceRegion', 64),
    workspaceSlug: assertString(value.workspaceSlug ?? store?.slug ?? value.storeSlug ?? 'store', 'workspaceSlug', 80),
    clientGroupName: assertString(value.clientGroupName ?? '客户运营群', 'clientGroupName', 120),
    internalGroupName: assertString(value.internalGroupName ?? '内部协同群', 'internalGroupName', 120),
    packSlug: assertSlug(value.packSlug ?? marketPack?.slug ?? 'tts-us-13-standard', 'packSlug'),
    packVersion: assertString(value.packVersion ?? marketPack?.version ?? '1.0.0', 'packVersion', 64),
    packName: assertString(value.packName ?? 'TikTok Shop 美区全托管 13 席标准战队', 'packName', 120),
    seats: rawSeats.map(parseCloudTeamSeat),
    allStoreBotNames: value.allStoreBotNames.map((name) => assertBotName(name, 'allStoreBotNames')),
    generatedAt: assertString(value.generatedAt ?? new Date().toISOString(), 'generatedAt', 64)
  }
}

export type MarketPublishRes = {
  ok: true
  packSlug: string
  packVersion: string
  packName: string
  templateCount: number
  skillCount: number
  soulTotalBytes: number
  auditId: string
  isDefault: boolean
}

export function parseMarketPublishRes(value: unknown): MarketPublishRes {
  if (!isPlainObject(value)) fail('MarketPublishRes must be an object')
  if (value.ok !== undefined && value.ok !== true) fail('MarketPublishRes.ok must be true')
  return {
    ok: true,
    packSlug: assertSlug(value.packSlug, 'packSlug'),
    packVersion: assertString(value.packVersion ?? value.version, 'packVersion', 64),
    packName: assertString(value.packName ?? value.title, 'packName', 120),
    templateCount: Number(value.templateCount ?? value.seatCount) || 0,
    skillCount: Number(value.skillCount) || 0,
    soulTotalBytes: Number(value.soulTotalBytes ?? value.totalSoulBytes) || 0,
    auditId: String(value.auditId ?? ''),
    isDefault: value.isDefault === true || value.isDefaultForNewStore === true
  }
}

export type TeamPushRes = {
  ok: true
  storeId: string
  createdBots: string[]
  updatedBots: string[]
  upsertedSkills: { slug: string; version: string; sha256: string }[]
  skipped: { name: string; reason: string }[]
  rejected: { kind: string; slug: string; reason: string }[]
  configVersion: number
}

export function parseTeamPushRes(value: unknown): TeamPushRes {
  if (!isPlainObject(value)) fail('TeamPushRes must be an object')
  if (value.ok !== true) fail('TeamPushRes.ok must be true')
  const list = (input: unknown, max: number): unknown[] => (Array.isArray(input) ? input.slice(0, max) : [])
  return {
    ok: true,
    storeId: assertUuid(value.storeId, 'storeId'),
    createdBots: list(value.createdBots, 50).map((item) => String(item)),
    updatedBots: list(value.updatedBots, 50).map((item) => String(item)),
    upsertedSkills: list(value.upsertedSkills, 50).map((item) => {
      const row = isPlainObject(item) ? item : {}
      return { slug: String(row.slug ?? ''), version: String(row.version ?? ''), sha256: String(row.sha256 ?? '') }
    }),
    skipped: list(value.skipped, 50).map((item) => {
      const row = isPlainObject(item) ? item : {}
      return { name: String(row.name ?? ''), reason: String(row.reason ?? '') }
    }),
    rejected: list(value.rejected, 50).map((item) => {
      const row = isPlainObject(item) ? item : {}
      return { kind: String(row.kind ?? ''), slug: String(row.slug ?? ''), reason: String(row.reason ?? '') }
    }),
    configVersion: Number(value.configVersion) || 0
  }
}
