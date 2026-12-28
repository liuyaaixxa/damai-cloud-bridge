import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { isWriteSkillSlug } from './capabilities.ts'
import { resolveOrcaCliPath } from './exec.ts'
import { assertArgvSafe, buildCliArgv, runCli as defaultRunCli } from './cli.ts'
import {
  parseCliArgsToSlots,
  parseJsonLoose,
  resolveSenderWorktreeSelector as resolveSenderWorktreeSelectorCore,
  withOrchestrationSenderTerminal as withOrchestrationSenderTerminalCore
} from './orchestration-sender.ts'
import {
  createPrivateTempDir,
  hasShellMeta,
  isSafeBotId,
  sanitizeArgvToken,
  sanitizeCliSubject,
  writePrivateBodyFile
} from './argv-safety.ts'
import { getCliRunner } from './dispatch.ts'
import {
  cleanCliBotName,
  LOCAL_REGISTRY_ERROR_MESSAGE,
  pickHelperBot,
  resolveLiveLocalBots,
  type LiveLocalBots,
  type LocalBotEntry,
  type LocalCliBotEntry
} from './local-bots.ts'
import { findForbiddenLeaks } from './privacy-guard.ts'
import type { CloudTeamSeat, CloudTeamSnapshot, TeamBotManifestItem } from './schema.ts'
import type { MarketSanitizeOptions } from './sanitizer.ts'
import {
  INTERNAL_RD_BOT_NAMES,
  INTERNAL_RD_ENGINEERING_SKILLS,
  OFFICIAL_CLIENT_SKILL_SET,
  isInternalRdBot,
  isSkippedLocalGuideBot,
  sanitizeAndGateReadOnlySkill,
  sanitizeMarketText,
  scanLocalPayloadPrivacy
} from './sanitizer.ts'
export type { TeamBotManifestItem, TeamBotSkillRef } from './schema.ts'

export const ALLOWED_AGENTS = ['antigravity', 'claude', 'opencode', 'codex'] as const
export type AllowedAgent = (typeof ALLOWED_AGENTS)[number]

const AGENT_LABELS: Record<AllowedAgent, string> = {
  antigravity: 'Antigravity',
  claude: 'Claude Code',
  opencode: 'OpenCode',
  codex: 'Codex'
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/
const BOT_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,47}$/u
const STRICT_BOT_TOKEN_RE = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,47}$/u
const CONTROL_RE = /[\u0000-\u001f\u007f]/g
const MAX_SKILL_MD_BYTES = 262_144
const FRONTMATTER_FORBIDDEN_KEY = /^(?:hooks?|commands?|exec|shell|scripts?|tools?|allowed-tools|pre|post|run|license|metadata|compatibility)$/i

export type TeamSkillContent = {
  skillMd: string
  skillMdSha256: string
  bundleSha256?: string
}

export type { LocalBotEntry, LocalCliBotEntry } from './local-bots.ts'

export type MatchedBot = {
  slug: string
  name: string
  purpose: string
  roleGroup: string
  skillSlugs: string[]
  botDir: string
}

export type MissingBot = {
  slug: string
  name: string
  purpose: string
  roleGroup: string
  skillSlugs: string[]
  watches?: string
  does?: string
  reports?: string
}

export type LocalTeamInspection = {
  cloudBotCount: number
  localBotCount: number
  localMatchedCount: number
  missingCount: number
  expectedSkillMountCount: number
  mountedSkillCount: number
  matchedBots: MatchedBot[]
  missingBots: MissingBot[]
  localBots: LocalBotEntry[]
  localBootstrapBots: string[]
  cliBotNames: Set<string>
  botIds: Map<string, string>
  localBotDirs: Map<string, string>
  allBotsMatched: boolean
  allReady: boolean
  localRegistryError: string | null
  botsRootReal: string | null
}

export type AgentOption = {
  id: AllowedAgent
  label: string
  available: boolean
}

export type ZeroBotGuide = {
  mode: 'zero_bot_guide'
  firstSeat: { name: string; purpose: string }
  copyPrompt: string
  filePath: string
  message: string
}

export type TeamSyncResult = {
  mode: 'already_ready' | 'handoff' | 'zero_bot_guide'
  message: string
  selectedAgent: AllowedAgent
  missingCount: number
  bootstrapBot?: string
  delivered?: boolean
  commandLines?: string[]
  commandLineCount?: number
  inspection: LocalTeamInspection
  mount?: MountSkillsResult
  zeroBotGuide?: ZeroBotGuide
  firstSeat?: { name: string; purpose: string }
  copyPrompt?: string
  filePath?: string
  chatId?: string
  focused?: boolean
}

export type TeamMountFailure = {
  slug: string
  bot: string
  reason: string
}

export type MountSkillsResult = {
  mounted: number
  skipped: number
  failed: TeamMountFailure[]
  inspection: LocalTeamInspection
}

export type TeamEvent = {
  mode: 'handoff' | 'zero_bot_guide'
  bootstrapBot?: string
  delivered?: boolean
  missingCount: number
  commandLines?: string[]
  zeroBotGuide?: ZeroBotGuide
  message: string
}

export type TeamCliRunner = (args: readonly string[]) => Promise<string>

export type TeamOptions = {
  homeDir?: string | null
  orcaPath?: string
  runCli?: TeamCliRunner
  cliBotNames?: Iterable<string>
  cliBots?: Iterable<LocalCliBotEntry | string>
  cliOutput?: unknown
  /** Internal: reuse a single resolved live-registry snapshot inside one operation. */
  liveSnapshot?: LiveLocalBots
}

export type LocalTeamInjection = Pick<
  TeamOptions,
  'runCli' | 'cliBotNames' | 'cliBots' | 'cliOutput' | 'orcaPath' | 'liveSnapshot'
>

async function requireLiveOrThrow(
  options: TeamOptions,
  homeDir?: string,
  manifest?: TeamBotManifestItem[]
): Promise<LiveLocalBots> {
  const live = await resolveTeamLive(options, homeDir)
  if (!live.ok || live.localRegistryError) {
    const message = live.localRegistryError ?? LOCAL_REGISTRY_ERROR_MESSAGE
    state.localRegistryError = message
    const targetManifest = manifest ?? state.manifest
    if (targetManifest.length > 0) {
      await inspectLocalTeam(targetManifest, {
        ...options,
        ...(homeDir !== undefined ? { homeDir } : {}),
        liveSnapshot: live
      })
    }
    registryUnavailable(message)
  }
  state.localRegistryError = null
  return live
}

export type TeamStoreMeta = {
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
  allStoreBotNames: string[]
  generatedAt: string
}

export type SoulHydrationAction = {
  name: string
  slug: string
  kind: 'created' | 'updated' | 'upgraded_initial' | 'unchanged' | 'conflict' | 'missing' | 'kept_local'
  localSha256?: string
  previousLocalSha256?: string
  cloudSha256?: string
  bytes?: number
  backupPath?: string
}

export type SoulSeatDiff = {
  name: string
  slug: string
  localSha256: string
  cloudSha256: string
  localBytes: number
  cloudBytes: number
}

export type SoulHydrationSummary = {
  enabledSeats: number
  localMatched: number
  synced: number
  created: number
  updated: number
  upgradedInitial: number
  unchanged: number
  keptLocal: number
  diffs: number
  conflicts: number
  missing: number
  mountedSkills: number
  skippedSkills: number
  failedSkills: number
  mountedSkillTotal: number
  expectedSkillMountTotal: number
  pendingSkillCount: number
  actions: SoulHydrationAction[]
  conflictsList: SoulSeatDiff[]
  diffsList: SoulSeatDiff[]
  skillHashes: { slug: string; sha256: string; seatCount: number }[]
  notice: string
}

export type LocalSkillChange = {
  slug: string
  bytes: number
  sha256: string
  status: 'new' | 'modified' | 'unchanged'
  official: boolean
}

export type LocalChangeCandidate = {
  kind: 'new_bot' | 'soul_update' | 'skill_update'
  name: string
  slug: string
  sameAsCloudSeat: boolean
  soulBytes: number
  soulSha256: string
  cloudSha256: string
  skills: LocalSkillChange[]
  selected: boolean
}

export type LocalChangesInspection = {
  storeName: string
  localBotCount: number
  candidates: LocalChangeCandidate[]
  selectedBotNames: string[]
  selectedSkillSlugs: string[]
  selectedCount: number
  counts: { newBots: number; soulUpdates: number; newSkills: number; modifiedSkills: number }
  privacy: { clean: boolean; hits: string[]; label: string }
  skipped: { name: string; reason: string }[]
}

type DetailedCandidate = LocalChangeCandidate & {
  botDir: string
  localSoul: string
  localSkills: { slug: string; skillMd: string; sha256: string; bytes: number; status: 'new' | 'modified' | 'unchanged'; official: boolean }[]
  cloudSeat: CloudTeamSeat | null
}

type TeamGlobalState = {
  manifest: TeamBotManifestItem[]
  storeSlug: string
  skillContents: Map<string, TeamSkillContent>
  inspection: LocalTeamInspection | null
  agentOptions: AgentOption[]
  selectedAgent: AllowedAgent
  zeroBotGuide: ZeroBotGuide | null
  lastNotice: string
  lastEvent: TeamEvent | null
  watchStartedAt: number | null
  seats: CloudTeamSeat[]
  storeMeta: TeamStoreMeta | null
  lastSyncedSoulShas: Record<string, string>
  keptLocalSoulShas: Record<string, string>
  hydration: SoulHydrationSummary | null
  conflicts: SoulHydrationSummary['conflictsList']
  diffs: SoulHydrationSummary['diffsList']
  localRegistryError: string | null
}

const state: TeamGlobalState = {
  manifest: [],
  storeSlug: '',
  skillContents: new Map(),
  inspection: null,
  agentOptions: [],
  selectedAgent: 'antigravity',
  zeroBotGuide: null,
  lastNotice: '',
  lastEvent: null,
  watchStartedAt: null,
  seats: [],
  storeMeta: null,
  lastSyncedSoulShas: {},
  keptLocalSoulShas: {},
  hydration: null,
  conflicts: [],
  diffs: [],
  localRegistryError: null
}

function fail(message: string, code = 'invalid_params'): never {
  throw Object.assign(new Error(message), { code })
}

export function setTeamManifest(manifest: TeamBotManifestItem[], storeSlug = ''): void {
  state.manifest = Array.isArray(manifest) ? [...manifest] : []
  state.storeSlug = storeSlug
  state.inspection = null
  state.zeroBotGuide = null
  state.lastEvent = null
  state.lastNotice = ''
}

export function setTeamStoreSlug(storeSlug: string): void {
  state.storeSlug = storeSlug
}

export function setTeamSkillContent(slug: string, content: TeamSkillContent): void {
  state.skillContents.set(slug, content)
}

export function setTeamSkillContents(contents: Iterable<[string, TeamSkillContent]>): void {
  state.skillContents = new Map(contents)
}

export function clearTeamSkillContents(): void {
  state.skillContents.clear()
}

export function getTeamManifest(): TeamBotManifestItem[] {
  return state.manifest
}

export function getTeamSkillContents(): Map<string, TeamSkillContent> {
  return state.skillContents
}

export function getTeamInspection(): LocalTeamInspection | null {
  return state.inspection
}

export function getTeamSelectedAgent(): AllowedAgent {
  return state.selectedAgent
}

export function getTeamAgentOptions(): AgentOption[] {
  return state.agentOptions
}

export function getTeamZeroBotGuide(): ZeroBotGuide | null {
  return state.zeroBotGuide
}

export function getTeamLastEvent(): TeamEvent | null {
  return state.lastEvent
}

export function getTeamNotice(): string {
  return state.lastNotice
}

export function getTeamLocalRegistryError(): string | null {
  return state.localRegistryError
}

export function getTeamWatchStartedAt(): number | null {
  return state.watchStartedAt
}

export function setTeamWatchStartedAt(value: number | null): void {
  state.watchStartedAt = value
}

export function getTeamSeats(): CloudTeamSeat[] {
  return state.seats
}

export function getTeamStoreMeta(): TeamStoreMeta | null {
  return state.storeMeta
}

export function setTeamSeats(seats: CloudTeamSeat[]): void {
  state.seats = Array.isArray(seats) ? [...seats] : []
}

export function setTeamStoreMeta(meta: TeamStoreMeta | null): void {
  state.storeMeta = meta
}

export function getLastSyncedSoulShas(): Record<string, string> {
  return { ...state.lastSyncedSoulShas }
}

export function setLastSyncedSoulShas(map: Record<string, string>): void {
  const next: Record<string, string> = {}
  for (const [name, sha] of Object.entries(map ?? {})) {
    if (typeof name === 'string' && /^[a-f0-9]{64}$/.test(String(sha))) next[name] = String(sha)
  }
  state.lastSyncedSoulShas = next
}

export function markSoulSynced(name: string, sha: string): void {
  if (typeof name === 'string' && name.length > 0 && /^[a-f0-9]{64}$/.test(sha)) {
    state.lastSyncedSoulShas = { ...state.lastSyncedSoulShas, [name]: sha }
  }
}

export function getKeptLocalSoulShas(): Record<string, string> {
  return { ...state.keptLocalSoulShas }
}

export function setKeptLocalSoulShas(map: Record<string, string>): void {
  const next: Record<string, string> = {}
  for (const [name, sha] of Object.entries(map ?? {})) {
    if (typeof name === 'string' && /^[a-f0-9]{64}$/.test(String(sha))) next[name] = String(sha)
  }
  state.keptLocalSoulShas = next
}

export function clearKeptLocalSoulSha(name: string): void {
  if (typeof name === 'string' && name in state.keptLocalSoulShas) {
    const next = { ...state.keptLocalSoulShas }
    delete next[name]
    state.keptLocalSoulShas = next
  }
}

export function getTeamHydration(): SoulHydrationSummary | null {
  return state.hydration
}

export function getTeamSoulConflicts(): SoulHydrationSummary['conflictsList'] {
  return state.conflicts
}

export function getTeamSoulDiffs(): SoulHydrationSummary['diffsList'] {
  return state.diffs
}

export function setTeamNotice(value: string): void {
  state.lastNotice = value
}

export function resetTeamState(): void {
  state.manifest = []
  state.storeSlug = ''
  state.skillContents = new Map()
  state.inspection = null
  state.agentOptions = []
  state.selectedAgent = 'antigravity'
  state.zeroBotGuide = null
  state.lastNotice = ''
  state.lastEvent = null
  state.watchStartedAt = null
  state.seats = []
  state.storeMeta = null
  state.lastSyncedSoulShas = {}
  state.keptLocalSoulShas = {}
  state.hydration = null
  state.conflicts = []
  state.diffs = []
  state.localRegistryError = null
}

function resolveHomeDir(options: TeamOptions = {}): string {
  if (typeof options.homeDir === 'string' && options.homeDir.length > 0) return options.homeDir
  if (typeof process.env.HOME === 'string' && process.env.HOME.length > 0) return process.env.HOME
  return os.homedir()
}

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex')
}

function symlinkError(): never {
  throw Object.assign(new Error('symlink_forbidden'), { code: 'symlink_forbidden' })
}

function escapeForbidden(): never {
  throw Object.assign(new Error('path_escape_forbidden'), { code: 'path_escape_forbidden' })
}

async function runOrcaCli(args: readonly string[], options: TeamOptions = {}): Promise<string> {
  assertArgvSafe(args)
  const runner = options.runCli ?? testCliRunner
  if (runner) return await runner(args)
  const { commandId, slots } = parseCliArgsToSlots(args)
  let orcaPath: string
  try {
    orcaPath = resolveOrcaCliPath()
  } catch {
    fail('本机 Orca CLI 不可用', 'unavailable')
  }
  if (options.orcaPath) orcaPath = options.orcaPath
  if (!path.isAbsolute(orcaPath) || orcaPath.includes('\0')) {
    fail('本机 Orca CLI 路径不可用', 'unavailable')
  }
  const dispatchRunner = getCliRunner()
  if (commandId !== 'agent.installed' && dispatchRunner !== defaultRunCli) {
    const result = await dispatchRunner(orcaPath, commandId, slots, [])
    return String(result.stdout ?? '')
  }
  buildCliArgv(commandId, slots)
  const result = await defaultRunCli(orcaPath, commandId, slots, [], commandId === 'team.handoff' ? 10_000 : 5_000)
  return result.stdout
}

function registryUnavailable(message: string = LOCAL_REGISTRY_ERROR_MESSAGE): never {
  throw Object.assign(new Error(message || LOCAL_REGISTRY_ERROR_MESSAGE), { code: 'local_registry_unavailable' })
}

async function resolveTeamLive(options: TeamOptions = {}, homeDir?: string): Promise<LiveLocalBots> {
  if (options.liveSnapshot) return options.liveSnapshot
  const dir = homeDir ?? resolveHomeDir(options)
  return await resolveLiveLocalBots({
    homeDir: dir,
    listLocal: async () => await runOrcaCli(['bot', 'list', '--environment', 'local', '--json'], options),
    ...(options.cliOutput !== undefined ? { cliOutput: options.cliOutput } : {}),
    ...(options.cliBots !== undefined ? { cliBots: options.cliBots } : {}),
    ...(options.cliBotNames !== undefined ? { cliBotNames: options.cliBotNames } : {})
  })
}

async function readSkillDiskSha256(botDir: string, slug: string): Promise<string | null> {
  if (!SLUG_RE.test(slug)) return null
  const targetDir = path.join(botDir, 'skills', slug)
  const targetFile = path.join(targetDir, 'SKILL.md')
  try {
    const dirStat = await fs.lstat(targetDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null
    const fileStat = await fs.lstat(targetFile)
    if (fileStat.isSymbolicLink() || !fileStat.isFile() || fileStat.size > MAX_SKILL_MD_BYTES) return null
    const bytes = await fs.readFile(targetFile)
    return sha256Hex(bytes)
  } catch {
    return null
  }
}

function seatDetailForName(name: string): CloudTeamSeat | null {
  return state.seats.find((seat) => seat.name === name || seat.slug === name) ?? null
}

function seatExtraFields(name: string): { watches?: string; does?: string; reports?: string } {
  const seat = seatDetailForName(name)
  if (!seat) return {}
  const extra: { watches?: string; does?: string; reports?: string } = {}
  const watches = sanitizePurpose(seat.watchesSummary || '')
  const does = sanitizePurpose(seat.doesSummary || '')
  const reports = sanitizePurpose(seat.reportsSummary || '')
  if (watches && watches !== '负责本岗位只读工作') extra.watches = watches.slice(0, 160)
  if (does && does !== '负责本岗位只读工作') extra.does = does.slice(0, 160)
  if (reports && reports !== '负责本岗位只读工作') extra.reports = reports.slice(0, 160)
  return extra
}

export async function inspectLocalTeam(
  teamManifest: TeamBotManifestItem[] = state.manifest,
  options: TeamOptions = {}
): Promise<LocalTeamInspection> {
  const homeDir = resolveHomeDir(options)
  const live = await resolveTeamLive(options, homeDir)
  const cloudManifest = Array.isArray(teamManifest) ? teamManifest : []
  const buildMissing = (seat: TeamBotManifestItem): MissingBot => ({
    slug: seat.slug,
    name: seat.name,
    purpose: seat.purpose,
    roleGroup: seat.roleGroup,
    skillSlugs: seat.skills.map((skill) => skill.slug),
    ...seatExtraFields(seat.name)
  })
  if (!live.ok || live.localRegistryError) {
    const message = live.localRegistryError ?? LOCAL_REGISTRY_ERROR_MESSAGE
    state.localRegistryError = message
    const expectedSkillMountCount = cloudManifest.reduce((sum, seat) => sum + seat.skills.length, 0)
    const missingBots = cloudManifest.map(buildMissing)
    const result: LocalTeamInspection = {
      cloudBotCount: cloudManifest.length,
      localBotCount: 0,
      localMatchedCount: 0,
      missingCount: missingBots.length,
      expectedSkillMountCount,
      mountedSkillCount: 0,
      matchedBots: [],
      missingBots,
      localBots: [],
      localBootstrapBots: [],
      cliBotNames: new Set(),
      botIds: new Map(),
      localBotDirs: new Map(),
      allBotsMatched: false,
      allReady: false,
      localRegistryError: message,
      botsRootReal: live.botsRootReal
    }
    if (teamManifest === state.manifest) {
      state.inspection = result
      state.lastNotice = message
    }
    return result
  }
  state.localRegistryError = null
  const localBotDirs = live.localBotDirs
  const localBots = live.localBots
  const cliBotNames = new Set(localBots.map((bot) => bot.name))
  const botIds = new Map<string, string>()
  for (const bot of localBots) {
    if (bot.id && isSafeBotId(bot.id)) botIds.set(bot.name, bot.id)
  }
  const matchedBots: MatchedBot[] = []
  const missingBots: MissingBot[] = []
  let expectedSkillMountCount = 0
  let mountedSkillCount = 0
  for (const seat of cloudManifest) {
    const skillSlugs = seat.skills.map((skill) => skill.slug)
    expectedSkillMountCount += seat.skills.length
    const botDir = localBotDirs.get(seat.name)
    if (cliBotNames.has(seat.name) && botDir) {
      matchedBots.push({
        slug: seat.slug,
        name: seat.name,
        purpose: seat.purpose,
        roleGroup: seat.roleGroup,
        skillSlugs,
        botDir
      })
      for (const skill of seat.skills) {
        const diskSha = await readSkillDiskSha256(botDir, skill.slug)
        if (diskSha && diskSha === skill.skillMdSha256) mountedSkillCount += 1
      }
    } else {
      missingBots.push(buildMissing(seat))
    }
  }
  const pausedByName = new Map<string, boolean>()
  for (const bot of localBots) {
    if (typeof bot.paused === 'boolean') pausedByName.set(bot.name, bot.paused)
  }
  const unpausedNames = localBots.map((bot) => bot.name).filter((name) => pausedByName.get(name) !== true)
  const pausedNames = localBots.map((bot) => bot.name).filter((name) => pausedByName.get(name) === true)
  const helper = pickHelperBot(localBots)
  const orderedNames: string[] = []
  if (helper) orderedNames.push(helper.name)
  for (const name of [...unpausedNames, ...pausedNames]) {
    if (!orderedNames.includes(name)) orderedNames.push(name)
  }
  const localBootstrapBots = orderedNames
  const localMatchedCount = matchedBots.length
  const cloudBotCount = cloudManifest.length
  const allBotsMatched = cloudBotCount > 0 && localMatchedCount === cloudBotCount
  const allReady = allBotsMatched && mountedSkillCount === expectedSkillMountCount
  const result: LocalTeamInspection = {
    cloudBotCount,
    localBotCount: localBots.length,
    localMatchedCount,
    missingCount: missingBots.length,
    expectedSkillMountCount,
    mountedSkillCount,
    matchedBots,
    missingBots,
    localBots,
    localBootstrapBots,
    cliBotNames,
    botIds,
    localBotDirs,
    allBotsMatched,
    allReady,
    localRegistryError: null,
    botsRootReal: live.botsRootReal
  }
  if (teamManifest === state.manifest) state.inspection = result
  return result
}

export function serializeTeamInspection(inspection: LocalTeamInspection | null): Record<string, unknown> | null {
  if (!inspection) return null
  return {
    cloudBotCount: inspection.cloudBotCount,
    localBotCount: inspection.localBotCount,
    localMatchedCount: inspection.localMatchedCount,
    missingCount: inspection.missingCount,
    expectedSkillMountCount: inspection.expectedSkillMountCount,
    mountedSkillCount: inspection.mountedSkillCount,
    matchedBots: inspection.matchedBots.map((bot) => ({
      slug: bot.slug,
      name: bot.name,
      purpose: bot.purpose,
      roleGroup: bot.roleGroup,
      skillSlugs: bot.skillSlugs
    })),
    missingBots: inspection.missingBots.map((bot) => ({
      slug: bot.slug,
      name: bot.name,
      purpose: bot.purpose,
      roleGroup: bot.roleGroup,
      skillSlugs: bot.skillSlugs,
      ...(bot.watches ? { watches: bot.watches } : {}),
      ...(bot.does ? { does: bot.does } : {}),
      ...(bot.reports ? { reports: bot.reports } : {})
    })),
    localBootstrapBots: inspection.localBootstrapBots,
    allBotsMatched: inspection.allBotsMatched,
    allReady: inspection.allReady,
    localRegistryError: inspection.localRegistryError
  }
}

export async function probeAvailableAgents(options: TeamOptions = {}): Promise<AgentOption[]> {
  let available = new Set<string>()
  try {
    const stdout = await runOrcaCli(['agent', 'installed', '--json'], options)
    const parsed = JSON.parse(stdout) as { result?: { agents?: { id?: unknown }[] } }
    const list = parsed?.result?.agents
    if (Array.isArray(list)) {
      for (const item of list) {
        if (item && typeof item === 'object' && typeof item.id === 'string') available.add(item.id)
      }
    }
  } catch {
    available = new Set<string>()
  }
  if (available.size === 0 && !options.runCli) {
    const dirs = String(process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
    for (const id of ['claude', 'opencode', 'codex']) {
      for (const dir of dirs) {
        try {
          const stat = await fs.stat(path.join(dir, id))
          if (stat.isFile()) {
            available.add(id)
            break
          }
        } catch {
          // Continue probing PATH entries.
        }
      }
    }
  }
  const optionsList: AgentOption[] = ALLOWED_AGENTS.map((id) => ({
    id,
    label: AGENT_LABELS[id],
    available: available.has(id)
  }))
  state.agentOptions = optionsList
  const preferred = optionsList.find((item) => item.available)
  if (preferred) state.selectedAgent = preferred.id
  return optionsList
}

export function defaultAvailableAgent(optionsList: AgentOption[] = state.agentOptions): AllowedAgent {
  const preferred = optionsList.find((item) => item.available)
  return preferred ? preferred.id : 'antigravity'
}

export function sanitizePurpose(value: string): string {
  const clean = String(value ?? '')
    .replace(CONTROL_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return clean.slice(0, 160) || '负责本岗位只读工作'
}

export function escapePosixSingle(value: string): string {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`
}

function botCreateCommand(
  seat: { name: string; purpose: string; watches?: string; does?: string; reports?: string },
  selectedAgent: AllowedAgent
): string {
  const name = BOT_RE.test(seat.name) && !seat.name.startsWith('-') ? seat.name : '待建专岗'
  const purpose = sanitizePurpose(seat.purpose)
  const parts = [
    'orca bot create --environment local --offer --name',
    escapePosixSingle(name),
    '--agent',
    escapePosixSingle(selectedAgent),
    '--purpose',
    escapePosixSingle(purpose)
  ]
  if (seat.watches) parts.push('--watches', escapePosixSingle(sanitizePurpose(seat.watches)))
  if (seat.does) parts.push('--does', escapePosixSingle(sanitizePurpose(seat.does)))
  if (seat.reports) parts.push('--reports', escapePosixSingle(sanitizePurpose(seat.reports)))
  return parts.join(' ')
}

export function isSafeBotReference(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 48) return false
  if (value.startsWith('-') || hasShellMeta(value)) return false
  return BOT_RE.test(value)
}

export function resolveBotReference(
  name: string,
  botIds: Map<string, string>
): { bot: string; to: string } | null {
  const raw = typeof name === 'string' ? name : ''
  if (
    raw.length > 0 &&
    raw.length <= 48 &&
    !raw.startsWith('-') &&
    !hasShellMeta(raw) &&
    STRICT_BOT_TOKEN_RE.test(raw)
  ) {
    return { bot: raw, to: `bot:${raw}` }
  }
  const id = botIds.get(raw) ?? ''
  if (isSafeBotId(id)) return { bot: id, to: `bot:${id}` }
  if (isSafeBotReference(raw)) return { bot: raw, to: `bot:${raw}` }
  return null
}

export function buildInlineOfferPrompt(missingBots: MissingBot[], selectedAgent: AllowedAgent): string {
  const commandLines = missingBots.map((seat) => botCreateCommand(seat, selectedAgent))
  return [
    '你是本机 Orca 中运行的 Bot。本机主人刚刚在本机 Orca 右侧栏《超级达麦云桥接》插件面板点击了「一键同步创建 Bots 团队」（同步创建团队 Bots），请求你在当前会话内使用 Orca 官方零副作用提案命令 `orca bot create --offer` 生成待确认团队席位卡片。只有本机主人亲自点击卡片上的 `Create bot` 才会真正创建；`--offer` 100% 零文件/状态修改，不创建、不修改任何文件、配置或状态。',
    '请按以下两步立即执行：',
    '① 先只读执行 `orca bot create --help` 以及 `orca bot list --environment local`（需要结构化输出时可加 `--json`），核实 `--offer` 100% 不创建、不修改任何文件或状态，并确认下列缺失席位当前尚未存在；',
    '② 立即在当前回合逐条执行下列全部缺失席位的官方提案命令（安全 POSIX 单引号字面量、不带额外远端主机参数、不写脚本、不漏一席），为每一席直接弹出官方 `Create bot` 确认卡片：',
    '',
    ...commandLines,
    '',
    '请直接在当前回合逐条执行以上全部命令，不要跳过任何一席，也不要改动任何业务仓库或配置。全部卡片弹出后，等待本机主人逐席点击 `Create bot` 确认；创建完成后回到《超级达麦云桥接》面板点击“完成技能挂载刷新”。'
  ].join('\n')
}

function sanitizeStoreSlug(value: string): string {
  const clean = String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return clean.length >= 2 ? clean : 'store'
}

async function writePrivateFileAtomic(dir: string, filePath: string, content: string, mode: number): Promise<void> {
  let dirStat = null
  try {
    dirStat = await fs.lstat(dir)
  } catch {
    dirStat = null
  }
  if (dirStat && (dirStat.isSymbolicLink() || !dirStat.isDirectory())) symlinkError()
  if (!dirStat) await fs.mkdir(dir, { recursive: true, mode: 0o700 })
  try {
    const stat = await fs.lstat(dir)
    if (stat.isSymbolicLink() || !stat.isDirectory()) symlinkError()
    await fs.chmod(dir, 0o700)
  } catch (error) {
    if ((error as { code?: string })?.code === 'symlink_forbidden') throw error
  }
  let existing = null
  try {
    existing = await fs.lstat(filePath)
  } catch {
    existing = null
  }
  if (existing && existing.isSymbolicLink()) symlinkError()
  const tempPath = `${filePath}.tmp-${randomUUID()}`
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null
  try {
    handle = await fs.open(tempPath, 'wx', mode)
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    handle = null
    await fs.rename(tempPath, filePath)
    await fs.chmod(filePath, mode)
  } finally {
    if (handle) await handle.close().catch(() => undefined)
    await fs.unlink(tempPath).catch(() => undefined)
  }
}

export async function syncBots(
  input: {
    selectedAgent?: string
    teamManifest?: TeamBotManifestItem[]
    storeSlug?: string
    storeName?: string
    homeDir?: string | null
    runCli?: TeamCliRunner
    cliBotNames?: Iterable<string>
    cliBots?: Iterable<LocalCliBotEntry | string>
    cliOutput?: unknown
    orcaPath?: string
  } = {}
): Promise<TeamSyncResult> {
  const selectedAgent = input.selectedAgent
  if (typeof selectedAgent !== 'string' || !ALLOWED_AGENTS.includes(selectedAgent as AllowedAgent)) {
    fail('所选本机引擎不在允许列表内', 'invalid_params')
  }
  const agent = selectedAgent as AllowedAgent
  state.selectedAgent = agent
  const manifest = Array.isArray(input.teamManifest) ? input.teamManifest : state.manifest
  if (manifest.length === 0) fail('尚未同步云端团队清单，请先连接并同步团队', 'state_conflict')
  const options: TeamOptions = {
    homeDir: input.homeDir,
    runCli: input.runCli,
    cliBotNames: input.cliBotNames,
    cliBots: input.cliBots,
    cliOutput: input.cliOutput,
    orcaPath: input.orcaPath
  }
  const homeDir = resolveHomeDir(options)
  let inspection = await inspectLocalTeam(manifest, options)
  if (inspection.localRegistryError) registryUnavailable(inspection.localRegistryError)
  if (inspection.missingBots.length === 0) {
    const mount = await mountSkills(manifest, state.skillContents, options)
    inspection = mount.inspection
    const message = inspection.allReady
      ? `${inspection.localMatchedCount} / ${inspection.cloudBotCount} 位本机已就绪 · ${inspection.mountedSkillCount} / ${inspection.expectedSkillMountCount} 项技能已落盘挂载`
      : `${inspection.localMatchedCount} / ${inspection.cloudBotCount} 位本机已就位`
    state.lastNotice = message
    state.lastEvent = { mode: 'handoff', missingCount: 0, commandLines: [], message }
    return {
      mode: 'already_ready',
      message,
      selectedAgent: agent,
      missingCount: 0,
      commandLines: [],
      commandLineCount: 0,
      inspection,
      mount
    }
  }
  if (inspection.localBootstrapBots.length >= 1) {
    const bootstrapBot = inspection.localBootstrapBots[0]!
    const botIds = new Map(inspection.botIds)
    let botRef = resolveBotReference(bootstrapBot, botIds)
    if (!botRef) {
      try {
        const live = await resolveTeamLive(options, homeDir)
        for (const bot of live.localBots) {
          if (bot.id && isSafeBotId(bot.id)) botIds.set(bot.name, bot.id)
        }
        botRef = resolveBotReference(bootstrapBot, botIds)
      } catch {
        botRef = null
      }
    }
    if (!botRef) fail('引导 Bot 名称包含不安全字符且缺少有效 UUID', 'unavailable')
    const commandLines = inspection.missingBots.map((seat) => botCreateCommand(seat, agent))
    const copyPrompt = buildOwnerSyncInstruction(inspection.missingBots, agent)
    const storeLabel = sanitizeArgvToken(input.storeName ?? input.storeSlug ?? state.storeSlug, {
      maxLength: 40,
      fallback: '',
      allowEmpty: true
    })
    const baseSubject = `【超级达麦云桥】同步创建本店 AI 专岗团队（待建 ${inspection.missingBots.length} 席）`
    const subject = sanitizeCliSubject(storeLabel ? `${baseSubject} · ${storeLabel}` : baseSubject, {
      maxLength: 120,
      fallback: '【超级达麦云桥】同步创建本店 AI 专岗团队'
    })
    const body = buildInlineOfferPrompt(inspection.missingBots, agent)
    const tempDir = await createPrivateTempDir('damai-cloud-bridge-team-')
    let delivered = false
    let chatId = ''
    let focused = false
    try {
      const bodyFile = path.join(tempDir, 'handoff-body.md')
      await writePrivateBodyFile(bodyFile, body)
      const targetBotDirPath = inspection.localBotDirs.get(bootstrapBot) ?? ''
      await withOrchestrationSenderTerminal(bootstrapBot, targetBotDirPath, async (senderHandle) => {
        const args = buildCliArgv('team.handoff', {
          ...(senderHandle ? { from: senderHandle } : {}),
          to: botRef.bot,
          subject,
          bodyFile
        })
        const sendOutput = await runOrcaCli(args, options)
        delivered = true
        chatId = extractChatId(sendOutput)
        if (!chatId) {
          try {
            const listArgs = buildCliArgv('bot.chats', { bot: botRef.bot })
            const listOutput = await runOrcaCli(listArgs, options)
            chatId = latestChatId(listOutput)
          } catch {
            chatId = ''
          }
        }
        if (chatId) {
          focused = await focusChatSafely(botRef.bot, chatId, options)
        }
      }, options)
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
    const message = `已向本机「${bootstrapBot}」新会话投递 ${inspection.missingBots.length} 张原生建席卡片，请在 Orca 会话中点击 Create bot 确认后点下方「完成技能挂载刷新」`
    state.lastNotice = message
    state.lastEvent = { mode: 'handoff', bootstrapBot, delivered, missingCount: inspection.missingBots.length, commandLines, message }
    return {
      mode: 'handoff',
      message,
      selectedAgent: agent,
      missingCount: inspection.missingBots.length,
      bootstrapBot,
      delivered,
      commandLines,
      commandLineCount: commandLines.length,
      copyPrompt,
      ...(chatId ? { chatId } : {}),
      focused,
      inspection
    }
  }

  const firstSeat = manifest.find((seat) => seat.name === '大麦 CEO') ?? manifest[0]!
  const firstSeatSafe = { name: firstSeat.name, purpose: sanitizePurpose(firstSeat.purpose) }
  const copyPrompt = buildOwnerSyncInstruction(inspection.missingBots, agent)
  const storeSlug = sanitizeStoreSlug(input.storeSlug ?? state.storeSlug)
  const bootstrapDir = path.join(homeDir, '.damai-cloud-bridge', 'bootstrap')
  const filePath = path.join(bootstrapDir, `bootstrap-team-${storeSlug}.md`)
  const content = [
    '# 超级达麦云桥接：空白 Orca 首席引导',
    '',
    '当前本机尚无引导 Bot。请先在 Orca 左侧栏点击新建首个席位（建议“大麦 CEO”或任意首个助手），随后在此会话粘贴以下建席指令，或回到云桥面板再次点击“一键同步创建 Bots 团队”。',
    '',
    '```sh',
    copyPrompt,
    '```'
  ].join('\n')
  await writePrivateFileAtomic(bootstrapDir, filePath, content, 0o600)
  const message = '检测到本机尚无引导 Bot：请先在 Orca 左侧点 + 创建任意首个助手（或 大麦 CEO），再点『一键同步创建 Bots 团队』即可批量弹出剩余专岗卡片；亦支持一键复制引导指令'
  const zeroBotGuide: ZeroBotGuide = {
    mode: 'zero_bot_guide',
    firstSeat: firstSeatSafe,
    copyPrompt,
    filePath,
    message
  }
  state.zeroBotGuide = zeroBotGuide
  state.lastNotice = message
  state.lastEvent = { mode: 'zero_bot_guide', missingCount: inspection.missingBots.length, zeroBotGuide, message }
  return {
    mode: 'zero_bot_guide',
    message,
    selectedAgent: agent,
    missingCount: inspection.missingBots.length,
    inspection,
    zeroBotGuide,
    firstSeat: firstSeatSafe,
    copyPrompt,
    filePath
  }
}

export function buildOwnerSyncInstruction(
  missingBots: MissingBot[],
  selectedAgent: AllowedAgent
): string {
  const lines = missingBots.map((seat) => botCreateCommand(seat, selectedAgent))
  return [
    '请在本机 Orca 的任意 Bot 对话框粘贴并发送以下主人指令（由 Owner 本人直接下达；Orca 会逐条弹出官方 Create bot 卡片，点击确认即可创建，不要改动业务仓库）：',
    '',
    ...lines
  ].join('\n')
}

/**
 * Compute missing enabled seats strictly by comparing trimmed seat names against
 * real local disk bots (`~/.orca/bots/<slug>/bot.json`). Paired remote-host bots
 * reported by `orca bot list` can never enter this calculation.
 */
export async function computeMissingSeatsFromDisk(
  teamManifest: TeamBotManifestItem[] = state.manifest,
  options: TeamOptions = {}
): Promise<MissingBot[]> {
  const live = await resolveTeamLive(options)
  if (!live.ok || live.localRegistryError) {
    await inspectLocalTeam(teamManifest, { ...options, liveSnapshot: live })
    registryUnavailable(live.localRegistryError ?? LOCAL_REGISTRY_ERROR_MESSAGE)
  }
  const liveNames = new Set(
    live.localBots
      .map((bot) => cleanCliBotName(bot.name))
      .filter((name) => name.length > 0)
  )
  const manifest = Array.isArray(teamManifest) ? teamManifest : []
  const missingBots: MissingBot[] = []
  for (const seat of manifest) {
    const seatName = typeof seat.name === 'string' ? seat.name.trim() : ''
    if (!seatName) continue
    if (liveNames.has(seatName)) continue
    missingBots.push({
      slug: seat.slug,
      name: seatName,
      purpose: seat.purpose,
      roleGroup: seat.roleGroup,
      skillSlugs: seat.skills.map((skill) => skill.slug),
      ...seatExtraFields(seatName)
    })
  }
  return missingBots
}

function extractChatId(raw: string): string {
  const parsed = parseJsonLoose(raw)
  if (!parsed || typeof parsed !== 'object') return ''
  const visit = (node: unknown, depth: number): string => {
    if (!node || typeof node !== 'object' || depth > 4) return ''
    const record = node as Record<string, unknown>
    for (const key of ['chatId', 'chat_id']) {
      if (typeof record[key] === 'string' && record[key]) return record[key] as string
    }
    if (record.chat && typeof record.chat === 'object') {
      const chat = record.chat as Record<string, unknown>
      if (typeof chat.id === 'string' && chat.id) return chat.id
    }
    for (const key of ['result', 'data', 'chat']) {
      const nested = visit(record[key], depth + 1)
      if (nested) return nested
    }
    return ''
  }
  return visit(parsed, 0)
}

export async function resolveSenderWorktreeSelector(
  targetBotName: string,
  targetBotDirPath: string,
  options: TeamOptions = {}
): Promise<string> {
  return resolveSenderWorktreeSelectorCore(targetBotName, targetBotDirPath, {
    ...options,
    runCli: options.runCli ?? ((args) => runOrcaCli(args, options))
  })
}

export async function withOrchestrationSenderTerminal<T>(
  targetBotName: string,
  targetBotDirPath: string,
  fn: (senderHandle: string) => Promise<T>,
  options: TeamOptions = {}
): Promise<T> {
  return withOrchestrationSenderTerminalCore(targetBotName, targetBotDirPath, fn, {
    ...options,
    runCli: options.runCli ?? ((args) => runOrcaCli(args, options))
  })
}

function latestChatId(raw: string): string {
  const parsed = parseJsonLoose(raw)
  if (!parsed || typeof parsed !== 'object') return ''
  const root = parsed as Record<string, unknown>
  const result = root.result && typeof root.result === 'object' ? (root.result as Record<string, unknown>) : null
  const list = Array.isArray(result?.chats)
    ? (result?.chats as unknown[])
    : Array.isArray(root.chats)
      ? (root.chats as unknown[])
      : Array.isArray(parsed)
        ? (parsed as unknown[])
        : []
  const chats = list
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .filter((item) => typeof item.id === 'string' && item.id.length > 0)
  if (chats.length === 0) return ''
  const active = chats.filter((item) => item.closed !== true)
  const candidates = active.length > 0 ? active : chats
  candidates.sort((a, b) => {
    const ta = typeof a.lastActivityAt === 'number' ? a.lastActivityAt : 0
    const tb = typeof b.lastActivityAt === 'number' ? b.lastActivityAt : 0
    return tb - ta
  })
  return String(candidates[0]?.id ?? '')
}

async function focusChatSafely(
  bootstrapBot: string,
  chatId: string,
  options: TeamOptions
): Promise<boolean> {
  if (!chatId || chatId.startsWith('-')) return false
  try {
    const args = buildCliArgv('bot.chatsOpen', { chatId, bot: bootstrapBot })
    await runOrcaCli(args, options)
    return true
  } catch {
    return false
  }
}

export function validateSkillFrontmatter(skillMd: string, slug: string): { ok: true } | { ok: false; reason: string } {
  const firstLineOk = skillMd.startsWith('---\n') || skillMd.startsWith('---\r\n')
  if (!firstLineOk) return { ok: false, reason: 'frontmatter_missing' }
  const bodyStart = skillMd.startsWith('---\r\n') ? 5 : 4
  const head = skillMd.slice(0, 4096)
  const closeMatch = /\r?\n---\r?\n/.exec(head.slice(bodyStart))
  if (!closeMatch) return { ok: false, reason: 'frontmatter_unclosed' }
  const header = head.slice(bodyStart, bodyStart + closeMatch.index)
  const lines = header.split(/\r?\n/)
  let name: string | null = null
  let description: string | null = null
  for (const line of lines) {
    if (!line.trim() || /^\s/.test(line)) continue
    const idx = line.indexOf(':')
    if (idx <= 0) return { ok: false, reason: 'frontmatter_malformed' }
    const key = line.slice(0, idx).trim()
    const rawValue = line.slice(idx + 1).trim()
    if (FRONTMATTER_FORBIDDEN_KEY.test(key)) return { ok: false, reason: 'frontmatter_forbidden_key' }
    if (key === 'name') {
      const unquoted = rawValue.replace(/^['"]|['"]$/g, '').trim()
      name = unquoted
    } else if (key === 'description') {
      const unquoted = rawValue.replace(/^['"]|['"]$/g, '').trim()
      description = unquoted
    }
  }
  if (!name) return { ok: false, reason: 'frontmatter_name_missing' }
  if (name !== slug) return { ok: false, reason: 'frontmatter_name_mismatch' }
  if (!description) return { ok: false, reason: 'frontmatter_description_missing' }
  if (description.length > 1024 || /[<>]/.test(description)) {
    return { ok: false, reason: 'frontmatter_description_invalid' }
  }
  return { ok: true }
}

function mapSkillContents(
  source?: Map<string, TeamSkillContent> | Record<string, TeamSkillContent> | null
): Map<string, TeamSkillContent> | null {
  if (!source) return null
  if (source instanceof Map) return source
  const map = new Map<string, TeamSkillContent>()
  for (const [slug, content] of Object.entries(source)) {
    if (content && typeof content === 'object') map.set(slug, content as TeamSkillContent)
  }
  return map
}

async function ensureDirWithin(baseReal: string, targetDir: string): Promise<string> {
  let existed = null
  try {
    existed = await fs.lstat(targetDir)
  } catch {
    existed = null
  }
  if (existed) {
    if (existed.isSymbolicLink()) symlinkError()
    if (!existed.isDirectory()) fail('技能目录不是普通目录', 'invalid_target')
  } else {
    await fs.mkdir(targetDir, { mode: 0o755 })
  }
  let targetReal: string
  try {
    targetReal = await fs.realpath(targetDir)
  } catch {
    fail('技能目录不可读', 'invalid_target')
  }
  if (!targetReal.startsWith(baseReal + path.sep)) escapeForbidden()
  return targetReal
}

export async function mountSkills(
  input?: TeamMountInputObject | TeamBotManifestItem[],
  contents?: Map<string, TeamSkillContent> | Record<string, TeamSkillContent>,
  options: TeamOptions = {}
): Promise<MountSkillsResult> {
  let manifest = state.manifest
  let skillContents = state.skillContents
  let baseOptions: TeamOptions = { ...options }
  if (Array.isArray(input)) {
    manifest = input
  } else if (input && typeof input === 'object') {
    if (Array.isArray(input.teamManifest)) manifest = input.teamManifest
    else if (Array.isArray(input.manifest)) manifest = input.manifest
    const providedContents = mapSkillContents(input.skillContents)
    if (providedContents) skillContents = providedContents
    baseOptions = {
      ...baseOptions,
      homeDir: input.homeDir ?? baseOptions.homeDir,
      runCli: input.runCli ?? baseOptions.runCli,
      cliBotNames: input.cliBotNames ?? baseOptions.cliBotNames,
      orcaPath: input.orcaPath ?? baseOptions.orcaPath
    }
  }
  const extraContents = mapSkillContents(contents)
  if (extraContents) skillContents = extraContents
  const homeDir = resolveHomeDir(baseOptions)
  const live = await resolveTeamLive(baseOptions, homeDir)
  const inspection = await inspectLocalTeam(manifest, { ...baseOptions, liveSnapshot: live })
  if (!live.ok || live.localRegistryError || inspection.localRegistryError) {
    registryUnavailable(live.localRegistryError ?? inspection.localRegistryError ?? LOCAL_REGISTRY_ERROR_MESSAGE)
  }
  const botsRootReal = live.botsRootReal
  if (!botsRootReal) {
    return { mounted: 0, skipped: 0, failed: [], inspection }
  }
  let mounted = 0
  let skipped = 0
  const failed: TeamMountFailure[] = []
  for (const seat of manifest) {
    const botDir = inspection.localBotDirs.get(seat.name)
    const matched = inspection.matchedBots.some((bot) => bot.slug === seat.slug && bot.name === seat.name)
    if (!botDir || !matched) continue
    for (const skill of seat.skills) {
      const slug = skill.slug
      if (typeof slug !== 'string' || !SLUG_RE.test(slug)) {
        failed.push({ slug: String(slug ?? ''), bot: seat.name, reason: 'invalid_slug' })
        continue
      }
      if (isWriteSkillSlug(slug)) {
        failed.push({ slug, bot: seat.name, reason: 'write_skill_forbidden' })
        continue
      }
      const content = skillContents.get(slug)
      if (!content || typeof content.skillMd !== 'string') {
        const diskSha = await readSkillDiskSha256(botDir, slug)
        if (diskSha && diskSha === skill.skillMdSha256) {
          skipped += 1
          continue
        }
        failed.push({ slug, bot: seat.name, reason: 'skill_md_missing' })
        continue
      }
      const bytes = Buffer.from(content.skillMd, 'utf8')
      if (bytes.length < 1 || bytes.length > MAX_SKILL_MD_BYTES) {
        failed.push({ slug, bot: seat.name, reason: 'invalid_size' })
        continue
      }
      if (bytes.includes(0)) {
        failed.push({ slug, bot: seat.name, reason: 'nul_byte' })
        continue
      }
      const actualSha = sha256Hex(bytes)
      if (actualSha !== skill.skillMdSha256) {
        failed.push({ slug, bot: seat.name, reason: 'sha256_mismatch' })
        continue
      }
      if (content.skillMdSha256 && content.skillMdSha256 !== skill.skillMdSha256) {
        failed.push({ slug, bot: seat.name, reason: 'sha256_mismatch' })
        continue
      }
      if (content.bundleSha256 && content.bundleSha256 !== skill.bundleSha256) {
        failed.push({ slug, bot: seat.name, reason: 'bundle_sha256_mismatch' })
        continue
      }
      const frontmatter = validateSkillFrontmatter(content.skillMd, slug)
      if (!frontmatter.ok) {
        failed.push({ slug, bot: seat.name, reason: frontmatter.reason })
        continue
      }

      // Path gates: lstat + realpath containment inside realpath(~/.orca/bots).
      let botDirStat
      try {
        botDirStat = await fs.lstat(botDir)
      } catch {
        failed.push({ slug, bot: seat.name, reason: 'botdir_missing' })
        continue
      }
      if (botDirStat.isSymbolicLink()) symlinkError()
      if (!botDirStat.isDirectory()) {
        failed.push({ slug, bot: seat.name, reason: 'botdir_invalid' })
        continue
      }
      const botDirReal = await fs.realpath(botDir)
      if (
        !botDirReal.startsWith(botsRootReal + path.sep) ||
        path.dirname(botDirReal) !== botsRootReal
      ) {
        escapeForbidden()
      }
      const skillsRoot = path.join(botDirReal, 'skills')
      const skillsRootReal = await ensureDirWithin(botDirReal, skillsRoot)
      if (skillsRootReal !== path.join(botDirReal, 'skills')) escapeForbidden()
      const targetSkillDir = path.join(skillsRootReal, slug)
      const targetSkillDirReal = await ensureDirWithin(botDirReal, targetSkillDir)
      if (targetSkillDirReal !== path.join(botDirReal, 'skills', slug)) escapeForbidden()
      const finalPath = path.join(targetSkillDirReal, 'SKILL.md')
      let existingFileStat = null
      try {
        existingFileStat = await fs.lstat(finalPath)
      } catch {
        existingFileStat = null
      }
      if (existingFileStat) {
        if (existingFileStat.isSymbolicLink()) symlinkError()
        if (!existingFileStat.isFile()) {
          failed.push({ slug, bot: seat.name, reason: 'target_invalid' })
          continue
        }
        let existingBytes: Buffer
        try {
          existingBytes = await fs.readFile(finalPath)
        } catch {
          failed.push({ slug, bot: seat.name, reason: 'read_existing_failed' })
          continue
        }
        if (sha256Hex(existingBytes) === skill.skillMdSha256) {
          skipped += 1
          continue
        }
        // Official/cloud read-only SKILL.md only: preserve the prior local bytes in the
        // same directory before overwriting, atomically with 0600 permissions.
        try {
          const backupPath = path.join(targetSkillDirReal, '.SKILL.local.bak')
          await writeBytesAtomic(targetSkillDirReal, backupPath, existingBytes, 0o600)
          const backupBytes = await fs.readFile(backupPath)
          if (sha256Hex(backupBytes) !== sha256Hex(existingBytes)) {
            failed.push({ slug, bot: seat.name, reason: 'backup_sha256_mismatch' })
            continue
          }
        } catch {
          failed.push({ slug, bot: seat.name, reason: 'backup_failed' })
          continue
        }
      }
      try {
        await writeBytesAtomic(targetSkillDirReal, finalPath, bytes, 0o644)
        const postBytes = await fs.readFile(finalPath)
        if (sha256Hex(postBytes) !== skill.skillMdSha256) {
          failed.push({ slug, bot: seat.name, reason: 'post_write_sha256_mismatch' })
          continue
        }
        mounted += 1
      } catch {
        failed.push({ slug, bot: seat.name, reason: 'write_failed' })
      }
    }
  }
  const refreshed = await inspectLocalTeam(manifest, { ...baseOptions, liveSnapshot: live })
  return { mounted, skipped, failed, inspection: refreshed }
}

export function skillContentSha256(skillMd: string): string {
  return sha256Hex(skillMd)
}


// ---------------------------------------------------------------------------
// V5.0 official market snapshot + SOUL.md / Skills bidirectional hydration
// ---------------------------------------------------------------------------

function normalizeSeatRoleGroup(value: string): '统筹' | '运营' | '支持' {
  return value === '统筹' || value === '运营' || value === '支持' ? value : '运营'
}

function normalizeSeatAgent(value: string): (typeof ALLOWED_AGENTS)[number] | 'other' {
  return value === 'antigravity' || value === 'claude' || value === 'codex' ? value : 'other'
}

export function applyTeamSnapshot(snapshot: CloudTeamSnapshot): TeamBotManifestItem[] {
  const enabled = snapshot.seats.filter((seat) => seat.isEnabled !== false)
  const manifest: TeamBotManifestItem[] = []
  const contents = new Map<string, TeamSkillContent>()
  for (const seat of enabled) {
    const skills: TeamBotSkillRef[] = []
    for (const skill of seat.skills) {
      const skillMdSha256 = sha256Hex(skill.skillMd)
      contents.set(skill.slug, {
        skillMd: skill.skillMd,
        skillMdSha256,
        bundleSha256: skillMdSha256
      })
      skills.push({
        slug: skill.slug,
        version: skill.version,
        bundleSha256: skillMdSha256,
        skillMdSha256
      })
    }
    manifest.push({
      botId: seat.id,
      slug: seat.slug,
      name: seat.name,
      displayName: seat.displayName,
      roleGroup: normalizeSeatRoleGroup(seat.roleGroup),
      purpose: sanitizePurpose(seat.purposeSummary || seat.summary || seat.displayName).slice(0, 160),
      recommendedAgent: normalizeSeatAgent(seat.defaultAgent),
      skills
    })
  }
  state.manifest = manifest
  state.storeSlug = snapshot.storeSlug
  state.skillContents = contents
  state.seats = [...snapshot.seats]
  state.storeMeta = {
    storeId: snapshot.storeId,
    storeName: snapshot.storeName,
    storeSlug: snapshot.storeSlug,
    marketplaceRegion: snapshot.marketplaceRegion,
    workspaceSlug: snapshot.workspaceSlug,
    clientGroupName: snapshot.clientGroupName,
    internalGroupName: snapshot.internalGroupName,
    packSlug: snapshot.packSlug,
    packVersion: snapshot.packVersion,
    packName: snapshot.packName,
    allStoreBotNames: [...snapshot.allStoreBotNames],
    generatedAt: snapshot.generatedAt
  }
  state.inspection = null
  state.zeroBotGuide = null
  state.lastEvent = null
  state.lastNotice = ''
  return manifest
}

function buildManifestFromSeats(seats: CloudTeamSeat[], contents?: Map<string, TeamSkillContent>): TeamBotManifestItem[] {
  const manifest: TeamBotManifestItem[] = []
  for (const seat of seats) {
    const skills: TeamBotSkillRef[] = []
    for (const skill of seat.skills) {
      const skillMdSha256 = sha256Hex(skill.skillMd)
      if (contents) {
        if (!contents.has(skill.slug)) {
          contents.set(skill.slug, { skillMd: skill.skillMd, skillMdSha256, bundleSha256: skillMdSha256 })
        }
      }
      skills.push({ slug: skill.slug, version: skill.version, bundleSha256: skillMdSha256, skillMdSha256 })
    }
    manifest.push({
      botId: seat.id,
      slug: seat.slug,
      name: seat.name,
      displayName: seat.displayName,
      roleGroup: normalizeSeatRoleGroup(seat.roleGroup),
      purpose: sanitizePurpose(seat.purposeSummary || seat.summary || seat.displayName).slice(0, 160),
      recommendedAgent: normalizeSeatAgent(seat.defaultAgent),
      skills
    })
  }
  return manifest
}

async function readLocalSoul(botDir: string): Promise<{ exists: boolean; text: string; raw: Buffer; sha256: string; bytes: number }> {
  const filePath = path.join(botDir, 'SOUL.md')
  let stat
  try {
    stat = await fs.lstat(filePath)
  } catch {
    return { exists: false, text: '', raw: Buffer.alloc(0), sha256: '', bytes: 0 }
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { exists: true, text: '', raw: Buffer.alloc(0), sha256: 'symlink_forbidden', bytes: Number(stat.size ?? 0) }
  }
  const raw = await fs.readFile(filePath)
  const text = raw.toString('utf8')
  return { exists: true, text, raw, sha256: sha256Hex(raw), bytes: raw.length }
}

function looksInitialSimpleSoul(text: string, seat: CloudTeamSeat): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  const hasHeading = /^##\s+/m.test(trimmed)
  const hasFourDim = /主要负责什么|核心交付是什么|汇报对象|目前不做什么/.test(trimmed)
  if (hasHeading && (hasFourDim || trimmed.length >= 565)) return false
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
  const first = lines[0] ?? ''
  if (first === `# ${seat.name}` || first === seat.name) {
    const body = lines.slice(1).join(' ').trim()
    const purpose = sanitizePurpose(seat.purposeSummary || seat.summary || '')
    if (!body) return true
    if (purpose && (body === purpose || body.startsWith(purpose))) return true
    if (body.length < 300) return true
  }
  return trimmed.length < 400 && !hasHeading && !hasFourDim
}

async function writeBytesAtomic(botDir: string, filePath: string, bytes: Buffer, mode = 0o600): Promise<void> {
  let dirStat
  try {
    dirStat = await fs.lstat(botDir)
  } catch {
    dirStat = null
  }
  if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) symlinkError()
  let existing = null
  try {
    existing = await fs.lstat(filePath)
  } catch {
    existing = null
  }
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) symlinkError()
  const tempPath = `${filePath}.tmp-${randomUUID()}`
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null
  try {
    handle = await fs.open(tempPath, 'wx', mode)
    await handle.writeFile(bytes)
    await handle.sync()
    await handle.close()
    handle = null
    await fs.rename(tempPath, filePath)
    await fs.chmod(filePath, mode)
  } finally {
    if (handle) await handle.close().catch(() => undefined)
    await fs.unlink(tempPath).catch(() => undefined)
  }
}

async function writeSoulAtomic(botDir: string, filePath: string, content: string, mode = 0o600): Promise<void> {
  await writeBytesAtomic(botDir, filePath, Buffer.from(content, 'utf8'), mode)
}

async function verifyWrittenSoul(botDir: string, expectedSha256: string): Promise<void> {
  const post = await readLocalSoul(botDir)
  if (!post.exists || post.sha256 !== expectedSha256) {
    fail('SOUL.md 写后 sha256 校验不一致', 'post_write_sha256_mismatch')
  }
}

export type HydrateLocalOptions = TeamOptions & {
  seats?: CloudTeamSeat[]
  manifest?: TeamBotManifestItem[]
  skillContents?: Map<string, TeamSkillContent>
  lastSyncedSoulShas?: Record<string, string>
  keptLocalSoulShas?: Record<string, string>
  mountSkills?: boolean
}

export type HydrateLocalResult = {
  actions: SoulHydrationAction[]
  conflicts: SoulHydrationSummary['conflictsList']
  diffs: SoulHydrationSummary['diffsList']
  hydration: SoulHydrationSummary
  lastSyncedSoulShas: Record<string, string>
  inspection: LocalTeamInspection | null
}

export async function hydrateLocalSouls(options: HydrateLocalOptions = {}): Promise<HydrateLocalResult> {
  const homeDir = resolveHomeDir(options)
  const allSeats = options.seats ?? state.seats
  const seats = allSeats.filter((seat) => seat.isEnabled !== false)
  const contents = new Map(options.skillContents ?? state.skillContents)
  const manifest = options.manifest ?? (state.manifest.length > 0 ? state.manifest : buildManifestFromSeats(seats, contents))
  for (const seat of seats) {
    for (const skill of seat.skills) {
      if (!contents.has(skill.slug)) {
        const skillMdSha256 = sha256Hex(skill.skillMd)
        contents.set(skill.slug, { skillMd: skill.skillMd, skillMdSha256, bundleSha256: skillMdSha256 })
      }
    }
  }
  const lastSynced: Record<string, string> = { ...(options.lastSyncedSoulShas ?? state.lastSyncedSoulShas) }
  const keptLocal: Record<string, string> = { ...(options.keptLocalSoulShas ?? state.keptLocalSoulShas) }
  const live = await resolveTeamLive(options, homeDir)
  if (!live.ok || live.localRegistryError) {
    await inspectLocalTeam(manifest, { ...options, liveSnapshot: live })
    registryUnavailable(live.localRegistryError ?? LOCAL_REGISTRY_ERROR_MESSAGE)
  }
  const actions: SoulHydrationAction[] = []
  const conflicts: SoulHydrationSummary['conflictsList'] = []
  const diffs: SoulHydrationSummary['diffsList'] = []
  let synced = 0
  let created = 0
  const updated = 0
  let upgradedInitial = 0
  let unchanged = 0
  let keptLocalCount = 0
  let missing = 0
  let matched = 0
  for (const seat of seats) {
    const botDir = live.localBotDirs.get(seat.name)
    if (!botDir) {
      missing += 1
      actions.push({ name: seat.name, slug: seat.slug, kind: 'missing', cloudSha256: seat.soulSha256 })
      continue
    }
    matched += 1
    const local = await readLocalSoul(botDir)
    const cloudSoul = seat.effectiveSoulMarkdown
    const cloudSha = seat.soulSha256 || sha256Hex(cloudSoul)
    if (local.sha256 === 'symlink_forbidden') {
      conflicts.push({
        name: seat.name,
        orcaBotName: seat.name,
        slug: seat.slug,
        localSha256: 'symlink_forbidden',
        cloudSha256: cloudSha,
        localBytes: local.bytes,
        cloudBytes: Buffer.byteLength(cloudSoul, 'utf8')
      })
      actions.push({ name: seat.name, slug: seat.slug, kind: 'conflict', cloudSha256: cloudSha })
      continue
    }
    if (!local.exists) {
      await writeSoulAtomic(botDir, path.join(botDir, 'SOUL.md'), cloudSoul, 0o600)
      const postWrite = await readLocalSoul(botDir)
      lastSynced[seat.name] = cloudSha
      created += 1
      synced += 1
      actions.push({
        name: seat.name,
        slug: seat.slug,
        kind: 'created',
        localSha256: postWrite.sha256,
        cloudSha256: cloudSha,
        bytes: Buffer.byteLength(cloudSoul, 'utf8')
      })
      continue
    }
    if (local.sha256 === cloudSha) {
      delete keptLocal[seat.name]
      lastSynced[seat.name] = cloudSha
      unchanged += 1
      actions.push({ name: seat.name, slug: seat.slug, kind: 'unchanged', localSha256: local.sha256, cloudSha256: cloudSha })
      continue
    }
    if (looksInitialSimpleSoul(local.text, seat)) {
      delete keptLocal[seat.name]
      await writeSoulAtomic(botDir, path.join(botDir, 'SOUL.md'), cloudSoul, 0o600)
      const postWrite = await readLocalSoul(botDir)
      lastSynced[seat.name] = cloudSha
      upgradedInitial += 1
      synced += 1
      actions.push({
        name: seat.name,
        slug: seat.slug,
        kind: 'upgraded_initial',
        localSha256: postWrite.sha256,
        previousLocalSha256: local.sha256,
        cloudSha256: cloudSha,
        bytes: Buffer.byteLength(cloudSoul, 'utf8')
      })
      continue
    }
    // Default product rule: any existing non-empty local SOUL.md is preserved byte-for-byte,
    // silently reusing the local same-name bot team. A previous cloud hash never grants
    // permission to overwrite local SOUL.md on connect/reconnect/store-switch.
    keptLocal[seat.name] = local.sha256
    keptLocalCount += 1
    diffs.push({
      name: seat.name,
      slug: seat.slug,
      localSha256: local.sha256,
      cloudSha256: cloudSha,
      localBytes: local.bytes,
      cloudBytes: Buffer.byteLength(cloudSoul, 'utf8')
    })
    actions.push({
      name: seat.name,
      slug: seat.slug,
      kind: 'kept_local',
      localSha256: local.sha256,
      cloudSha256: cloudSha,
      bytes: local.bytes
    })
  }
  let mountedSkills = 0
  let skippedSkills = 0
  let failedSkills = 0
  let inspection: LocalTeamInspection | null = null
  if (options.mountSkills !== false && manifest.length > 0 && matched > 0) {
    // SOUL.md conflict protection never blocks cloud-issued read-only SKILL.md mounting:
    // a protected seat still receives its missing/misaligned official read-only skills.
    try {
      const mountOptions: TeamOptions = {
        ...options,
        liveSnapshot: live
      }
      const mounted = await mountSkills(manifest, contents, mountOptions)
      mountedSkills = mounted.mounted
      skippedSkills = mounted.skipped
      failedSkills = mounted.failed.length
      inspection = mounted.inspection
    } catch {
      // Mount errors are surfaced through the inspection refresh on the next tick.
    }
  }
  const notice =
    conflicts.length > 0
      ? `检测到 ${conflicts.length} 席本地 SOUL.md 无法安全读取，请先核对文件权限`
      : matched > 0 && matched === seats.length && keptLocalCount > 0
        ? `已复用本机同名团队 ${matched}/${seats.length} 席（本地 SOUL 已保留）`
        : keptLocalCount > 0
          ? `已保留本地 ${keptLocalCount} 席 SOUL.md（本地 SOUL 已保留）`
          : synced > 0
            ? `已自动灌注 ${synced} 席云端最新 SOUL.md 与只读技能`
            : matched === 0
              ? '等待本机创建店铺 Bots 后自动灌注完整 SOUL.md 与只读技能'
              : '本机 SOUL.md 与云端最新哈希一致'
  const skillHashMap = new Map<string, { slug: string; sha256: string; seatCount: number }>()
  for (const seat of seats) {
    for (const skill of seat.skills) {
      const sha = skill.skillMdSha256 || skill.sha256 || contents.get(skill.slug)?.skillMdSha256 || contents.get(skill.slug)?.sha256 || ''
      if (!sha) continue
      const existing = skillHashMap.get(skill.slug)
      if (existing) {
        existing.seatCount += 1
      } else {
        skillHashMap.set(skill.slug, { slug: skill.slug, sha256: sha, seatCount: 1 })
      }
    }
  }
  const expectedSkillMountTotal = seats.reduce((sum, seat) => sum + seat.skills.length, 0)
  const mountedSkillTotal = inspection ? inspection.mountedSkillCount : 0
  const summary: SoulHydrationSummary = {
    enabledSeats: seats.length,
    localMatched: matched,
    synced,
    created,
    updated,
    upgradedInitial,
    unchanged,
    keptLocal: keptLocalCount,
    diffs: diffs.length,
    conflicts: conflicts.length,
    missing,
    mountedSkills,
    skippedSkills,
    failedSkills,
    mountedSkillTotal,
    expectedSkillMountTotal,
    pendingSkillCount: Math.max(0, expectedSkillMountTotal - mountedSkillTotal),
    actions,
    conflictsList: conflicts,
    diffsList: diffs,
    skillHashes: [...skillHashMap.values()],
    notice
  }
  const summaryWithAliases = {
    ...summary,
    mountedSkillFiles: mountedSkills,
    expectedSkillFiles: expectedSkillMountTotal
  }
  state.hydration = summaryWithAliases
  state.conflicts = conflicts
  state.diffs = diffs
  if (inspection) state.inspection = inspection
  state.lastSyncedSoulShas = lastSynced
  state.keptLocalSoulShas = keptLocal
  return { actions, conflicts, diffs, hydration: summaryWithAliases, lastSyncedSoulShas: lastSynced, inspection }
}

type AdoptCloudSoulResult = {
  backupPath?: string
  localSha256: string
  previousLocalSha256?: string
  cloudSha256: string
}

async function adoptCloudSoulForSeat(
  seat: CloudTeamSeat,
  botDir: string,
  local: { exists: boolean; raw: Buffer; sha256: string; text: string },
  overrideLastSynced?: Record<string, string>
): Promise<AdoptCloudSoulResult> {
  const soulPath = path.join(botDir, 'SOUL.md')
  const cloudSha = seat.soulSha256 || sha256Hex(seat.effectiveSoulMarkdown)
  let backupPath: string | undefined
  if (local.exists && local.sha256 !== 'symlink_forbidden' && local.raw.length > 0 && local.sha256 !== cloudSha) {
    backupPath = path.join(botDir, '.SOUL.local.bak')
    await writeBytesAtomic(botDir, backupPath, local.raw, 0o600)
    const backupPost = await fs.readFile(backupPath)
    if (sha256Hex(backupPost) !== sha256Hex(local.raw)) {
      fail('本地 SOUL.md 备份写后校验不一致', 'backup_sha256_mismatch')
    }
  }
  await writeSoulAtomic(botDir, soulPath, seat.effectiveSoulMarkdown, 0o600)
  await verifyWrittenSoul(botDir, cloudSha)
  const nextSynced = { ...(overrideLastSynced ?? state.lastSyncedSoulShas), [seat.name]: cloudSha }
  state.lastSyncedSoulShas = nextSynced
  if (seat.name in state.keptLocalSoulShas) {
    const nextKept = { ...state.keptLocalSoulShas }
    delete nextKept[seat.name]
    state.keptLocalSoulShas = nextKept
  }
  state.conflicts = state.conflicts.filter((item) => item.name !== seat.name)
  state.diffs = state.diffs.filter((item) => item.name !== seat.name)
  return {
    ...(backupPath ? { backupPath } : {}),
    localSha256: cloudSha,
    ...(local.sha256 && local.sha256 !== 'symlink_forbidden' ? { previousLocalSha256: local.sha256 } : {}),
    cloudSha256: cloudSha
  }
}

export async function resolveSoulConflictLocally(input: LocalTeamInjection & {
  name: string
  choice: 'use_cloud' | 'push_local' | 'keep_local'
  confirmed?: boolean
  homeDir?: string | null
  seats?: CloudTeamSeat[]
  lastSyncedSoulShas?: Record<string, string>
}): Promise<{ ok: true; name: string; choice: string; action: string; backupPath?: string; cloudSha256?: string; localSha256?: string; previousLocalSha256?: string; message: string }> {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  const seats = input.seats ?? state.seats
  const seat = seats.find((item) => item.name === name || item.slug === name)
  if (!seat) fail('未找到匹配的云端席位', 'state_conflict')
  if (input.choice !== 'use_cloud' && input.choice !== 'push_local' && input.choice !== 'keep_local') fail('冲突处置方式无效', 'invalid_params')
  if (input.choice === 'use_cloud' && input.confirmed !== true) {
    fail('覆盖本机 SOUL.md 必须先完成二次确认（confirmed: true）', 'confirmation_required')
  }
  if (input.choice === 'push_local') {
    return {
      ok: true,
      name: seat.name,
      choice: 'push_local',
      action: 'push_local_requested',
      message: '将把本机进化的 SOUL.md 脱敏后反向同步回当前店铺空间'
    }
  }
  const homeDir = resolveHomeDir({ homeDir: input.homeDir })
  const live = await requireLiveOrThrow({ ...input, homeDir }, homeDir)
  const botDir = live.localBotDirs.get(seat.name)
  if (!botDir) fail('本机尚未找到该店铺 Bot 目录', 'state_conflict')
  const local = await readLocalSoul(botDir)
  if (input.choice === 'keep_local') {
    if (!local.exists || local.sha256 === 'symlink_forbidden') fail('本机 SOUL.md 不存在或不可安全读取，无法保留本地版本', 'state_conflict')
    const localSha = local.sha256
    state.keptLocalSoulShas = { ...state.keptLocalSoulShas, [seat.name]: localSha }
    state.conflicts = state.conflicts.filter((item) => item.name !== seat.name)
    state.diffs = state.diffs.filter((item) => item.name !== seat.name)
    if (state.hydration) {
      state.hydration = {
        ...state.hydration,
        conflicts: state.conflicts.length,
        conflictsList: state.conflicts,
        diffs: state.diffs.length,
        diffsList: state.diffs,
        notice: `已保留本地 SOUL.md 修改暂不上云：${seat.name}`
      }
    }
    return {
      ok: true,
      name: seat.name,
      choice: 'keep_local',
      action: 'kept_local_no_upload',
      localSha256: localSha,
      cloudSha256: seat.soulSha256,
      message: '已保留本地版本，未上传云端'
    }
  }
  const adopted = await adoptCloudSoulForSeat(seat, botDir, local, input.lastSyncedSoulShas)
  if (state.hydration) {
    state.hydration = {
      ...state.hydration,
      conflicts: state.conflicts.length,
      conflictsList: state.conflicts,
      diffs: state.diffs.length,
      diffsList: state.diffs,
      notice: `已备份本地 SOUL.md 并采用云端版本：${seat.name}`
    }
  }
  return {
    ok: true,
    name: seat.name,
    choice: 'use_cloud',
    action: 'backed_up_and_use_cloud',
    ...(adopted.backupPath ? { backupPath: adopted.backupPath } : {}),
    localSha256: adopted.localSha256,
    ...(adopted.previousLocalSha256 ? { previousLocalSha256: adopted.previousLocalSha256 } : {}),
    cloudSha256: adopted.cloudSha256,
    message: `已备份本地 SOUL.md 至 .SOUL.local.bak 并采用云端完整版本`
  }
}

export type SoulConflictTarget = {
  requested: string
  seat?: CloudTeamSeat
  skipped?: { name: string; reason: string }
}

function resolveConflictTargets(
  names: string[],
  seats: CloudTeamSeat[],
  skipped: { name: string; reason: string }[]
): CloudTeamSeat[] {
  const targets: CloudTeamSeat[] = []
  const seen = new Set<string>()
  for (const raw of names) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (!name) continue
    const seat = seats.find((item) => item.name === name || item.slug === name)
    if (!seat) {
      skipped.push({ name, reason: 'seat_missing' })
      continue
    }
    if (seen.has(seat.name)) continue
    seen.add(seat.name)
    targets.push(seat)
  }
  return targets
}

export async function resolveSoulConflictsKeepLocal(input: LocalTeamInjection & {
  names: string[]
  homeDir?: string | null
  seats?: CloudTeamSeat[]
}): Promise<{
  ok: true
  resolved: { name: string; localSha256: string; cloudSha256: string }[]
  skipped: { name: string; reason: string }[]
}> {
  const homeDir = resolveHomeDir({ homeDir: input.homeDir })
  const seats = input.seats ?? state.seats
  const live = await requireLiveOrThrow({ ...input, homeDir }, homeDir)
  const skipped: { name: string; reason: string }[] = []
  const targets = resolveConflictTargets(Array.isArray(input.names) ? input.names : [], seats, skipped)
  const resolved: { name: string; localSha256: string; cloudSha256: string }[] = []
  const nextKept = { ...state.keptLocalSoulShas }
  for (const seat of targets) {
    const botDir = live.localBotDirs.get(seat.name)
    if (!botDir) {
      skipped.push({ name: seat.name, reason: 'botdir_missing' })
      continue
    }
    const local = await readLocalSoul(botDir)
    if (!local.exists) {
      skipped.push({ name: seat.name, reason: 'soul_missing' })
      continue
    }
    if (local.sha256 === 'symlink_forbidden') {
      skipped.push({ name: seat.name, reason: 'symlink_forbidden' })
      continue
    }
    nextKept[seat.name] = local.sha256
    state.conflicts = state.conflicts.filter((item) => item.name !== seat.name)
    state.diffs = state.diffs.filter((item) => item.name !== seat.name)
    resolved.push({ name: seat.name, localSha256: local.sha256, cloudSha256: seat.soulSha256 || sha256Hex(seat.effectiveSoulMarkdown) })
  }
  state.keptLocalSoulShas = nextKept
  if (state.hydration) {
    state.hydration = {
      ...state.hydration,
      conflicts: state.conflicts.length,
      conflictsList: state.conflicts,
      diffs: state.diffs.length,
      diffsList: state.diffs,
      keptLocal: Math.max(state.hydration.keptLocal, Object.keys(nextKept).length),
      notice: resolved.length > 0
        ? `已保留本地 ${resolved.length} 席 SOUL.md 现有配置（暂不改动，未上传云端）`
        : state.hydration.notice
    }
  }
  return { ok: true, resolved, skipped }
}

export async function resolveSoulConflictsUseCloud(input: LocalTeamInjection & {
  names: string[]
  confirmed?: boolean
  homeDir?: string | null
  seats?: CloudTeamSeat[]
  lastSyncedSoulShas?: Record<string, string>
}): Promise<{
  ok: true
  resolved: { name: string; backupPath?: string; localSha256: string; previousLocalSha256?: string; cloudSha256: string }[]
  skipped: { name: string; reason: string }[]
  backupPaths: string[]
}> {
  if (input.confirmed !== true) {
    fail('覆盖本机 SOUL.md 必须先完成二次确认（confirmed: true）', 'confirmation_required')
  }
  const homeDir = resolveHomeDir({ homeDir: input.homeDir })
  const seats = input.seats ?? state.seats
  const live = await requireLiveOrThrow({ ...input, homeDir }, homeDir)
  const skipped: { name: string; reason: string }[] = []
  const targets = resolveConflictTargets(Array.isArray(input.names) ? input.names : [], seats, skipped)
  const resolved: { name: string; backupPath?: string; localSha256: string; previousLocalSha256?: string; cloudSha256: string }[] = []
  const backupPaths: string[] = []
  let lastSynced = { ...(input.lastSyncedSoulShas ?? state.lastSyncedSoulShas) }
  for (const seat of targets) {
    const botDir = live.localBotDirs.get(seat.name)
    if (!botDir) {
      skipped.push({ name: seat.name, reason: 'botdir_missing' })
      continue
    }
    const local = await readLocalSoul(botDir)
    if (local.sha256 === 'symlink_forbidden') {
      skipped.push({ name: seat.name, reason: 'symlink_forbidden' })
      continue
    }
    const adopted = await adoptCloudSoulForSeat(seat, botDir, local, lastSynced)
    lastSynced = { ...lastSynced, [seat.name]: adopted.cloudSha256 }
    if (adopted.backupPath) backupPaths.push(adopted.backupPath)
    resolved.push({
      name: seat.name,
      ...(adopted.backupPath ? { backupPath: adopted.backupPath } : {}),
      localSha256: adopted.localSha256,
      ...(adopted.previousLocalSha256 ? { previousLocalSha256: adopted.previousLocalSha256 } : {}),
      cloudSha256: adopted.cloudSha256
    })
  }
  state.lastSyncedSoulShas = lastSynced
  if (state.hydration) {
    state.hydration = {
      ...state.hydration,
      conflicts: state.conflicts.length,
      conflictsList: state.conflicts,
      diffs: state.diffs.length,
      diffsList: state.diffs,
      notice: resolved.length > 0
        ? `已备份 ${resolved.length} 席本地 SOUL.md 并采用云端版本`
        : state.hydration.notice
    }
  }
  return { ok: true, resolved, skipped, backupPaths }
}

async function collectPreflightDenyTerms(options: MarketSanitizeOptions): Promise<string[]> {
  const env = options.env ?? process.env
  const fromEnv = String(typeof env.PRIVACY_DENY_TERMS === 'string' ? env.PRIVACY_DENY_TERMS : '')
    .split(/[,\n\r]+/)
    .map((term) => term.trim())
    .filter((term) => term.length > 0)
  const explicit = (options.denyTerms ?? []).map((term) => String(term).trim()).filter(Boolean)
  return [...new Set([...fromEnv, ...explicit])]
}

export type SoulPushPreflightResult = {
  clean: boolean
  targetNames: string[]
  blocked: { name: string; hits: string[]; reason: string }[]
  internalExcluded: string[]
  skipped: { name: string; reason: string }[]
  privacy: { clean: boolean; hits: string[]; label: string }
}

export async function scanSoulConflictsPushPreflight(input: LocalTeamInjection & {
  names: string[]
  homeDir?: string | null
  seats?: CloudTeamSeat[]
  customReplacements?: MarketSanitizeOptions['customReplacements']
  sanitizeOptions?: MarketSanitizeOptions
}): Promise<SoulPushPreflightResult> {
  const homeDir = resolveHomeDir({ homeDir: input.homeDir })
  const seats = input.seats ?? state.seats
  const live = await requireLiveOrThrow({ ...input, homeDir }, homeDir)
  const sanitizeOptions: MarketSanitizeOptions = {
    ...(input.sanitizeOptions ?? {}),
    ...(input.customReplacements !== undefined ? { customReplacements: input.customReplacements } : {})
  }
  const denyTerms = await collectPreflightDenyTerms(sanitizeOptions)
  const skipped: { name: string; reason: string }[] = []
  const internalExcluded: string[] = []
  const blocked: { name: string; hits: string[]; reason: string }[] = []
  const targetNames: string[] = []
  const allHits: string[] = []
  const rawNames = Array.isArray(input.names) && input.names.length > 0
    ? input.names
    : (state.diffs.length > 0 ? state.diffs : state.conflicts).map((item) => item.name)
  for (const raw of rawNames) {
    const name = typeof raw === 'string' ? raw.trim() : ''
    if (!name) continue
    const seat = seats.find((item) => item.name === name || item.slug === name)
    if (!seat) {
      skipped.push({ name, reason: 'seat_missing' })
      continue
    }
    if (isInternalRdBot(seat.name) || isInternalRdBot(seat.slug) || INTERNAL_RD_BOT_NAMES.has(seat.name)) {
      internalExcluded.push(seat.name)
      continue
    }
    const botDir = live.localBotDirs.get(seat.name)
    if (!botDir) {
      blocked.push({ name: seat.name, hits: ['botdir_missing'], reason: '本机未找到该席位目录' })
      continue
    }
    const local = await readLocalSoul(botDir)
    if (!local.exists) {
      blocked.push({ name: seat.name, hits: ['soul_missing'], reason: '本机 SOUL.md 不存在' })
      continue
    }
    if (local.sha256 === 'symlink_forbidden') {
      blocked.push({ name: seat.name, hits: ['symlink_forbidden'], reason: '本机 SOUL.md 为符号链接' })
      continue
    }
    const sanitized = sanitizeMarketText(local.text, sanitizeOptions)
    const rawLeaks = findForbiddenLeaks(local.text, denyTerms).filter(
      (kind) => kind === 'credential' || kind === 'deny-term'
    )
    const sanitizedLeaks = findForbiddenLeaks(sanitized, denyTerms)
    const hits = [...new Set([...rawLeaks, ...sanitizedLeaks])]
    if (hits.length > 0) {
      for (const hit of hits) if (!allHits.includes(hit)) allHits.push(hit)
      blocked.push({
        name: seat.name,
        hits,
        reason: hits.includes('credential')
          ? '命中敏感凭据'
          : hits.includes('deny-term')
            ? '命中禁词'
            : '脱敏后仍存在敏感信息'
      })
      continue
    }
    if (!targetNames.includes(seat.name)) targetNames.push(seat.name)
  }
  const clean = blocked.length === 0
  return {
    clean,
    targetNames,
    blocked,
    internalExcluded,
    skipped,
    privacy: {
      clean,
      hits: allHits,
      label: clean ? 'PASS · 0 凭据泄漏' : '需脱敏：' + allHits.join(' / ')
    }
  }
}

async function readLocalSkillDetails(botDir: string, slug: string, sanitizeOptions: MarketSanitizeOptions = {}): Promise<{
  slug: string
  skillMd: string
  sha256: string
  bytes: number
} | null> {
  const skillPath = path.join(botDir, 'skills', slug, 'SKILL.md')
  try {
    const stat = await fs.lstat(skillPath)
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_SKILL_MD_BYTES) return null
  } catch {
    return null
  }
  let raw: string
  try {
    raw = await fs.readFile(skillPath, 'utf8')
  } catch {
    return null
  }
  const gated = sanitizeAndGateReadOnlySkill(raw, slug, sanitizeOptions)
  if (!gated.ok) return null
  return { slug, skillMd: gated.skillMd, sha256: gated.sha256, bytes: gated.sizeBytes }
}

async function collectLocalCandidateDetails(input: LocalTeamInjection & {
  homeDir: string
  seats: CloudTeamSeat[]
  allStoreBotNames: string[]
  skipped: { name: string; reason: string }[]
  sanitizeOptions?: MarketSanitizeOptions
}): Promise<DetailedCandidate[]> {
  const live = await requireLiveOrThrow({ ...input }, input.homeDir)
  const cloudSeatByName = new Map<string, CloudTeamSeat>()
  const globalCloudSkillSha = new Map<string, string>()
  for (const seat of input.seats) {
    cloudSeatByName.set(seat.name, seat)
    for (const skill of seat.skills) globalCloudSkillSha.set(skill.slug, skill.sha256)
  }
  const allStoreNames = new Set(input.allStoreBotNames)
  for (const seat of input.seats) allStoreNames.add(seat.name)
  const details: DetailedCandidate[] = []
  const dirs = [...live.localBotDirs.entries()].sort((left, right) => left[0].localeCompare(right[0]))
  for (const [name, botDir] of dirs) {
    if (isInternalRdBot(name) || INTERNAL_RD_BOT_NAMES.has(name)) {
      input.skipped.push({ name, reason: 'internal_rd_excluded' })
      continue
    }
    const cloudSeat = cloudSeatByName.get(name) ?? null
    if (!cloudSeat && !allStoreNames.has(name) && isSkippedLocalGuideBot(name)) {
      input.skipped.push({ name, reason: 'default_guide_skip' })
      continue
    }
    if (!cloudSeat && allStoreNames.has(name)) {
      input.skipped.push({ name, reason: 'disabled_seat' })
      continue
    }
    const localSoul = await readLocalSoul(botDir)
    if (localSoul.sha256 === 'symlink_forbidden') {
      input.skipped.push({ name, reason: 'symlink_forbidden' })
      continue
    }
    const localSkills: DetailedCandidate['localSkills'] = []
    let skillEntries: { name: string; isDirectory: () => boolean; isSymbolicLink: () => boolean }[] = []
    try {
      skillEntries = await fs.readdir(path.join(botDir, 'skills'), { withFileTypes: true })
    } catch {
      skillEntries = []
    }
    const seenSkills = new Set<string>()
    for (const entry of skillEntries) {
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      const slug = entry.name
      if (!SLUG_RE.test(slug) || INTERNAL_RD_ENGINEERING_SKILLS.has(slug) || seenSkills.has(slug)) continue
      seenSkills.add(slug)
      const read = await readLocalSkillDetails(botDir, slug, input.sanitizeOptions)
      if (!read) {
        input.skipped.push({ name: `${name}#${slug}`, reason: 'skill_gate_rejected' })
        continue
      }
      const cloudSeatSkill = cloudSeat?.skills.find((item) => item.slug === slug)
      const cloudSha = cloudSeatSkill?.sha256 ?? globalCloudSkillSha.get(slug) ?? ''
      const official = OFFICIAL_CLIENT_SKILL_SET.has(slug) || Boolean(cloudSeatSkill && cloudSeatSkill.source === 'official_market')
      const status: LocalSkillChange['status'] = !cloudSha
        ? 'new'
        : cloudSha === read.sha256
          ? 'unchanged'
          : 'modified'
      if (status === 'unchanged' && !cloudSeatSkill && OFFICIAL_CLIENT_SKILL_SET.has(slug)) {
        // Official skill content unchanged but not yet mounted on this seat; keep it in slug list only.
      }
      localSkills.push({
        slug,
        skillMd: read.skillMd,
        sha256: read.sha256,
        bytes: read.bytes,
        status,
        official
      })
    }
    const sanitizedSoul = sanitizeMarketText(localSoul.text, input.sanitizeOptions)
    const localSoulSha = localSoul.exists ? sha256Hex(sanitizedSoul) : ''
    const cloudSha = cloudSeat?.soulSha256 ?? ''
    const rawLocalSha = localSoul.exists ? localSoul.sha256 : ''
    const rawSameAsCloud = Boolean(cloudSeat && localSoul.exists && cloudSha && rawLocalSha === cloudSha)
    const soulChanged = Boolean(cloudSeat && localSoul.exists && cloudSha && !rawSameAsCloud)
    const changedSkills = localSkills.filter((item) => item.status === 'new' || item.status === 'modified')
    if (!cloudSeat) {
      if (!localSoul.exists || !sanitizedSoul.trim()) {
        input.skipped.push({ name, reason: 'soul_missing' })
        continue
      }
      details.push({
        kind: 'new_bot',
        name,
        slug: name,
        sameAsCloudSeat: false,
        soulBytes: Buffer.byteLength(sanitizedSoul, 'utf8'),
        soulSha256: localSoulSha,
        cloudSha256: '',
        skills: localSkills.map((item) => ({
          slug: item.slug,
          bytes: item.bytes,
          sha256: item.sha256,
          status: item.status,
          official: item.official
        })),
        selected: true,
        botDir,
        localSoul: sanitizedSoul,
        localSkills,
        cloudSeat: null
      })
      continue
    }
    if (!soulChanged && changedSkills.length === 0) continue
    details.push({
      kind: soulChanged ? 'soul_update' : 'skill_update',
      name,
      slug: cloudSeat.slug,
      sameAsCloudSeat: true,
      soulBytes: Buffer.byteLength(sanitizedSoul, 'utf8'),
      soulSha256: localSoulSha,
      cloudSha256: cloudSha,
      skills: localSkills.map((item) => ({
        slug: item.slug,
        bytes: item.bytes,
        sha256: item.sha256,
        status: item.status,
        official: item.official
      })),
      selected: true,
      botDir,
      localSoul: sanitizedSoul,
      localSkills,
      cloudSeat
    })
  }
  return details
}

export async function inspectLocalChanges(options: LocalTeamInjection & {
  homeDir?: string | null
  seats?: CloudTeamSeat[]
  manifest?: TeamBotManifestItem[]
  allStoreBotNames?: string[]
  selectedBotNames?: string[]
  selectedSkillSlugs?: string[]
  storeName?: string
  customReplacements?: MarketSanitizeOptions['customReplacements']
  sanitizeOptions?: MarketSanitizeOptions
} = {}): Promise<LocalChangesInspection> {
  const homeDir = resolveHomeDir({ homeDir: options.homeDir })
  const seats = options.seats ?? (state.seats.length > 0 ? state.seats : buildSeatsFromManifest(options.manifest ?? state.manifest))
  const allStoreBotNames = options.allStoreBotNames ?? state.storeMeta?.allStoreBotNames ?? []
  const skipped: { name: string; reason: string }[] = []
  const sanitizeOptions: MarketSanitizeOptions = { ...(options.sanitizeOptions ?? {}), ...(options.customReplacements !== undefined ? { customReplacements: options.customReplacements } : {}) }
  const live = await requireLiveOrThrow({ ...options, homeDir }, homeDir, options.manifest)
  const details = await collectLocalCandidateDetails({ ...options, homeDir, seats, allStoreBotNames, skipped, sanitizeOptions, liveSnapshot: live })
  const botFilter = Array.isArray(options.selectedBotNames)
    ? new Set(options.selectedBotNames.map((item) => String(item).trim()).filter(Boolean))
    : null
  const skillFilter = Array.isArray(options.selectedSkillSlugs)
    ? new Set(options.selectedSkillSlugs.map((item) => String(item).trim()).filter(Boolean))
    : null
  for (const candidate of details) {
    if (botFilter && !botFilter.has(candidate.name)) {
      candidate.selected = false
      continue
    }
    if (skillFilter) {
      const hasSelectedSkill = candidate.skills.some(
        (skill) => skillFilter.has(skill.slug) && (skill.status === 'new' || skill.status === 'modified')
      )
      candidate.selected = botFilter ? candidate.selected : hasSelectedSkill
    }
  }
  const selected = details.filter((item) => item.selected)
  const counts = {
    newBots: selected.filter((item) => item.kind === 'new_bot').length,
    soulUpdates: selected.filter((item) => item.kind === 'soul_update').length,
    newSkills: selected.reduce((sum, item) => sum + item.skills.filter((skill) => skill.status === 'new').length, 0),
    modifiedSkills: selected.reduce((sum, item) => sum + item.skills.filter((skill) => skill.status === 'modified').length, 0)
  }
  const privacyTexts: string[] = []
  for (const item of selected) {
    privacyTexts.push(item.localSoul)
    for (const skill of item.localSkills) {
      if (skillFilter && !skillFilter.has(skill.slug)) continue
      if (skill.status === 'new' || skill.status === 'modified' || item.kind === 'new_bot') {
        privacyTexts.push(skill.skillMd)
      }
    }
  }
  const privacy = scanLocalPayloadPrivacy(privacyTexts, sanitizeOptions)
  const candidates: LocalChangeCandidate[] = details.map((item) => ({
    kind: item.kind,
    name: item.name,
    slug: item.slug,
    sameAsCloudSeat: item.sameAsCloudSeat,
    soulBytes: item.soulBytes,
    soulSha256: item.soulSha256,
    cloudSha256: item.cloudSha256,
    skills: item.skills,
    selected: item.selected
  }))
  return {
    storeName: options.storeName ?? state.storeMeta?.storeName ?? state.storeSlug ?? '当前店铺',
    localBotCount: live.localBots.length,
    candidates,
    selectedBotNames: selected.map((item) => item.name),
    selectedSkillSlugs: [
      ...new Set(
        selected.flatMap((item) =>
          item.skills
            .filter((skill) => (skill.status === 'new' || skill.status === 'modified') && (!skillFilter || skillFilter.has(skill.slug)))
            .map((skill) => skill.slug)
        )
      )
    ],
    selectedCount: counts.newBots + counts.soulUpdates + counts.newSkills + counts.modifiedSkills,
    counts,
    privacy,
    skipped
  }
}

function buildSeatsFromManifest(manifest: TeamBotManifestItem[]): CloudTeamSeat[] {
  return manifest.map((item) => ({
    id: item.botId,
    slug: item.slug,
    name: item.name,
    displayName: item.displayName,
    roleGroup: item.roleGroup,
    summary: item.purpose,
    purposeSummary: item.purpose,
    watchesSummary: '',
    doesSummary: '',
    reportsSummary: '',
    effectiveSoulMarkdown: '',
    soulMarkdown: '',
    storeSoulAppendix: '',
    soulSha256: '',
    soulVersion: '1.0.0',
    skillSlugs: item.skills.map((skill) => skill.slug),
    skills: item.skills.map((skill) => ({
      slug: skill.slug,
      title: skill.slug,
      summary: '',
      version: skill.version,
      sha256: skill.skillMdSha256,
      skillMd: state.skillContents.get(skill.slug)?.skillMd ?? '',
      sizeBytes: Buffer.byteLength(state.skillContents.get(skill.slug)?.skillMd ?? '', 'utf8'),
      source: 'official_market' as const
    })),
    sourceKind: 'official_market' as const,
    marketPackSlug: null,
    marketPackVersion: null,
    sortOrder: 100,
    tierGroup: 'operations',
    defaultAgent: item.recommendedAgent,
    isRequired: false,
    isStarter5: false,
    isEnabled: true
  }))
}

export async function collectLocalChangesForPush(input: LocalTeamInjection & {
  homeDir?: string | null
  storeId: string
  seats?: CloudTeamSeat[]
  manifest?: TeamBotManifestItem[]
  allStoreBotNames?: string[]
  selectedBotNames?: string[]
  selectedSkillSlugs?: string[]
  customReplacements?: MarketSanitizeOptions['customReplacements']
  sanitizeOptions?: MarketSanitizeOptions
}): Promise<{
  payload: {
    storeId: string
    bots: { name: string; orcaBotName: string; slug?: string; changeKind: 'new_bot' | 'evolved_soul'; soulMarkdown: string; displayName?: string; roleGroup?: '统筹' | '运营' | '支持'; skillSlugs?: string[]; defaultAgent?: 'antigravity' | 'claude' | 'codex' | 'other' }[]
    skills: { slug: string; version: string; skillMd: string; title?: string; summary?: string }[]
    customSkills: { slug: string; version: string; skillMd: string; title?: string; summary?: string }[]
  }
  selectedBotNames: string[]
  selectedSkillSlugs: string[]
  privacy: { clean: boolean; hits: string[]; label: string }
  skipped: { name: string; reason: string }[]
}> {
  const homeDir = resolveHomeDir({ homeDir: input.homeDir })
  const seats = input.seats ?? (state.seats.length > 0 ? state.seats : buildSeatsFromManifest(input.manifest ?? state.manifest))
  const allStoreBotNames = input.allStoreBotNames ?? state.storeMeta?.allStoreBotNames ?? []
  const skipped: { name: string; reason: string }[] = []
  const sanitizeOptions: MarketSanitizeOptions = { ...(input.sanitizeOptions ?? {}), ...(input.customReplacements !== undefined ? { customReplacements: input.customReplacements } : {}) }
  const live = await requireLiveOrThrow({ ...input, homeDir }, homeDir, input.manifest)
  const details = await collectLocalCandidateDetails({ ...input, homeDir, seats, allStoreBotNames, skipped, sanitizeOptions, liveSnapshot: live })
  const botFilter = Array.isArray(input.selectedBotNames)
    ? new Set(input.selectedBotNames.map((item) => String(item).trim()).filter(Boolean))
    : null
  const skillFilter = Array.isArray(input.selectedSkillSlugs)
    ? new Set(input.selectedSkillSlugs.map((item) => String(item).trim()).filter(Boolean))
    : null
  const selected = details.filter((candidate) => {
    if (botFilter && !botFilter.has(candidate.name)) return false
    if (skillFilter) {
      const hasSelectedSkill = candidate.skills.some(
        (skill) => skillFilter.has(skill.slug) && (skill.status === 'new' || skill.status === 'modified')
      )
      return botFilter ? true : hasSelectedSkill
    }
    return true
  })
  const bots = selected.map((candidate) => {
    const localSlugList = candidate.localSkills.map((skill) => skill.slug)
    const skillSlugs = skillFilter ? localSlugList.filter((slug) => skillFilter.has(slug)) : localSlugList
    const roleGroup = candidate.cloudSeat?.roleGroup
    const agent = candidate.cloudSeat?.defaultAgent
    return {
      name: candidate.name,
      orcaBotName: candidate.name,
      changeKind: candidate.kind === 'new_bot' ? 'new_bot' as const : 'evolved_soul' as const,
      ...(candidate.cloudSeat ? { slug: candidate.cloudSeat.slug } : {}),
      soulMarkdown: candidate.localSoul,
      displayName: candidate.name,
      ...(roleGroup === '统筹' || roleGroup === '运营' || roleGroup === '支持' ? { roleGroup } : {}),
      ...(skillSlugs.length > 0 ? { skillSlugs } : {}),
      ...(agent === 'antigravity' || agent === 'claude' || agent === 'opencode' || agent === 'codex' || agent === 'other' ? { defaultAgent: agent } : {})
    }
  })
  const skillsMap = new Map<string, { slug: string; version: string; skillMd: string; title?: string; summary?: string }>()
  for (const candidate of selected) {
    for (const skill of candidate.localSkills) {
      if (skill.status !== 'new' && skill.status !== 'modified') continue
      if (skillFilter && !skillFilter.has(skill.slug)) continue
      if (!skillsMap.has(skill.slug)) {
        skillsMap.set(skill.slug, { slug: skill.slug, version: '1.0.0', skillMd: skill.skillMd, title: skill.slug })
      }
    }
  }
  const skills = [...skillsMap.values()]
  const privacyTexts = [...bots.map((bot) => bot.soulMarkdown), ...skills.map((skill) => skill.skillMd)]
  const privacy = scanLocalPayloadPrivacy(privacyTexts, sanitizeOptions)
  return {
    payload: { storeId: input.storeId, bots, skills, customSkills: skills },
    selectedBotNames: bots.map((bot) => bot.name),
    selectedSkillSlugs: skills.map((skill) => skill.slug),
    privacy,
    skipped
  }
}

export async function inspectLocalMarket(options: LocalTeamInjection & {
  homeDir?: string | null
  scanAll?: boolean
  customReplacements?: MarketSanitizeOptions['customReplacements']
  sanitizeOptions?: MarketSanitizeOptions
} = {}): Promise<{
  totalSeats: number
  clientSeats: number
  excludedInternalSeats: number
  soulBytes: number
  boundSkills: number
  gatePassed: boolean
  gateLabel: string
  privacy: { clean: boolean; hits: string[]; label: string }
  seats: { name: string; dir: string; soulBytes: number; soulSha256: string; skillSlugs: string[]; included: boolean; reason?: string }[]
  preview: { packSlug: string; packVersion: string; packName: string; seatCount: number; skills: string[] }
}> {
  const homeDir = resolveHomeDir({ homeDir: options.homeDir })
  const sanitizeOptions: MarketSanitizeOptions = { ...(options.sanitizeOptions ?? {}), ...(options.customReplacements !== undefined ? { customReplacements: options.customReplacements } : {}) }
  const live = await requireLiveOrThrow({ ...options, homeDir }, homeDir)
  const seats: { name: string; dir: string; soulBytes: number; soulSha256: string; skillSlugs: string[]; included: boolean; reason?: string }[] = []
  const texts: string[] = []
  const skillSlugsSet = new Set<string>()
  let clientSeats = 0
  let excludedInternalSeats = 0
  let soulBytes = 0
  let boundSkills = 0
  for (const [name, botDir] of [...live.localBotDirs.entries()].sort((left, right) => left[0].localeCompare(right[0]))) {
    const localSoul = await readLocalSoul(botDir)
    const skillSlugs: string[] = []
    try {
      const entries = await fs.readdir(path.join(botDir, 'skills'), { withFileTypes: true })
      for (const entry of entries) {
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue
        const slug = entry.name
        if (!SLUG_RE.test(slug) || INTERNAL_RD_ENGINEERING_SKILLS.has(slug)) continue
        const read = await readLocalSkillDetails(botDir, slug, sanitizeOptions)
        if (!read) continue
        skillSlugs.push(slug)
        skillSlugsSet.add(slug)
        texts.push(read.skillMd)
      }
    } catch {
      // no local skills
    }
    const included = !isInternalRdBot(name) && !INTERNAL_RD_BOT_NAMES.has(name)
    if (!included) {
      excludedInternalSeats += 1
      seats.push({ name, dir: botDir, soulBytes: 0, soulSha256: '', skillSlugs: [], included: false, reason: 'internal_rd_excluded' })
      continue
    }
    if (isSkippedLocalGuideBot(name)) {
      seats.push({ name, dir: botDir, soulBytes: 0, soulSha256: '', skillSlugs: [], included: false, reason: 'default_guide_skip' })
      continue
    }
    const sanitized = sanitizeMarketText(localSoul.text, sanitizeOptions)
    const bytes = Buffer.byteLength(sanitized, 'utf8')
    const sha256 = sha256Hex(sanitized)
    if (sanitized.trim()) texts.push(sanitized)
    clientSeats += 1
    soulBytes += bytes
    boundSkills += skillSlugs.length
    seats.push({
      name,
      dir: botDir,
      soulBytes: bytes,
      soulSha256: sha256,
      skillSlugs: skillSlugs.sort(),
      included: true
    })
  }
  const privacy = scanLocalPayloadPrivacy(texts, sanitizeOptions)
  const gatePassed = privacy.clean && clientSeats > 0
  return {
    totalSeats: live.localBots.length,
    clientSeats,
    excludedInternalSeats,
    soulBytes,
    boundSkills,
    gatePassed,
    gateLabel: gatePassed ? '变量化与四零脱敏门禁通过' : privacy.clean ? '等待本机对客席位采集' : privacy.label,
    privacy,
    seats,
    preview: {
      packSlug: 'tts-us-13-standard',
      packVersion: '1.0.0',
      packName: 'TikTok Shop 美区全托管 13 席标准战队',
      seatCount: clientSeats,
      skills: [...skillSlugsSet].sort()
    }
  }
}


export const OFFICIAL_MARKET_SEAT_META: readonly {
  slug: string
  name: string
  roleGroup: '统筹' | '运营' | '支持'
  tierGroup: 'core_required' | 'starter_5' | 'content_9' | 'full_13' | 'optional_addon'
  isRequired: boolean
  isStarter5: boolean
  sortOrder: number
  defaultAgent: 'antigravity' | 'claude' | 'opencode' | 'codex' | 'other'
  defaultSkillSlugs: readonly string[]
}[] = [
  { slug: 'ceo', name: '大麦 CEO', roleGroup: '统筹', tierGroup: 'core_required', isRequired: true, isStarter5: true, sortOrder: 1, defaultAgent: 'antigravity', defaultSkillSlugs: ['super-damai-store-patrol', 'damai-dual-cycle-patrol-and-relay', 'damai-tiktok-us-content-qc-5baton', 'damai-tts-us-finance-and-risk-guard', 'damai-tts-us-listing-and-snad-audit', 'damai-token-efficiency'] },
  { slug: 'product', name: '大麦-选品商品', roleGroup: '运营', tierGroup: 'starter_5', isRequired: false, isStarter5: true, sortOrder: 2, defaultAgent: 'antigravity', defaultSkillSlugs: ['damai-tts-us-listing-and-snad-audit', 'ecommerce-competitor-analysis', 'super-damai-store-patrol', 'timesfm-forecasting', 'damai-token-efficiency'] },
  { slug: 'traffic', name: '大麦-流量内容', roleGroup: '运营', tierGroup: 'starter_5', isRequired: false, isStarter5: true, sortOrder: 3, defaultAgent: 'antigravity', defaultSkillSlugs: ['damai-tiktok-us-content-qc-5baton', 'damai-tts-us-listing-and-snad-audit', 'super-damai-store-patrol', 'damai-token-efficiency'] },
  { slug: 'bd', name: '大麦-达人BD与竞品', roleGroup: '运营', tierGroup: 'full_13', isRequired: false, isStarter5: false, sortOrder: 4, defaultAgent: 'antigravity', defaultSkillSlugs: ['damai-tiktok-us-content-qc-5baton', 'damai-tts-us-finance-and-risk-guard', 'ecommerce-competitor-analysis', 'damai-token-efficiency'] },
  { slug: 'writer', name: '大麦-内容编剧', roleGroup: '运营', tierGroup: 'content_9', isRequired: false, isStarter5: false, sortOrder: 5, defaultAgent: 'antigravity', defaultSkillSlugs: ['damai-tiktok-us-content-qc-5baton', 'damai-token-efficiency'] },
  { slug: 'visual', name: '大麦-视觉生成', roleGroup: '运营', tierGroup: 'content_9', isRequired: false, isStarter5: false, sortOrder: 6, defaultAgent: 'codex', defaultSkillSlugs: ['damai-tiktok-us-content-qc-5baton', 'damai-token-efficiency'] },
  { slug: 'post-qc', name: '大麦-后期质检', roleGroup: '运营', tierGroup: 'content_9', isRequired: false, isStarter5: false, sortOrder: 7, defaultAgent: 'antigravity', defaultSkillSlugs: ['damai-tiktok-us-content-qc-5baton', 'damai-token-efficiency'] },
  { slug: 'ads', name: '大麦-广告投流', roleGroup: '运营', tierGroup: 'full_13', isRequired: false, isStarter5: false, sortOrder: 8, defaultAgent: 'antigravity', defaultSkillSlugs: ['tiktok-shop-ads', 'damai-tts-us-finance-and-risk-guard', 'super-damai-store-patrol', 'damai-token-efficiency'] },
  { slug: 'service', name: '大麦-客服口碑', roleGroup: '运营', tierGroup: 'starter_5', isRequired: false, isStarter5: true, sortOrder: 9, defaultAgent: 'antigravity', defaultSkillSlugs: ['damai-tts-us-listing-and-snad-audit', 'damai-tts-us-finance-and-risk-guard', 'super-damai-store-patrol', 'damai-token-efficiency'] },
  { slug: 'account', name: '大麦-客户经理', roleGroup: '支持', tierGroup: 'starter_5', isRequired: false, isStarter5: true, sortOrder: 10, defaultAgent: 'antigravity', defaultSkillSlugs: ['damai-dual-cycle-patrol-and-relay', 'super-damai-store-patrol', 'damai-token-efficiency'] },
  { slug: 'hr', name: '大麦-HR', roleGroup: '支持', tierGroup: 'content_9', isRequired: false, isStarter5: false, sortOrder: 11, defaultAgent: 'antigravity', defaultSkillSlugs: ['damai-dual-cycle-patrol-and-relay', 'damai-tiktok-us-content-qc-5baton', 'damai-tts-us-finance-and-risk-guard', 'damai-tts-us-listing-and-snad-audit', 'damai-token-efficiency'] },
  { slug: 'assistant', name: '大秘 CEO助理', roleGroup: '支持', tierGroup: 'full_13', isRequired: false, isStarter5: false, sortOrder: 12, defaultAgent: 'antigravity', defaultSkillSlugs: ['damai-dual-cycle-patrol-and-relay', 'damai-token-efficiency'] },
  { slug: 'strategy', name: '大麦-战略参谋部', roleGroup: '支持', tierGroup: 'full_13', isRequired: false, isStarter5: false, sortOrder: 13, defaultAgent: 'antigravity', defaultSkillSlugs: ['damai-tts-us-finance-and-risk-guard', 'timesfm-forecasting', 'damai-token-efficiency'] },
]

const SKILL_TITLES: Record<string, string> = {
  'super-damai-store-patrol': '店铺只读巡检',
  'damai-dual-cycle-patrol-and-relay': '双周期巡检与交接',
  'damai-tiktok-us-content-qc-5baton': '美区内容五棒质检',
  'damai-tts-us-listing-and-snad-audit': '商品与货不对板风险核查',
  'damai-tts-us-finance-and-risk-guard': '美区财务与风险复核',
  'damai-token-efficiency': '算力降本与防丢数规范',
  'ecommerce-competitor-analysis': '跨平台竞品分析',
  'tiktok-shop-ads': 'TikTok Shop 广告策略',
  'timesfm-forecasting': 'TimesFM 零样本预测'
}

function extractPublishSummaries(soul: string): { purpose: string; watches: string; does: string; reports: string } {
  const first = soul.split(/\r?\n/).map((line) => line.trim()).find((line) => line && !line.startsWith('#') && !line.startsWith('---') && !line.startsWith('- ')) ?? ''
  const section = (marker: string): string => {
    const re = new RegExp('\\*\\*' + marker + '[^*]*\\*\\*：([^\\n]+)')
    const m = re.exec(soul)
    return m ? (m[1] ?? '').replace(/\s+/g, ' ').trim() : ''
  }
  const purpose = first.slice(0, 300)
  return {
    purpose,
    watches: (section('主要负责') || purpose).slice(0, 500),
    does: (section('核心交付') || purpose).slice(0, 800),
    reports: (section('汇报对象') || '统一单线向 大麦 CEO 汇报。').slice(0, 500)
  }
}

export async function buildOfficialMarketPublishPayload(input: LocalTeamInjection & {
  homeDir?: string | null
  version: string
  packSlug?: string
  title?: string
  summary?: string
  packName?: string
  description?: string
  customReplacements?: MarketSanitizeOptions['customReplacements']
  sanitizeOptions?: MarketSanitizeOptions
}): Promise<{
  ok: boolean
  missingSeats: string[]
  missingSkills: string[]
  privacy: { clean: boolean; hits: string[]; label: string }
  payload: {
    packSlug: string
    version: string
    title: string
    summary: string
    isDefaultForNewStore: boolean
    packName: string
    description: string
    makeDefault: boolean
    bots: {
      slug: string
      displayName: string
      orcaBotName: string
      roleGroup: '统筹' | '运营' | '支持'
      tierGroup: 'core_required' | 'starter_5' | 'content_9' | 'full_13' | 'optional_addon'
      isRequired: boolean
      isStarter5: boolean
      sortOrder: number
      defaultAgent: 'antigravity' | 'claude' | 'opencode' | 'codex' | 'other'
      purposeSummary: string
      watchesSummary: string
      doesSummary: string
      reportsSummary: string
      soulTemplateMd: string
      soulMarkdown: string
      summary: string
      defaultSkillSlugs: string[]
      defaultKbFolders: string[]
      defaultTriggerModes: string[]
    }[]
    templates: {
      slug: string
      displayName: string
      orcaBotName: string
      roleGroup: '统筹' | '运营' | '支持'
      tierGroup: 'core_required' | 'starter_5' | 'content_9' | 'full_13' | 'optional_addon'
      isRequired: boolean
      isStarter5: boolean
      sortOrder: number
      defaultAgent: 'antigravity' | 'claude' | 'opencode' | 'codex' | 'other'
      purposeSummary: string
      watchesSummary: string
      doesSummary: string
      reportsSummary: string
      soulTemplateMd: string
      soulMarkdown: string
      summary: string
      defaultSkillSlugs: string[]
      defaultKbFolders: string[]
      defaultTriggerModes: string[]
    }[]
    skills: { slug: string; version: string; title: string; summary: string; skillMd: string }[]
  }
}> {
  const homeDir = resolveHomeDir({ homeDir: input.homeDir })
  const sanitizeOptions: MarketSanitizeOptions = { ...(input.sanitizeOptions ?? {}), ...(input.customReplacements !== undefined ? { customReplacements: input.customReplacements } : {}) }
  const live = await requireLiveOrThrow({ ...input, homeDir }, homeDir)
  const byName = new Map<string, { name: string; dir: string }>()
  for (const [name, dir] of live.localBotDirs.entries()) if (!byName.has(name)) byName.set(name, { name, dir })
  const missingSeats: string[] = []
  const missingSkills: string[] = []
  const bots: {
    slug: string
    displayName: string
    orcaBotName: string
    roleGroup: '统筹' | '运营' | '支持'
    tierGroup: 'core_required' | 'starter_5' | 'content_9' | 'full_13' | 'optional_addon'
    isRequired: boolean
    isStarter5: boolean
    sortOrder: number
    defaultAgent: 'antigravity' | 'claude' | 'opencode' | 'codex' | 'other'
    purposeSummary: string
    watchesSummary: string
    doesSummary: string
    reportsSummary: string
    soulTemplateMd: string
    soulMarkdown: string
    summary: string
    defaultSkillSlugs: string[]
    defaultKbFolders: string[]
    defaultTriggerModes: string[]
  }[] = []
  const privacyTexts: string[] = []
  for (const meta of OFFICIAL_MARKET_SEAT_META) {
    const found = byName.get(meta.name)
    if (!found) {
      missingSeats.push(meta.name)
      continue
    }
    const local = await readLocalSoul(found.dir)
    if (!local.exists || local.sha256 === 'symlink_forbidden') {
      missingSeats.push(meta.name)
      continue
    }
    const soul = sanitizeMarketText(local.text, sanitizeOptions).trimEnd() + '\n'
    privacyTexts.push(soul)
    const summaries = extractPublishSummaries(soul)
    bots.push({
      slug: meta.slug,
      displayName: meta.name,
      orcaBotName: meta.name,
      roleGroup: meta.roleGroup,
      tierGroup: meta.tierGroup,
      isRequired: meta.isRequired,
      isStarter5: meta.isStarter5,
      sortOrder: meta.sortOrder,
      defaultAgent: meta.defaultAgent,
      purposeSummary: summaries.purpose || meta.name,
      watchesSummary: summaries.watches || summaries.purpose || meta.name,
      doesSummary: summaries.does || summaries.purpose || meta.name,
      reportsSummary: summaries.reports || '统一单线向 大麦 CEO 汇报。',
      soulTemplateMd: soul,
      soulMarkdown: soul,
      summary: summaries.purpose || meta.name,
      defaultSkillSlugs: meta.defaultSkillSlugs.filter((slug) => OFFICIAL_CLIENT_SKILL_SET.has(slug)),
      defaultKbFolders: ['01-巡检交班'],
      defaultTriggerModes: ['manual']
    })
  }
  const skills: { slug: string; version: string; title: string; summary: string; skillMd: string }[] = []
  for (const slug of [...OFFICIAL_CLIENT_SKILL_SET]) {
    let foundSkill: { slug: string; skillMd: string; sha256: string; bytes: number } | null = null
    for (const entry of live.localBotDirs.values()) {
      const read = await readLocalSkillDetails(entry, slug, sanitizeOptions)
      if (read) {
        foundSkill = read
        break
      }
    }
    if (!foundSkill) {
      missingSkills.push(slug)
      continue
    }
    const gated = sanitizeAndGateReadOnlySkill(foundSkill.skillMd, slug, sanitizeOptions)
    if (!gated.ok) {
      missingSkills.push(slug)
      continue
    }
    privacyTexts.push(gated.skillMd)
    const descriptionMatch = /description:\s*"([^"]+)"/.exec(gated.skillMd)
    const summary = (descriptionMatch?.[1] ?? SKILL_TITLES[slug] ?? slug).slice(0, 1000)
    skills.push({
      slug,
      version: '1.2.0',
      title: SKILL_TITLES[slug] ?? slug,
      summary,
      skillMd: gated.skillMd
    })
  }
  const privacy = scanLocalPayloadPrivacy(privacyTexts, sanitizeOptions)
  const title = input.title || input.packName || 'TikTok Shop 美区全托管 13 席标准战队'
  const summary = input.summary || input.description || '13 席完整四维 SOUL.md 与 9 套只读实战 SKILL.md 云端官方套装'
  return {
    ok: missingSeats.length === 0 && missingSkills.length === 0 && bots.length === 13 && skills.length === 9 && privacy.clean,
    missingSeats,
    missingSkills,
    privacy,
    payload: {
      packSlug: input.packSlug ?? 'tts-us-13-standard',
      version: input.version,
      title,
      summary,
      isDefaultForNewStore: true,
      packName: title,
      description: summary,
      makeDefault: true,
      bots,
      templates: bots,
      skills
    }
  }
}

export async function reconcilePushedLocalSouls(
  names: string[],
  input: LocalTeamInjection & { homeDir?: string | null; seats?: CloudTeamSeat[] } = {}
): Promise<{ synced: string[]; skipped: { name: string; reason: string }[]; lastSyncedSoulShas: Record<string, string> }> {
  const homeDir = resolveHomeDir({ homeDir: input.homeDir })
  const seats = input.seats ?? state.seats
  const live = await requireLiveOrThrow({ ...input, homeDir }, homeDir)
  const synced: string[] = []
  const skipped: { name: string; reason: string }[] = []
  const nextSynced = { ...state.lastSyncedSoulShas }
  for (const name of [...new Set(names)]) {
    const seat = seats.find((item) => item.name === name || item.slug === name)
    if (!seat) {
      skipped.push({ name, reason: 'seat_missing' })
      continue
    }
    const botDir = live.localBotDirs.get(seat.name)
    if (!botDir) {
      skipped.push({ name: seat.name, reason: 'botdir_missing' })
      continue
    }
    const local = await readLocalSoul(botDir)
    if (local.sha256 === 'symlink_forbidden') {
      skipped.push({ name: seat.name, reason: 'symlink_forbidden' })
      continue
    }
    if (!local.exists || local.sha256 !== seat.soulSha256) {
      try {
        await writeSoulAtomic(botDir, path.join(botDir, 'SOUL.md'), seat.effectiveSoulMarkdown, 0o600)
      } catch {
        skipped.push({ name: seat.name, reason: 'write_failed' })
        continue
      }
    }
    nextSynced[seat.name] = seat.soulSha256
    synced.push(seat.name)
  }
  state.lastSyncedSoulShas = nextSynced
  return { synced, skipped, lastSyncedSoulShas: nextSynced }
}

// Test-only hook: keep CLI/spawn out of unit tests while exercising the exact
// same buildCliArgv whitelist on the production path.
let testCliRunner: TeamCliRunner | null = null
export function setTeamCliRunnerForTest(runner: TeamCliRunner | null): void {
  testCliRunner = runner
}
export function currentTeamCliRunner(): TeamCliRunner | null {
  return testCliRunner
}
