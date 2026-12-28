import { createHash, randomUUID } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { expectedApprovalUrl, validateApprovalJump, validatePairingJump, urlContainsToken } from './approval-url'
import { uploadTaskArtifact } from './artifacts'
import { writeClipboardText } from './clipboard'
export { setClipboardWriterForTest, writeSystemClipboard } from './clipboard'
import { assembleStore, assemblyView, clearKnowledgeSecret, resetAssembly, searchKnowledge } from './bootstrap'
import {
  decideToolBefore,
  hasRealWritePath,
  HIGH_RISK_OFFLINE_PROMPT,
  HIGH_RISK_ONLINE_PROMPT,
  verifyApprovalDecidedDryRun
} from './capabilities'
import {
  bootstrapStore,
  cloudTransportSupportsBootstrap,
  cloudTransportSupportsBridge,
  cloudTransportSupportsBridgeV2,
  cloudTransportSupportsBridgeGet,
  devicePoll,
  deviceStart,
  getBridge,
  panelRpcDeadlineStorage,
  resolvePanelRpcBudgetMs,
  postBridge,
  postBridgeV2
} from './cloud-client'
export {
  MIN_RETRY_RESERVE_MS,
  PANEL_RPC_BUDGET_MS,
  setPanelRpcTestOverridesForTest
} from './cloud-client'
import { DEFAULT_CLOUD_URL } from './cloud-origin'
import {
  buildAccountLabel,
  cloudWsUrl,
  deriveSessionIdentity,
  makeProfileId,
  mostRecentAccount,
  normalizeCloudOrigin,
  parseLegacySessionIdentity,
  parseProfileSessions,
  parseSavedAccounts,
  publicAccounts,
  upsertAccount,
  type ProfileSessionIdentity,
  type SavedAccount
} from './profiles'
import {
  claimAndWake,
  drainStoreQueue,
  pendingReviewLabel,
  resetClaimDispatch,
  restoreManagedFromPending,
  type DrainTrigger
} from './dispatch'
import { requireHostApi } from './host-api'
import { hostCapabilityGaps } from './host-gaps'
import { disableManagedEntry, isManagedSession, managedBindingFor, type SessionRef } from './managed-sessions'
import {
  assertWritableEpoch,
  canClaimTask,
  clearPending,
  consumeOnce,
  currentDryRunConfirmLabel,
  heldTask,
  markAwaitingApproval,
  markDryRunConfirmed,
  resetPending,
  restorePending,
  verifyAndStageDecision
} from './pending'
import { PLUGIN_VERSION } from './plugin-identity'
import type { MarketReplacementInput } from './sanitizer'
import type { SidebarStatus } from './protocol'
import { redactSecrets } from './redact'
import {
  parseApprovalRecoveryAckRes,
  parseApprovalRes,
  parseBootstrapRes,
  parseDryRunConfirmEvidence,
  parseHeartbeatRes,
  parseEmptyInput,
  parseRegisterPending,
  parseRegisterPoll,
  parseBridgeMe,
  parseMarketPublishRes,
  parseReviewOpenInput,
  parseStoreSelectInput,
  parseSyncConnectInput,
  parseTeamPushRes,
  parseTeamSnapshot
} from './schema'
import {
  ALLOWED_AGENTS,
  buildOwnerSyncInstruction,
  computeMissingSeatsFromDisk,
  defaultAvailableAgent,
  getTeamAgentOptions,
  getTeamInspection,
  getTeamLocalRegistryError,
  getTeamManifest,
  getTeamNotice,
  getTeamSelectedAgent,
  getTeamSkillContents,
  getTeamZeroBotGuide,
  getTeamSeats,
  getTeamSoulConflicts,
  getTeamSoulDiffs,
  getTeamStoreMeta,
  getLastSyncedSoulShas,
  setLastSyncedSoulShas,
  getKeptLocalSoulShas,
  setKeptLocalSoulShas,
  clearKeptLocalSoulSha,
  applyTeamSnapshot,
  hydrateLocalSouls,
  resolveSoulConflictLocally,
  resolveSoulConflictsKeepLocal,
  resolveSoulConflictsUseCloud,
  scanSoulConflictsPushPreflight,
  inspectLocalChanges,
  collectLocalChangesForPush,
  inspectLocalMarket,
  buildOfficialMarketPublishPayload,
  reconcilePushedLocalSouls,
  inspectLocalTeam,
  mountSkills as mountTeamSkills,
  probeAvailableAgents,
  serializeTeamInspection,
  setTeamWatchStartedAt,
  syncBots as syncTeamBots,
  getTeamWatchStartedAt,
  type LocalTeamInspection,
  type MountSkillsResult,
  type TeamSyncResult,
  type ZeroBotGuide,
  type AllowedAgent
} from './team'
import {
  allowedStoresSnapshot,
  applyBootstrap,
  applyReviewTargetHeader,
  applyServerFrame,
  beginAddPairing,
  beginPairing,
  adoptAccountIdentity,
  clearPairing,
  beginReconnect,
  clearInvalidCredentials,
  completeRegistration,
  connectCloud,
  currentNodeId,
  currentStoreId,
  disconnectCloud,
  finishReconnect,
  markReconnected,
  markSyncGap,
  pairingDeviceCode,
  pairingUserCode,
  isIdentityVerified,
  markIdentityVerified,
  readStoredNodeId,
  readStoredNodeToken,
  rejectIdempotentReplay,
  restoreStoredRegistration,
  rememberDisplayedReviewTarget,
  requireConnected,
  resetSession,
  reusableConfigVersion,
  revokeCleanup,
  selectStore,
  sessionSnapshotSeq,
  syncAllowedStores,
  sessionView,
  sessionWsUrl,
  verifyReviewTarget,
  type SessionSecrets
} from './session'
import type { BridgeWsCloseInfo } from './ws-client'
import { assertCanonicalUuid } from './uuid'
import { connectBridgeWs, type BridgeWsHandle } from './ws-client'

function fail(message: string, code = 'action_failed'): never {
  throw Object.assign(new Error(message), { code })
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function secretsApi(orca: OrcaWorkerApi): SessionSecrets {
  return {
    async set(key, value) {
      await orca.host.call('secrets.set', { key, value })
    },
    async delete(key) {
      await orca.host.call('secrets.delete', { key })
    },
    async get(key) {
      const result = await orca.host.call('secrets.get', { key })
      return result.value
    }
  }
}

/**
 * Runtime mirror of Orca 1.4.308's host sentinel: every panel handler answer and
 * sidebar.changed payload must be a strict JSON value (no Set/Map/Date/RegExp/
 * Error/BigInt/Symbol/Function, no non-finite numbers, no undefined, no cycles).
 */
export function assertStrictJsonValue(
  value: unknown,
  method: string,
  path = '$',
  seen = new WeakSet<object>()
): void {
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

async function requireSecretProtection(orca: OrcaWorkerApi): Promise<void> {
  const protection = await orca.host.call('secrets.protection')
  if (protection.status === 'unavailable') {
    fail('当前系统无法保护密钥，已停止继续。', 'unavailable')
  }
}

type CloudConfig = { cloudUrl: string; cloudPort: string; pilotStoreSlug: string }

async function readOptionalSetting(orca: OrcaWorkerApi, key: string): Promise<string> {
  try {
    const raw = await orca.settings.get(key)
    if (typeof raw === 'string') return raw.trim()
    if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw)
    return ''
  } catch {
    return ''
  }
}

async function readCloudSettings(orca: OrcaWorkerApi): Promise<CloudConfig> {
  let raw: unknown = null
  try {
    raw = await orca.settings.get('cloudUrl')
  } catch {
    raw = null
  }
  const text = typeof raw === 'string' ? raw.trim() : ''
  return {
    cloudUrl: text === '' ? DEFAULT_CLOUD_URL : text,
    cloudPort: await readOptionalSetting(orca, 'cloudPort'),
    pilotStoreSlug: await readOptionalSetting(orca, 'pilotStoreSlug')
  }
}

type LoginStartInput = { cloudUrl?: string; addAccount?: boolean }

function parseLoginStartInput(input: unknown): LoginStartInput {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) fail('登录参数无效', 'invalid_params')
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'cloudUrl' && key !== 'addAccount') fail('登录参数包含未知字段', 'invalid_params')
  }
  const result: LoginStartInput = {}
  if (record.cloudUrl !== undefined) {
    if (typeof record.cloudUrl !== 'string') fail('目标云端地址无效', 'invalid_params')
    const text = record.cloudUrl.trim()
    if (text === '' || text.length > 300) fail('目标云端地址无效', 'invalid_params')
    result.cloudUrl = text
  }
  if (record.addAccount !== undefined) {
    if (typeof record.addAccount !== 'boolean') fail('登录参数无效', 'invalid_params')
    result.addAccount = record.addAccount
  }
  return result
}

function parseProfileIdInput(input: unknown, label: string): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail(`${label}参数无效`, 'invalid_params')
  }
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'profileId') fail(`${label}参数包含未知字段`, 'invalid_params')
  }
  if (typeof record.profileId !== 'string' || record.profileId.trim() === '' || record.profileId.length > 260) {
    fail(`${label}参数无效`, 'invalid_params')
  }
  return record.profileId.trim()
}


function parseTeamSyncBotsInput(input: unknown): { selectedAgent: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('团队同步参数无效', 'invalid_params')
  }
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'selectedAgent' && key !== 'agent') fail('团队同步参数包含未知字段', 'invalid_params')
  }
  const hasSelected = Object.prototype.hasOwnProperty.call(record, 'selectedAgent')
  const hasAgent = Object.prototype.hasOwnProperty.call(record, 'agent')
  if (hasSelected && hasAgent && record.selectedAgent !== record.agent) {
    fail('团队同步参数冲突', 'invalid_params')
  }
  const selectedAgent = hasSelected ? record.selectedAgent : record.agent
  if (typeof selectedAgent !== 'string' || !(ALLOWED_AGENTS as readonly string[]).includes(selectedAgent)) {
    fail('所选本机引擎不在允许列表内', 'invalid_params')
  }
  return { selectedAgent }
}

function parseTeamCopyBootstrapPromptInput(input: unknown): { selectedAgent: string } {
  if (input === undefined || input === null) {
    const fallback = getTeamSelectedAgent()
    return {
      selectedAgent: (ALLOWED_AGENTS as readonly string[]).includes(fallback) ? fallback : 'antigravity'
    }
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    fail('复制建席指令参数无效', 'invalid_params')
  }
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'selectedAgent' && key !== 'agent') fail('复制建席指令参数包含未知字段', 'invalid_params')
  }
  const hasSelected = Object.prototype.hasOwnProperty.call(record, 'selectedAgent')
  const hasAgent = Object.prototype.hasOwnProperty.call(record, 'agent')
  if (hasSelected && hasAgent && record.selectedAgent !== record.agent) {
    fail('复制建席指令参数冲突', 'invalid_params')
  }
  const raw = hasSelected ? record.selectedAgent : record.agent
  if (raw === undefined || raw === null) {
    const fallback = getTeamSelectedAgent()
    return {
      selectedAgent: (ALLOWED_AGENTS as readonly string[]).includes(fallback) ? fallback : 'antigravity'
    }
  }
  if (typeof raw !== 'string' || !(ALLOWED_AGENTS as readonly string[]).includes(raw)) {
    fail('所选本机引擎不在允许列表内', 'invalid_params')
  }
  return { selectedAgent: raw }
}

const UI_COPY_TEXT_MAX_BYTES = 262144

function parseUiCopyTextInput(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('复制文本参数无效', 'invalid_params')
  }
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'text') fail('复制文本参数包含未知字段', 'invalid_params')
  }
  if (typeof record.text !== 'string') fail('复制文本必须是非空字符串', 'invalid_params')
  const text = record.text
  if (text.length === 0) fail('复制文本必须是非空字符串', 'invalid_params')
  if (Buffer.byteLength(text, 'utf8') > UI_COPY_TEXT_MAX_BYTES) {
    fail('复制文本超过 262144 字节上限', 'invalid_params')
  }
  return text
}

function clipboardFailureMessage(error: unknown): string {
  const code = (error as { code?: string } | null)?.code
  return code === 'clipboard_timeout' ? '系统剪贴板写入超时' : '系统剪贴板写入失败'
}

function parseTeamPushInput(input: unknown): {
  storeId?: string
  selectedBotNames?: string[]
  selectedSkillSlugs?: string[]
  customReplacements?: MarketReplacementInput
} {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) fail('同步参数无效', 'invalid_params')
  const record = input as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.some((key) => !['storeId', 'selectedBotNames', 'selectedSkillSlugs', 'customReplacements'].includes(key))) {
    fail('同步参数包含未知字段', 'invalid_params')
  }
  const out: { storeId?: string; selectedBotNames?: string[]; selectedSkillSlugs?: string[]; customReplacements?: MarketReplacementInput } = {}
  if (record.storeId !== undefined) {
    const storeId = assertCanonicalUuid(String(record.storeId))
    out.storeId = storeId
  }
  const stringList = (value: unknown, label: string, max: number): string[] => {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > max) fail(`${label} 参数无效`, 'invalid_params')
    const list = value.map((item) => (typeof item === 'string' ? item.trim() : ''))
    if (list.some((item) => item.length === 0 || item.length > 80)) fail(`${label} 参数无效`, 'invalid_params')
    return [...new Set(list)]
  }
  if (record.selectedBotNames !== undefined) out.selectedBotNames = stringList(record.selectedBotNames, 'selectedBotNames', 50)
  if (record.selectedSkillSlugs !== undefined) {
    const slugs = stringList(record.selectedSkillSlugs, 'selectedSkillSlugs', 50)
    if (slugs.some((slug) => !/^[a-z0-9][a-z0-9-]{1,62}$/.test(slug))) fail('selectedSkillSlugs 参数无效', 'invalid_params')
    out.selectedSkillSlugs = slugs
  }
  if (record.customReplacements !== undefined) {
    out.customReplacements = parseCustomReplacementsValue(record.customReplacements)
  }
  return out
}

type ResolveSoulConflictChoice = 'use_cloud' | 'push_local' | 'keep_local'
type ParsedResolveSoulConflictInput = {
  scope: 'single' | 'all' | 'selected'
  name?: string
  names: string[]
  choice: ResolveSoulConflictChoice
  confirmed: boolean
}

function parseSoulConflictNames(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 50) fail('冲突处置席位列表无效', 'invalid_params')
  const names: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') fail('冲突处置席位名称无效', 'invalid_params')
    const text = item.trim()
    if (!text || text.length > 80) fail('冲突处置席位名称无效', 'invalid_params')
    if (!names.includes(text)) names.push(text)
  }
  return names
}

function parseResolveSoulConflictInput(input: unknown): ParsedResolveSoulConflictInput {
  if (!input || typeof input !== 'object' || Array.isArray(input)) fail('冲突处置参数无效', 'invalid_params')
  const record = input as Record<string, unknown>
  const allowedKeys = new Set(['choice', 'name', 'resolution', 'orcaBotName', 'botName', 'scope', 'botNames', 'confirmed'])
  if (Object.keys(record).some((key) => !allowedKeys.has(key))) {
    fail('冲突处置参数包含未知字段', 'invalid_params')
  }
  const rawName = record.orcaBotName ?? record.botName ?? record.name
  if (rawName !== undefined && typeof rawName !== 'string') fail('冲突席位名称无效', 'invalid_params')
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  if (rawName !== undefined && (!name || name.length > 80)) fail('冲突席位名称无效', 'invalid_params')
  const botNames = parseSoulConflictNames(record.botNames)
  const rawChoice = record.resolution ?? record.choice
  const choice: ResolveSoulConflictChoice | null = rawChoice === 'use_cloud' || rawChoice === 'backup_and_use_cloud'
    ? 'use_cloud'
    : rawChoice === 'push_local'
      ? 'push_local'
      : rawChoice === 'keep_local' || rawChoice === 'keepLocal' || rawChoice === 'preserve_local'
        ? 'keep_local'
        : null
  if (!choice) fail('冲突处置方式无效', 'invalid_params')
  let confirmed = false
  if (record.confirmed !== undefined) {
    if (typeof record.confirmed !== 'boolean') fail('二次确认参数无效', 'invalid_params')
    confirmed = record.confirmed === true
  }
  const rawScope = record.scope
  let scope: 'single' | 'all' | 'selected'
  if (rawScope === undefined || rawScope === null) {
    scope = botNames.length > 0 && !name ? 'selected' : 'single'
  } else if (rawScope === 'all') {
    scope = 'all'
  } else if (rawScope === 'single') {
    scope = 'single'
  } else if (rawScope === 'selected' || rawScope === 'subset' || rawScope === 'batch') {
    scope = 'selected'
  } else {
    fail('冲突处置范围无效', 'invalid_params')
  }
  if (scope === 'all') {
    return { scope, ...(name ? { name } : {}), names: botNames, choice, confirmed }
  }
  if (scope === 'single') {
    const single = name || botNames[0] || ''
    if (!single) fail('冲突席位名称无效', 'invalid_params')
    return { scope, name: single, names: [single], choice, confirmed }
  }
  const selectedNames = botNames.length > 0 ? botNames : (name ? [name] : [])
  if (selectedNames.length === 0) fail('冲突席位列表无效', 'invalid_params')
  return { scope, ...(name ? { name } : {}), names: selectedNames, choice, confirmed }
}

function parseHydrateSoulsInput(input: unknown): { manualRecheck: boolean } {
  if (input === undefined || input === null) return { manualRecheck: false }
  if (typeof input !== 'object' || Array.isArray(input)) fail('哈希校验参数无效', 'invalid_params')
  const record = input as Record<string, unknown>
  if (Object.keys(record).some((key) => key !== 'manualRecheck' && key !== 'resetDismissed')) {
    fail('哈希校验参数包含未知字段', 'invalid_params')
  }
  const raw = record.manualRecheck ?? record.resetDismissed
  if (raw !== undefined && typeof raw !== 'boolean') fail('哈希校验参数无效', 'invalid_params')
  return { manualRecheck: raw === true }
}

function parseCustomReplacementsValue(value: unknown): MarketReplacementInput | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'object') fail('customReplacements 参数无效', 'invalid_params')
  return value as MarketReplacementInput
}

function parseReplacementOnlyInput(input: unknown, label: string): { customReplacements?: MarketReplacementInput } {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) fail(`${label} 参数无效`, 'invalid_params')
  const record = input as Record<string, unknown>
  if (Object.keys(record).some((key) => key !== 'customReplacements')) {
    fail(`${label} 参数包含未知字段`, 'invalid_params')
  }
  if (record.customReplacements === undefined) return {}
  return { customReplacements: parseCustomReplacementsValue(record.customReplacements) }
}

function parseMarketPublishInput(input: unknown): { version?: string; customReplacements?: MarketReplacementInput } {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) fail('发布参数无效', 'invalid_params')
  const record = input as Record<string, unknown>
  if (Object.keys(record).some((key) => key !== 'version' && key !== 'customReplacements')) {
    fail('发布参数包含未知字段', 'invalid_params')
  }
  const out: { version?: string; customReplacements?: MarketReplacementInput } = {}
  if (record.version !== undefined) {
    if (typeof record.version !== 'string' || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(record.version)) {
      fail('发布版本号无效', 'invalid_params')
    }
    out.version = record.version
  }
  if (record.customReplacements !== undefined) {
    out.customReplacements = parseCustomReplacementsValue(record.customReplacements)
  }
  return out
}

function nextMinorVersion(version: string | null | undefined): string {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? '1.0.0'))
  if (!m) return '1.0.0'
  return `${m[1]}.${Number(m[2]) + 1}.0`
}

function serializeZeroBotGuide(guide: ZeroBotGuide): Record<string, unknown> {
  return {
    mode: guide.mode,
    firstSeat: { name: guide.firstSeat.name, purpose: guide.firstSeat.purpose },
    copyPrompt: guide.copyPrompt,
    filePath: guide.filePath,
    message: guide.message
  }
}

/**
 * Panel handler answers are strictly plain JSON over Orca's host IPC: the real host rejects
 * Set/Map/Date/RegExp/Error/BigInt/Function and non-plain instances. Strip the non-JSON
 * inspection fields (Set/Map) with serializeTeamInspection and never leave undefined keys behind.
 */
function serializeTeamMountResult(result: MountSkillsResult): Record<string, unknown> {
  return {
    mounted: result.mounted,
    skipped: result.skipped,
    failed: result.failed.map((item) => ({ slug: item.slug, bot: item.bot, reason: item.reason })),
    inspection: serializeTeamInspection(result.inspection)
  }
}

function serializeTeamSyncResult(result: TeamSyncResult): Record<string, unknown> {
  const serialized: Record<string, unknown> = {
    mode: result.mode,
    message: result.message,
    selectedAgent: result.selectedAgent,
    missingCount: result.missingCount,
    inspection: serializeTeamInspection(result.inspection)
  }
  if (result.bootstrapBot !== undefined) serialized.bootstrapBot = result.bootstrapBot
  if (result.delivered !== undefined) serialized.delivered = result.delivered
  if (result.commandLines !== undefined) serialized.commandLines = [...result.commandLines]
  if (result.mount !== undefined) serialized.mount = serializeTeamMountResult(result.mount)
  if (result.zeroBotGuide !== undefined) serialized.zeroBotGuide = serializeZeroBotGuide(result.zeroBotGuide)
  if (result.firstSeat !== undefined) {
    serialized.firstSeat = { name: result.firstSeat.name, purpose: result.firstSeat.purpose }
  }
  if (result.copyPrompt !== undefined) serialized.copyPrompt = result.copyPrompt
  if (result.filePath !== undefined) serialized.filePath = result.filePath
  if (result.chatId !== undefined) serialized.chatId = result.chatId
  if (result.focused !== undefined) serialized.focused = result.focused
  return serialized
}

function formatSyncLabel(lastSyncAt: number | string | null): string {
  if (!lastSyncAt) return ''
  const stamp = new Date(lastSyncAt)
  if (Number.isNaN(stamp.getTime())) return ''
  const hh = String(stamp.getHours()).padStart(2, '0')
  const mm = String(stamp.getMinutes()).padStart(2, '0')
  return `${hh}:${mm} 完成同步`
}

function assertWsUrl(cloudOrigin: string, wsUrl: string): void {
  let parsed: URL
  try {
    parsed = new URL(wsUrl)
  } catch {
    fail('wsUrl is not a URL', 'invalid_params')
  }
  const expectedProtocol = cloudOrigin.startsWith('https:') ? 'wss:' : 'ws:'
  const cloud = new URL(cloudOrigin)
  if (parsed.protocol !== expectedProtocol) fail('wsUrl protocol is invalid', 'invalid_params')
  if (parsed.host !== cloud.host) fail('wsUrl host must match the trusted cloud origin', 'invalid_params')
  if (parsed.pathname !== '/api/bridge/ws') fail('wsUrl path must be /api/bridge/ws', 'invalid_params')
  if (parsed.search || parsed.hash || parsed.username || parsed.password) {
    fail('wsUrl must not include credentials, query, or fragment', 'invalid_params')
  }
}

let shutdownWorker: (() => void) | null = null
let settingsWatch: { dispose: () => void } | null = null
let pairingPollClockOverride: (() => number) | null = null

function isTransientPairingPollError(error: unknown): boolean {
  const err = error as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown } | null
  const status = Number(err?.status ?? err?.statusCode ?? 0)
  const code = typeof err?.code === 'string' ? err.code : ''
  const message = typeof err?.message === 'string' ? err.message : ''
  return status === 429 ||
    /rate_limited|slow_down|too_many_requests|rate limit/i.test(`${code} ${message}`) ||
    /timeout|timed out|etimedout|econnreset|econnrefused|network|fetch failed|socket|超时|网络|暂不可用/i.test(message)
}

export function setPairingPollClockForTest(clock: (() => number) | null): void {
  pairingPollClockOverride = clock
}

export function deactivate(): void {
  settingsWatch?.dispose()
  settingsWatch = null
  clearPairing()
  shutdownWorker?.()
  shutdownWorker = null
}

function sha256Hex(input: string): string {
  return createHash('sha256').update(input).digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  const kind = typeof value
  if (kind === 'boolean') return value ? 'true' : 'false'
  if (kind === 'number') return JSON.stringify(value)
  if (kind === 'string') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  if (kind === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  throw new TypeError('canonical_json_unsupported')
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  requireHostApi(orca.api)
  await requireSecretProtection(orca)
  resetSession()
  resetAssembly()
  resetPending()
  resetClaimDispatch()
  disableManagedEntry()

  const secrets = secretsApi(orca)
  const pauseKey = 'bridgePausedNode'
  const SAVED_ACCOUNTS_KEY = 'savedAccounts'
  const ACTIVE_PROFILE_KEY = 'activeProfileId'
  const PROFILE_SESSIONS_KEY = 'profileSessions'
  let savedAccounts: SavedAccount[] = []
  let activeProfileId = ''
  let profileSessions: Record<string, ProfileSessionIdentity> = {}
  let addingAccount = false
  let pairingTargetOrigin = ''
  let lastPairingPollAt = 0
  let lastPairingPollOrigin = ''
  let disposed = false
  let sessionEpoch = 0
  let currentCloudUrl = DEFAULT_CLOUD_URL
  let flight: Promise<void> | null = null
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let stableTimer: ReturnType<typeof setTimeout> | undefined
  let teamAutoTimer: ReturnType<typeof setInterval> | undefined
  let soulWatchTimer: ReturnType<typeof setInterval> | undefined
  let canPublishOfficialMarket = false
  let marketInspectState: Record<string, unknown> | null = null
  let marketPublishState: Record<string, unknown> | null = null
  let localChangesState: Record<string, unknown> | null = null
  let localPushState: Record<string, unknown> | null = null
  let hydrationState: Record<string, unknown> | null = null
  let soulConflictsState: unknown[] = []
  let soulDiffsState: unknown[] = []
  let activeStoreFence = 0

  const rawPanelHandle = orca.panels.handle.bind(orca.panels)
  const rawPanelPost = orca.panels.post.bind(orca.panels)
  const panelHandle = (
    name: string,
    handler: (input: unknown, context: unknown) => unknown
  ): unknown => rawPanelHandle(name, async (input: unknown, context: unknown) => {
    // Every panel RPC inherits one hard budget that returns before the Orca host's
    // 30,000ms panel request timeout: 26,800ms leaves 3,200ms of margin so the
    // worker can normalize the final timeout to the Chinese diagnostic first.
    const deadlineAt = Date.now() + resolvePanelRpcBudgetMs()
    const value = await panelRpcDeadlineStorage.run({ deadlineAt }, () => handler(input, context))
    assertStrictJsonValue(value, name)
    return value
  })
  const postSidebar = (payload: SidebarStatus): void => {
    assertStrictJsonValue(payload, 'sidebar.changed')
    rawPanelPost('sidebar.changed', payload)
  }

  let bridgeWs: BridgeWsHandle | null = null
  let wsGeneration = 0
  let queuedHint = 0
  let snapshotHeld = false
  let bootstrapClass: string | null = null
  let bootstrapStoreId = ''
  let retryCount = 0
  void queuedHint
  void snapshotHeld
  void bootstrapClass
  void bootstrapStoreId
  void writeProfileSession
  let sidebarRefresh: Promise<void> | null = null
  let approvalSnapshotNeeded = false
  const approvalInflight = new Set<string>()

  function findAccount(profileId: string): SavedAccount | undefined {
    return savedAccounts.find((account) => account.profileId === profileId)
  }

  function activeAccount(): SavedAccount | undefined {
    return findAccount(activeProfileId)
  }

  function activeStoreContext(): {
    storeId: string
    storeName: string
    platform: string
    region: string
  } | null {
    const view = sessionView()
    const store = allowedStoresSnapshot().find((item) => item.storeId === view.selectedStoreId)
    if (!store) return null
    return {
      storeId: String(store.storeId ?? ''),
      storeName: String(store.name ?? ''),
      platform: typeof store.platform === 'string' ? store.platform : '',
      region: typeof store.region === 'string' ? store.region : ''
    }
  }

  function activeStoreStatus(): {
    storeId: string
    name: string
    platform: string
    region: string
    currency: string
    timezone: string
  } | null {
    const view = sessionView()
    const store = allowedStoresSnapshot().find((item) => item.storeId === view.selectedStoreId)
    if (!store) return null
    return {
      storeId: String(store.storeId ?? ''),
      name: String(store.name ?? ''),
      platform: typeof store.platform === 'string' ? store.platform : '',
      region: typeof store.region === 'string' ? store.region : '',
      currency: typeof store.currency === 'string' ? store.currency : '',
      timezone: typeof store.timezone === 'string' ? store.timezone : ''
    }
  }

  function bumpStoreFence(): void {
    activeStoreFence += 1
    resetPending()
    resetClaimDispatch()
  }

  async function fenceStoreSwitch(options: { clearPendingCache?: boolean } = {}): Promise<void> {
    bumpStoreFence()
    disableManagedEntry()
    closeBridgeWs()
    stopTeamAutoMount()
    stopSoulWatch()
    localPushState = null
    bootstrapClass = null
    bootstrapStoreId = ''
    queuedHint = 0
    snapshotHeld = false
    if (options.clearPendingCache !== false) {
      await clearPending(secrets)
      await clearKnowledgeSecret(secrets)
    }
  }

  function nextTimestamp(): number {
    const latest = savedAccounts.reduce((max, account) => Math.max(max, account.updatedAt), 0)
    return Math.max(Date.now(), latest + 1)
  }

  function originForAccount(account: SavedAccount): string {
    return normalizeCloudOrigin(account.cloudUrl, account.cloudPort || undefined).origin
  }

  function ensureProfileSession(account: SavedAccount): ProfileSessionIdentity {
    const identity = deriveSessionIdentity(account, profileSessions[account.profileId] ?? null)
    profileSessions[account.profileId] = identity
    return identity
  }

  async function persistProfiles(): Promise<void> {
    await secrets.set(PROFILE_SESSIONS_KEY, JSON.stringify(profileSessions))
    await secrets.set(SAVED_ACCOUNTS_KEY, JSON.stringify(savedAccounts))
    if (activeProfileId) await secrets.set(ACTIVE_PROFILE_KEY, activeProfileId)
    else await secrets.delete(ACTIVE_PROFILE_KEY)
  }

  async function writeLegacySecretsFor(account: SavedAccount): Promise<void> {
    const identity = ensureProfileSession(account)
    await secrets.set('nodeId', account.nodeId)
    await secrets.set('nodeToken', account.nodeToken)
    await secrets.set('sessionIdentity', JSON.stringify(identity))
  }

  async function clearStoredProfiles(): Promise<void> {
    savedAccounts = []
    activeProfileId = ''
    profileSessions = {}
    addingAccount = false
    pairingTargetOrigin = ''
    await secrets.delete(SAVED_ACCOUNTS_KEY)
    await secrets.delete(ACTIVE_PROFILE_KEY)
    await secrets.delete(PROFILE_SESSIONS_KEY)
    await secrets.delete('nodeId')
    await secrets.delete('nodeToken')
    await secrets.delete('sessionIdentity')
    await secrets.delete(pauseKey)
  }

  function writeProfileSession(account: SavedAccount, identity: ProfileSessionIdentity): void {
    profileSessions[account.profileId] = identity
  }

  async function initializeProfiles(): Promise<void> {
    savedAccounts = parseSavedAccounts(await secrets.get(SAVED_ACCOUNTS_KEY))
    activeProfileId = (await secrets.get(ACTIVE_PROFILE_KEY)) ?? ''
    profileSessions = parseProfileSessions(await secrets.get(PROFILE_SESSIONS_KEY))
    const legacyNodeId = await secrets.get('nodeId')
    const legacyNodeToken = await secrets.get('nodeToken')
    const legacySessionRaw = await secrets.get('sessionIdentity')
    if (savedAccounts.length === 0 && legacyNodeId && legacyNodeToken) {
      const cfg = await readCloudSettings(orca)
      let resolved: { origin: string; port: string }
      try {
        resolved = normalizeCloudOrigin(cfg.cloudUrl, cfg.cloudPort || undefined)
      } catch {
        resolved = normalizeCloudOrigin(DEFAULT_CLOUD_URL)
      }
      const legacyIdentity = parseLegacySessionIdentity(legacySessionRaw, legacyNodeId)
      const enterpriseName = legacyIdentity?.tenantName ?? ''
      const selectedStoreId = legacyIdentity?.selectedStoreId ?? ''
      const storeName =
        legacyIdentity?.allowedStores.find((store) => store.storeId === selectedStoreId)?.name ?? ''
      const account: SavedAccount = {
        profileId: makeProfileId(resolved.origin, legacyNodeId),
        label: buildAccountLabel(enterpriseName || storeName, resolved.origin),
        enterpriseName,
        cloudUrl: resolved.origin,
        cloudPort: resolved.port,
        pilotStoreSlug: cfg.pilotStoreSlug,
        nodeId: legacyNodeId,
        nodeToken: legacyNodeToken,
        selectedStoreId,
        updatedAt: nextTimestamp()
      }
      savedAccounts = [account]
      activeProfileId = account.profileId
      if (legacyIdentity) profileSessions[account.profileId] = legacyIdentity
      await writeLegacySecretsFor(account)
      await persistProfiles()
    } else if (savedAccounts.length > 0) {
      if (!savedAccounts.some((account) => account.profileId === activeProfileId)) {
        activeProfileId = mostRecentAccount(savedAccounts)?.profileId ?? ''
      }
      const active = activeAccount()
      if (active) {
        await writeLegacySecretsFor(active)
      }
      await persistProfiles()
    } else if (activeProfileId) {
      activeProfileId = ''
      await persistProfiles()
    }
  }

  async function restoreActiveRegistration(): Promise<boolean> {
    const restored = await restoreStoredRegistration(secrets)
    if (restored) return true
    const active = activeAccount()
    if (!active) return false
    const identity = profileSessions[active.profileId]
    if (!identity || !identity.wsUrl || !identity.selectedStoreId || identity.allowedStores.length === 0) return false
    adoptAccountIdentity(identity)
    return true
  }

  function wsUrlForActive(): string {
    const active = activeAccount()
    if (active) return cloudWsUrl(originForAccount(active))
    return sessionWsUrl()
  }

  async function effectiveCloudOrigin(): Promise<string> {
    const active = activeAccount()
    if (active) {
      try {
        return originForAccount(active)
      } catch {
        return active.cloudUrl
      }
    }
    if (pairingTargetOrigin) return pairingTargetOrigin
    try {
      const cfg = await readCloudSettings(orca)
      return normalizeCloudOrigin(cfg.cloudUrl, cfg.cloudPort || undefined).origin
    } catch {
      return DEFAULT_CLOUD_URL
    }
  }

  async function refreshCloudLabel(): Promise<string> {
    const label = await effectiveCloudOrigin()
    currentCloudUrl = label
    return label
  }

  function statusPayload(secretsReady: boolean): SidebarStatus {
    const view = sessionView()
    const assembled = assemblyView()
    const active = activeAccount()
    const connected = view.connected
    const teamManifest = getTeamManifest()
    const teamInspection = getTeamInspection()
    const teamAgents = getTeamAgentOptions().length > 0
      ? getTeamAgentOptions()
      : ALLOWED_AGENTS.map((id) => ({ id, label: id, available: false }))
    const teamSelectedAgent = getTeamSelectedAgent() || defaultAvailableAgent(teamAgents)
    const labels = teamInspection ? honestTeamLabels(teamInspection) : null
    const teamReadySummary = teamInspection && teamInspection.allReady
      ? `${teamInspection.localMatchedCount} / ${teamInspection.cloudBotCount} 位本机已就绪 · ${teamInspection.mountedSkillCount} / ${teamInspection.expectedSkillMountCount} 项技能已落盘挂载`
      : ''
    const staffReady = connected
      ? (teamManifest.length > 0 && labels ? labels.staffLabel : view.staffReady !== '不可用'
        ? view.staffReady
        : (assembled?.staffLabel ?? '不可用'))
      : '不可用'
    const skillsReady = connected
      ? (teamManifest.length > 0 && labels ? labels.skillsLabel : view.skillsReady !== '不可用'
        ? view.skillsReady
        : (assembled?.skillsLabel ?? '不可用'))
      : '不可用'
    const knowledgeReady = connected
      ? view.knowledgeReady !== '不可用'
        ? view.knowledgeReady
        : (assembled?.knowledgeLabel ?? '不可用')
      : '不可用'
    const lastSyncLabel = connected
      ? formatSyncLabel(view.lastSyncAt ?? assembled?.lastSyncAt ?? null)
      : ''
    const addMode = addingAccount || view.addingAccount
    const baseMessage =
      currentDryRunConfirmLabel() ??
      pendingReviewLabel() ??
      (view.reconnecting
        ? '正在重连云端'
        : connected
          ? view.reviewEnabled
            ? '已连接'
            : view.reviewGap || '已连接'
          : view.loggedIn
            ? '已完成配对，等待连接云端'
            : view.pairingPending
              ? '请在云端页面完成配对'
              : '请先登录企业账号')
    const teamNotice = teamManifest.length > 0 ? getTeamNotice() : ''
    const localRegistryError = getTeamLocalRegistryError()
    const message =
      view.pairingPending && addMode
        ? '已生成配对码，请在云端工作台核准绑定'
        : addMode && view.loggedIn && !view.pairingPending
          ? '输入目标云端地址，添加新账号不会影响已有账号'
          : teamNotice || baseMessage
    const teamCopyPrompt = teamManifest.length > 0 && teamInspection && teamInspection.missingBots.length > 0
      ? buildOwnerSyncInstruction(teamInspection.missingBots, teamSelectedAgent)
      : ''
    const hydrationView = hydrationState as {
      enabledSeats?: number
      localMatched?: number
      diffs?: number
      diffsList?: { name: string; slug: string; localSha256: string; cloudSha256: string; localBytes?: number; cloudBytes?: number }[]
      conflicts?: number
      keptLocal?: number
    } | null
    const reuseMatched = teamInspection?.localMatchedCount ?? (Number.isFinite(Number(hydrationView?.localMatched)) ? Number(hydrationView?.localMatched) : 0)
    const reuseEnabledTotal = teamInspection?.cloudBotCount ?? (Number.isFinite(Number(hydrationView?.enabledSeats)) ? Number(hydrationView?.enabledSeats) : 0)
    const reuseDiffList = Array.isArray(hydrationView?.diffsList)
      ? hydrationView!.diffsList!.filter((item) => item && typeof item.name === 'string')
      : []
    const reuseDiffCount = reuseDiffList.length
    const reuseDiffNames = reuseDiffList.map((item) => item.name)
    const reuseSameSource = reuseMatched > 0 && reuseEnabledTotal > 0 && reuseMatched >= reuseEnabledTotal &&
      reuseDiffCount === 0 && Number(hydrationView?.conflicts ?? 0) === 0 && Number(hydrationView?.keptLocal ?? 0) === 0
    const soulReuseSummary = reuseMatched > 0
      ? `已复用本机同名团队 ${reuseMatched}/${reuseEnabledTotal} 席（本地 SOUL 已保留）` +
        (reuseSameSource ? ' · 与当前店铺 100% 同源' : '')
      : ''
    const soulDiffSummary = reuseDiffCount > 0
      ? `差异席位（${reuseDiffCount} 席本地 SOUL 与本店模板不同，已保留本地）：` +
        `${reuseDiffNames.slice(0, 3).join('、')}${reuseDiffCount > 3 ? ` 等 ${reuseDiffCount} 席` : ''}`
      : ''
    const activeStore = activeStoreStatus()
    const teamState = teamManifest.length > 0 && teamInspection
      ? {
          copyPrompt: teamCopyPrompt,
          cloudBotCount: teamInspection.cloudBotCount,
          enabledTotal: teamInspection.cloudBotCount,
          localBotCount: teamInspection.localBotCount,
          localMatchedCount: teamInspection.localMatchedCount,
          missingCount: teamInspection.missingCount,
          missingSeats: teamInspection.missingBots.map((bot) => bot.name),
          expectedSkillMountCount: teamInspection.expectedSkillMountCount,
          mountedSkillCount: teamInspection.mountedSkillCount,
          pendingSkillCount: Math.max(0, teamInspection.expectedSkillMountCount - teamInspection.mountedSkillCount),
          matchedBots: teamInspection.matchedBots.map(({ slug, name, purpose, roleGroup, skillSlugs }) => ({ slug, name, purpose, roleGroup, skillSlugs })),
          missingBots: teamInspection.missingBots.map(({ slug, name, purpose, roleGroup, skillSlugs, watches, does, reports }) => ({
            slug, name, purpose, roleGroup, skillSlugs,
            ...(watches ? { watches } : {}),
            ...(does ? { does } : {}),
            ...(reports ? { reports } : {})
          })),
          agentOptions: teamAgents,
          selectedAgent: teamSelectedAgent,
          zeroBotGuide: getTeamZeroBotGuide(),
          notice: teamNotice,
          localRegistryError: teamInspection.localRegistryError,
          allBotsMatched: teamInspection.allBotsMatched,
          allReady: teamInspection.allReady,
          ceoSeatReady: teamInspection.allReady,
          staffLabel: labels?.staffLabel ?? staffReady,
          skillsLabel: labels?.skillsLabel ?? skillsReady,
          readySummary: teamReadySummary
        }
      : null
    return {
      loggedIn: view.loggedIn,
      pairingPending: view.pairingPending,
      pairingCode: view.pairingPending ? (pairingUserCode() ?? '') : '',
      cloudUrl: currentCloudUrl,
      defaultCloudUrl: DEFAULT_CLOUD_URL,
      savedAccounts: publicAccounts(savedAccounts),
      activeProfileId: active?.profileId ?? '',
      activeProfileLabel: active?.label ?? '',
      addingAccount: addMode,
      pairingCloudUrl: pairingTargetOrigin,
      enterpriseName: view.enterpriseName,
      storeLabel: view.storeLabel,
      stores: view.stores,
      selectedStoreId: view.selectedStoreId,
      connected,
      reconnecting: view.reconnecting,
      lastSyncLabel,
      staffReady,
      skillsReady,
      knowledgeReady,
      pendingApprovalId: view.reviewEnabled ? view.pendingApprovalId : '',
      reviewEnabled: connected && view.reviewEnabled,
      secretsReady,
      message,
      localRegistryError,
      ...(teamState
        ? {
            cloudBotCount: teamState.cloudBotCount,
            localBotCount: teamState.localBotCount,
            localMatchedCount: teamState.localMatchedCount,
            missingCount: teamState.missingCount,
            expectedSkillMountCount: teamState.expectedSkillMountCount,
            mountedSkillCount: teamState.mountedSkillCount,
            pendingSkillCount: teamState.pendingSkillCount,
            teamInspection: serializeTeamInspection(teamInspection),
            missingBots: teamState.missingBots,
            missingSeats: teamState.missingSeats,
            agentOptions: teamState.agentOptions,
            selectedAgent: teamState.selectedAgent,
            zeroBotGuide: teamState.zeroBotGuide,
            teamReadySummary,
            ...(teamCopyPrompt ? { copyPrompt: teamCopyPrompt } : {}),
            ceoSeatReady: teamState.ceoSeatReady,
            team: teamState
          }
        : {}),
      activeStore,
      soulReuse: {
        matched: reuseMatched,
        enabledTotal: reuseEnabledTotal,
        localSoulPreserved: reuseMatched > 0,
        sameSource: reuseSameSource,
        diffCount: reuseDiffCount,
        diffNames: reuseDiffNames,
        summary: soulReuseSummary,
        diffSummary: soulDiffSummary
      },
      soulReuseSummary,
      soulDiffSummary,
      ...(soulDiffsState.length > 0 ? { soulDiffs: soulDiffsState } : {}),
      canPublishOfficialMarket,
      ...(marketInspectState ? { marketInspect: marketInspectState } : {}),
      ...(marketPublishState ? { marketPublish: marketPublishState } : {}),
      ...(localChangesState ? { localChanges: localChangesState } : {}),
      ...(localPushState ? { localPush: localPushState } : {}),
      ...(hydrationState ? { hydration: hydrationState } : {}),
      ...(soulConflictsState.length > 0 ? { soulConflicts: soulConflictsState } : {}),
      ...(getTeamStoreMeta()
        ? {
            cloudTeam: {
              storeId: getTeamStoreMeta()!.storeId,
              storeName: getTeamStoreMeta()!.storeName,
              storeSlug: getTeamStoreMeta()!.storeSlug,
              packSlug: getTeamStoreMeta()!.packSlug,
              packVersion: getTeamStoreMeta()!.packVersion,
              packName: getTeamStoreMeta()!.packName,
              seatCount: getTeamSeats().filter((seat) => seat.isEnabled !== false).length,
              allStoreBotNames: [...getTeamStoreMeta()!.allStoreBotNames],
              generatedAt: getTeamStoreMeta()!.generatedAt
            }
          }
        : {})
    }
  }

  function honestTeamLabels(inspection: LocalTeamInspection): { staffLabel: string; skillsLabel: string } {
    const matched = inspection.localMatchedCount
    const cloud = inspection.cloudBotCount
    const mounted = inspection.mountedSkillCount
    const expected = inspection.expectedSkillMountCount
    if (matched < cloud) {
      return {
        staffLabel: `本机已就位 ${matched} / ${cloud} 席 · 待同步 ${cloud - matched} 席`,
        skillsLabel: expected > 0 ? `已挂载 ${mounted} / ${expected} 项（待补挂）` : '待同步'
      }
    }
    if (mounted < expected) {
      return {
        staffLabel: `${matched} / ${cloud} 位本机已就位`,
        skillsLabel: `已挂载 ${mounted} / ${expected} 项（待补挂）`
      }
    }
    return {
      staffLabel: `${matched} / ${cloud} 位本机已就绪`,
      skillsLabel: `${mounted} / ${expected} 项技能已落盘挂载`
    }
  }

  async function refreshTeamInspectionNow(options: { autoMount?: boolean } = {}): Promise<LocalTeamInspection | null> {
    const manifest = getTeamManifest()
    if (manifest.length === 0) return null
    let inspection = await inspectLocalTeam(manifest)
    if (
      options.autoMount &&
      inspection.missingBots.length === 0 &&
      inspection.mountedSkillCount < inspection.expectedSkillMountCount
    ) {
      try {
        const mounted = await mountTeamSkills(manifest, getTeamSkillContents())
        inspection = mounted.inspection
      } catch (error) {
        orca.log(redactSecrets(error instanceof Error ? error.message : '技能挂载未完成'))
      }
    }
    return inspection
  }

  async function persistSoulSyncMap(): Promise<void> {
    const map = getLastSyncedSoulShas()
    if (Object.keys(map).length > 0) {
      await secrets.set('lastSyncedSoulSha', JSON.stringify(map))
    } else {
      await secrets.delete('lastSyncedSoulSha')
    }
    const kept = getKeptLocalSoulShas()
    if (Object.keys(kept).length > 0) {
      await secrets.set('keptLocalSoulSha', JSON.stringify(kept))
    } else {
      await secrets.delete('keptLocalSoulSha')
    }
  }

  async function runHydrationNow(): Promise<Record<string, unknown> | null> {
    if (getTeamSeats().length === 0) return null
    const result = await hydrateLocalSouls({})
    await persistSoulSyncMap()
    hydrationState = result.hydration as unknown as Record<string, unknown>
    soulConflictsState = result.conflicts.map((item) => ({ ...item }))
    soulDiffsState = result.diffs.map((item) => ({ ...item }))
    // Refresh the canonical inspection against the live manifest reference.
    try {
      const manifest = getTeamManifest()
      if (manifest.length > 0) await inspectLocalTeam(manifest)
    } catch {
      // ignore inspection refresh errors; next tick retries
    }
    return hydrationState
  }

  async function refreshDerivedStates(): Promise<void> {
    if (getTeamSeats().length === 0) {
      localChangesState = null
      return
    }
    try {
      const inspectedChanges = (await inspectLocalChanges()) as unknown as Record<string, unknown>
      localChangesState = inspectedChanges
      if (Array.isArray(inspectedChanges.candidates) && inspectedChanges.candidates.length > 0) {
        localPushState = null
      }
    } catch {
      localChangesState = null
    }
    if (canPublishOfficialMarket) {
      try {
        marketInspectState = (await inspectLocalMarket()) as unknown as Record<string, unknown>
      } catch {
        marketInspectState = null
      }
    } else {
      marketInspectState = null
    }
  }

  async function refreshCloudTeamSnapshot(options: { hydrate?: boolean; derive?: boolean } = {}): Promise<boolean> {
    if (!cloudTransportSupportsBridgeGet()) return false
    const view = sessionView()
    if (!view.loggedIn || view.revoked) return false
    const storeId = currentStoreId()
    if (!storeId) return false
    try {
      const auth = await nodeAuth()
      const me = parseBridgeMe(await getBridge(auth.origin, '/api/bridge/me', { nodeId: auth.nodeId, token: auth.token }))
      canPublishOfficialMarket = me.canPublishOfficialMarket === true
      const snapshot = parseTeamSnapshot(
        await getBridge(auth.origin, `/api/bridge/team?storeId=${encodeURIComponent(storeId)}`, {
          nodeId: auth.nodeId,
          token: auth.token
        })
      )
      applyTeamSnapshot(snapshot)
      if (options.hydrate !== false) await runHydrationNow()
      if (options.derive !== false) await refreshDerivedStates()
      return true
    } catch (error) {
      orca.log(redactSecrets(error instanceof Error ? error.message : '云端团队快照读取失败'))
      return false
    }
  }

  function stopSoulWatch(): void {
    if (soulWatchTimer) clearInterval(soulWatchTimer)
    soulWatchTimer = undefined
  }

  function startSoulWatch(): void {
    if (disposed) return
    stopSoulWatch()
    soulWatchTimer = setInterval(() => {
      void runSoulWatchTick()
    }, 2_000)
    soulWatchTimer.unref?.()
  }

  async function runSoulWatchTick(): Promise<void> {
    if (disposed) {
      stopSoulWatch()
      return
    }
    if (getTeamSeats().length === 0) {
      stopSoulWatch()
      return
    }
    try {
      const summary = await runHydrationNow()
      const inspection = getTeamInspection()
      if (summary && (Number(summary.synced) > 0 || Number(summary.conflicts) > 0 || Number(summary.mountedSkills) > 0)) {
        postSidebar(statusPayload(true))
      }
      if (inspection?.allReady || (summary && Number(summary.conflicts) === 0 && Number(summary.missing) === 0 && inspection?.allReady)) {
        stopSoulWatch()
      }
    } catch {
      // next 2s tick retries; the timer is always cleared on dispose
    }
  }

  function stopTeamAutoMount(): void {
    if (teamAutoTimer) clearInterval(teamAutoTimer)
    teamAutoTimer = undefined
    setTeamWatchStartedAt(null)
  }

  function startTeamAutoMount(): void {
    stopTeamAutoMount()
    setTeamWatchStartedAt(Date.now())
    teamAutoTimer = setInterval(() => {
      if (disposed) {
        stopTeamAutoMount()
        return
      }
      const started = getTeamWatchStartedAt() ?? Date.now()
      if (Date.now() - started >= 10 * 60_000) {
        stopTeamAutoMount()
        return
      }
      void refreshTeamInspectionNow({ autoMount: true })
        .then((inspection) => {
          if (!inspection) {
            stopTeamAutoMount()
            return
          }
          postSidebar(statusPayload(true))
          if (inspection.allReady) {
            stopTeamAutoMount()
            void ceoDrain('bootstrap_autoclaim').catch(() => undefined)
          }
        })
        .catch(() => undefined)
    }, 15_000)
    teamAutoTimer.unref?.()
  }

  function closeBridgeWs(): void {
    const handle = bridgeWs
    bridgeWs = null
    wsGeneration += 1
    bootstrapClass = null
    queuedHint = 0
    snapshotHeld = false
    handle?.close()
  }

  function closeReason(info: BridgeWsCloseInfo): string {
    return info.reason.trim()
  }

  function credentialsInvalid(info: BridgeWsCloseInfo): boolean {
    const reason = closeReason(info)
    return reason === 'unauthenticated' || reason === 'unauthorized' || reason === 'node_revoked'
  }

  function cancelRetry(): void {
    clearTimeout(retryTimer)
    clearTimeout(stableTimer)
    retryTimer = undefined
  }

  function pauseRecovery(): void {
    auto = false
    cancelRetry()
  }

  function scheduleRecovery(): void {
    if (!auto || disposed || retryTimer || bridgeWs || !sessionView().loggedIn) return
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      if (!auto || disposed || bridgeWs || !sessionView().loggedIn) return
      if (flight) return scheduleRecovery()
      retryCount++
      void connectOnce().catch(() => scheduleRecovery())
    }, Math.min(30_000, 100 * 2 ** Math.min(9, retryCount)))
    retryTimer.unref?.()
  }

  function connectOnce(storeId?: string): Promise<void> {
    if (flight) {
      if (storeId && storeId !== currentStoreId()) fail('正在同步其他店铺')
      return flight
    }
    const epoch = sessionEpoch
    flight = (async () => {
      bumpStoreFence()
      connectCloud(storeId)
      try {
        await restorePending(secrets)
        if (!auto || disposed || epoch !== sessionEpoch) fail('连接已取消')
        restoreManagedFromPending()
        await connectLiveState()
        await syncActiveAccountFromSession()
        if (!auto || disposed || epoch !== sessionEpoch || !bridgeWs) fail('连接已关闭')
        clearTimeout(stableTimer)
        stableTimer = setTimeout(() => { retryCount = 0 }, 30_000)
        stableTimer.unref?.()
      } catch (error) {
        if (!disposed && epoch === sessionEpoch) {
          closeBridgeWs()
          disconnectCloud()
          const status = (error as { status?: number })?.status
          if (status === 401 || status === 403) {
            pauseRecovery()
            await secrets.set(pauseKey, currentNodeId() ?? '')
          }
        }
        throw error
      }
    })().finally(() => {
      flight = null
      if (!disposed) postSidebar(statusPayload(true))
    })
    return flight
  }

  async function nodeAuth(): Promise<{ origin: string; nodeId: string; token: string }> {
    const active = activeAccount()
    if (active) {
      return { origin: originForAccount(active), nodeId: active.nodeId, token: active.nodeToken }
    }
    const { cloudUrl, cloudPort } = await readCloudSettings(orca)
    const origin = normalizeCloudOrigin(cloudUrl, cloudPort || undefined).origin
    const nodeId = await readStoredNodeId(secrets)
    const token = await readStoredNodeToken(secrets)
    if (!nodeId || !token) fail('云端连接凭证不完整', 'unavailable')
    return { origin, nodeId, token }
  }

  const HEARTBEAT_INTERVAL_MS = 45_000

  async function applyAllowedStoresFromHeartbeat(stores: Parameters<typeof syncAllowedStores>[0]): Promise<void> {
    const synced = syncAllowedStores(stores)
    if (!synced.changed) return
    const active = activeAccount()
    if (active) {
      const identity = ensureProfileSession(active)
      profileSessions[active.profileId] = {
        ...identity,
        allowedStores: allowedStoresSnapshot(),
        selectedStoreId: currentStoreId()
      }
      await writeLegacySecretsFor(active)
      await persistProfiles()
    }
    if (synced.added.length > 0) {
      try {
        const auth = await nodeAuth()
        for (const store of synced.added) {
          try {
            await bootstrapStore(
              auth.origin,
              store.storeId,
              { nodeId: auth.nodeId, nodeToken: auth.token },
              { localState: { bots: [], skills: {}, agentKinds: {} } }
            )
          } catch {
            // A newly added store is retried on selection; keep the rest synced.
          }
        }
      } catch {
        // auth may be temporarily unavailable during reconnect
      }
    }
    postSidebar(statusPayload(true))
  }

  async function heartbeatRound(): Promise<{ queuedTaskCount: number } | null> {
    if (!cloudTransportSupportsBridgeV2()) return null
    const view = sessionView()
    if (!view.loggedIn || view.revoked) return null
    const auth = await nodeAuth()
    const raw = await postBridgeV2(
      auth.origin,
      '/api/bridge/v2/nodes/heartbeat',
      { activeRuns: 0, onlineBots: [], pluginVersion: PLUGIN_VERSION },
      { nodeId: auth.nodeId, token: auth.token }
    )
    const heartbeat = parseHeartbeatRes(raw)
    if (Array.isArray(heartbeat.allowedStores)) {
      await applyAllowedStoresFromHeartbeat(heartbeat.allowedStores)
    }
    if (cloudTransportSupportsBridgeGet() && sessionView().loggedIn && !sessionView().revoked) {
      const refreshed = await refreshCloudTeamSnapshot({ hydrate: true, derive: true })
      if (refreshed && getTeamSeats().length > 0 && !soulWatchTimer) startSoulWatch()
    } else if (getTeamManifest().length > 0) {
      const before = getTeamInspection()?.mountedSkillCount ?? -1
      const inspection = await refreshTeamInspectionNow({ autoMount: true })
      if (inspection && inspection.mountedSkillCount !== before) {
        postSidebar(statusPayload(true))
      }
    }
    return { queuedTaskCount: heartbeat.queuedTaskCount ?? 0 }
  }

  async function refreshAllowedStoresFromHeartbeat(): Promise<void> {
    try {
      await heartbeatRound()
    } catch {
      // heartbeat fallback is best-effort; reconnect schedules recovery
    }
  }

  async function ceoDrain(
    trigger: DrainTrigger,
    options: { storeId?: string; preferTaskId?: string } = {}
  ): Promise<void> {
    if (!cloudTransportSupportsBridgeV2()) return
    if (
      trigger === 'bootstrap_autoclaim' &&
      getTeamManifest().length > 0 &&
      getTeamInspection()?.allReady !== true
    ) {
      return
    }
    const view = sessionView()
    if (!view.loggedIn || view.revoked) return
    const storeId = options.storeId || view.selectedStoreId
    if (!storeId || !view.stores.some((store) => store.storeId === storeId)) return
    if (view.selectedStoreId && view.selectedStoreId !== storeId) return
    const fence = activeStoreFence
    try {
      const auth = await nodeAuth()
      await drainStoreQueue({
        origin: auth.origin,
        storeId,
        trigger,
        auth: { nodeId: auth.nodeId, token: auth.token },
        secrets,
        activeStore: activeStoreContext() ?? undefined,
        authorizedStoreIds: view.stores.map((store) => store.storeId),
        selectedStoreId: view.selectedStoreId,
        generation: fence,
        preferTaskId: options.preferTaskId,
        live: () => {
          const current = sessionView()
          return {
            revoked: current.revoked,
            connected: current.connected,
            selectedStoreId: current.selectedStoreId,
            activeStoreId: current.selectedStoreId,
            authorizedStoreIds: current.stores.map((store) => store.storeId),
            generation: activeStoreFence
          }
        }
      })
    } catch (error) {
      orca.log(redactSecrets(error instanceof Error ? error.message : '队列自动补领失败'))
    }
  }

  async function syncActiveAccountFromSession(): Promise<void> {
    const active = activeAccount()
    if (!active) return
    const view = sessionView()
    const origin = originForAccount(active)
    const nextStore = view.selectedStoreId
    const storeName = view.stores.find((store) => store.storeId === nextStore)?.name ?? ''
    const displayName = view.enterpriseName || storeName || active.enterpriseName || ''
    const nextEnterprise = view.enterpriseName || active.enterpriseName
    const nextLabel = displayName ? buildAccountLabel(displayName, origin) : active.label
    let changed = false
    if (nextEnterprise !== active.enterpriseName) {
      active.enterpriseName = nextEnterprise
      changed = true
    }
    if (nextLabel !== active.label) {
      active.label = nextLabel
      changed = true
    }
    if (nextStore && nextStore !== active.selectedStoreId) {
      active.selectedStoreId = nextStore
      changed = true
    }
    const existing = profileSessions[active.profileId]
    if (existing && nextStore && existing.selectedStoreId !== nextStore) {
      profileSessions[active.profileId] = { ...existing, selectedStoreId: nextStore }
      changed = true
    }
    const identity = ensureProfileSession(active)
    if (existing && (existing.tenantName !== identity.tenantName || existing.nodeId !== identity.nodeId)) {
      changed = true
    }
    if (changed) {
      active.updatedAt = nextTimestamp()
      savedAccounts = upsertAccount(savedAccounts, active)
      await persistProfiles()
      await secrets.set('sessionIdentity', JSON.stringify(identity))
    }
  }

  settingsWatch = orca.settings.onDidChange(() => {
    void refreshCloudLabel()
      .then(() => {
        postSidebar(statusPayload(true))
      })
      .catch(() => undefined)
  })

  async function assembleSelected(): Promise<void> {
    const view = sessionView()
    if (!view.selectedStoreId) return
    if (!cloudTransportSupportsBridge()) return
    const auth = await nodeAuth()
    await assembleStore({
      origin: auth.origin,
      storeId: view.selectedStoreId,
      auth: { nodeId: auth.nodeId, token: auth.token },
      secrets
    })
  }

  async function handleWakeup(taskId: string, storeId: string): Promise<void> {
    if (!cloudTransportSupportsBridge()) return
    const view = sessionView()
    if (!view.connected || view.revoked) return
    if (!view.stores.some((store) => store.storeId === storeId)) return
    if (view.selectedStoreId && view.selectedStoreId !== storeId) return
    if (!canClaimTask(taskId)) return
    const fence = activeStoreFence
    const auth = await nodeAuth()
    await claimAndWake({
      origin: auth.origin,
      storeId,
      taskId,
      auth: { nodeId: auth.nodeId, token: auth.token },
      secrets,
      activeStore: activeStoreContext() ?? undefined,
      authorizedStoreIds: view.stores.map((store) => store.storeId),
      selectedStoreId: view.selectedStoreId,
      generation: fence,
      live: () => {
        const current = sessionView()
        return {
          revoked: current.revoked,
          connected: current.connected,
          selectedStoreId: current.selectedStoreId,
          activeStoreId: current.selectedStoreId,
          authorizedStoreIds: current.stores.map((store) => store.storeId),
          generation: activeStoreFence
        }
      }
    })
  }

  async function handleApprovalDecided(frame: {
    approvalId: string
    taskId: string
    claimEpoch: number
    decision: string
    payloadSha256: string
    toolFingerprint: string
    expiresAt: string
    decidedAt: string
  }): Promise<void> {
    const started = Date.now()
    const held = heldTask(frame.taskId)
    const expected =
      held && !(held.tool === 'dispatch' && held.status === 'held') ? held.payloadSha256 : frame.payloadSha256
    const dry = verifyApprovalDecidedDryRun({
      decision: frame.decision,
      payloadSha256: frame.payloadSha256,
      expectedSha256: expected
    })
    if (dry.execute || hasRealWritePath()) fail('本阶段不执行写入')
    if (sessionView().revoked) fail('过期、撤权或上下文失效，已拒绝', 'unavailable')
    if (held) {
      const staged = await verifyAndStageDecision(
        {
          approvalId: frame.approvalId,
          taskId: frame.taskId,
          claimEpoch: frame.claimEpoch,
          payloadSha256: frame.payloadSha256,
          expectedSha256: expected,
          toolFingerprint: frame.toolFingerprint,
          decision: frame.decision,
          expiresAt: frame.expiresAt,
          decidedAt: frame.decidedAt
        },
        secrets
      )
      if (staged.status === 'pending_confirmation') {
        if (!cloudTransportSupportsBridgeV2()) fail('云端恢复回执接口不可用', 'unavailable')
        const auth = await nodeAuth()
        const ack = parseApprovalRecoveryAckRes(
          await postBridgeV2(
            auth.origin,
            `/api/bridge/v2/tasks/${frame.taskId}/approval-recovery`,
            { claimEpoch: frame.claimEpoch, approvalId: frame.approvalId },
            { nodeId: auth.nodeId, token: auth.token, claimEpoch: frame.claimEpoch }
          )
        )
        if (ack.taskId !== frame.taskId || ack.approvalId !== frame.approvalId || ack.claimEpoch !== frame.claimEpoch) {
          fail('恢复回执与当前审批不匹配')
        }
        if (ack.payloadSha256 !== frame.payloadSha256) fail('内容哈希不匹配，已阻止')
        if (ack.executable || ack.executed || ack.autoExecute || !ack.dryRun) fail('本阶段不执行写入')
      }
    }
    if (Date.now() - started > 5000) fail('审批恢复超时')
  }

  async function dropActiveProfileAfterInvalid(): Promise<void> {
    const active = activeAccount()
    if (!active) {
      await clearStoredProfiles()
      return
    }
    savedAccounts = savedAccounts.filter((account) => account.profileId !== active.profileId)
    delete profileSessions[active.profileId]
    if (savedAccounts.length === 0) {
      await clearStoredProfiles()
      return
    }
    activeProfileId = mostRecentAccount(savedAccounts)?.profileId ?? ''
    await persistProfiles()
    await secrets.delete('nodeId')
    await secrets.delete('nodeToken')
    await secrets.delete('sessionIdentity')
  }

  function detachActiveSession(): void {
    cancelRetry()
    sessionEpoch += 1
    pauseRecovery()
    closeBridgeWs()
    disconnectCloud()
    resetAssembly()
    bumpStoreFence()
    disableManagedEntry()
    approvalSnapshotNeeded = false
    approvalInflight.clear()
    bootstrapClass = null
    bootstrapStoreId = ''
    queuedHint = 0
    snapshotHeld = false
  }

  async function clearRuntimeSecrets(): Promise<void> {
    await clearPending(secrets)
    await clearKnowledgeSecret(secrets)
    await secrets.delete(pauseKey)
  }

  async function handleUnexpectedClose(info: BridgeWsCloseInfo): Promise<void> {
    clearTimeout(stableTimer)
    if (credentialsInvalid(info) || closeReason(info) === 'scope_empty') pauseRecovery()
    activeStoreFence += 1
    resetClaimDispatch()
    disconnectCloud()
    postSidebar(statusPayload(true))
    if (closeReason(info) === 'node_revoked') {
      disableManagedEntry()
      await revokeCleanup(secrets)
      await clearPending(secrets)
      await clearKnowledgeSecret(secrets)
      await dropActiveProfileAfterInvalid()
      postSidebar(statusPayload(true))
      return
    }
    if (credentialsInvalid(info)) {
      await clearInvalidCredentials(secrets)
      await clearPending(secrets)
      await clearKnowledgeSecret(secrets)
      await dropActiveProfileAfterInvalid()
      postSidebar(statusPayload(true))
      return
    }
    if (closeReason(info) === 'scope_empty') {
      disableManagedEntry()
      await clearPending(secrets)
      await secrets.set(pauseKey, currentNodeId() ?? '')
      markSyncGap('当前节点授权店铺已空，已拒绝继续')
      postSidebar(statusPayload(true))
      return
    }
    if (closeReason(info) === 'scope_reauth_required') {
      await refreshAllowedStoresFromHeartbeat()
    }
    scheduleRecovery()
  }

  async function openBridgeWs(): Promise<void> {
    closeBridgeWs()
    const generation = wsGeneration
    const fence = activeStoreFence
    const wsUrl = wsUrlForActive()
    const active = activeAccount()
    const nodeId = active ? active.nodeId : await readStoredNodeId(secrets)
    const nodeToken = active ? active.nodeToken : await readStoredNodeToken(secrets)
    if (!wsUrl || !nodeId || !nodeToken) fail('云端连接凭证不完整', 'unavailable')
    if (!auto || disposed || generation !== wsGeneration) fail('连接已取消')
    let handle: BridgeWsHandle | null = null
    handle = await connectBridgeWs({
      wsUrl,
      nodeId,
      nodeToken,
      async onFrame(frame) {
        if (generation !== wsGeneration || fence !== activeStoreFence) return
        if (frame && typeof frame === 'object') {
          const probe = frame as { type?: unknown; stores?: unknown }
          if (probe.type === 'sync.snapshot' && Array.isArray(probe.stores)) {
            const known = new Set(sessionView().stores.map((store) => store.storeId))
            const unknown = probe.stores.some(
              (item) =>
                item &&
                typeof item === 'object' &&
                typeof (item as { storeId?: unknown }).storeId === 'string' &&
                !known.has((item as { storeId: string }).storeId)
            )
            if (unknown) await refreshAllowedStoresFromHeartbeat()
          }
        }
        const parsed = await applyServerFrame(frame, secrets)
        if (parsed.type === 'sync.snapshot') {
          queuedHint = parsed.queuedHint
          snapshotHeld = parsed.held.length > 0
          if (parsed.queuedHint > 0) {
            await ceoDrain('reconnect_autoclaim')
          }
        }
        handle?.send?.(
          JSON.stringify({
            v: parsed.v === 2 ? 2 : 1,
            id: randomUUID(),
            ts: Date.now(),
            type: 'ack',
            frameId: parsed.id
          })
        )
        if (sessionView().revoked) {
          pauseRecovery()
          closeBridgeWs()
          disableManagedEntry()
          await clearPending(secrets)
          await clearKnowledgeSecret(secrets)
        } else if (parsed.type === 'task.wakeup') {
          if (parsed.storeId === currentStoreId() && fence === activeStoreFence) {
            await handleWakeup(parsed.taskId, parsed.storeId)
          }
        } else if (parsed.type === 'node.event') {
          if (parsed.event === 'node.scope_updated') await refreshAllowedStoresFromHeartbeat()
        } else if (parsed.type === 'approval.decided') {
          if (parsed.storeId === currentStoreId()) await handleApprovalDecided(parsed)
        } else if (parsed.type === 'approval.confirmed') {
          if (parsed.executed || parsed.executable || parsed.autoExecute || !parsed.dryRun) fail('本阶段不执行写入')
        } else if (parsed.type === 'store.team.updated') {
          if (cloudTransportSupportsBridgeGet()) {
            await refreshCloudTeamSnapshot({ hydrate: true, derive: true })
            startSoulWatch()
          } else if (cloudTransportSupportsBridge()) {
            await assembleSelected()
          }
        } else if (parsed.type === 'store.updated' || parsed.type === 'skill.updated') {
          if (cloudTransportSupportsBridge()) await assembleSelected()
        } else if (parsed.type === 'task.cancel') {
          const current = heldTask(parsed.taskId)
          if (current && cloudTransportSupportsBridge()) {
            const auth = await nodeAuth()
            await postBridge(
              auth.origin,
              `/api/bridge/tasks/${parsed.taskId}/fail`,
              {
                claimEpoch: parsed.claimEpoch,
                reason: 'cancelled',
                message: '任务已取消',
                retryable: false
              },
              { nodeId: auth.nodeId, token: auth.token, claimEpoch: parsed.claimEpoch }
            )
          }
        }
        postSidebar(statusPayload(true))
      },
      onClose(info) {
        if (generation !== wsGeneration) return
        wsGeneration++
        bridgeWs = null
        if (sessionView().revoked) {
          postSidebar(statusPayload(true))
          return
        }
        void handleUnexpectedClose(info)
      }
    })
    if (generation !== wsGeneration) {
      handle.close()
      return
    }
    bridgeWs = handle
    markReconnected()
  }

  async function waitForSnapshot(previousSeq: number): Promise<void> {
    const deadline = Date.now() + 3000
    while (sessionSnapshotSeq() <= previousSeq && Date.now() < deadline) {
      await sleep(20)
    }
    if (sessionSnapshotSeq() <= previousSeq) {
      fail('未能读取当前待审快照', 'unavailable')
    }
  }

  async function refreshLiveState(reuseSocket = false): Promise<void> {
    const socket = bridgeWs
    const epoch = sessionEpoch
    requireConnected()
    const auth = await nodeAuth()
    const nodeId = auth.nodeId
    const nodeToken = auth.token
    const origin = auth.origin
    const storeId = currentStoreId()
    bootstrapClass = null
    if (!reuseSocket) beginReconnect()
    try {
      const ifConfigVersion = reusableConfigVersion(nodeId, storeId)
      const bootHttp = await bootstrapStore(
        origin,
        storeId,
        { nodeId, nodeToken },
        {
          ...(ifConfigVersion !== null ? { ifConfigVersion } : {}),
          localState: { bots: [], skills: {}, agentKinds: {} }
        }
      )
      if (disposed || !auto || epoch !== sessionEpoch || (reuseSocket && socket !== bridgeWs)) fail('连接已变化')
      const boot = parseBootstrapRes(bootHttp.body, storeId)
      applyBootstrap(boot)
      if (!reuseSocket) {
        const previousSeq = sessionSnapshotSeq()
        await openBridgeWs()
        await waitForSnapshot(previousSeq)
      }
      if (bootHttp.idempotentReplay) {
        rejectIdempotentReplay()
      } else {
        applyReviewTargetHeader(bootHttp.reviewTargetHeader)
      }
      if (!reuseSocket) await assembleSelected()
      // Team snapshot is applied after store assembly so a v1 bootstrap without a
      // teamManifest cannot clear the v5 cloud team manifest/hydration state.
      if (cloudTransportSupportsBridgeGet()) {
        try {
          await refreshCloudTeamSnapshot({ hydrate: true, derive: true })
          if (getTeamSeats().length > 0) startSoulWatch()
        } catch {
          // snapshot fetch is best-effort; bootstrap still drives basic sync
        }
      }
      if (epoch === sessionEpoch) finishReconnect()
      bootstrapStoreId = storeId
      bootstrapClass = bootHttp.dataClassHeader ?? null
      await ceoDrain('bootstrap_autoclaim')
    } catch (error) {
      if (epoch === sessionEpoch && auto && !disposed) {
        markSyncGap(error instanceof Error ? error.message : '当前店铺同步失败')
      }
      throw error
    } finally {
      if (epoch === sessionEpoch) finishReconnect()
    }
  }

  async function connectLiveState(): Promise<void> {
    if (cloudTransportSupportsBootstrap()) {
      await refreshLiveState()
      rememberDisplayedReviewTarget()
      return
    }
    await openBridgeWs()
    await assembleSelected()
    markIdentityVerified()
  }

  async function submitApprovalAndRelease(tool: string, session: SessionRef): Promise<void> {
    const binding = managedBindingFor(session)
    if (!binding) return
    if (approvalInflight.has(binding.taskId)) return
    approvalInflight.add(binding.taskId)
    try {
      const auth = await nodeAuth()
      const view = sessionView()
      if (!view.connected || !isIdentityVerified()) return
      const task = heldTask(binding.taskId)
      if (!task || !cloudTransportSupportsBridge()) return
      if (task.status !== 'held') return
      if (task.claimEpoch !== binding.claimEpoch) return
      if (task.storeId !== binding.storeId) return
      if (!task.nodeId || task.nodeId !== binding.nodeId || auth.nodeId !== binding.nodeId) return
      if (view.selectedStoreId !== binding.storeId) return
      const storeLabel = view.stores.find((store) => store.storeId === binding.storeId)?.name ?? ''
      if (!storeLabel) return
      const current = heldTask(binding.taskId)
      if (!current || current.status !== 'held' || current.claimEpoch !== binding.claimEpoch) return
      const payload = {
        actionType:
          tool === 'change_price'
            ? 'change_price'
            : tool === 'mass_message'
              ? 'mass_message'
              : tool === 'paid_api_call'
                ? 'paid_api_call'
                : tool === 'publish_content'
                  ? 'publish_content'
                  : 'other_external',
        riskLevel: 'high' as const,
        summary: `${storeLabel} · 高风险动作待审阅`,
        toolFingerprint: sha256Hex(`dm-tool-v1\n${canonicalJson({ tool, args: {} })}`),
        target: { object: tool, scope: storeLabel, before: null, after: null },
        previewText: '只读草稿，批准后仍需确认'
      }
      const payloadSha256 = sha256Hex(`dm-approval-payload-v1\n${canonicalJson(payload)}`)
      const approval = parseApprovalRes(
        await postBridge(
          auth.origin,
          `/api/bridge/tasks/${binding.taskId}/approval-request`,
          { claimEpoch: binding.claimEpoch, ...payload, payloadSha256 },
          { nodeId: auth.nodeId, token: auth.token, claimEpoch: binding.claimEpoch }
        )
      )
      approvalSnapshotNeeded = true
      await markAwaitingApproval(binding.taskId, approval.approvalId, secrets, approval.expiresAt, {
        payloadSha256,
        toolFingerprint: payload.toolFingerprint
      })
    } finally {
      approvalInflight.delete(binding.taskId)
    }
  }

  orca.hooks.on('agent.tool.before', (event) => {
    const session = {
      terminalId: event.terminalId,
      workspaceId: event.workspaceId
    }
    const managed = isManagedSession(session)
    if (!managed) return undefined
    const decision = decideToolBefore({
      engine: event.agent,
      managed: true,
      tool: event.tool
    })
    if ('deny' in decision) {
      const online = sessionView().connected && isIdentityVerified()
      if (online) {
        queueMicrotask(() => {
          orca.log(redactSecrets('approval requested for managed tool'))
          void submitApprovalAndRelease(event.tool, session).catch(() => {
            orca.log(redactSecrets('approval request deferred'))
          })
        })
      }
      return { deny: online ? HIGH_RISK_ONLINE_PROMPT : HIGH_RISK_OFFLINE_PROMPT }
    }
    return undefined
  })

  orca.events.on('agent.status.changed', () => {
    if (!bridgeWs) scheduleRecovery()
  })

  panelHandle('sidebar.status', async (input) => {
    parseEmptyInput(input, 'sidebar.status')
    await requireSecretProtection(orca)
    await refreshCloudLabel()
    if (!bridgeWs) scheduleRecovery()
    const view = sessionView()
    const rebuild = approvalSnapshotNeeded || (view.lastFrameType === 'store.updated' && !view.lastSyncAt)
    if (!flight && bridgeWs && view.connected && cloudTransportSupportsBootstrap() &&
      (rebuild || view.reviewEnabled)) {
      sidebarRefresh ??= refreshLiveState(!rebuild)
        .then(() => { approvalSnapshotNeeded = false; rememberDisplayedReviewTarget() })
        .catch(() => undefined)
        .finally(() => { sidebarRefresh = null })
      await sidebarRefresh
    }
    if (getTeamManifest().length > 0) await refreshTeamInspectionNow({ autoMount: true })
    return statusPayload(true)
  })

  panelHandle('bridge.gaps', async (input) => {
    parseEmptyInput(input, 'bridge.gaps')
    return { gaps: hostCapabilityGaps() }
  })

  panelHandle('login.start', async (input) => {
    const parsedInput = parseLoginStartInput(input)
    await requireSecretProtection(orca)
    const epoch = sessionEpoch
    const active = activeAccount()
    const cfg = await readCloudSettings(orca)
    const targetUrl = parsedInput.cloudUrl ?? active?.cloudUrl ?? cfg.cloudUrl
    const targetPort = parsedInput.cloudUrl
      ? undefined
      : active
        ? active.cloudPort || undefined
        : cfg.cloudPort || undefined
    const origin = normalizeCloudOrigin(targetUrl, targetPort)
    const preserve = sessionView().loggedIn || Boolean(parsedInput.addAccount && active)
    const addMode = parsedInput.addAccount === true || preserve
    const pending = parseRegisterPending(
      await deviceStart(origin.origin, {
        nodeName: '超级达麦云桥接',
        orcaVersion: '1.4.274',
        hostApiVersion: `${orca.api.major}.${orca.api.minor}`,
        pluginVersion: PLUGIN_VERSION,
        capabilities: ['secrets-own', 'settings-own', 'notifications-show', 'agent-read']
      })
    )
    if (epoch !== sessionEpoch) fail('配对已取消', 'unavailable')
    const url = validatePairingJump(origin.origin, pending.verificationUrl)
    if (urlContainsToken(url)) fail('登录跳转不得携带节点凭证')
    if (preserve) beginAddPairing(pending)
    else beginPairing(pending)
    pairingTargetOrigin = origin.origin
    lastPairingPollAt = 0
    lastPairingPollOrigin = ''
    addingAccount = addMode
    await refreshCloudLabel()
    orca.log(redactSecrets('pairing page prepared'))
    const payload = statusPayload(true)
    postSidebar(payload)
    return { url, userCode: pending.userCode, openExternal: true }
  })

  panelHandle('login.poll', async (input) => {
    parseEmptyInput(input, 'login.poll')
    await requireSecretProtection(orca)
    const epoch = sessionEpoch
    const pairing = sessionView()
    if (!pairing.pairingPending) fail('请先开始配对')
    const deviceCode = pairingDeviceCode()
    if (!deviceCode) fail('请先开始配对')
    if (!pairingTargetOrigin) fail('请先开始配对')
    const origin = normalizeCloudOrigin(pairingTargetOrigin)
    const willSwitch = pairing.addingAccount && pairing.loggedIn
    const pollNow = pairingPollClockOverride ? pairingPollClockOverride() : Date.now()
    if (lastPairingPollAt > 0 && lastPairingPollOrigin === origin.origin && pollNow - lastPairingPollAt < 5600) {
      return statusPayload(true)
    }
    lastPairingPollAt = pollNow
    lastPairingPollOrigin = origin.origin
    try {
      let polled
      try {
        polled = parseRegisterPoll(await devicePoll(origin.origin, deviceCode))
      } catch (pollError) {
        // 429 / rate limit / transient network failures keep pendingPairing intact for the next poll.
        throw pollError
      }
      if (epoch !== sessionEpoch) fail('配对已取消', 'unavailable')
      if (polled.status === 'pending') {
        return statusPayload(true)
      }
      if (polled.status === 'denied') {
        clearPairing()
        pairingTargetOrigin = ''
        lastPairingPollAt = 0
        fail('配对已被拒绝，请重新开始', 'unavailable')
      }
      if (polled.status === 'expired') {
        clearPairing()
        pairingTargetOrigin = ''
        lastPairingPollAt = 0
        fail('配对已过期，请重新开始', 'unavailable')
      }
      const profileId = makeProfileId(origin.origin, polled.nodeId)
      const existing = findAccount(profileId)
      const nodeToken = polled.nodeToken ?? existing?.nodeToken
      if (!nodeToken) fail('云端未返回节点凭证', 'unavailable')
      assertWsUrl(origin.origin, polled.wsUrl)
      if (willSwitch) {
        detachActiveSession()
        await clearRuntimeSecrets()
      }
      const registered = { ...polled, nodeToken }
      await completeRegistration(registered, secrets)
      const view = sessionView()
      const storeName =
        view.storeLabel || view.stores.find((store) => store.storeId === view.selectedStoreId)?.name || ''
      const enterpriseName = polled.tenant.name || ''
      const label = buildAccountLabel(enterpriseName || storeName, origin.origin)
      const selectedStoreId = view.selectedStoreId || polled.allowedStores[0]?.storeId || ''
      const pilotStoreSlug = existing?.pilotStoreSlug || (await readOptionalSetting(orca, 'pilotStoreSlug'))
      const account: SavedAccount = {
        profileId,
        label,
        enterpriseName,
        cloudUrl: origin.origin,
        cloudPort: origin.port,
        pilotStoreSlug,
        nodeId: polled.nodeId,
        nodeToken,
        selectedStoreId,
        updatedAt: nextTimestamp()
      }
      savedAccounts = upsertAccount(savedAccounts, account)
      activeProfileId = profileId
      profileSessions[profileId] = {
        nodeId: polled.nodeId,
        tenantId: polled.tenant.id,
        tenantName: enterpriseName,
        allowedStores: polled.allowedStores,
        selectedStoreId,
        wsUrl: polled.wsUrl,
        protocolVersion: 1
      }
      await writeLegacySecretsFor(account)
      await persistProfiles()
      pairingTargetOrigin = ''
      lastPairingPollAt = 0
      lastPairingPollOrigin = ''
      addingAccount = false
      auto = true
      retryCount = 0
      await secrets.delete(pauseKey)
      await restorePending(secrets)
      restoreManagedFromPending()
      await refreshCloudLabel()
      if (willSwitch) {
        try {
          await connectOnce()
        } catch {
          scheduleRecovery()
        }
      } else {
        scheduleRecovery()
      }
      const payload = statusPayload(true)
      postSidebar(payload)
      return payload
    } catch (error) {
      if (!isTransientPairingPollError(error) && sessionView().pairingPending) {
        clearPairing()
        pairingTargetOrigin = ''
        lastPairingPollAt = 0
      }
      throw error
    }
  })

  async function removeCurrentAccount(input: unknown): Promise<SidebarStatus> {
    parseEmptyInput(input, 'account.remove')
    await requireSecretProtection(orca)
    detachActiveSession()
    resetSession()
    await clearRuntimeSecrets()
    addingAccount = false
    pairingTargetOrigin = ''
    const current = activeAccount() ?? mostRecentAccount(savedAccounts)
    if (current) {
      savedAccounts = savedAccounts.filter((account) => account.profileId !== current.profileId)
      delete profileSessions[current.profileId]
    }
    if (savedAccounts.length === 0) {
      await clearStoredProfiles()
      await refreshCloudLabel()
      const payload = statusPayload(true)
      postSidebar(payload)
      return payload
    }
    const next = mostRecentAccount(savedAccounts)
    if (next) {
      activeProfileId = next.profileId
      const identity = ensureProfileSession(next)
      if (!next.selectedStoreId && identity.selectedStoreId) next.selectedStoreId = identity.selectedStoreId
      savedAccounts = upsertAccount(savedAccounts, next)
      await writeLegacySecretsFor(next)
      await persistProfiles()
      const restored = await restoreStoredRegistration(secrets)
      if (!restored) {
        if (identity.selectedStoreId && identity.allowedStores.length > 0) adoptAccountIdentity(identity)
      }
      auto = true
      retryCount = 0
      await refreshCloudLabel()
      if (sessionView().loggedIn) {
        try {
          await connectOnce()
        } catch {
          scheduleRecovery()
        }
      }
    } else {
      activeProfileId = ''
      await persistProfiles()
      await refreshCloudLabel()
    }
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  }

  panelHandle('auth.reset', removeCurrentAccount)
  panelHandle('account.remove', removeCurrentAccount)

  panelHandle('account.beginAdd', async (input) => {
    parseEmptyInput(input, 'account.beginAdd')
    await requireSecretProtection(orca)
    await refreshCloudLabel()
    if (sessionView().pairingPending) {
      clearPairing()
      pairingTargetOrigin = ''
    }
    addingAccount = true
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  panelHandle('account.cancelAdd', async (input) => {
    parseEmptyInput(input, 'account.cancelAdd')
    await requireSecretProtection(orca)
    addingAccount = false
    pairingTargetOrigin = ''
    if (sessionView().pairingPending) clearPairing()
    if (!sessionView().loggedIn) {
      const active = activeAccount() ?? mostRecentAccount(savedAccounts)
      if (active) {
        const identity = ensureProfileSession(active)
        if (identity.selectedStoreId && identity.allowedStores.length > 0) {
          activeProfileId = active.profileId
          await writeLegacySecretsFor(active)
          adoptAccountIdentity(identity)
          await persistProfiles()
          auto = true
          retryCount = 0
          try {
            await connectOnce()
          } catch {
            scheduleRecovery()
          }
        }
      }
    }
    await refreshCloudLabel()
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  panelHandle('account.switch', async (input) => {
    const profileId = parseProfileIdInput(input, '切换账号')
    await requireSecretProtection(orca)
    const target = findAccount(profileId)
    if (!target) fail('账号不存在或已被移除', 'invalid_params')
    const view = sessionView()
    if (profileId === activeProfileId && view.loggedIn && !view.pairingPending && !addingAccount) {
      await refreshCloudLabel()
      const payload = statusPayload(true)
      postSidebar(payload)
      return payload
    }
    detachActiveSession()
    resetSession()
    await clearRuntimeSecrets()
    addingAccount = false
    pairingTargetOrigin = ''
    activeProfileId = target.profileId
    const identity = ensureProfileSession(target)
    if (!target.selectedStoreId && identity.selectedStoreId) target.selectedStoreId = identity.selectedStoreId
    target.updatedAt = nextTimestamp()
    savedAccounts = upsertAccount(savedAccounts, target)
    profileSessions[target.profileId] = identity
    await writeLegacySecretsFor(target)
    await persistProfiles()
    const restored = await restoreStoredRegistration(secrets)
    if (!restored) {
      const latest = profileSessions[target.profileId]
      if (latest && latest.wsUrl) adoptAccountIdentity(latest)
    }
    auto = true
    retryCount = 0
    await secrets.delete(pauseKey)
    await refreshCloudLabel()
    if (sessionView().loggedIn) {
      try {
        await connectOnce()
      } catch {
        scheduleRecovery()
      }
    }
    await probeAvailableAgents().catch(() => undefined)
    if (getTeamManifest().length > 0) await refreshTeamInspectionNow({ autoMount: true })
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  async function handleTeamInspect(input: unknown, method: 'team.inspect' | 'team.status'): Promise<SidebarStatus> {
    parseEmptyInput(input, method)
    await requireSecretProtection(orca)
    await probeAvailableAgents().catch(() => undefined)
    if (cloudTransportSupportsBridgeGet() && sessionView().loggedIn && !sessionView().revoked) {
      await refreshCloudTeamSnapshot({ hydrate: true, derive: true })
    } else if (getTeamManifest().length > 0) {
      await refreshTeamInspectionNow({ autoMount: false })
    }
    return statusPayload(true)
  }

  panelHandle('team.inspect', (input) => handleTeamInspect(input, 'team.inspect'))
  panelHandle('team.status', (input) => handleTeamInspect(input, 'team.status'))
  panelHandle('team.copyBootstrapPrompt', async (input) => {
    const { selectedAgent } = parseTeamCopyBootstrapPromptInput(input)
    const missingBots = await computeMissingSeatsFromDisk(getTeamManifest())
    if (missingBots.length === 0) {
      return {
        ok: true,
        copied: false,
        missingCount: 0,
        promptText: '',
        message: '本机已存在全部同名席位，无需重复建席'
      }
    }
    const promptText = buildOwnerSyncInstruction(missingBots, selectedAgent as AllowedAgent)
    try {
      await writeClipboardText(promptText)
      return {
        ok: true,
        copied: true,
        missingCount: missingBots.length,
        promptText,
        message: `已复制 ${missingBots.length} 席建席指令到系统剪贴板，请直接粘贴到本机任意 Bot 对话框`
      }
    } catch (error) {
      return {
        ok: false,
        copied: false,
        missingCount: missingBots.length,
        promptText,
        message: `${clipboardFailureMessage(error)}，已展开可见指令框，请手动全选复制`
      }
    }
  })
  panelHandle('ui.copyText', async (input) => {
    const text = parseUiCopyTextInput(input)
    try {
      await writeClipboardText(text)
      return { ok: true, copied: true, message: '已复制到系统剪贴板' }
    } catch (error) {
      return { ok: false, copied: false, message: clipboardFailureMessage(error) }
    }
  })

  async function pushLocalSelection(input: {
    storeId?: string
    selectedBotNames?: string[]
    selectedSkillSlugs?: string[]
    customReplacements?: MarketReplacementInput
  }): Promise<Record<string, unknown>> {
    if (!cloudTransportSupportsBridge()) fail('云端桥接接口暂不可用', 'unavailable')
    const view = sessionView()
    if (!view.loggedIn) fail('请先连接云端工作台', 'unavailable')
    const storeId = input.storeId || currentStoreId()
    if (!storeId) fail('请先选择要同步的店铺空间', 'state_conflict')
    if (!view.stores.some((store) => store.storeId === storeId)) fail('店铺未授权', 'forbidden')
    if (getTeamSeats().length === 0 && cloudTransportSupportsBridgeGet()) {
      await refreshCloudTeamSnapshot({ hydrate: false, derive: false })
    }
    const built = await collectLocalChangesForPush({
      storeId,
      selectedBotNames: input.selectedBotNames,
      selectedSkillSlugs: input.selectedSkillSlugs,
      customReplacements: input.customReplacements
    })
    if (built.payload.bots.length === 0 && built.payload.skills.length === 0) {
      fail('本机没有可同步的新增或变更内容', 'state_conflict')
    }
    if (!built.privacy.clean) {
      fail(`上传前隐私自检未通过：${built.privacy.label}`, 'invalid_params')
    }
    const auth = await nodeAuth()
    let rawPushResult: unknown
    try {
      rawPushResult = await postBridge(auth.origin, '/api/bridge/team/push', built.payload, {
        nodeId: auth.nodeId,
        token: auth.token
      })
    } catch (error) {
      const err = error as { code?: unknown; message?: unknown; status?: unknown; conflict?: unknown } | null
      const code = typeof err?.code === 'string' && err.code ? err.code : 'unavailable'
      const message = typeof err?.message === 'string' && err.message ? err.message : '云端桥接请求被拒绝'
      localPushState = { ok: false, code, message }
      throw Object.assign(new Error(message), {
        code,
        ...(typeof err?.status === 'number' ? { status: err.status } : {}),
        ...(typeof err?.conflict === 'boolean' ? { conflict: err.conflict } : {})
      })
    }
    const result = parseTeamPushRes(rawPushResult)
    if (cloudTransportSupportsBridgeGet()) {
      await refreshCloudTeamSnapshot({ hydrate: false, derive: false })
    }
    const pushedNames = [...new Set([...result.createdBots, ...result.updatedBots])]
    const reconciled = await reconcilePushedLocalSouls(pushedNames, {})
    for (const name of pushedNames) {
      if (!reconciled.synced.includes(name)) continue
      clearKeptLocalSoulSha(name)
    }
    await persistSoulSyncMap()
    await runHydrationNow()
    await refreshDerivedStates()
    localPushState = {
      ok: true,
      storeId: result.storeId,
      createdBots: [...result.createdBots],
      updatedBots: [...result.updatedBots],
      upsertedSkills: result.upsertedSkills.map((item) => ({ ...item })),
      skipped: [...result.skipped, ...built.skipped].map((item) => ({ ...item })),
      rejected: result.rejected.map((item) => ({ ...item })),
      configVersion: result.configVersion,
      privacy: built.privacy.label,
      selectedBotNames: [...built.selectedBotNames],
      selectedSkillSlugs: [...built.selectedSkillSlugs],
      reconciled: [...reconciled.synced]
    }
    return localPushState
  }

  panelHandle('market.inspectLocal', async (input) => {
    const parsedInput = parseReplacementOnlyInput(input, 'market.inspectLocal')
    await requireSecretProtection(orca)
    const inspected = await inspectLocalMarket({ customReplacements: parsedInput.customReplacements })
    marketInspectState = inspected as unknown as Record<string, unknown>
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  panelHandle('market.previewPack', async (input) => {
    const parsedInput = parseReplacementOnlyInput(input, 'market.previewPack')
    await requireSecretProtection(orca)
    const inspected = await inspectLocalMarket({ customReplacements: parsedInput.customReplacements })
    marketInspectState = inspected as unknown as Record<string, unknown>
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  panelHandle('market.publishFromLocal', async (input) => {
    const parsedInput = parseMarketPublishInput(input)
    await requireSecretProtection(orca)
    if (!canPublishOfficialMarket) fail('当前节点未绑定平台官方市场发布权限', 'market_publish_forbidden')
    if (!cloudTransportSupportsBridge()) fail('云端桥接接口暂不可用', 'unavailable')
    requireConnected()
    const meta = getTeamStoreMeta()
    const version = parsedInput.version ?? nextMinorVersion(meta?.packVersion)
    const built = await buildOfficialMarketPublishPayload({ version, customReplacements: parsedInput.customReplacements })
    if (!built.ok) {
      const missing = [...built.missingSeats, ...built.missingSkills]
      fail(
        missing.length > 0
          ? `本机对客 13 席或 9 套只读技能尚未齐全：缺少 ${missing.slice(0, 6).join('、')}`
          : `云端市场发布门禁未通过：${built.privacy.label}`,
        'state_conflict'
      )
    }
    const auth = await nodeAuth()
    try {
      const result = parseMarketPublishRes(
        await postBridge(auth.origin, '/api/bridge/market/publish', built.payload, {
          nodeId: auth.nodeId,
          token: auth.token
        })
      )
      marketPublishState = {
        ok: true,
        packSlug: result.packSlug,
        packVersion: result.packVersion,
        packName: result.packName,
        templateCount: result.templateCount,
        skillCount: result.skillCount,
        soulTotalBytes: result.soulTotalBytes,
        auditId: result.auditId,
        isDefault: result.isDefault,
        privacy: built.privacy.label,
        publishedAt: new Date().toISOString()
      }
      if (cloudTransportSupportsBridgeGet()) {
        await refreshCloudTeamSnapshot({ hydrate: false, derive: true })
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : '发布失败'
      marketPublishState = { ok: false, message }
      throw error
    }
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  panelHandle('market.publishPack', async (input) => {
    const parsedInput = parseMarketPublishInput(input)
    await requireSecretProtection(orca)
    if (!canPublishOfficialMarket) fail('当前节点未绑定平台官方市场发布权限', 'market_publish_forbidden')
    if (!cloudTransportSupportsBridge()) fail('云端桥接接口暂不可用', 'unavailable')
    requireConnected()
    const meta = getTeamStoreMeta()
    const version = parsedInput.version ?? nextMinorVersion(meta?.packVersion)
    const built = await buildOfficialMarketPublishPayload({ version, customReplacements: parsedInput.customReplacements })
    if (!built.ok) fail(`云端市场发布门禁未通过：${built.privacy.label}`, 'state_conflict')
    const auth = await nodeAuth()
    const result = parseMarketPublishRes(
      await postBridge(auth.origin, '/api/bridge/market/publish', built.payload, {
        nodeId: auth.nodeId,
        token: auth.token
      })
    )
    marketPublishState = {
      ok: true,
      packSlug: result.packSlug,
      packVersion: result.packVersion,
      packName: result.packName,
      templateCount: result.templateCount,
      skillCount: result.skillCount,
      soulTotalBytes: result.soulTotalBytes,
      auditId: result.auditId,
      isDefault: result.isDefault,
      privacy: built.privacy.label,
      publishedAt: new Date().toISOString()
    }
    if (cloudTransportSupportsBridgeGet()) await refreshCloudTeamSnapshot({ hydrate: false, derive: true })
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  panelHandle('team.inspectLocalChanges', async (input) => {
    const parsedInput = parseReplacementOnlyInput(input, 'team.inspectLocalChanges')
    await requireSecretProtection(orca)
    if (getTeamSeats().length === 0 && cloudTransportSupportsBridgeGet() && sessionView().loggedIn) {
      await refreshCloudTeamSnapshot({ hydrate: false, derive: false })
    }
    const inspectedChanges = (await inspectLocalChanges({ customReplacements: parsedInput.customReplacements })) as unknown as Record<string, unknown>
    localChangesState = inspectedChanges
    if (Array.isArray(inspectedChanges.candidates) && inspectedChanges.candidates.length > 0) localPushState = null
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  panelHandle('team.diffLocalChanges', async (input) => {
    const parsedInput = parseReplacementOnlyInput(input, 'team.diffLocalChanges')
    await requireSecretProtection(orca)
    if (getTeamSeats().length === 0 && cloudTransportSupportsBridgeGet() && sessionView().loggedIn) {
      await refreshCloudTeamSnapshot({ hydrate: false, derive: false })
    }
    const inspectedChanges = (await inspectLocalChanges({ customReplacements: parsedInput.customReplacements })) as unknown as Record<string, unknown>
    localChangesState = inspectedChanges
    if (Array.isArray(inspectedChanges.candidates) && inspectedChanges.candidates.length > 0) localPushState = null
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  panelHandle('team.pushLocalChanges', async (input) => {
    const parsedInput = parseTeamPushInput(input)
    await requireSecretProtection(orca)
    await pushLocalSelection(parsedInput)
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  panelHandle('team.hydrateSouls', async (input) => {
    const parsedInput = parseHydrateSoulsInput(input)
    await requireSecretProtection(orca)
    if (parsedInput.manualRecheck) {
      // Manual black-button recheck explicitly clears the keep-local dismissal so a still-different
      // local SOUL.md re-expands the single 3-button conflict decision box.
      setKeptLocalSoulShas({})
      if (cloudTransportSupportsBridgeGet() && sessionView().loggedIn && !sessionView().revoked) {
        await refreshCloudTeamSnapshot({ hydrate: false, derive: false })
      }
    }
    if (getTeamSeats().length === 0 && cloudTransportSupportsBridgeGet() && sessionView().loggedIn && !sessionView().revoked) {
      await refreshCloudTeamSnapshot({ hydrate: false, derive: false })
    }
    await runHydrationNow()
    await refreshDerivedStates()
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  async function resolveSoulConflictRequest(parsedInput: ParsedResolveSoulConflictInput): Promise<SidebarStatus> {
    const currentDiffs = getTeamSoulDiffs().map((item) => item.name)
    const currentErrorItems = getTeamSoulConflicts().map((item) => item.name)
    const defaultTargets = currentDiffs.length > 0 ? currentDiffs : currentErrorItems
    const targetNames = parsedInput.scope === 'all'
      ? (parsedInput.names.length > 0 ? parsedInput.names : defaultTargets)
      : parsedInput.names
    if (parsedInput.choice === 'use_cloud' && parsedInput.confirmed !== true) {
      fail('覆盖本机 SOUL.md 必须先完成二次确认（confirmed: true）', 'confirmation_required')
    }
    if (targetNames.length === 0) fail('当前没有待处置的 SOUL.md 差异', 'state_conflict')
    if (parsedInput.choice === 'push_local') {
      const preflight = await scanSoulConflictsPushPreflight({ names: targetNames })
      if (!preflight.clean) {
        const detail = preflight.blocked
          .map((item) => `${item.name}（${item.reason}：${item.hits.join(' / ')}）`)
          .join('；')
        const message = `发网前隐私自检阻断：${detail}，已整体阻止上传，云端零写入`
        localPushState = {
          ok: false,
          code: 'privacy_blocked',
          message,
          blocked: preflight.blocked.map((item) => ({
            name: item.name,
            hits: [...item.hits],
            reason: item.reason
          }))
        }
        throw Object.assign(new Error(message), { code: 'privacy_blocked' })
      }
      if (preflight.targetNames.length === 0) {
        fail(
          preflight.internalExcluded.length > 0
            ? '仅包含内部研发岗，已按规则排除，无可反推席位'
            : '没有可反推的差异席位',
          'state_conflict'
        )
      }
      await pushLocalSelection({ selectedBotNames: preflight.targetNames })
    } else if (parsedInput.choice === 'keep_local') {
      localPushState = null
      if (parsedInput.scope === 'single' && parsedInput.name) {
        await resolveSoulConflictLocally({ name: parsedInput.name, choice: 'keep_local' })
      } else {
        const result = await resolveSoulConflictsKeepLocal({ names: targetNames })
        if (result.resolved.length === 0) {
          fail(
            result.skipped.length > 0
              ? `无法保留本机配置：${result.skipped.map((item) => `${item.name}（${item.reason}）`).join('、')}`
              : '未找到可保留的差异席位',
            'state_conflict'
          )
        }
      }
      await persistSoulSyncMap()
      await runHydrationNow()
      await refreshDerivedStates()
    } else {
      localPushState = null
      if (parsedInput.scope === 'single' && parsedInput.name) {
        await resolveSoulConflictLocally({ name: parsedInput.name, choice: 'use_cloud', confirmed: true })
      } else {
        const result = await resolveSoulConflictsUseCloud({ names: targetNames, confirmed: true })
        if (result.resolved.length === 0) {
          fail(
            result.skipped.length > 0
              ? `无法采用云端版本：${result.skipped.map((item) => `${item.name}（${item.reason}）`).join('、')}`
              : '未找到可处置的差异席位',
            'state_conflict'
          )
        }
      }
      await persistSoulSyncMap()
      await runHydrationNow()
      await refreshDerivedStates()
    }
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  }

  panelHandle('team.resolveSoulConflict', async (input) => {
    const parsedInput = parseResolveSoulConflictInput(input)
    await requireSecretProtection(orca)
    return await resolveSoulConflictRequest(parsedInput)
  })

  panelHandle('team.resolveSoulConflicts', async (input) => {
    const parsedInput = parseResolveSoulConflictInput(input)
    await requireSecretProtection(orca)
    return await resolveSoulConflictRequest(parsedInput)
  })

  panelHandle('team.syncBots', async (input) => {
    const parsedInput = parseTeamSyncBotsInput(input)
    await requireSecretProtection(orca)
    const result = await syncTeamBots({ selectedAgent: parsedInput.selectedAgent })
    if (result.mode !== 'already_ready') startTeamAutoMount()
    await refreshTeamInspectionNow({ autoMount: false })
    if (getTeamSeats().length > 0) {
      startSoulWatch()
      void runHydrationNow().catch(() => undefined)
    }
    const payload: SidebarStatus = {
      ...statusPayload(true),
      mode: result.mode,
      ...(result.bootstrapBot ? { bootstrapBot: result.bootstrapBot } : {}),
      ...(result.delivered !== undefined ? { delivered: result.delivered } : {}),
      commandLines: result.commandLines ?? [],
      commandLineCount: result.commandLineCount ?? (result.commandLines ? result.commandLines.length : 0),
      ...(result.copyPrompt ? { copyPrompt: result.copyPrompt } : {}),
      ...(result.chatId ? { chatId: result.chatId } : {}),
      ...(result.focused !== undefined ? { focused: result.focused } : {}),
      ...(result.zeroBotGuide ? { zeroBotGuide: serializeZeroBotGuide(result.zeroBotGuide) } : {}),
      teamSync: serializeTeamSyncResult(result)
    }
    postSidebar(payload)
    return payload
  })

  panelHandle('team.mountSkills', async (input) => {
    parseEmptyInput(input, 'team.mountSkills')
    await requireSecretProtection(orca)
    const manifest = getTeamManifest()
    if (manifest.length === 0) fail('尚未同步云端团队清单，请先连接并同步团队', 'state_conflict')
    const result = await mountTeamSkills(manifest, getTeamSkillContents())
    await runHydrationNow()
    const refreshedInspection = getTeamInspection() ?? result.inspection
    if (refreshedInspection.allReady) {
      stopTeamAutoMount()
      stopSoulWatch()
    }
    const payload: SidebarStatus = {
      ...statusPayload(true),
      teamMount: serializeTeamMountResult({ ...result, inspection: refreshedInspection })
    }
    postSidebar(payload)
    return payload
  })

  panelHandle('team.stopWatch', async (input) => {
    parseEmptyInput(input, 'team.stopWatch')
    stopTeamAutoMount()
    stopSoulWatch()
    return statusPayload(true)
  })

  panelHandle('sync.connect', async (input) => {
    const { storeId } = parseSyncConnectInput(input)
    await requireSecretProtection(orca)
    cancelRetry()
    auto = true
    retryCount = 0
    await secrets.delete(pauseKey)
    if (!auto || disposed) fail('连接已取消')
    try {
      await connectOnce(storeId)
    } catch (error) {
      if (sessionView().stores.some((s) => s.storeId === (storeId ?? currentStoreId()))) scheduleRecovery()
      throw error
    }
    await probeAvailableAgents().catch(() => undefined)
    if (cloudTransportSupportsBridgeGet()) {
      await refreshCloudTeamSnapshot({ hydrate: true, derive: true })
      if (getTeamSeats().length > 0) startSoulWatch()
    } else if (getTeamManifest().length > 0) {
      await refreshTeamInspectionNow({ autoMount: true })
    }
    return statusPayload(true)
  })

  panelHandle('sync.disconnect', async (input) => {
    parseEmptyInput(input, 'sync.disconnect')
    await requireSecretProtection(orca)
    localPushState = null
    stopTeamAutoMount()
    stopSoulWatch()
    pauseRecovery()
    closeBridgeWs()
    disconnectCloud()
    await secrets.set(pauseKey, currentNodeId() ?? '')
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  panelHandle('store.select', async (input) => {
    const { storeId } = parseStoreSelectInput(input)
    await requireSecretProtection(orca)
    requireConnected()
    await fenceStoreSwitch()
    selectStore(storeId)
    const active = activeAccount()
    if (active) {
      active.selectedStoreId = storeId
      active.updatedAt = nextTimestamp()
      const existing = profileSessions[active.profileId]
      if (existing) profileSessions[active.profileId] = { ...existing, selectedStoreId: storeId }
      savedAccounts = upsertAccount(savedAccounts, active)
      await writeLegacySecretsFor(active)
      await persistProfiles()
    }
    try {
      await connectLiveState()
      await syncActiveAccountFromSession()
    } catch (error) {
      markSyncGap(error instanceof Error ? error.message : '切店后无法读取当前店铺')
      throw error
    }
    await probeAvailableAgents().catch(() => undefined)
    if (cloudTransportSupportsBridgeGet()) {
      await refreshCloudTeamSnapshot({ hydrate: true, derive: true })
      if (getTeamSeats().length > 0) startSoulWatch()
    } else if (getTeamManifest().length > 0) {
      await refreshTeamInspectionNow({ autoMount: true })
    }
    return statusPayload(true)
  })

  panelHandle('bridge.frame', async (input) => {
    await requireSecretProtection(orca)
    const parsed = await applyServerFrame(input, secrets)
    if (sessionView().revoked) {
      pauseRecovery()
      closeBridgeWs()
      await clearPending(secrets)
      await clearKnowledgeSecret(secrets)
      await dropActiveProfileAfterInvalid()
    } else if (parsed.type === 'task.wakeup') {
      if (parsed.storeId === currentStoreId()) await handleWakeup(parsed.taskId, parsed.storeId)
    } else if (parsed.type === 'approval.decided') {
      if (parsed.storeId === currentStoreId()) await handleApprovalDecided(parsed)
    } else if (parsed.type === 'approval.confirmed') {
      if (parsed.executed || parsed.executable || parsed.autoExecute || !parsed.dryRun) fail('本阶段不执行写入')
    } else if (parsed.type === 'store.team.updated') {
      if (cloudTransportSupportsBridgeGet()) {
        await refreshCloudTeamSnapshot({ hydrate: true, derive: true })
        startSoulWatch()
      }
    }
    const payload = statusPayload(true)
    postSidebar(payload)
    return payload
  })

  panelHandle('review.open', async (input) => {
    const { approvalId } = parseReviewOpenInput(input)
    assertCanonicalUuid(approvalId, 'approvalId')
    await requireSecretProtection(orca)
    requireConnected()
    if (cloudTransportSupportsBootstrap()) {
      await refreshLiveState()
    }
    const pending = verifyReviewTarget(approvalId)
    const active = activeAccount()
    const cfg = await readCloudSettings(orca)
    const trustedCloudUrl = active ? active.cloudUrl : cfg.cloudUrl
    const trustedCloudPort = active ? active.cloudPort || undefined : cfg.cloudPort || undefined
    const origin = normalizeCloudOrigin(trustedCloudUrl, trustedCloudPort)
    const approvalUrl = expectedApprovalUrl(trustedCloudUrl, pending.approvalId, trustedCloudPort)
    if (approvalUrl !== `${origin.origin}/approvals/${pending.approvalId}`) {
      fail('审阅链接与可信来源不一致')
    }
    const url = validateApprovalJump({
      cloudUrl: trustedCloudUrl,
      cloudPort: trustedCloudPort,
      approvalId: pending.approvalId,
      responseApprovalId: pending.approvalId,
      approvalUrl
    })
    if (urlContainsToken(url)) fail('审阅跳转不得携带节点凭证')
    const dry = verifyApprovalDecidedDryRun({
      decision: 'approved',
      payloadSha256: 'a'.repeat(64),
      expectedSha256: 'a'.repeat(64)
    })
    if (dry.execute || hasRealWritePath()) fail('本阶段不执行写入')
    return { url }
  })

  panelHandle('knowledge.search', async (input) => {
    await requireSecretProtection(orca)
    requireConnected()
    if (!input || typeof input !== 'object' || typeof (input as { query?: unknown }).query !== 'string') {
      fail('请输入检索内容', 'invalid_params')
    }
    const auth = await nodeAuth()
    return searchKnowledge({
      origin: auth.origin,
      storeId: sessionView().selectedStoreId,
      query: (input as { query: string }).query,
      secrets,
      nodeId: auth.nodeId
    })
  })

  panelHandle('artifact.upload', async (input) => {
    await requireSecretProtection(orca)
    requireConnected()
    if (!input || typeof input !== 'object') fail('产物无效', 'invalid_params')
    const body = input as { taskId?: string; claimEpoch?: number; title?: string; bytesBase64?: string }
    if (!body.taskId || !body.claimEpoch || !body.title || !body.bytesBase64) fail('产物无效', 'invalid_params')
    assertWritableEpoch(body.taskId, body.claimEpoch)
    const auth = await nodeAuth()
    const bytes = Uint8Array.from(Buffer.from(body.bytesBase64, 'base64'))
    return await uploadTaskArtifact({
      origin: auth.origin,
      taskId: body.taskId,
      auth: { nodeId: auth.nodeId, token: auth.token, claimEpoch: body.claimEpoch },
      kind: 'image',
      mime: 'image/png',
      title: body.title,
      bytes,
      filename: 'card.png'
    })
  })

  panelHandle('approval.consume', async (input) => {
    await requireSecretProtection(orca)
    requireConnected()
    if (!input || typeof input !== 'object') fail('确认无效', 'invalid_params')
    const body = input as { approvalId?: string; payloadSha256?: string }
    if (!body.approvalId || !body.payloadSha256) fail('确认无效', 'invalid_params')
    if (sessionView().revoked) fail('过期、撤权或上下文失效，已拒绝', 'unavailable')
    const consumed = await consumeOnce(body.approvalId, body.payloadSha256, secrets)
    if (consumed.status !== 'consumed') fail('确认后不得恢复执行')
    return { execute: false, status: 'consumed' }
  })

  panelHandle('approval.observeClosure', async (input) => {
    await requireSecretProtection(orca)
    requireConnected()
    if (!input || typeof input !== 'object') fail('确认收尾无效', 'invalid_params')
    const body = input as { approvalId?: string }
    if (!body.approvalId) fail('确认收尾无效', 'invalid_params')
    if (sessionView().revoked) fail('过期、撤权或上下文失效，已拒绝', 'unavailable')
    const evidence = parseDryRunConfirmEvidence(input)
    const closed = await markDryRunConfirmed(body.approvalId, evidence.uiLabel, secrets)
    if (closed.status !== 'consumed' || closed.uiLabel !== evidence.uiLabel) fail('确认后不得恢复执行')
    postSidebar(statusPayload(true))
    return { execute: false, executed: false, dryRun: true, status: 'consumed', uiLabel: evidence.uiLabel }
  })

  await restorePending(secrets)
  restoreManagedFromPending()
  await initializeProfiles()
  try {
    const rawSoulSync = await secrets.get('lastSyncedSoulSha')
    if (rawSoulSync) {
      const parsedSoulSync = JSON.parse(rawSoulSync) as unknown
      if (parsedSoulSync && typeof parsedSoulSync === 'object' && !Array.isArray(parsedSoulSync)) {
        setLastSyncedSoulShas(parsedSoulSync as Record<string, string>)
      }
    }
    const rawKeptSoul = await secrets.get('keptLocalSoulSha')
    if (rawKeptSoul) {
      const parsedKept = JSON.parse(rawKeptSoul) as unknown
      if (parsedKept && typeof parsedKept === 'object' && !Array.isArray(parsedKept)) {
        setKeptLocalSoulShas(parsedKept as Record<string, string>)
      }
    }
  } catch {
    // ignore malformed local sync map; hydration will re-establish it
  }
  const restored = await restoreActiveRegistration()
  let auto = restored && (await secrets.get(pauseKey)) !== currentNodeId()
  await refreshCloudLabel()
  scheduleRecovery()
  const heartbeatTimer = setInterval(() => {
    if (disposed) return
    void (async () => {
      try {
        const round = await heartbeatRound()
        if (round && round.queuedTaskCount > 0) await ceoDrain('heartbeat_autoclaim')
      } catch {
        // next interval or reconnect retries the heartbeat
      }
    })()
  }, HEARTBEAT_INTERVAL_MS)
  heartbeatTimer.unref?.()
  void probeAvailableAgents().catch(() => undefined)
  shutdownWorker = () => {
    disposed = true
    sessionEpoch += 1
    stopTeamAutoMount()
    stopSoulWatch()
    clearInterval(heartbeatTimer)
    pauseRecovery()
    closeBridgeWs()
    disconnectCloud()
  }
}
