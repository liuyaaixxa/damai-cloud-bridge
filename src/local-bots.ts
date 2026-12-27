/**
 * Pure-local Orca host bot/terminal/worktree gating shared by the plugin.
 *
 * Orca 1.4.308 `bot list --environment local --json` mixes paired remote-host
 * bots into `result.bots`. Every bot entry therefore has to pass two gates:
 *   1. remote marker hard rejection (`server`/`client`/`on`/`onClient`/remote/
 *      non-local `hostId`/`executionHostId`/`environment`), and
 *   2. intersection with the real local disk bots under `~/.orca/bots`/
 *      `bot.json`.
 */
import * as fs from 'node:fs/promises'
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import * as path from 'node:path'
import { isSafeBotId } from './argv-safety.ts'

const CONTROL_TEST_RE = /[\u0000-\u001f\u007f]/
const MAX_BOT_JSON_BYTES = 65_536
const LINE_ID_RE = /\bid:\s*([0-9a-f-]+)\s*$/i
const LINE_SUFFIX_RE = /\s+\([^()]*\)\s*$/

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

function cleanBotId(value: unknown): string {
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

/** Parse raw `orca bot list --json` (or text fallback) with remote markers stripped. */
export function parseCliBotsFromOutput(value: unknown): LocalCliBotEntry[] {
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
        const idMatch = LINE_ID_RE.exec(line)
        const id = idMatch && isSafeBotId(idMatch[1]!) ? idMatch[1]! : ''
        let name = idMatch ? line.slice(0, idMatch.index).trim() : line
        const suffix = LINE_SUFFIX_RE.exec(name)
        if (suffix) name = name.slice(0, suffix.index).trim()
        const candidate = candidateFromRaw({ name, id })
        if (!candidate) continue
        if (!out.some((entry) => entry.name === candidate.name)) out.push(candidate)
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
    const candidate = candidateFromRaw(item)
    if (!candidate) continue
    const existing = out.find(
      (entry) => entry.name === candidate.name && entry.id === candidate.id
    )
    if (existing) {
      if (existing.paused === undefined && candidate.paused !== undefined) existing.paused = candidate.paused
      continue
    }
    out.push(candidate)
  }
  return out
}

/**
 * Enforce the local disk `~/.orca/bots`/`bot.json` intersection.
 * - Both sides carrying ids: the CLI uuid MUST exactly match a disk uuid.
 * - Disk bot.json has no id: name match is accepted when no id conflicts.
 * - Ghost uuids absent from local disk with a same-name id-carrying disk bot are dropped.
 */
export function intersectLocalBotsWithDisk(
  cliBots: readonly LocalCliBotEntry[],
  diskBots: readonly LocalBotEntry[]
): LocalCliBotEntry[] {
  const diskById = new Map<string, LocalBotEntry>()
  const diskByName = new Map<string, LocalBotEntry>()
  const diskByNameWithoutId = new Map<string, LocalBotEntry>()
  for (const bot of diskBots) {
    const name = bot.name.trim()
    if (!name) continue
    if (bot.id && isSafeBotId(bot.id)) diskById.set(bot.id, bot)
    if (!diskByName.has(name)) diskByName.set(name, bot)
    if (!bot.id) {
      if (!diskByNameWithoutId.has(name)) diskByNameWithoutId.set(name, bot)
    }
  }
  const out: LocalCliBotEntry[] = []
  for (const entry of cliBots) {
    const cliName = entry.name.trim()
    const cliId = entry.id.trim()
    if (!cliName && !cliId) continue
    let disk: LocalBotEntry | undefined
    if (cliId) {
      if (isSafeBotId(cliId)) disk = diskById.get(cliId)
      if (!disk) disk = diskByNameWithoutId.get(cliName)
      if (!disk) continue
    } else {
      disk = diskByName.get(cliName)
      if (!disk) continue
    }
    const name = disk.name.trim()
    if (!name) continue
    const id = disk.id && isSafeBotId(disk.id) ? disk.id : cliId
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
  return intersectLocalBotsWithDisk(parseCliBotsFromOutput(value), diskBots)
}

/** Scan real local disk bots under `~/.orca/bots/<slug>/bot.json`. */
export async function scanLocalDiskBots(homeDir: string): Promise<LocalBotScan> {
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
    if (!localBotDirs.has(name)) {
      localBotDirs.set(name, realBotDir)
      localBots.push({
        name,
        botDir: realBotDir,
        ...(parsedId ? { id: parsedId } : {}),
        ...(paused === undefined ? {} : { paused })
      })
    }
  }
  return { localBotDirs, localBots, botsRootReal }
}

/** Synchronous variant of {@link scanLocalDiskBots} for sync probes/tests. */
export function scanLocalDiskBotsSync(homeDir: string): LocalBotScan {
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
    if (!localBotDirs.has(name)) {
      localBotDirs.set(name, realBotDir)
      localBots.push({
        name,
        botDir: realBotDir,
        ...(parsedId ? { id: parsedId } : {}),
        ...(paused === undefined ? {} : { paused })
      })
    }
  }
  return { localBotDirs, localBots, botsRootReal }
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
