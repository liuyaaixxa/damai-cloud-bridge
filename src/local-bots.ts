/**
 * Pure-local Orca host bot/terminal/worktree gating shared by the plugin.
 *
 * Single source of truth for live local Bot directories:
 *   1. `orca bot list --environment local --json` (or the exact CLI text
 *      format fallback) is filtered through remote paired-host rejection to
 *      produce `liveBotsById: Map<id, { id, name }>`.
 *   2. Real local disk directories under `~/.orca/bots/<dir>/bot.json`
 *      (lstat symlink rejection + realpath containment) only count as live
 *      when `botJson.id` (trimmed, non-empty) exactly hits `liveBotsById`.
 *   3. Orca 1.4.323 UI deletion removes the active registry entry but leaves
 *      the `~/.orca/bots/<dir>` directory behind. Those ghost directories are
 *      ignored 100% silently: never counted, never read/written, never
 *      mounted, never published, never selected as a delivery target.
 *   4. A failed/ambiguous `orca bot list` command is a hard conservative
 *      registry error (`localRegistryError`), never a disk-only fallback.
 */
import * as fs from 'node:fs/promises'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import * as path from 'node:path'
import { isSafeBotId } from './argv-safety.ts'

const CONTROL_TEST_RE = /[\u0000-\u001f\u007f]/
const MAX_BOT_JSON_BYTES = 65_536
const LOCAL_TEXT_BOT_LINE_RE = /^"bot:(.+?)"\s+\(([^()]*)\)\s+(.+)$/
const LOCAL_TEXT_ID_LINE_RE = /^id\s+address:\s+bot:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\s*$/i
const REMOTE_TEXT_MARKER_RE = /(?:--on\b|\(\s*on\b|\bonClient\b|\bserver\b|\bclient\b|\bremote\b|paired|远端|配对|\bon\s+another\s+computer\b)/i
const REMOTE_SECTION_HEADER_RE = /^(?:paired\b|remote\b|on\s+\S|远端|配对)/i
const LOCAL_SECTION_HEADER_RE = /^(?:local\b|本机)/i
const VALID_EMPTY_TEXT_RE = /(?:hand work to a bot|orca orchestration send --to bot:|a bot lives on the computer|no\s+(?:local\s+)?bots?|没有.{0,8}(?:bot|机器人|席位))/i

export const LOCAL_REGISTRY_ERROR_MESSAGE =
  '无法读取本机 Orca 活跃 Bot 注册表，已暂停本地席位同步与任务投递以防误触已删残留目录'

export type LocalBotEntry = {
  name: string
  botDir: string
  id?: string
  paused?: boolean
}

export type LocalCliBotEntry = {
  name: string
  id: string
  paused?: boolean
}

export type LocalBotScan = {
  localBotDirs: Map<string, string>
  localBots: LocalBotEntry[]
  botsRootReal: string | null
}

export type LocalRegistryParse = {
  ok: boolean
  format: 'json' | 'text' | 'invalid'
  bots: LocalCliBotEntry[]
}

export type LiveLocalBots = {
  ok: boolean
  localRegistryError: string | null
  liveBotsById: Map<string, LocalCliBotEntry>
  localBots: LocalBotEntry[]
  localBotDirs: Map<string, string>
  botsRootReal: string | null
  rawCliBots: LocalCliBotEntry[]
}

export type ResolveLiveLocalBotsInput = {
  homeDir: string
  /** Returns stdout of `orca bot list --environment local --json` (throws on rc !== 0). */
  listLocal?: () => Promise<string>
  /** Test injection: raw JSON/text CLI output. */
  cliOutput?: unknown
  /** Test injection: parsed entries. Entries without ids only work in legacy cliBotNames mode. */
  cliBots?: Iterable<LocalCliBotEntry | string>
  /** Legacy test injection: explicit local active names. */
  cliBotNames?: Iterable<string>
}

function symlinkError(): never {
  throw Object.assign(new Error('symlink_forbidden'), { code: 'symlink_forbidden' })
}

function isLocalHostLabel(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value !== 'string') return true
  const trimmed = value.trim()
  if (trimmed === '') return true
  return trimmed === 'local'
}

function hasRemoteIdentity(identity: unknown): boolean {
  if (!identity || typeof identity !== 'object' || Array.isArray(identity)) return false
  const nested = identity as Record<string, unknown>
  if (!isLocalHostLabel(nested.hostId)) return true
  if (!isLocalHostLabel(nested.executionHostId)) return true
  if (!isLocalHostLabel(nested.environment)) return true
  return false
}

/**
 * True when a raw `orca bot list --json` entry carries any paired-remote field.
 * Every remote marker is rejected 100% before any name/id comparison.
 */
export function isRemoteBotRecord(record: Record<string, unknown>): boolean {
  if (record.server !== null && record.server !== undefined) return true
  if (record.client !== null && record.client !== undefined) return true
  if (Boolean(record.on) || Boolean(record.onClient)) return true
  if (record.remote === true) return true
  if (!isLocalHostLabel(record.hostId)) return true
  if (!isLocalHostLabel(record.executionHostId)) return true
  if (!isLocalHostLabel(record.environment)) return true
  if (hasRemoteIdentity(record.identity)) return true
  return false
}

/**
 * True when a terminal/agent/worktree record belongs to a paired remote host.
 * Entries without host markers are treated as legacy local shape; any explicit
 * non-local host marker is rejected.
 */
export function isRemoteHostRecord(record: Record<string, unknown>): boolean {
  if (record.server !== null && record.server !== undefined) return true
  if (record.client !== null && record.client !== undefined) return true
  if (Boolean(record.on) || Boolean(record.onClient)) return true
  if (record.remote === true) return true
  if (!isLocalHostLabel(record.hostId)) return true
  if (!isLocalHostLabel(record.executionHostId)) return true
  const identity = record.identity
  if (identity && typeof identity === 'object' && !Array.isArray(identity)) {
    const nested = identity as Record<string, unknown>
    if (!isLocalHostLabel(nested.hostId)) return true
    if (!isLocalHostLabel(nested.executionHostId)) return true
    if (!isLocalHostLabel(nested.environment)) return true
  }
  return false
}

export function cleanCliBotName(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (trimmed.length === 0 || trimmed.length > 200) return ''
  if (CONTROL_TEST_RE.test(trimmed) || trimmed.includes('\n') || trimmed.includes('\0')) return ''
  if (trimmed.startsWith('-')) return ''
  return trimmed
}

export function cleanBotId(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed && isSafeBotId(trimmed) ? trimmed : ''
}

function candidateFromRaw(raw: unknown): LocalCliBotEntry | null {
  let rawName: unknown = null
  let rawId: unknown = null
  let paused: boolean | undefined
  if (typeof raw === 'string') {
    rawName = raw
  } else if (raw && typeof raw === 'object') {
    const record = raw as Record<string, unknown>
    if (isRemoteBotRecord(record)) return null
    rawName = record.name ?? record.botName ?? record.bot ?? record.title ?? null
    rawId = record.id ?? record.botId ?? record.uuid ?? record.identifier ?? null
    if (typeof record.paused === 'boolean') paused = record.paused
    const cleanName = cleanCliBotName(rawName)
    if (!cleanName) return null
    return {
      name: cleanName,
      id: cleanBotId(rawId),
      ...(paused === undefined ? {} : { paused })
    }
  }
  const cleanName = cleanCliBotName(rawName)
  if (!cleanName) return null
  return { name: cleanName, id: '' }
}

function dedupeCliEntries(entries: readonly LocalCliBotEntry[]): LocalCliBotEntry[] {
  const out: LocalCliBotEntry[] = []
  for (const candidate of entries) {
    const existing = out.find(
      (entry) => entry.name === candidate.name && entry.id === candidate.id
    )
    if (existing) {
      if (existing.paused === undefined && candidate.paused !== undefined) existing.paused = candidate.paused
      continue
    }
    out.push({ ...candidate })
  }
  return out
}

function parseJsonRegistry(parsed: unknown): LocalRegistryParse {
  if (parsed === null || typeof parsed !== 'object') {
    return { ok: false, format: 'invalid', bots: [] }
  }
  const root = parsed as Record<string, unknown>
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
    const candidate = candidateFromRaw(item)
    if (!candidate) continue
    out.push(candidate)
  }
  return { ok: true, format: 'json', bots: dedupeCliEntries(out) }
}

function parseTextRegistry(text: string): LocalRegistryParse {
  const out: LocalCliBotEntry[] = []
  let remoteSection = false
  let sawLocalLine = false
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const unindented = rawLine === rawLine.trimStart()
    if (unindented && !line.startsWith('"bot:')) {
      if (REMOTE_SECTION_HEADER_RE.test(line)) remoteSection = true
      else if (LOCAL_SECTION_HEADER_RE.test(line)) remoteSection = false
    }
    if (remoteSection) continue
    const match = LOCAL_TEXT_BOT_LINE_RE.exec(line)
    if (!match) continue
    const name = cleanCliBotName(match[1])
    const rest = match[3] ?? ''
    if (!name) continue
    // Exact local text line: `"bot:<name>" (<agent>)  id address: bot:<uuid>`
    // Anything carrying a paired remote marker (`--on`, `(on ...)`, server/client...)
    // is skipped strictly.
    if (REMOTE_TEXT_MARKER_RE.test(rest)) continue
    const idMatch = LOCAL_TEXT_ID_LINE_RE.exec(rest.trim())
    if (!idMatch) continue
    const id = cleanBotId(idMatch[1])
    if (!id) continue
    sawLocalLine = true
    const existing = out.find((entry) => entry.id === id)
    if (existing) continue
    out.push({ name, id })
  }
  if (sawLocalLine) return { ok: true, format: 'text', bots: out }
  if (VALID_EMPTY_TEXT_RE.test(text)) return { ok: true, format: 'text', bots: [] }
  return { ok: false, format: 'invalid', bots: [] }
}

/**
 * Strictly parse `orca bot list --environment local` output. Returns `ok: false`
 * for invalid JSON/text so callers enter the conservative registry-error state.
 */
export function parseLocalRegistryCliOutput(value: unknown): LocalRegistryParse {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return { ok: false, format: 'invalid', bots: [] }
    try {
      const parsed = JSON.parse(trimmed) as unknown
      return parseJsonRegistry(parsed)
    } catch {
      return parseTextRegistry(trimmed)
    }
  }
  return parseJsonRegistry(value)
}

/** Lenient parse retained for compatibility with callers that only need candidates. */
export function parseCliBotsFromOutput(value: unknown): LocalCliBotEntry[] {
  return parseLocalRegistryCliOutput(value).bots
}

function indexLiveById(entries: readonly LocalCliBotEntry[]): Map<string, LocalCliBotEntry> {
  const map = new Map<string, LocalCliBotEntry>()
  for (const entry of entries) {
    const name = cleanCliBotName(entry.name)
    const id = cleanBotId(entry.id)
    if (!name || !id) continue
    if (!map.has(id)) {
      map.set(id, {
        id,
        name,
        ...(entry.paused === undefined ? {} : { paused: entry.paused })
      })
    }
  }
  return map
}

/**
 * Strict intersection: disk `bot.json` id node must exist in `liveBotsById`.
 * Returns live local bot directories with registry-authoritative names.
 * Ghost disk directories are dropped silently.
 */
export function intersectLiveBotsWithDisk(
  liveBotsById: Map<string, LocalCliBotEntry>,
  diskScan: LocalBotScan
): { localBots: LocalBotEntry[]; localBotDirs: Map<string, string> } {
  const diskById = new Map<string, LocalBotEntry>()
  const sortedDisk = [...diskScan.localBots].sort((left, right) =>
    left.botDir.localeCompare(right.botDir)
  )
  for (const disk of sortedDisk) {
    const id = cleanBotId(disk.id)
    if (!id) continue
    if (!diskById.has(id)) diskById.set(id, disk)
  }
  const localBots: LocalBotEntry[] = []
  const localBotDirs = new Map<string, string>()
  const ordered = [...liveBotsById.values()].sort((left, right) => {
    const byName = left.name.localeCompare(right.name)
    return byName !== 0 ? byName : left.id.localeCompare(right.id)
  })
  for (const live of ordered) {
    const disk = diskById.get(live.id)
    if (!disk) continue
    const name = cleanCliBotName(live.name) || cleanCliBotName(disk.name)
    if (!name) continue
    const paused = live.paused ?? disk.paused
    localBots.push({
      name,
      botDir: disk.botDir,
      id: live.id,
      ...(paused === undefined ? {} : { paused })
    })
    if (!localBotDirs.has(name)) localBotDirs.set(name, disk.botDir)
  }
  return { localBots, localBotDirs }
}

/**
 * Legacy compatibility helper used by older unit tests: intersect CLI
 * candidates with disk by exact id first; only id-less legacy candidates fall
 * back to name matching.
 */
export function intersectLocalBotsWithDisk(
  cliBots: readonly LocalCliBotEntry[],
  diskBots: readonly LocalBotEntry[]
): LocalCliBotEntry[] {
  const diskById = new Map<string, LocalBotEntry>()
  const diskByName = new Map<string, LocalBotEntry>()
  for (const bot of diskBots) {
    const name = bot.name.trim()
    const id = cleanBotId(bot.id)
    if (id) diskById.set(id, bot)
    if (name && !diskByName.has(name)) diskByName.set(name, bot)
  }
  const out: LocalCliBotEntry[] = []
  for (const entry of cliBots) {
    const cliName = cleanCliBotName(entry.name)
    const cliId = cleanBotId(entry.id)
    if (!cliName && !cliId) continue
    let disk: LocalBotEntry | undefined
    if (cliId) {
      disk = diskById.get(cliId)
      if (!disk) continue
    } else {
      disk = diskByName.get(cliName)
      if (!disk) continue
    }
    const id = cliId || cleanBotId(disk.id)
    const name = cliId ? (cleanCliBotName(disk.name) || cliName) : cliName
    if (!name || !id) continue
    if (!out.some((item) => item.name === name)) {
      out.push({ name, id, ...(entry.paused === undefined ? {} : { paused: entry.paused }) })
    }
  }
  return out
}

export function filterLocalCliBotsOutput(
  value: unknown,
  diskBots: readonly LocalBotEntry[]
): LocalCliBotEntry[] {
  return intersectLocalBotsWithDisk(parseLocalRegistryCliOutput(value).bots, diskBots)
}

async function scanDiskBots(homeDir: string): Promise<LocalBotScan> {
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
  entries.sort((left, right) => left.name.localeCompare(right.name))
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
    const parsedId = cleanBotId(parsed.id)
    const paused = typeof parsed.paused === 'boolean' ? parsed.paused : undefined
    let realBotDir: string
    try {
      realBotDir = await fs.realpath(botDir)
    } catch {
      continue
    }
    if (!realBotDir.startsWith(botsRootReal + path.sep) || path.dirname(realBotDir) !== botsRootReal) continue
    if (!localBotDirs.has(name)) localBotDirs.set(name, realBotDir)
    localBots.push({
      name,
      botDir: realBotDir,
      ...(parsedId ? { id: parsedId } : {}),
      ...(paused === undefined ? {} : { paused })
    })
  }
  return { localBotDirs, localBots, botsRootReal }
}

/** Scan real local disk bots under `~/.orca/bots/<slug>/bot.json` (all dirs, including same-name). */
export async function scanLocalDiskBots(homeDir: string): Promise<LocalBotScan> {
  return await scanDiskBots(homeDir)
}

function scanDiskBotsSync(homeDir: string): LocalBotScan {
  const botsRoot = path.join(homeDir, '.orca', 'bots')
  let rootStat
  try {
    rootStat = lstatSync(botsRoot)
  } catch {
    return { localBotDirs: new Map(), localBots: [], botsRootReal: null }
  }
  if (rootStat.isSymbolicLink()) symlinkError()
  if (!rootStat.isDirectory()) return { localBotDirs: new Map(), localBots: [], botsRootReal: null }
  let botsRootReal: string
  try {
    botsRootReal = realpathSync(botsRoot)
  } catch {
    return { localBotDirs: new Map(), localBots: [], botsRootReal: null }
  }
  let entries: string[] = []
  try {
    entries = readdirSync(botsRoot)
  } catch {
    entries = []
  }
  entries.sort((left, right) => left.localeCompare(right))
  const localBotDirs = new Map<string, string>()
  const localBots: LocalBotEntry[] = []
  for (const entryName of entries) {
    const botDir = path.join(botsRoot, entryName)
    let dirStat
    try {
      dirStat = lstatSync(botDir)
    } catch {
      continue
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue
    const botJsonPath = path.join(botDir, 'bot.json')
    let jsonStat
    try {
      jsonStat = lstatSync(botJsonPath)
    } catch {
      continue
    }
    if (jsonStat.isSymbolicLink() || !jsonStat.isFile() || jsonStat.size > MAX_BOT_JSON_BYTES) continue
    let parsed: Record<string, unknown>
    try {
      const json = JSON.parse(readFileSync(botJsonPath, 'utf8'))
      if (!json || typeof json !== 'object' || Array.isArray(json)) continue
      parsed = json as Record<string, unknown>
    } catch {
      continue
    }
    const name = cleanCliBotName(parsed.name)
    if (!name) continue
    const parsedId = cleanBotId(parsed.id)
    const paused = typeof parsed.paused === 'boolean' ? parsed.paused : undefined
    let realBotDir: string
    try {
      realBotDir = realpathSync(botDir)
    } catch {
      continue
    }
    if (!realBotDir.startsWith(botsRootReal + path.sep) || path.dirname(realBotDir) !== botsRootReal) continue
    if (!localBotDirs.has(name)) localBotDirs.set(name, realBotDir)
    localBots.push({
      name,
      botDir: realBotDir,
      ...(parsedId ? { id: parsedId } : {}),
      ...(paused === undefined ? {} : { paused })
    })
  }
  return { localBotDirs, localBots, botsRootReal }
}

/** Synchronous variant of {@link scanLocalDiskBots} for sync probes/tests. */
export function scanLocalDiskBotsSync(homeDir: string): LocalBotScan {
  return scanDiskBotsSync(homeDir)
}

function registryErrorResult(diskScan: LocalBotScan): LiveLocalBots {
  return {
    ok: false,
    localRegistryError: LOCAL_REGISTRY_ERROR_MESSAGE,
    liveBotsById: new Map(),
    localBots: [],
    localBotDirs: new Map(),
    botsRootReal: diskScan.botsRootReal,
    rawCliBots: []
  }
}

/** Build a conservative registry-error result without scanning disk ghosts. */
export function localRegistryErrorBots(): LiveLocalBots {
  return {
    ok: false,
    localRegistryError: LOCAL_REGISTRY_ERROR_MESSAGE,
    liveBotsById: new Map(),
    localBots: [],
    localBotDirs: new Map(),
    botsRootReal: null,
    rawCliBots: []
  }
}

/**
 * The one and only live local Bot resolver shared by seats, SOUL hydration,
 * SKILL mounting, conflict detection, reverse sync, market publish, delivery
 * helper selection and CEO task routing.
 */
export async function resolveLiveLocalBots(input: ResolveLiveLocalBotsInput): Promise<LiveLocalBots> {
  const rawCliBots: LocalCliBotEntry[] = []
  let legacyNames: string[] | null = null
  let registryFailed = false
  const hasInjected =
    input.cliOutput !== undefined || input.cliBots !== undefined || input.cliBotNames !== undefined
  if (input.cliOutput !== undefined) {
    const parsed = parseLocalRegistryCliOutput(input.cliOutput)
    if (!parsed.ok) registryFailed = true
    else rawCliBots.push(...parsed.bots)
  }
  if (input.cliBots !== undefined) {
    for (const item of input.cliBots) {
      if (typeof item === 'string') {
        const name = cleanCliBotName(item)
        if (name) {
          if (!legacyNames) legacyNames = []
          legacyNames.push(name)
        }
        continue
      }
      if (item && typeof item === 'object') {
        const candidate = candidateFromRaw(item)
        if (!candidate) continue
        if (!candidate.id) {
          if (!legacyNames) legacyNames = []
          legacyNames.push(candidate.name)
        } else {
          rawCliBots.push(candidate)
        }
      }
    }
  }
  if (input.cliBotNames !== undefined) {
    legacyNames = [...(legacyNames ?? [])]
    for (const item of input.cliBotNames) {
      const name = cleanCliBotName(item)
      if (name) legacyNames.push(name)
    }
  }
  if (!hasInjected) {
    if (typeof input.listLocal !== 'function') {
      registryFailed = true
    } else {
      try {
        const stdout = await input.listLocal()
        const parsed = parseLocalRegistryCliOutput(stdout)
        if (!parsed.ok) registryFailed = true
        else rawCliBots.push(...parsed.bots)
      } catch {
        registryFailed = true
      }
    }
  }
  if (registryFailed) {
    const diskScan = await scanDiskBots(input.homeDir).catch(() => ({
      localBotDirs: new Map<string, string>(),
      localBots: [] as LocalBotEntry[],
      botsRootReal: null
    }))
    return registryErrorResult(diskScan)
  }
  const diskScan = await scanDiskBots(input.homeDir)
  if (legacyNames && legacyNames.length > 0) {
    // Legacy test-only injection (never used on the production path): bind
    // explicit local names to their real disk directories so old tests keep
    // deterministic fixtures while production still requires exact UUIDs.
    const diskByName = new Map<string, LocalBotEntry>()
    for (const disk of diskScan.localBots) {
      const name = cleanCliBotName(disk.name)
      if (!name) continue
      if (!diskByName.has(name)) diskByName.set(name, disk)
    }
    for (const name of new Set(legacyNames)) {
      const disk = diskByName.get(name)
      if (!disk) continue
      const id = cleanBotId(disk.id)
      if (id) rawCliBots.push({ name, id, ...(disk.paused === undefined ? {} : { paused: disk.paused }) })
      else {
        // Keep historical unit fixtures without bot.json ids working only in
        // this explicit name-injection mode by using a synthetic match key.
        rawCliBots.push({ name, id: `legacy-${name}` })
      }
    }
  }
  const liveBotsById = indexLiveById(rawCliBots)
  // Legacy synthetic names without disk ids are matched by name separately.
  const legacyNoIdNames = new Set(
    rawCliBots
      .filter((entry) => !isSafeBotId(entry.id))
      .map((entry) => entry.name)
  )
  const strictIntersect = intersectLiveBotsWithDisk(liveBotsById, diskScan)
  const localBots = [...strictIntersect.localBots]
  const localBotDirs = new Map(strictIntersect.localBotDirs)
  if (legacyNoIdNames.size > 0) {
    const sortedDisk = [...diskScan.localBots].sort((left, right) =>
      left.botDir.localeCompare(right.botDir)
    )
    for (const name of legacyNoIdNames) {
      if (localBotDirs.has(name)) continue
      const disk = sortedDisk.find((item) => cleanCliBotName(item.name) === name)
      if (!disk) continue
      localBots.push({ ...disk, name })
      localBotDirs.set(name, disk.botDir)
      const legacyId = disk.id ?? `legacy-${name}`
      if (!liveBotsById.has(legacyId)) {
        liveBotsById.set(legacyId, { name, id: legacyId })
      }
    }
    localBots.sort((left, right) => left.name.localeCompare(right.name) || left.botDir.localeCompare(right.botDir))
  }
  return {
    ok: true,
    localRegistryError: null,
    liveBotsById,
    localBots,
    localBotDirs,
    botsRootReal: diskScan.botsRootReal,
    rawCliBots
  }
}

/** Synchronous resolver for probe helpers/tests that already hold CLI output. */
export function resolveLiveLocalBotsSync(input: {
  homeDir: string
  cliOutput: unknown
  diskScan?: LocalBotScan
}): LiveLocalBots {
  const parsed = parseLocalRegistryCliOutput(input.cliOutput)
  const diskScan = input.diskScan ?? scanDiskBotsSync(input.homeDir)
  if (!parsed.ok) return registryErrorResult(diskScan)
  const liveBotsById = indexLiveById(parsed.bots)
  const { localBots, localBotDirs } = intersectLiveBotsWithDisk(liveBotsById, diskScan)
  return {
    ok: true,
    localRegistryError: null,
    liveBotsById,
    localBots,
    localBotDirs,
    botsRootReal: diskScan.botsRootReal,
    rawCliBots: parsed.bots
  }
}

/**
 * Pick the local delivery helper bot strictly from live local bots.
 * Prefers an unpaused `大麦 CEO`, then any unpaused bot, then first paused bot.
 */
export function pickHelperBot(input: LiveLocalBots | readonly LocalBotEntry[]): LocalBotEntry | null {
  const bots = Array.isArray(input) ? input : input.localBots
  if (bots.length === 0) return null
  const ceo = bots.find((bot) => bot.name === '大麦 CEO' && bot.paused !== true)
  if (ceo) return ceo
  const unpaused = bots.find((bot) => bot.paused !== true)
  if (unpaused) return unpaused
  return bots[0] ?? null
}

/** True when the normalized path is a real, non-symlink local bot directory. */
export async function isVerifiedLocalBotDir(targetDir: string): Promise<string> {
  if (typeof targetDir !== 'string' || targetDir.length === 0 || targetDir.includes('\0')) return ''
  if (!path.isAbsolute(targetDir)) return ''
  try {
    const dirStat = await fs.lstat(targetDir)
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return ''
    return await fs.realpath(targetDir)
  } catch {
    return ''
  }
}
