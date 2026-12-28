import { resolveCloudOrigin } from './cloud-origin'

export type SavedAccount = {
  profileId: string
  label: string
  enterpriseName: string
  cloudUrl: string
  cloudPort: string
  pilotStoreSlug: string
  nodeId: string
  nodeToken: string
  selectedStoreId: string
  updatedAt: number
}

/** Masked account entry safe to send to the panel: never contains nodeToken. */
export type PublicSavedAccount = {
  profileId: string
  label: string
  enterpriseName: string
  cloudUrl: string
  cloudPort: string
  pilotStoreSlug: string
  selectedStoreId: string
  nodeId: string
}

export type AccountStore = {
  storeId: string
  name: string
}

export type ProfileSessionIdentity = {
  nodeId: string
  tenantId: string
  tenantName: string
  allowedStores: AccountStore[]
  selectedStoreId: string
  wsUrl: string
  protocolVersion: 1
}

const MAX_ACCOUNTS = 20
const MAX_LABEL = 160

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown, max = 500): string {
  return typeof value === 'string' ? value.trim().slice(0, max) : ''
}

export function normalizeCloudOrigin(
  cloudUrl: string,
  cloudPort?: string | number | null
): { origin: string; port: string } {
  const resolved = resolveCloudOrigin(cloudUrl, cloudPort || undefined)
  const parsed = new URL(resolved.origin)
  const explicitPort = parsed.port !== '' ? parsed.port : ''
  return { origin: resolved.origin, port: explicitPort }
}

export function makeProfileId(origin: string, nodeId: string): string {
  return `${origin}::${nodeId}`
}

export function hostPortOf(origin: string): string {
  try {
    const parsed = new URL(origin)
    return parsed.host
  } catch {
    return origin.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '')
  }
}

export function buildAccountLabel(name: string, origin: string): string {
  const display = text(name, 80) || '云端空间'
  const label = `${display} (${hostPortOf(origin)})`
  return label.slice(0, MAX_LABEL)
}

export function cloudWsUrl(origin: string): string {
  const resolved = resolveCloudOrigin(origin).origin
  return `${resolved.replace(/^http/i, 'ws')}/api/bridge/ws`
}

function parseAllowedStores(value: unknown): AccountStore[] {
  if (!Array.isArray(value)) return []
  const stores: AccountStore[] = []
  for (const entry of value) {
    if (!isRecord(entry)) continue
    const storeId = text(entry.storeId, 120)
    const name = text(entry.name, 120)
    if (!storeId || !name) continue
    if (stores.some((store) => store.storeId === storeId)) continue
    stores.push({ storeId, name })
    if (stores.length >= 200) break
  }
  return stores
}

function parseAccount(value: unknown): SavedAccount | null {
  if (!isRecord(value)) return null
  const profileId = text(value.profileId, 220)
  const nodeId = text(value.nodeId, 120)
  const nodeToken = text(value.nodeToken, 500)
  if (!profileId || !nodeId || !nodeToken) return null
  const rawUrl = text(value.cloudUrl, 320)
  if (!rawUrl) return null
  let origin: string
  let port: string
  try {
    const resolved = normalizeCloudOrigin(rawUrl, text(value.cloudPort, 16) || undefined)
    origin = resolved.origin
    port = resolved.port
  } catch {
    return null
  }
  if (profileId !== makeProfileId(origin, nodeId)) return null
  const enterpriseName = text(value.enterpriseName, 80)
  const storedLabel = text(value.label, MAX_LABEL)
  return {
    profileId,
    label: storedLabel || buildAccountLabel(enterpriseName, origin),
    enterpriseName,
    cloudUrl: origin,
    cloudPort: port,
    pilotStoreSlug: text(value.pilotStoreSlug, 120),
    nodeId,
    nodeToken,
    selectedStoreId: text(value.selectedStoreId, 120),
    updatedAt:
      typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) && value.updatedAt > 0
        ? value.updatedAt
        : Date.now()
  }
}

export function parseSavedAccounts(raw: string | null): SavedAccount[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const accounts: SavedAccount[] = []
    for (const item of parsed) {
      const account = parseAccount(item)
      if (!account) continue
      const at = accounts.findIndex((existing) => existing.profileId === account.profileId)
      if (at >= 0) accounts[at] = account
      else accounts.push(account)
      if (accounts.length >= MAX_ACCOUNTS) break
    }
    return accounts
  } catch {
    return []
  }
}

export function publicAccounts(accounts: readonly SavedAccount[]): PublicSavedAccount[] {
  return accounts.map((account) => ({
    profileId: account.profileId,
    label: account.label,
    enterpriseName: account.enterpriseName,
    cloudUrl: account.cloudUrl,
    cloudPort: account.cloudPort,
    pilotStoreSlug: account.pilotStoreSlug,
    selectedStoreId: account.selectedStoreId,
    nodeId: account.nodeId
  }))
}

export function upsertAccount(accounts: readonly SavedAccount[], account: SavedAccount): SavedAccount[] {
  const next = accounts.map((item) => ({ ...item }))
  const at = next.findIndex((item) => item.profileId === account.profileId)
  if (at >= 0) next[at] = { ...account }
  else next.push({ ...account })
  return next.slice(-MAX_ACCOUNTS)
}

export function mostRecentAccount(
  accounts: readonly SavedAccount[],
  excludeProfileId?: string
): SavedAccount | undefined {
  const candidates = accounts.filter((account) => account.profileId !== excludeProfileId)
  if (candidates.length === 0) return undefined
  return [...candidates].sort((a, b) => b.updatedAt - a.updatedAt || b.profileId.localeCompare(a.profileId))[0]
}

export function parseProfileSessions(raw: string | null): Record<string, ProfileSessionIdentity> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed)) return {}
    const sessions: Record<string, ProfileSessionIdentity> = {}
    for (const [profileId, value] of Object.entries(parsed)) {
      if (!isRecord(value)) continue
      const identity = parseProfileSessionIdentity(value)
      if (identity) sessions[profileId] = identity
    }
    return sessions
  } catch {
    return {}
  }
}

export function parseProfileSessionIdentity(value: unknown, expectedNodeId?: string): ProfileSessionIdentity | null {
  if (!isRecord(value)) return null
  const nodeId = text(value.nodeId, 120)
  if (!nodeId || (expectedNodeId !== undefined && nodeId !== expectedNodeId)) return null
  const wsUrl = text(value.wsUrl, 500)
  if (!wsUrl) return null
  try {
    const parsed = new URL(wsUrl)
    if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') return null
    if (parsed.pathname !== '/api/bridge/ws') return null
    if (parsed.search || parsed.hash || parsed.username || parsed.password) return null
  } catch {
    return null
  }
  const allowedStores = parseAllowedStores(value.allowedStores)
  const selectedStoreId = text(value.selectedStoreId, 120) || allowedStores[0]?.storeId || ''
  return {
    nodeId,
    tenantId: text(value.tenantId, 120),
    tenantName: text(value.tenantName, 80),
    allowedStores,
    selectedStoreId,
    wsUrl,
    protocolVersion: 1
  }
}

export function parseLegacySessionIdentity(raw: string | null, nodeId: string): ProfileSessionIdentity | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as unknown
    if (!isRecord(parsed) || parsed.protocolVersion !== 1) return null
    if (parsed.nodeId !== nodeId) return null
    if (typeof parsed.tenantId !== 'string' || typeof parsed.tenantName !== 'string') return null
    if (typeof parsed.wsUrl !== 'string' || !parsed.wsUrl) return null
    const identity = parseProfileSessionIdentity(parsed, nodeId)
    if (!identity) return null
    if (identity.allowedStores.length === 0) return null
    return identity
  } catch {
    return null
  }
}

export function deriveSessionIdentity(
  account: SavedAccount,
  existing?: ProfileSessionIdentity | null
): ProfileSessionIdentity {
  const origin = resolveCloudOrigin(account.cloudUrl, account.cloudPort || undefined).origin
  const wsUrl = cloudWsUrl(origin)
  const allowedStores =
    existing && existing.allowedStores.length > 0
      ? existing.allowedStores.map((store) => ({ ...store }))
      : account.selectedStoreId
        ? [{ storeId: account.selectedStoreId, name: account.enterpriseName || account.label || '云端空间' }]
        : []
  const selectedStoreId =
    account.selectedStoreId && allowedStores.some((store) => store.storeId === account.selectedStoreId)
      ? account.selectedStoreId
      : existing?.selectedStoreId && allowedStores.some((store) => store.storeId === existing.selectedStoreId)
        ? existing.selectedStoreId
        : (allowedStores[0]?.storeId ?? '')
  return {
    nodeId: account.nodeId,
    tenantId: existing?.tenantId ?? '',
    tenantName: existing?.tenantName || account.enterpriseName,
    allowedStores,
    selectedStoreId,
    wsUrl,
    protocolVersion: 1
  }
}

