/**
 * Shared pure-local sender-terminal plumbing used by every `orca orchestration
 * send` call site (team.handoff, orch.ceo from edge-ceo and dispatch).
 *
 * Orca 1.4.308 rejects `orchestration send --environment local` with
 * `no_active_sender_terminal` when the host has 0 or >=2 live terminals unless
 * an explicit local `--from term_<id>` is passed. This module:
 *   - filters terminals to pure local, connected, non-orphan handles,
 *   - filters paired-remote agent/worktree records,
 *   - reuses the first live local terminal with zero create/close, or
 *   - creates a command-less, focus-less ephemeral terminal on the local bot
 *     directory (`path:<dir>`) and always closes it with `--tab` in finally.
 */
import { assertArgvSafe, buildCliArgv } from './cli.ts'
import { hasShellMeta } from './argv-safety.ts'
import { isRemoteHostRecord, isVerifiedLocalBotDir } from './local-bots.ts'

export type SenderCliRunner = (args: readonly string[]) => Promise<string>

export type SenderTerminalOptions = {
  homeDir?: string | null
  orcaPath?: string
  runCli?: SenderCliRunner
}

const CONTROL_TEST_RE = /[\u0000-\u001f\u007f]/
const TERMINAL_HANDLE_RE = /^term_[A-Za-z0-9_-]{4,128}$/
const WORKTREE_SELECTOR_RE = /^(?:active|folder:[A-Za-z0-9._:-]+|id:[A-Za-z0-9._:@/-]+|identity:[A-Za-z0-9._:@/-]+|path:\/[^\u0000-\u001f\u007f]{1,511}|name:[^\u0000-\u001f\u007f]{1,200})$/i

function fail(message: string, code = 'invalid_params'): never {
  throw Object.assign(new Error(message), { code })
}

export function parseJsonLoose(text: string): unknown {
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

function isValidWorktreeSelector(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const selector = value.trim()
  if (!selector || selector.length > 512 || selector.startsWith('-')) return false
  if (CONTROL_TEST_RE.test(selector) || hasShellMeta(selector)) return false
  return WORKTREE_SELECTOR_RE.test(selector)
}

export function parseLiveTerminalHandles(raw: string): string[] {
  const parsed = parseJsonLoose(raw)
  if (!parsed || typeof parsed !== 'object') return []
  const root = parsed as Record<string, unknown>
  const result = root.result && typeof root.result === 'object' ? (root.result as Record<string, unknown>) : null
  const list = Array.isArray(result?.terminals)
    ? (result?.terminals as unknown[])
    : Array.isArray(root.terminals)
      ? (root.terminals as unknown[])
      : []
  const preferred: string[] = []
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (record.orphaned === true) continue
    if (record.connected === false) continue
    if (isRemoteHostRecord(record)) continue
    const rawHandle = typeof record.handle === 'string'
      ? record.handle
      : typeof record.id === 'string'
        ? record.id
        : ''
    const handle = rawHandle.trim()
    if (!TERMINAL_HANDLE_RE.test(handle)) continue
    preferred.push(handle)
  }
  return preferred.filter((handle, index, arr) => arr.indexOf(handle) === index)
}

function pickWorktreeSelectorFromAgentList(raw: string, targetBotName: string): string {
  const parsed = parseJsonLoose(raw)
  if (!parsed || typeof parsed !== 'object') return ''
  const root = parsed as Record<string, unknown>
  const result = root.result && typeof root.result === 'object' ? (root.result as Record<string, unknown>) : null
  const list = Array.isArray(result?.agents)
    ? (result?.agents as unknown[])
    : Array.isArray(root.agents)
      ? (root.agents as unknown[])
      : []
  let fallback = ''
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (isRemoteHostRecord(record)) continue
    const selector = typeof record.worktreeId === 'string'
      ? record.worktreeId
      : typeof record.worktree === 'string'
        ? record.worktree
        : ''
    if (!isValidWorktreeSelector(selector)) continue
    if (record.workspace === targetBotName || record.title === targetBotName) return selector.trim()
    if (!fallback) fallback = selector.trim()
  }
  return fallback
}

function pickWorktreeSelectorFromList(raw: string): string {
  const parsed = parseJsonLoose(raw)
  if (!parsed || typeof parsed !== 'object') return ''
  const root = parsed as Record<string, unknown>
  const result = root.result && typeof root.result === 'object' ? (root.result as Record<string, unknown>) : null
  const lists = [
    result && Array.isArray(result.worktrees) ? result.worktrees : null,
    Array.isArray(root.worktrees) ? root.worktrees : null,
    result && Array.isArray(result.items) ? result.items : null,
    Array.isArray(root.items) ? root.items : null
  ]
  const list = lists.find((item): item is unknown[] => Array.isArray(item)) ?? []
  for (const item of list) {
    if (typeof item === 'string') {
      if (isValidWorktreeSelector(item)) return item.trim()
      continue
    }
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    if (isRemoteHostRecord(record)) continue
    for (const key of ['selector', 'worktreeId', 'worktree', 'worktreeSelector']) {
      const candidate = record[key]
      if (isValidWorktreeSelector(candidate)) return candidate.trim()
    }
    for (const key of ['folder', 'folderId']) {
      const candidate = record[key]
      if (typeof candidate === 'string' && candidate.trim()) {
        const value = candidate.trim()
        if (isValidWorktreeSelector(value)) return value
        const converted = `folder:${value}`
        if (isValidWorktreeSelector(converted)) return converted
      }
    }
    if (typeof record.path === 'string' && record.path.startsWith('/')) {
      const converted = `path:${record.path}`
      if (isValidWorktreeSelector(converted)) return converted
    }
    if (typeof record.id === 'string' && record.id.trim()) {
      const value = record.id.trim()
      if (isValidWorktreeSelector(value)) return value
      const converted = `id:${value}`
      if (isValidWorktreeSelector(converted)) return converted
    }
    for (const key of ['identity', 'name']) {
      const candidate = record[key]
      if (typeof candidate === 'string' && candidate.trim()) {
        const value = candidate.trim()
        if (isValidWorktreeSelector(value)) return value
        const converted = `${key}:${value}`
        if (isValidWorktreeSelector(converted)) return converted
      }
    }
  }
  return ''
}

function extractCreatedTerminalHandle(raw: string): string {
  const parsed = parseJsonLoose(raw)
  if (!parsed || typeof parsed !== 'object') return ''
  const root = parsed as Record<string, unknown>
  const result = root.result && typeof root.result === 'object' ? (root.result as Record<string, unknown>) : null
  const terminal = result?.terminal && typeof result.terminal === 'object' ? (result.terminal as Record<string, unknown>) : null
  const topTerminal = root.terminal && typeof root.terminal === 'object' ? (root.terminal as Record<string, unknown>) : null
  const candidates = [
    terminal?.handle,
    topTerminal?.handle,
    result?.handle,
    root.handle,
    terminal?.id,
    topTerminal?.id
  ]
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue
    const handle = candidate.trim()
    if (TERMINAL_HANDLE_RE.test(handle)) return handle
  }
  return ''
}

function isBareCliOk(raw: string): boolean {
  const parsed = parseJsonLoose(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const record = parsed as Record<string, unknown>
  return record.ok === true && Object.keys(record).length === 1
}

/** Map a whitelisted Orca CLI argv array to its commandId + slots. */
export function parseCliArgsToSlots(args: readonly string[]): {
  commandId: string
  slots: Record<string, string>
} {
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
  } else if (args[0] === 'agent' && args[1] === 'list') {
    commandId = 'agent.listLocal'
  } else if (args[0] === 'worktree' && args[1] === 'list') {
    commandId = 'worktree.listLocal'
  } else if (args[0] === 'terminal' && args[1] === 'list') {
    commandId = 'terminal.listLocal'
  } else if (args[0] === 'terminal' && args[1] === 'create') {
    commandId = 'terminal.createSender'
    const worktreeAt = args.indexOf('--worktree')
    slots = { worktree: worktreeAt >= 0 ? String(args[worktreeAt + 1] ?? '') : '' }
  } else if (args[0] === 'terminal' && args[1] === 'close') {
    const withTab = args.includes('--tab')
    commandId = withTab ? 'terminal.closeSenderTab' : 'terminal.closeSender'
    const terminalAt = args.indexOf('--terminal')
    slots = { terminal: terminalAt >= 0 ? String(args[terminalAt + 1] ?? '') : '' }
  } else if (args[0] === 'orchestration' && args[1] === 'send') {
    commandId = 'team.handoff'
    const slotAt = (flag: string) => {
      const index = args.indexOf(flag)
      return index >= 0 ? String(args[index + 1] ?? '') : ''
    }
    const to = slotAt('--to')
    slots = {
      from: slotAt('--from'),
      to: to.startsWith('bot:') ? to.slice(4) : to,
      subject: slotAt('--subject'),
      bodyFile: slotAt('--body-file')
    }
  } else {
    fail('不在 CLI 白名单内的命令', 'invalid_params')
  }
  return { commandId, slots }
}

/**
 * Adapt a `(orcaPath, commandId, slots)` runner (edge-ceo / dispatch style)
 * into the argv runner used by withOrchestrationSenderTerminal.
 */
export function createSenderCliAdapter(
  cliRunner: (
    orcaPath: string,
    commandId: string,
    slots?: Record<string, string>,
    allowedSessions?: readonly string[]
  ) => Promise<{ stdout: string; stderr: string }>,
  resolveCliPath: () => string
): SenderCliRunner {
  return async (args: readonly string[]) => {
    const { commandId, slots } = parseCliArgsToSlots(args)
    buildCliArgv(commandId, slots)
    const result = await cliRunner(resolveCliPath(), commandId, slots)
    return String(result?.stdout ?? '')
  }
}

async function runSenderCli(args: readonly string[], options: SenderTerminalOptions): Promise<string> {
  if (typeof options.runCli !== 'function') fail('发送终端 CLI 未配置', 'unavailable')
  assertArgvSafe(args)
  const { commandId, slots } = parseCliArgsToSlots(args)
  buildCliArgv(commandId, slots)
  return await options.runCli(args)
}

async function closeSenderTerminal(handle: string, options: SenderTerminalOptions): Promise<void> {
  try {
    await runSenderCli(buildCliArgv('terminal.closeSenderTab', { terminal: handle }), options)
    return
  } catch {
    // fallback to closing without tab when tab-targeted close is unavailable
  }
  try {
    await runSenderCli(buildCliArgv('terminal.closeSender', { terminal: handle }), options)
  } catch {
    // closing a short-lived sender terminal must never mask handoff result
  }
}

export async function resolveSenderWorktreeSelector(
  targetBotName: string,
  targetBotDirPath: string,
  options: SenderTerminalOptions = {}
): Promise<string> {
  let selector = ''
  try {
    const out = await runSenderCli(buildCliArgv('agent.listLocal', {}), options)
    selector = pickWorktreeSelectorFromAgentList(out, targetBotName)
  } catch {
    selector = ''
  }
  if (!selector) {
    try {
      const out = await runSenderCli(buildCliArgv('worktree.listLocal', {}), options)
      selector = pickWorktreeSelectorFromList(out)
    } catch {
      selector = ''
    }
  }
  if (!selector && targetBotDirPath) {
    const verifiedDir = await isVerifiedLocalBotDir(targetBotDirPath)
    if (verifiedDir) {
      const fallback = `path:${targetBotDirPath}`
      if (isValidWorktreeSelector(fallback)) selector = fallback
    }
  }
  if (!selector) selector = 'active'
  if (!isValidWorktreeSelector(selector)) fail('无法解析本机工作区选择器以创建临时发送终端', 'state_conflict')
  return selector
}

export async function withOrchestrationSenderTerminal<T>(
  targetBotName: string,
  targetBotDirPath: string,
  fn: (senderHandle: string) => Promise<T>,
  options: SenderTerminalOptions = {}
): Promise<T> {
  let liveTerminals: string[] = []
  try {
    const out = await runSenderCli(buildCliArgv('terminal.listLocal', {}), options)
    liveTerminals = parseLiveTerminalHandles(out)
  } catch {
    liveTerminals = []
  }
  if (liveTerminals.length > 0) {
    return await fn(liveTerminals[0]!)
  }
  const selector = await resolveSenderWorktreeSelector(targetBotName, targetBotDirPath, options)
  let createRaw = ''
  try {
    createRaw = await runSenderCli(buildCliArgv('terminal.createSender', { worktree: selector }), options)
  } catch (error) {
    const message = error instanceof Error && error.message ? error.message : '临时发送终端创建失败'
    fail(`无法创建临时发送终端：${message}`, 'unavailable')
  }
  const createdHandle = extractCreatedTerminalHandle(createRaw)
  if (!createdHandle) {
    if (isBareCliOk(createRaw)) return await fn('')
    fail('临时发送终端未返回有效 term_ 句柄', 'unavailable')
  }
  try {
    return await fn(createdHandle)
  } finally {
    await closeSenderTerminal(createdHandle, options)
  }
}
