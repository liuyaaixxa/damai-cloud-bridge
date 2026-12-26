/**
 * Generic structural privacy guard for public release artifacts.
 *
 * This module stores no project-specific deny terms, partner names, internal
 * store names, host aliases, internal ports, private IP prefixes or personal
 * account identifiers. Site-specific terms are supplied out of band through
 * PRIVACY_DENY_TERMS or the extraDenyTerms argument at scan time.
 */

export type PrivacyLeakKind =
  | 'host-path'
  | 'ip-address'
  | 'email-address'
  | 'credential'
  | 'deny-term'

const HOST_PATH_RE = /(?:\/Users\/|\/home\/|\/opt\/|[A-Za-z]:\\Users\\)/
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g
const ALLOWED_IPV4 = new Set(['127.0.0.1', '0.0.0.0'])
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----/
const SESSION_SECRET_RE = /\bSESSION_SECRET\s*=\s*(?!<|\$\{|%)([A-Za-z0-9+/=_.~-]{16,})/
const PROVIDER_KEY_RE = /\b(?:gh[pou]_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,})\b/
const PLUGIN_CREDENTIAL_RE = /\bdm[bkd]_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/

// The only path allowed to carry the official public repository location.
const PUBLIC_REPO_PATH = 'liuyaaixxa/damai-cloud-bridge'
const PUBLIC_REPO_PATH_RE = new RegExp(
  `(?<![A-Za-z0-9_.-])${PUBLIC_REPO_PATH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('/', '\\/')}(?![A-Za-z0-9_-])`,
  'g'
)

const ASCII_ONLY_RE = /^[\x20-\x7e]+$/

function withoutAllowedPublicRepoPath(text: string): string {
  return text.replace(PUBLIC_REPO_PATH_RE, ' ')
}

function readDenyTerms(extraDenyTerms: readonly string[] = []): string[] {
  const fromEnv =
    typeof process !== 'undefined' && process.env ? (process.env.PRIVACY_DENY_TERMS ?? '') : ''
  const terms = [...fromEnv.split(','), ...extraDenyTerms]
  return [...new Set(terms.map((term) => term.trim()).filter((term) => term.length > 0))]
}

function containsDenyTerm(text: string, term: string): boolean {
  if (ASCII_ONLY_RE.test(term)) {
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'i').test(text)
  }
  return text.includes(term)
}

/** Returns one label per generic rule family that matched. Empty means clean. */
export function findForbiddenLeaks(
  text: string,
  extraDenyTerms: readonly string[] = []
): PrivacyLeakKind[] {
  if (typeof text !== 'string' || text.length === 0) return []
  const normalized = withoutAllowedPublicRepoPath(text)
  const found = new Set<PrivacyLeakKind>()

  if (HOST_PATH_RE.test(normalized)) found.add('host-path')
  for (const match of normalized.matchAll(IPV4_RE)) {
    if (!ALLOWED_IPV4.has(match[0])) found.add('ip-address')
  }
  for (const _match of normalized.matchAll(EMAIL_RE)) found.add('email-address')
  if (
    PRIVATE_KEY_RE.test(normalized) ||
    SESSION_SECRET_RE.test(normalized) ||
    PROVIDER_KEY_RE.test(normalized) ||
    PLUGIN_CREDENTIAL_RE.test(normalized)
  ) {
    found.add('credential')
  }
  for (const term of readDenyTerms(extraDenyTerms)) {
    if (containsDenyTerm(normalized, term)) found.add('deny-term')
  }

  return [...found].sort()
}

export function assertTextClean(
  text: string,
  label: string,
  extraDenyTerms: readonly string[] = []
): void {
  const leaks = findForbiddenLeaks(text, extraDenyTerms)
  if (leaks.length > 0) {
    throw Object.assign(new Error(`${label} failed public privacy scan: ${leaks.join(', ')}`), {
      code: 'invalid_params'
    })
  }
}
