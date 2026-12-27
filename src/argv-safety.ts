import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'

/**
 * Single source of truth for shell-metacharacter rejection and sanitization.
 *
 * All arguments passed to `execFile(..., { shell: false })` must carry zero
 * characters from this set. Human-readable values such as `--subject` are
 * normalized first: ASCII brackets become full-width brackets and every other
 * shell metacharacter or control character is stripped.
 */
export const SHELL_META_RE = /[\u0000-\u001f\u007f;&|`$<>(){}[\]*?'"\\!#~]/
export const SHELL_META_GLOBAL_RE = /[\u0000-\u001f\u007f;&|`$<>(){}[\]*?'"\\!#~]/g
const CONTROL_RE = /[\u0000-\u001f\u007f]/g

const BRACKET_MAP: Readonly<Record<string, string>> = {
  '(': '（',
  ')': '）',
  '[': '【',
  ']': '】',
  '{': '｛',
  '}': '｝'
}

export const SAFE_TEMP_PATH_RE = /^[A-Za-z0-9._/-]+$/
export const SAFE_TEMP_FILE_RE = /^[A-Za-z0-9._-]+$/
export const SAFE_BOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function hasShellMeta(value: string): boolean {
  return typeof value === 'string' && SHELL_META_RE.test(value)
}

export function isSafeBotId(value: string): boolean {
  return typeof value === 'string' && SAFE_BOT_ID_RE.test(value) && !hasShellMeta(value)
}

/**
 * Normalize any human-readable argv token: half-width brackets `() [] {}`
 * become full-width `（） 【】 ｛｝`, all shell metacharacters and control
 * characters are stripped, whitespace is collapsed and a leading `-` is never
 * returned (so the token cannot be parsed as a CLI flag).
 */
export function sanitizeArgvToken(
  value: string,
  options: { maxLength?: number; fallback?: string; allowEmpty?: boolean } = {}
): string {
  const maxLength = Number.isFinite(options.maxLength) && (options.maxLength ?? 0) > 0 ? Number(options.maxLength) : 200
  const raw = typeof value === 'string' ? value : String(value ?? '')
  let mapped = ''
  for (const char of raw) mapped += BRACKET_MAP[char] ?? char
  const withoutControls = mapped.replace(CONTROL_RE, ' ')
  const stripped = withoutControls
    .replace(SHELL_META_GLOBAL_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
  const sliced = stripped.slice(0, maxLength).trim()
  if (sliced && !sliced.startsWith('-') && !hasShellMeta(sliced)) return sliced
  const fallbackRaw = typeof options.fallback === 'string' ? options.fallback : ''
  let fallback = ''
  for (const char of fallbackRaw) fallback += BRACKET_MAP[char] ?? char
  fallback = fallback
    .replace(CONTROL_RE, ' ')
    .replace(SHELL_META_GLOBAL_RE, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength)
    .trim()
  if (fallback && !fallback.startsWith('-') && !hasShellMeta(fallback)) return fallback
  return options.allowEmpty === true ? '' : 'safe'
}

/** Unified sanitizer for `--subject` and other human-readable CLI text. */
export function sanitizeCliSubject(
  value: string,
  options: { maxLength?: number; fallback?: string } = {}
): string {
  return sanitizeArgvToken(value, {
    maxLength: options.maxLength ?? 120,
    fallback: options.fallback ?? '超级达麦云桥 同步创建团队 Bots'
  })
}

export function isSafeTempPath(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0 || value.length > 500) return false
  if (!value.startsWith('/') || !SAFE_TEMP_PATH_RE.test(value)) return false
  if (value.includes('//')) return false
  return !value.split('/').some((segment) => segment === '..' || segment === '.')
}

/**
 * Create a fresh 0700 temp directory whose full path contains only
 * `[A-Za-z0-9._/-]`. `os.tmpdir()` is used when it is already safe, with
 * `/tmp` as the fallback on hosts whose temp root carries extra punctuation.
 */
export async function createPrivateTempDir(prefix = 'damai-cloud-bridge-'): Promise<string> {
  if (!SAFE_TEMP_FILE_RE.test(prefix)) throw Object.assign(new Error('temp prefix is invalid'), { code: 'invalid_params' })
  const bases: string[] = []
  const candidates = [os.tmpdir(), '/tmp']
  for (const candidate of candidates) {
    if (isSafeTempPath(candidate) && !bases.includes(candidate)) bases.push(candidate)
  }
  for (const base of bases) {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      const dir = path.join(base, `${prefix}${randomBytes(8).toString('hex')}`)
      if (!isSafeTempPath(dir)) continue
      try {
        await fs.mkdir(dir, { mode: 0o700 })
      } catch (error) {
        if ((error as { code?: string })?.code === 'EEXIST') continue
        throw error
      }
      await fs.chmod(dir, 0o700)
      return dir
    }
  }
  throw Object.assign(new Error('no safe temp directory is available'), { code: 'unavailable' })
}

/** Write a brand-new 0600 body file inside a safe temp directory. */
export async function writePrivateBodyFile(filePath: string, content: string): Promise<string> {
  if (!isSafeTempPath(filePath)) {
    throw Object.assign(new Error('body file path is not safe'), { code: 'invalid_params' })
  }
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null
  try {
    handle = await fs.open(filePath, 'wx', 0o600)
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    handle = null
    await fs.chmod(filePath, 0o600)
  } finally {
    if (handle) await handle.close().catch(() => undefined)
  }
  return filePath
}
