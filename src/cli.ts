import { execFile } from 'node:child_process'
import { trustedChildEnv } from './exec.ts'

const BOT_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} _.-]{0,47}$/u
const META_RE = /[;&|`$<>(){}[\]!*?#~\n\r\0\\]/

export const CLI_WHITELIST = {
  'bot.list': ['bot', 'list', '--json'],
  'bot.listLocal': ['bot', 'list', '--environment', 'local', '--json'],
  'bot.chats': ['bot', 'chats', '--environment', 'local', '--json'],
  'agent.installed': ['agent', 'installed', '--json'],
  'orch.check': ['orchestration', 'check', '--json']
} as const

export type CliCommandId = keyof typeof CLI_WHITELIST | 'orch.send' | 'orch.ceo' | 'agent.read'

function reject(reason: string): never {
  throw Object.assign(new Error(reason), { code: 'invalid_params' })
}

function assertSafeSlot(
  value: string,
  label: string,
  max: number,
  options: { allowBrackets?: boolean } = {}
): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) reject(`${label} is invalid`)
  if (value.startsWith('-')) reject(`${label} must not start with '-'`)
  const meta = options.allowBrackets ? /[;&|`$<>(){}!*?#~\\]/ : META_RE
  if (meta.test(value) || value.includes('\n') || value.includes('\0')) reject(`${label} contains forbidden characters`)
  return value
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
    const bot = assertSafeSlot(slots.to ?? '大麦 CEO', 'to', 48)
    if (!BOT_NAME_RE.test(bot)) reject('bot name is invalid')
    const subject = assertSafeSlot(slots.subject ?? '', 'subject', 120)
    const bodyFile = assertSafeSlot(slots.bodyFile ?? '', 'bodyFile', 400)
    if (bodyFile.includes('..')) reject('bodyFile must stay in the plugin temp directory')
    return [
      'orchestration',
      'send',
      '--environment',
      'local',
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
    const subject = assertSafeSlot(slots.subject ?? '', 'subject', 120, { allowBrackets: true })
    const bodyFile = assertSafeSlot(slots.bodyFile ?? '', 'bodyFile', 400)
    if (bodyFile.includes('..')) reject('bodyFile must stay in the plugin temp directory')
    return [
      'orchestration',
      'send',
      '--environment',
      'local',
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
      '--full',
      '--json'
    ]
  }
  if (commandId === 'bot.chats') {
    const bot = assertSafeSlot(slots.bot ?? '', 'bot', 48)
    if (!BOT_NAME_RE.test(bot)) reject('bot name is invalid')
    return ['bot', 'chats', '--environment', 'local', '--bot', bot, '--json']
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
    if (part.includes('\n') || part.includes('\0')) reject('argv contains newline or NUL')
    if (META_RE.test(part) && !part.startsWith('--')) reject('argv contains shell metacharacters')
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
