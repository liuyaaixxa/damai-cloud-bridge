import { execFile } from 'node:child_process'
import { hasShellMeta } from './argv-safety.ts'
import { trustedChildEnv } from './exec.ts'

const BOT_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,47}$/u
const TERMINAL_HANDLE_RE = /^term_[A-Za-z0-9_-]{4,128}$/
const WORKTREE_SELECTOR_RE = /^(?:active|folder:[A-Za-z0-9._:-]+|id:[A-Za-z0-9._:@/-]+|identity:[A-Za-z0-9._:@/-]+|path:\/[^\u0000-\u001f\u007f]{1,511}|name:[^\u0000-\u001f\u007f]{1,200})$/i

export const CLI_WHITELIST = {
  'bot.list': ['bot', 'list', '--json'],
  'bot.listLocal': ['bot', 'list', '--environment', 'local', '--json'],
  'bot.chats': ['bot', 'chats', '--environment', 'local', '--json'],
  'agent.installed': ['agent', 'installed', '--json'],
  'agent.listLocal': ['agent', 'list', '--environment', 'local', '--json'],
  'worktree.listLocal': ['worktree', 'list', '--environment', 'local', '--json'],
  'terminal.listLocal': ['terminal', 'list', '--environment', 'local', '--json'],
  'terminal.createSender': ['terminal', 'create', '--worktree', '{worktree}', '--title', 'damai-team-sync-sender', '--environment', 'local', '--json'],
  'terminal.closeSenderTab': ['terminal', 'close', '--terminal', '{terminal}', '--tab', '--environment', 'local', '--json'],
  'terminal.closeSender': ['terminal', 'close', '--terminal', '{terminal}', '--environment', 'local', '--json'],
  'orch.check': ['orchestration', 'check', '--json']
} as const

export type CliCommandId = keyof typeof CLI_WHITELIST | 'orch.send' | 'orch.ceo' | 'agent.read'

function reject(reason: string): never {
  throw Object.assign(new Error(reason), { code: 'invalid_params' })
}

function assertSafeSlot(value: string, label: string, max: number): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) reject(`${label} is invalid`)
  if (value.startsWith('-')) reject(`${label} must not start with '-'`)
  if (/[\u0000-\u001f\u007f]/.test(value)) reject(`${label} contains control characters`)
  if (hasShellMeta(value)) reject(`${label} contains forbidden characters`)
  return value
}

function assertWorktreeSelector(value: string): string {
  const selector = assertSafeSlot(value, 'worktree', 512)
  if (!WORKTREE_SELECTOR_RE.test(selector)) reject('worktree selector is invalid')
  return selector
}

function assertTerminalHandle(value: string): string {
  const handle = assertSafeSlot(value, 'terminal', 140)
  if (!TERMINAL_HANDLE_RE.test(handle)) reject('terminal handle is invalid')
  return handle
}

export function buildCliArgv(
  commandId: string,
  slots: Record<string, string> = {},
  allowedSessions: readonly string[] = []
): string[] {
  if (commandId === 'worktree.ps' || commandId === 'worktree ps') {
    reject('worktree ps is not allowed')
  }
  if (commandId === 'bot.list') return [...CLI_WHITELIST['bot.list']]
  if (commandId === 'bot.listLocal') return [...CLI_WHITELIST['bot.listLocal']]
  if (commandId === 'agent.installed') return [...CLI_WHITELIST['agent.installed']]
  if (commandId === 'agent.listLocal') return [...CLI_WHITELIST['agent.listLocal']]
  if (commandId === 'worktree.listLocal') return [...CLI_WHITELIST['worktree.listLocal']]
  if (commandId === 'terminal.listLocal') return [...CLI_WHITELIST['terminal.listLocal']]
  if (commandId === 'terminal.createSender') {
    const worktree = assertWorktreeSelector(slots.worktree ?? '')
    return ['terminal', 'create', '--worktree', worktree, '--title', 'damai-team-sync-sender', '--environment', 'local', '--json']
  }
  if (commandId === 'terminal.closeSenderTab') {
    const terminal = assertTerminalHandle(slots.terminal ?? '')
    return ['terminal', 'close', '--terminal', terminal, '--tab', '--environment', 'local', '--json']
  }
  if (commandId === 'terminal.closeSender') {
    const terminal = assertTerminalHandle(slots.terminal ?? '')
    return ['terminal', 'close', '--terminal', terminal, '--environment', 'local', '--json']
  }
  if (commandId === 'orch.check') return [...CLI_WHITELIST['orch.check']]
  if (commandId === 'orch.send') {
    const bot = assertSafeSlot(slots.to ?? '', 'to', 48)
    if (!BOT_NAME_RE.test(bot)) reject('bot name is invalid')
    const subject = assertSafeSlot(slots.subject ?? '', 'subject', 120)
    const bodyFile = assertSafeSlot(slots.bodyFile ?? '', 'bodyFile', 400)
    if (bodyFile.includes('..')) reject('bodyFile must stay in the plugin temp directory')
    return [
      'orchestration',
      'send',
      '--to',
      `bot:${bot}`,
      '--type',
      'handoff',
      '--subject',
      subject,
      '--body-file',
      bodyFile
    ]
  }
  if (commandId === 'orch.ceo') {
    const from = assertTerminalHandle(slots.from ?? '')
    const bot = assertSafeSlot(slots.to ?? '大麦 CEO', 'to', 48)
    if (!BOT_NAME_RE.test(bot)) reject('bot name is invalid')
    const subject = assertSafeSlot(slots.subject ?? '', 'subject', 240)
    const bodyFile = assertSafeSlot(slots.bodyFile ?? '', 'bodyFile', 400)
    if (bodyFile.includes('..')) reject('bodyFile must stay in the plugin temp directory')
    return [
      'orchestration',
      'send',
      '--environment',
      'local',
      '--from',
      from,
      '--to',
      `bot:${bot}`,
      '--chat',
      'new',
      '--type',
      'question',
      '--subject',
      subject,
      '--body-file',
      bodyFile,
      '--full',
      '--json'
    ]
  }
  if (commandId === 'team.handoff') {
    const bot = assertSafeSlot(slots.to ?? '', 'to', 48)
    if (!BOT_NAME_RE.test(bot)) reject('bot name is invalid')
    const subject = assertSafeSlot(slots.subject ?? '', 'subject', 120)
    const bodyFile = assertSafeSlot(slots.bodyFile ?? '', 'bodyFile', 400)
    if (bodyFile.includes('..')) reject('bodyFile must stay in the plugin temp directory')
    const args = ['orchestration', 'send']
    if (typeof slots.from === 'string' && slots.from.length > 0) {
      const from = assertTerminalHandle(slots.from)
      args.push('--from', from)
    }
    args.push(
      '--to',
      `bot:${bot}`,
      '--chat',
      'new',
      '--type',
      'handoff',
      '--subject',
      subject,
      '--body-file',
      bodyFile,
      '--environment',
      'local',
      '--json'
    )
    return args
  }
  if (commandId === 'bot.chats') {
    const bot = assertSafeSlot(slots.bot ?? '', 'bot', 48)
    if (!BOT_NAME_RE.test(bot)) reject('bot name is invalid')
    return ['bot', 'chats', '--bot', bot, '--environment', 'local', '--json']
  }
  if (commandId === 'bot.chatsOpen') {
    const chatId = assertSafeSlot(slots.chatId ?? '', 'chatId', 200)
    const bot = assertSafeSlot(slots.bot ?? '', 'bot', 48)
    if (!BOT_NAME_RE.test(bot)) reject('bot name is invalid')
    return [
      'bot',
      'chats',
      'open',
      chatId,
      '--bot',
      bot,
      '--focus',
      '--environment',
      'local',
      '--json'
    ]
  }
  if (commandId === 'agent.read') {
    const session = assertSafeSlot(slots.sessionId ?? '', 'sessionId', 128)
    if (!allowedSessions.includes(session)) reject('agent.read is limited to plugin-dispatched sessions')
    return ['agent', 'read', session, '--json']
  }
  reject('unknown CLI command')
}

export function assertArgvSafe(argv: readonly string[]): void {
  for (const part of argv) {
    if (typeof part !== 'string') reject('argv entries must be strings')
    if (hasShellMeta(part)) reject('argv contains shell metacharacters')
  }
}

export function runCli(
  orcaPath: string,
  commandId: string,
  slots: Record<string, string> = {},
  allowedSessions: readonly string[] = [],
  timeoutMs = commandId === 'orch.send' ? 2_500 : 30_000
): Promise<{ stdout: string; stderr: string }> {
  if (!orcaPath.startsWith('/') || orcaPath.includes('\0')) {
    return Promise.reject(Object.assign(new Error('cli path must be absolute'), { code: 'invalid_params' }))
  }
  const argv = buildCliArgv(commandId, slots, allowedSessions)
  assertArgvSafe(argv)
  return new Promise((resolve, rejectPromise) => {
    execFile(
      orcaPath,
      argv,
      { shell: false, timeout: timeoutMs, maxBuffer: 1_048_576, env: trustedChildEnv() },
      (error, stdout, stderr) => {
        if (error) rejectPromise(error)
        else resolve({ stdout: String(stdout), stderr: String(stderr) })
      }
    )
  })
}
