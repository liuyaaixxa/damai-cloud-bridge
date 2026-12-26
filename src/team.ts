import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { isWriteSkillSlug } from './capabilities.ts'
import { resolveOrcaCliPath } from './exec.ts'
import { assertArgvSafe, buildCliArgv, runCli as defaultRunCli } from './cli.ts'
import {
  createPrivateTempDir,
  hasShellMeta,
  isSafeBotId,
  sanitizeArgvToken,
  sanitizeCliSubject,
  writePrivateBodyFile
} from './argv-safety.ts'
import { getCliRunner } from './dispatch.ts'
import type { TeamBotManifestItem } from './schema.ts'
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
const CONTROL_TEST_RE = /[\u0000-\u001f\u007f]/
const MAX_SKILL_MD_BYTES = 262_144
const MAX_BOT_JSON_BYTES = 65_536
const FRONTMATTER_FORBIDDEN_KEY = /^(?:hooks?|commands?|exec|shell|scripts?|tools?|allowed-tools|pre|post|run)$/i

export type TeamSkillContent = {
  skillMd: string
  skillMdSha256: string
  bundleSha256?: string
}

export type LocalBotEntry = {
  name: string
  botDir: string
  id?: string
}

export type LocalCliBotEntry = {
  name: string
  id: string
}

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
  watchStartedAt: null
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

export function getTeamWatchStartedAt(): number | null {
  return state.watchStartedAt
}

export function setTeamWatchStartedAt(value: number | null): void {
  state.watchStartedAt = value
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
  let commandId: string
  let slots: Record<string, string> = {}
  if (args[0] === 'bot' && args[1] === 'list') {
    commandId = 'bot.listLocal'
  } else if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
    commandId = 'bot.chatsOpen'
    const botAt = args.indexOf('--bot')
    slots = {
      chatId: String(args[3] ?? ''),
      bot: botAt >= 0 ? String(args[botAt + 1] ?? '') : ''
    }
  } else if (args[0] === 'bot' && args[1] === 'chats') {
    commandId = 'bot.chats'
    const botAt = args.indexOf('--bot')
    slots = { bot: botAt >= 0 ? String(args[botAt + 1] ?? '') : '' }
  } else if (args[0] === 'agent' && args[1] === 'installed') {
    commandId = 'agent.installed'
  } else if (args[0] === 'orchestration' && args[1] === 'send') {
    commandId = 'team.handoff'
    const slotAt = (flag: string) => {
      const index = args.indexOf(flag)
      return index >= 0 ? String(args[index + 1] ?? '') : ''
    }
    const to = slotAt('--to')
    slots = {
      to: to.startsWith('bot:') ? to.slice(4) : to,
      subject: slotAt('--subject'),
      bodyFile: slotAt('--body-file')
    }
  } else {
    fail('不在 CLI 白名单内的命令', 'invalid_params')
  }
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

function cleanCliBotName(value: unknown): string {
  if (typeof value !== 'string') return ''
  if (value.length === 0 || value.length > 200) return ''
  if (CONTROL_TEST_RE.test(value) || value.includes('\n') || value.includes('\0')) return ''
  if (value.startsWith('-')) return ''
  return value
}

function parseCliBotsFromOutput(value: unknown): LocalCliBotEntry[] {
  if (value === null || value === undefined) return []
  let parsed: unknown = value
  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value)
    } catch {
      const out: LocalCliBotEntry[] = []
      for (const rawLine of value.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        const idMatch = /\bid:\s*([0-9a-f-]+)\s*$/i.exec(line)
        const id = idMatch && isSafeBotId(idMatch[1]!) ? idMatch[1]! : ''
        let name = idMatch ? line.slice(0, idMatch.index).trim() : line
        const suffix = /\s+\([^()]*\)\s*$/.exec(name)
        if (suffix) name = name.slice(0, suffix.index).trim()
        const clean = cleanCliBotName(name)
        if (clean && !out.some((entry) => entry.name === clean)) out.push({ name: clean, id })
      }
      return out
    }
  }
  const root = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
  const result = root.result && typeof root.result === 'object' ? (root.result as Record<string, unknown>) : null
  const lists = [
    Array.isArray(parsed) ? parsed : null,
    result && Array.isArray(result.bots) ? result.bots : null,
    Array.isArray(root.bots) ? root.bots : null,
    result && Array.isArray(result.agents) ? result.agents : null,
    result && Array.isArray(result.items) ? result.items : null
  ]
  const list = lists.find((item) => Array.isArray(item)) ?? []
  const out: LocalCliBotEntry[] = []
  for (const item of list) {
    let rawName: unknown = null
    let rawId: unknown = null
    if (typeof item === 'string') {
      rawName = item
    } else if (item && typeof item === 'object') {
      const record = item as Record<string, unknown>
      rawName = record.name ?? record.botName ?? record.bot ?? record.title ?? null
      rawId = record.id ?? record.botId ?? record.uuid ?? record.identifier ?? null
    }
    const name = cleanCliBotName(rawName)
    if (!name) continue
    const id = typeof rawId === 'string' && isSafeBotId(rawId) ? rawId : ''
    const existing = out.find((entry) => entry.name === name)
    if (existing) {
      if (!existing.id && id) existing.id = id
    } else {
      out.push({ name, id })
    }
  }
  return out
}

async function listCliBots(options: TeamOptions = {}): Promise<LocalCliBotEntry[]> {
  const out: LocalCliBotEntry[] = []
  const add = (name: unknown, rawId: unknown = ''): void => {
    const clean = cleanCliBotName(name)
    if (!clean) return
    const id = typeof rawId === 'string' && isSafeBotId(rawId) ? rawId : ''
    const existing = out.find((entry) => entry.name === clean)
    if (existing) {
      if (!existing.id && id) existing.id = id
      return
    }
    out.push({ name: clean, id })
  }
  if (options.cliOutput !== undefined) {
    for (const bot of parseCliBotsFromOutput(options.cliOutput)) add(bot.name, bot.id)
  }
  if (options.cliBots !== undefined) {
    for (const raw of options.cliBots) {
      if (typeof raw === 'string') {
        add(raw)
      } else if (raw && typeof raw === 'object') {
        const entry = raw as Record<string, unknown>
        add(entry.name ?? entry.botName ?? null, entry.id ?? entry.botId ?? '')
      }
    }
  }
  if (options.cliBotNames !== undefined) {
    for (const raw of options.cliBotNames) add(raw)
  }
  if (options.cliOutput === undefined && options.cliBots === undefined && options.cliBotNames === undefined) {
    try {
      const stdout = await runOrcaCli(['bot', 'list', '--environment', 'local', '--json'], options)
      for (const bot of parseCliBotsFromOutput(stdout)) add(bot.name, bot.id)
    } catch {
      // An unavailable bot list is reported honestly as zero local CLI seats.
    }
  }
  return out
}

async function scanLocalBots(homeDir: string): Promise<{
  localBotDirs: Map<string, string>
  localBots: LocalBotEntry[]
  botsRootReal: string | null
}> {
  const botsRoot = path.join(homeDir, '.orca', 'bots')
  let rootStat
  try {
    rootStat = await fs.lstat(botsRoot)
  } catch {
    return { localBotDirs: new Map(), localBots: [], botsRootReal: null }
  }
  if (rootStat.isSymbolicLink()) symlinkError()
  if (!rootStat.isDirectory()) return { localBotDirs: new Map(), localBots: [], botsRootReal: null }
  let botsRootReal: string
  try {
    botsRootReal = await fs.realpath(botsRoot)
  } catch {
    return { localBotDirs: new Map(), localBots: [], botsRootReal: null }
  }
  const entries = await fs.readdir(botsRoot, { withFileTypes: true }).catch(() => [])
  const localBotDirs = new Map<string, string>()
  const localBots: LocalBotEntry[] = []
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
    const botDir = path.join(botsRoot, entry.name)
    let dirStat
    try {
      dirStat = await fs.lstat(botDir)
    } catch {
      continue
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue
    const botJsonPath = path.join(botDir, 'bot.json')
    let jsonStat
    try {
      jsonStat = await fs.lstat(botJsonPath)
    } catch {
      continue
    }
    if (jsonStat.isSymbolicLink() || !jsonStat.isFile() || jsonStat.size > MAX_BOT_JSON_BYTES) continue
    let parsed: Record<string, unknown>
    try {
      const raw = await fs.readFile(botJsonPath, 'utf8')
      const json = JSON.parse(raw)
      if (!json || typeof json !== 'object' || Array.isArray(json)) continue
      parsed = json as Record<string, unknown>
    } catch {
      continue
    }
    const name = cleanCliBotName(parsed.name)
    if (!name) continue
    const parsedId = typeof parsed.id === 'string' && isSafeBotId(parsed.id) ? parsed.id : ''
    let realBotDir: string
    try {
      realBotDir = await fs.realpath(botDir)
    } catch {
      continue
    }
    if (!realBotDir.startsWith(botsRootReal + path.sep) || path.dirname(realBotDir) !== botsRootReal) continue
    if (!localBotDirs.has(name)) {
      localBotDirs.set(name, realBotDir)
      localBots.push({ name, botDir: realBotDir, ...(parsedId ? { id: parsedId } : {}) })
    }
  }
  return { localBotDirs, localBots, botsRootReal }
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

export async function inspectLocalTeam(
  teamManifest: TeamBotManifestItem[] = state.manifest,
  options: TeamOptions = {}
): Promise<LocalTeamInspection> {
  const homeDir = resolveHomeDir(options)
  const cliBots = await listCliBots(options)
  const cliBotNames = new Set(cliBots.map((bot) => bot.name))
  const scan = await scanLocalBots(homeDir)
  const botIds = new Map<string, string>()
  for (const bot of cliBots) {
    if (bot.id && isSafeBotId(bot.id)) botIds.set(bot.name, bot.id)
  }
  for (const bot of scan.localBots) {
    if (bot.id && !botIds.has(bot.name)) botIds.set(bot.name, bot.id)
  }
  const cloudManifest = Array.isArray(teamManifest) ? teamManifest : []
  const matchedBots: MatchedBot[] = []
  const missingBots: MissingBot[] = []
  let expectedSkillMountCount = 0
  let mountedSkillCount = 0
  for (const seat of cloudManifest) {
    const skillSlugs = seat.skills.map((skill) => skill.slug)
    expectedSkillMountCount += seat.skills.length
    const botDir = scan.localBotDirs.get(seat.name)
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
      missingBots.push({
        slug: seat.slug,
        name: seat.name,
        purpose: seat.purpose,
        roleGroup: seat.roleGroup,
        skillSlugs
      })
    }
  }
  const bootstrapCandidates = new Set<string>(cliBotNames)
  for (const bot of scan.localBots) bootstrapCandidates.add(bot.name)
  const orderedCli = [...bootstrapCandidates]
  const localBootstrapBots = orderedCli.sort((a, b) => {
    if (a === '大麦 CEO') return -1
    if (b === '大麦 CEO') return 1
    return a.localeCompare(b)
  })
  const localBots = scan.localBots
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
    localBotDirs: scan.localBotDirs,
    allBotsMatched,
    allReady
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
      skillSlugs: bot.skillSlugs
    })),
    localBootstrapBots: inspection.localBootstrapBots,
    allBotsMatched: inspection.allBotsMatched,
    allReady: inspection.allReady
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

function botCreateCommand(seat: { name: string; purpose: string }, selectedAgent: AllowedAgent): string {
  const name = BOT_RE.test(seat.name) && !seat.name.startsWith('-') ? seat.name : '待建专岗'
  const purpose = sanitizePurpose(seat.purpose)
  return `orca bot create --environment local --offer --name ${escapePosixSingle(name)} --agent ${escapePosixSingle(selectedAgent)} --purpose ${escapePosixSingle(purpose)}`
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
  if (inspection.missingBots.length === 0) {
    const mount = await mountSkills(manifest, state.skillContents, options)
    inspection = mount.inspection
    const message = inspection.allReady
      ? `${inspection.localMatchedCount} / ${inspection.cloudBotCount} 位本机已就绪 · ${inspection.mountedSkillCount} / ${inspection.expectedSkillMountCount} 项技能已落盘挂载`
      : `${inspection.localMatchedCount} / ${inspection.cloudBotCount} 位本机已就位`
    state.lastNotice = message
    state.lastEvent = { mode: 'handoff', missingCount: 0, message }
    return { mode: 'already_ready', message, selectedAgent: agent, missingCount: 0, inspection, mount }
  }
  if (inspection.localBootstrapBots.length >= 1) {
    const bootstrapBot = inspection.localBootstrapBots.includes('大麦 CEO')
      ? '大麦 CEO'
      : inspection.localBootstrapBots[0]!
    const botIds = new Map(inspection.botIds)
    let botRef = resolveBotReference(bootstrapBot, botIds)
    if (!botRef) {
      try {
        const extraBots = await listCliBots({
          homeDir: options.homeDir,
          runCli: options.runCli,
          orcaPath: options.orcaPath
        })
        for (const bot of extraBots) {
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
      const args = buildCliArgv('team.handoff', {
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

function parseJsonLoose(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    const start = text.indexOf('{')
    const end = text.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1))
      } catch {
        return null
      }
    }
    return null
  }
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
  const inspection = await inspectLocalTeam(manifest, baseOptions)
  const scan = await scanLocalBots(homeDir)
  if (!scan.botsRootReal) {
    return { mounted: 0, skipped: 0, failed: [], inspection }
  }
  const botsRootReal = scan.botsRootReal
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
        try {
          const existingBytes = await fs.readFile(finalPath)
          if (sha256Hex(existingBytes) === skill.skillMdSha256) {
            skipped += 1
            continue
          }
        } catch {
          // Fall through to atomic rewrite.
        }
      }
      const tmpPath = path.join(targetSkillDirReal, `.SKILL.md.tmp-${randomUUID()}`)
      let handle: Awaited<ReturnType<typeof fs.open>> | null = null
      try {
        handle = await fs.open(tmpPath, 'wx', 0o644)
        await handle.writeFile(bytes)
        await handle.sync()
        await handle.close()
        handle = null
        await fs.rename(tmpPath, finalPath)
        await fs.chmod(finalPath, 0o644).catch(() => undefined)
        mounted += 1
      } catch {
        await fs.unlink(tmpPath).catch(() => undefined)
        failed.push({ slug, bot: seat.name, reason: 'write_failed' })
      } finally {
        if (handle) await handle.close().catch(() => undefined)
      }
    }
  }
  const refreshed = await inspectLocalTeam(manifest, baseOptions)
  return { mounted, skipped, failed, inspection: refreshed }
}

export function skillContentSha256(skillMd: string): string {
  return sha256Hex(skillMd)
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
