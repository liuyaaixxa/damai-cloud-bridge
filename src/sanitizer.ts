import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { findForbiddenLeaks } from './privacy-guard.ts'

/**
 * Shared generic sanitizer + read-only skill gates for market publish and reverse sync.
 * Project-specific store names, workspace names, group names and aliases are never embedded
 * in source: they are injected out of band via 0600 map file, RPC customReplacements or env.
 */
export const INTERNAL_RD_BOT_NAMES: ReadonlySet<string> = new Set([
  '大麦-CTO', '大麦-全栈工程师', '大麦-全栈工程师2', '大麦-全栈工程师3',
  '大麦-系统架构师', '大麦-测试运维', '大麦-产品与UI'
]);
export const INTERNAL_RD_BOT_SLUGS: ReadonlySet<string> = new Set([
  'cto', 'fullstack', 'fullstack-1', 'fullstack-2', 'fullstack-3', 'architect', 'system-architect',
  'qa-ops', 'test-ops', 'product-ui'
]);
export const DEFAULT_IGNORED_HELPER_BOT_NAMES: ReadonlySet<string> = new Set([
  'erp', 'bootstrap-helper', 'init-helper'
]);
export const INTERNAL_RD_ENGINEERING_SKILLS: ReadonlySet<string> = new Set([
  'damai-customer-deploy', 'skill-creator', 'find-skills', 'executing-plans',
  'finishing-a-development-branch', 'receiving-code-review', 'requesting-code-review',
  'systematic-debugging', 'test-driven-development', 'verification-before-completion',
  'brainstorming', 'writing-plans', 'chrome-launch-guard', 'env03-compliance', 'r4-outer-gate',
  'better-colors', 'better-interface', 'better-layout', 'better-motion', 'better-typography',
  'better-ui', 'design-taste-frontend', 'frontend-design', 'hallmark', 'impeccable',
  'interface-review', 'tailwind-design-system', 'ui-ux-pro-max', 'web-design-guidelines',
  'ads', 'ads-tiktok'
]);
export const OFFICIAL_CLIENT_SEAT_NAMES: readonly string[] = [
  '大麦 CEO', '大麦-选品商品', '大麦-流量内容', '大麦-达人BD与竞品', '大麦-内容编剧',
  '大麦-视觉生成', '大麦-后期质检', '大麦-广告投流', '大麦-客服口碑', '大麦-客户经理',
  '大秘 CEO助理', '大麦-HR', '大麦-战略参谋部'
];
export const OFFICIAL_CLIENT_SKILL_SLUGS: readonly string[] = [
  'super-damai-store-patrol',
  'damai-dual-cycle-patrol-and-relay',
  'damai-tiktok-us-content-qc-5baton',
  'damai-tts-us-listing-and-snad-audit',
  'damai-tts-us-finance-and-risk-guard',
  'damai-token-efficiency',
  'ecommerce-competitor-analysis',
  'tiktok-shop-ads',
  'timesfm-forecasting'
];
export const OFFICIAL_CLIENT_SKILL_SET: ReadonlySet<string> = new Set(OFFICIAL_CLIENT_SKILL_SLUGS);

export type MarketReplacementInput =
  | Record<string, string>
  | ReadonlyArray<readonly [string, string]>
  | ReadonlyArray<{ from: string; to: string }>
  | ReadonlyArray<string>
  | null
  | undefined

export interface MarketSanitizeOptions {
  customReplacements?: MarketReplacementInput
  denyTerms?: readonly string[]
  mapPath?: string | null
  homeDir?: string | null
  env?: Readonly<Record<string, string | undefined>>
}

const REDACTED_TOKEN = '[已脱敏]'
const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,62}$/
const WRITE_SKILL_SLUG_RE = /(^|-)(write|publish|price|pay|exec|shell|bash)(-|$)/i
const FRONTMATTER_FORBIDDEN_KEY = /^(?:hooks?|commands?|exec|shell|scripts?|tools?|allowed-tools|pre|post|run|license|metadata|compatibility)$/i
const PRIVATE_DOC_URL_RE = /https?:\/\/(?:[a-z0-9-]+\.)*(?:docs|drive|notion|feishu|dingtalk|yuque|wecom|pan|sharepoint|googleapis|aliyuncs)\.[^\s)`"'<>]+/gi
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const IPV4_PORT_RE = /\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g
const LOOPBACK_IPV4 = new Set(['127.0.0.1', '0.0.0.0'])
const USER_HOME_PATH_RE = new RegExp('(?:' + '/' + '(?:Users|home)' + '/' + '[^/\\s`"\'<>)]+)', 'g')
const WORKSPACE_PATH_RE = new RegExp('(?:' + '/' + '(?:Users|home)' + '/' + '[^/\\s`"\'<>)]+' + '/orca/workspaces)' + '(?:/[^\\s`"\'<>)]*)?', 'g')
const BOT_HOME_PATH_RE = new RegExp('(?:' + '/' + '(?:Users|home)' + '/' + '[^/\\s`"\'<>)]+' + '/\\.orca/bots)' + '(?:/[^\\s`"\'<>)]*)?', 'g')
const WINDOWS_USER_PATH_RE = new RegExp('[A-Za-z]:' + '\\\\' + 'Users' + '\\\\' + '[^\\\\\\s]+', 'g')

function splitTerms(raw: string): string[] {
  return raw.split(/[,\n\r]+/).map((item) => item.trim()).filter((item) => item.length > 0)
}

function addEntries(target: Map<string, string>, input: unknown): void {
  if (!input || typeof input !== 'object') return
  if (Array.isArray(input)) {
    for (const item of input) {
      if (typeof item === 'string') {
        const key = item.trim()
        if (key) target.set(key, REDACTED_TOKEN)
      } else if (Array.isArray(item) && typeof item[0] === 'string' && typeof item[1] === 'string') {
        const key = item[0].trim()
        if (key) target.set(key, item[1])
      } else if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>
        const from = typeof record.from === 'string' ? record.from.trim() : ''
        const to = typeof record.to === 'string' ? record.to : ''
        if (from) target.set(from, to)
      }
    }
    return
  }
  const record = input as Record<string, unknown>
  const nested = record.replacements ?? record.map ?? record.mappings
  if (nested && nested !== input) {
    addEntries(target, nested)
    return
  }
  for (const [rawKey, value] of Object.entries(record)) {
    const key = rawKey.trim()
    if (!key) continue
    if (typeof value === 'string') target.set(key, value)
  }
}

function parseMapJson(raw: string): unknown {
  const text = raw.trim()
  if (!text) return null
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function readPrivateMapFile(filePath: string): unknown {
  try {
    const stat = statSync(filePath)
    if (!stat.isFile() || (stat.mode & 0o077) !== 0) return null
    return parseMapJson(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function resolveExternalMap(options: MarketSanitizeOptions): [string, string][] {
  const env = options.env ?? process.env
  const merged = new Map<string, string>()
  const envJson = typeof env.DAMAI_MARKET_PUBLISH_MAP_JSON === 'string'
    ? env.DAMAI_MARKET_PUBLISH_MAP_JSON.trim()
    : ''
  if (envJson) {
    const parsedFromEnv = parseMapJson(envJson)
    if (parsedFromEnv) addEntries(merged, parsedFromEnv)
    else if (existsSync(envJson)) addEntries(merged, readPrivateMapFile(envJson))
  }
  const explicitMapPath = options.mapPath === undefined ? null : options.mapPath
  const defaultMapPath = join(
    options.homeDir || env.HOME || homedir(),
    '.damai-cloud-bridge',
    'market-publish-map.json'
  )
  const filePath = explicitMapPath ?? defaultMapPath
  if (filePath) addEntries(merged, readPrivateMapFile(filePath))
  addEntries(merged, options.customReplacements)
  for (const term of splitTerms(typeof env.PRIVACY_DENY_TERMS === 'string' ? env.PRIVACY_DENY_TERMS : '')) {
    if (!merged.has(term)) merged.set(term, REDACTED_TOKEN)
  }
  for (const term of options.denyTerms ?? []) {
    const key = String(term).trim()
    if (key && !merged.has(key)) merged.set(key, REDACTED_TOKEN)
  }
  return [...merged.entries()].filter(([from]) => from.length > 0).sort((a, b) => b[0].length - a[0].length)
}

function normalizeSanitizeOptions(options: MarketSanitizeOptions | MarketReplacementInput): MarketSanitizeOptions {
  if (!options || typeof options !== 'object' || Array.isArray(options)) return {}
  const record = options as Record<string, unknown>
  const optionKeys = ['customReplacements', 'denyTerms', 'mapPath', 'homeDir', 'env']
  if (optionKeys.some((key) => key in record)) return options as MarketSanitizeOptions
  return { customReplacements: options as MarketReplacementInput }
}

export function sanitizeMarketText(input: unknown, rawOptions: MarketSanitizeOptions | MarketReplacementInput = {}): string {
  const options = normalizeSanitizeOptions(rawOptions)
  let text = typeof input === 'string' ? input : String(input ?? '')
  text = text.replace(/\r\n/g, '\n')
  // Generic structural extraction rules (no project-specific literals).
  text = text.replace(/客户(?:微信)?群「([^」]+)」/g, '客户群「{{client_group_name}}」')
  text = text.replace(/内部(?:微信)?群「([^」]+)」/g, '内部群「{{internal_group_name}}」')
  text = text.replace(/跟进\s*`([^`]+)`/g, '跟进 `{{workspace_slug}}`')
  text = text.replace(/`([^`]+)`\s*工作区/g, '`{{workspace_slug}}` 工作区')
  // Host paths, private cloud links, emails and non-loopback endpoints.
  text = text.replace(WORKSPACE_PATH_RE, '~/orca/workspaces/{{workspace_slug}}')
  text = text.replace(BOT_HOME_PATH_RE, '~/.orca/bots/ceo')
  text = text.replace(WINDOWS_USER_PATH_RE, '~')
  text = text.replace(USER_HOME_PATH_RE, '~')
  text = text.replace(PRIVATE_DOC_URL_RE, '{{private_doc_url}}')
  text = text.replace(EMAIL_RE, '{{contact_email}}')
  text = text.replace(IPV4_PORT_RE, (match) => {
    const host = match.split(':')[0] ?? match
    return LOOPBACK_IPV4.has(host) ? match : '{{host}}'
  })
  // Generic business-term neutralisation (private names come from out-of-band map).
  text = text.replace(/美区 TikTok Shop/g, '{{marketplace_region}}')
  text = text.replace(/美区店铺/g, '{{marketplace_region}} 店铺')
  text = text.replace(/老板/g, '店铺主理人')
  text = text.replace(/甲方运营/g, '客户运营主理人')
  text = text.replace(/12\/10–12\/12 纯只读期内/g, '纯只读受控巡检期内')
  text = text.replace(/12\/10–12\/12/g, '纯只读受控巡检期')
  text = text.replace(/自 2026-12-13 `?1\+8\+4`? 扩容切换起，/g, '在 1+8+4 标准编制下，')
  // Out-of-band mapping (custom RPC < env map < 0600 file map) and deny terms.
  for (const [from, to] of resolveExternalMap(options)) {
    text = text.split(from).join(to)
  }
  return text
}

export type ReadOnlySkillGateResult =
  | { ok: true; skillMd: string; sha256: string; sizeBytes: number; title: string; summary: string }
  | { ok: false; reason: string };

export function sanitizeAndGateReadOnlySkill(input: unknown, slug: string, rawOptions: MarketSanitizeOptions | MarketReplacementInput = {}): ReadOnlySkillGateResult {
  const options = normalizeSanitizeOptions(rawOptions)
  if (typeof slug !== 'string' || !SLUG_RE.test(slug) || slug.includes('--')) return { ok: false, reason: 'invalid_slug' }
  if (WRITE_SKILL_SLUG_RE.test(slug) || INTERNAL_RD_ENGINEERING_SKILLS.has(slug)) {
    return { ok: false, reason: 'write_skill_forbidden' }
  }
  let text = sanitizeMarketText(input, options)
  if (!text || text.includes('\u0000')) return { ok: false, reason: 'nul_byte' }
  if (Buffer.byteLength(text, 'utf8') > 262_144) return { ok: false, reason: 'invalid_size' }
  text = text.replace(/\r\n/g, '\n').trimEnd() + '\n'
  if (!text.startsWith('---\n')) return { ok: false, reason: 'frontmatter_missing' }
  const close = text.indexOf('\n---\n', 4)
  if (close < 0) return { ok: false, reason: 'frontmatter_unclosed' }
  const headerLines = text.slice(4, close).split('\n')
  let name = ''
  let description = ''
  for (const line of headerLines) {
    if (!line.trim() || /^\s/.test(line)) continue
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    if (FRONTMATTER_FORBIDDEN_KEY.test(key)) continue
    const rawValue = line.slice(idx + 1).trim().replace(/^['"]|['"]$/g, '').trim()
    const lowerKey = key.toLowerCase()
    if (lowerKey === 'name') name = rawValue
    else if (lowerKey === 'description') description = rawValue
  }
  if (!name) return { ok: false, reason: 'frontmatter_name_missing' }
  if (name !== slug) return { ok: false, reason: 'frontmatter_name_mismatch' }
  if (!description) return { ok: false, reason: 'frontmatter_description_missing' }
  description = description.replace(/[<>]/g, '').trim()
  if (!description || description.length > 1024) return { ok: false, reason: 'frontmatter_description_invalid' }
  let body = text.slice(close + 5).trim()
  if (!body) return { ok: false, reason: 'body_missing' }
  body = body.replace(/```(?:bash|sh|shell)?\n(?:(?!```)[\s\S])*?npx\s+skills\s+add(?:(?!```)[\s\S])*?```\n?/g, '')
  body = body.replace(/^npx\s+skills\s+add.*\n?/gm, '')
  body = body.replace(/^## Installation\s*\n+/gm, '')
  body = body.replace(/\[([^\]]+)\]\(references\/[^)]+\)/g, '$1')
  body = body.replace(/\[([^\]]+)\]\(https?:\/\/[^)]+\)/g, '$1')
  body = body.replace(/https?:\/\/[^\s)`"']+/g, '上游公开文档')
  body = body.replace(/references\/[A-Za-z0-9_.-]+/g, '上游公开文档')
  body = body.replace(/\b[a-f0-9]{40,}\b/g, '{{checkpoint_revision}}')
  body = body.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '已脱敏邮箱')
  body = body.replace(/\n{3,}/g, '\n\n').trim()
  if (!body) return { ok: false, reason: 'body_missing' }
  const rebuilt = `---\nname: ${slug}\ndescription: "${description.replace(/"/g, '\\"')}"\n---\n\n${body}\n`
  const lower = rebuilt.toLowerCase()
  for (const token of ['publish_content', 'change_price', 'mass_message', 'paid_api_call', 'delete from', 'drop table', 'exec(', '/bin/sh', '-----begin']) {
    if (lower.includes(token)) return { ok: false, reason: 'forbidden_read_only_token' }
  }
  const bytes = Buffer.from(rebuilt, 'utf8')
  if (bytes.length < 1 || bytes.length > 262_144) return { ok: false, reason: 'invalid_size' }
  if (findForbiddenLeaks(rebuilt, collectDenyTerms(options)).length > 0) return { ok: false, reason: 'privacy_leak' }
  return {
    ok: true,
    skillMd: rebuilt,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    sizeBytes: bytes.length,
    title: slug,
    summary: description.slice(0, 400)
  }
}

function collectDenyTerms(options: MarketSanitizeOptions): string[] {
  const env = options.env ?? process.env
  const fromEnv = splitTerms(typeof env.PRIVACY_DENY_TERMS === 'string' ? env.PRIVACY_DENY_TERMS : '')
  return [...new Set([...fromEnv, ...(options.denyTerms ?? []).map((term) => String(term).trim()).filter(Boolean)])]
}

export function scanLocalPayloadPrivacy(
  texts: string[],
  options: MarketSanitizeOptions = {}
): { clean: boolean; hits: string[]; label: string } {
  const hits: string[] = []
  const denyTerms = collectDenyTerms(options)
  for (const text of texts) {
    for (const leak of findForbiddenLeaks(text, denyTerms)) if (!hits.includes(leak)) hits.push(leak)
  }
  return {
    clean: hits.length === 0,
    hits,
    label: hits.length === 0 ? 'PASS · 0 凭据泄漏' : '需脱敏：' + hits.join(' / ')
  }
}

export function sha256Utf8(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

export function isSkippedLocalGuideBot(name: string): boolean {
  return DEFAULT_IGNORED_HELPER_BOT_NAMES.has(name)
}

export function isInternalRdBot(name: string): boolean {
  return INTERNAL_RD_BOT_NAMES.has(name) || INTERNAL_RD_BOT_SLUGS.has(String(name ?? '').trim().toLowerCase())
}
