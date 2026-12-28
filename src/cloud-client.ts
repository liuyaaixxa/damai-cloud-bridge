/**
 * Cloud register, bootstrap, and bridge client. Field names follow the shared protocol.
 * Tests may install a transport; production never uses fixtures.
 *
 * Slow-network tolerance under a local system proxy (for example loopback 10808):
 * - every HTTPS request defaults to a 20s timeout (overridable for tests),
 * - read-only / naturally idempotent requests retry once after an 800ms delay,
 * - final timeout errors are always normalized to a clear Chinese diagnostic.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { REVIEW_TARGET_REQUEST_HEADER, REVIEW_TARGET_REQUEST_VALUE, REVIEW_TARGET_RESPONSE_HEADER } from './review-target.ts'

export type RegisterStartBody = {
  mode: 'device_start'
  nodeName: string
  orcaVersion: string
  hostApiVersion: string
  pluginVersion: string
  capabilities: string[]
}

export type RegisterPollBody = {
  mode: 'device_poll'
  deviceCode: string
}

export type BridgeAuth = {
  nodeId: string
  token: string
  claimEpoch?: number
  idempotencyKey?: string
}

export type BootstrapBody = {
  ifConfigVersion?: number
  localState: {
    bots: { orcaBotName: string; configVersion: number }[]
    skills: Record<string, string>
    agentKinds: Record<string, string>
  }
}

export type NodeAuth = {
  nodeId: string
  nodeToken: string
}

export type BootstrapHttpResult = {
  body: unknown
  reviewTargetHeader: string | null
  idempotentReplay: boolean
  dataClassHeader?: string | null
}

export type BridgeV2HttpResult = {
  body: unknown
  dataClassHeader: string | null
}

export type CloudRequestOptions = {
  /** Per-attempt request timeout. Defaults to 20_000ms. */
  timeoutMs?: number
  /** Delay before the single retry for read-only/idempotent requests. Defaults to 800ms. */
  retryDelayMs?: number
  /** Minimum time held back for the retry attempt under a panel RPC budget. Defaults to 6_000ms. */
  minRetryReserveMs?: number
}

export const DEFAULT_CLOUD_TIMEOUT_MS = 20_000
export const CLOUD_TIMEOUT_RETRY_DELAY_MS = 800
export const MIN_RETRY_RESERVE_MS = 6_000
export const PANEL_RPC_BUDGET_MS = 26_800
export const PANEL_RPC_MIN_REMAINING_MS = 250
export const CLOUD_TIMEOUT_MESSAGE = '连接云端超时（请检查本机系统代理如 10808 节点延迟后重试）'
const MAX_CLOUD_ATTEMPTS = 2

export type PanelRpcDeadlineContext = {
  deadlineAt: number
  timeoutMs?: number
  retryDelayMs?: number
  minRetryReserveMs?: number
}

export type PanelRpcTestOverrides = {
  panelBudgetMs?: number
  timeoutMs?: number
  retryDelayMs?: number
  minRetryReserveMs?: number
}

/** AsyncLocalStorage deadline inherited by every cloud request inside one panel RPC. */
export const panelRpcDeadlineStorage = new AsyncLocalStorage<PanelRpcDeadlineContext>()

let panelRpcTestOverrides: PanelRpcTestOverrides = {}

function positiveFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function nonNegativeFinite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

export function setPanelRpcTestOverridesForTest(next: PanelRpcTestOverrides | null): void {
  if (!next) {
    panelRpcTestOverrides = {}
    return
  }
  panelRpcTestOverrides = {
    ...(positiveFinite(next.panelBudgetMs) !== undefined ? { panelBudgetMs: next.panelBudgetMs } : {}),
    ...(positiveFinite(next.timeoutMs) !== undefined ? { timeoutMs: next.timeoutMs } : {}),
    ...(nonNegativeFinite(next.retryDelayMs) !== undefined ? { retryDelayMs: next.retryDelayMs } : {}),
    ...(positiveFinite(next.minRetryReserveMs) !== undefined ? { minRetryReserveMs: next.minRetryReserveMs } : {})
  }
}

export function resolvePanelRpcBudgetMs(overrides?: PanelRpcTestOverrides): number {
  return positiveFinite(overrides?.panelBudgetMs) ??
    positiveFinite(panelRpcTestOverrides.panelBudgetMs) ??
    PANEL_RPC_BUDGET_MS
}

export function runWithPanelRpcDeadline<T>(
  fn: () => T | Promise<T>,
  overrides?: PanelRpcTestOverrides
): Promise<T> {
  const merged = { ...panelRpcTestOverrides, ...(overrides ?? {}) }
  const budgetMs = positiveFinite(merged.panelBudgetMs) ?? PANEL_RPC_BUDGET_MS
  const context: PanelRpcDeadlineContext = {
    deadlineAt: Date.now() + budgetMs,
    ...(positiveFinite(merged.timeoutMs) !== undefined ? { timeoutMs: merged.timeoutMs } : {}),
    ...(nonNegativeFinite(merged.retryDelayMs) !== undefined ? { retryDelayMs: merged.retryDelayMs } : {}),
    ...(positiveFinite(merged.minRetryReserveMs) !== undefined ? { minRetryReserveMs: merged.minRetryReserveMs } : {})
  }
  return Promise.resolve(panelRpcDeadlineStorage.run(context, fn))
}

export const DATA_CLASS_RESPONSE_HEADER = 'x-damai-data-class'

export const IDEMPOTENT_REPLAY_RESPONSE_HEADER = 'idempotent-replay'

export function isIdempotentReplayHeader(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === 'true'
}

export type CloudTransport = {
  postRegister(origin: string, body: RegisterStartBody | RegisterPollBody, options?: CloudRequestOptions): Promise<unknown>
  postBridge?(origin: string, path: string, body: unknown, auth: BridgeAuth, options?: CloudRequestOptions): Promise<unknown>
  getBridge?(origin: string, path: string, auth: BridgeAuth, options?: CloudRequestOptions): Promise<unknown>
  postBridgeV2?(origin: string, path: string, body: unknown, auth: BridgeAuth, options?: CloudRequestOptions): Promise<unknown>
  postBridgeV2WithMeta?(origin: string, path: string, body: unknown, auth: BridgeAuth, options?: CloudRequestOptions): Promise<BridgeV2HttpResult>
  uploadArtifact?(
    origin: string,
    taskId: string,
    auth: BridgeAuth,
    fields: { artifactId: string; claimEpoch: number; bytes: Uint8Array; mime: string; filename: string },
    options?: CloudRequestOptions
  ): Promise<unknown>
  downloadBytes?(origin: string, url: string, auth: BridgeAuth, options?: CloudRequestOptions): Promise<Uint8Array>
  postBootstrap?(origin: string, storeId: string, auth: NodeAuth, body: BootstrapBody, options?: CloudRequestOptions): Promise<BootstrapHttpResult>
}

function fail(message: string, code = 'unavailable'): never {
  throw Object.assign(new Error(message), { code })
}

function createCloudTimeoutError(cause?: unknown): Error {
  const error = Object.assign(new Error(CLOUD_TIMEOUT_MESSAGE), {
    code: 'cloud_timeout',
    timeout: true,
    ...(cause === undefined ? {} : { cause })
  })
  return error
}

const TIMEOUT_CODES = new Set([
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNABORTED',
  'ABORT_ERR',
  'ERR_ABORTED',
  'cloud_timeout',
  'TIMEOUT'
])
const TIMEOUT_MESSAGE_RE = /(?:timed?\s*out|timedout|aborted|operation was aborted|connect(?:ion)?\s*timeout|fetch failed|超时)/i

function timeoutMentionedInText(text: string): boolean {
  return /(?:timed?\s*out|timedout|aborted|operation was aborted|connect(?:ion)?\s*timeout|超时)/i.test(text)
}

/**
 * Detect every timeout/abort shape Node + undici can throw:
 * DOMException TimeoutError/AbortError, ETIMEDOUT, UND_ERR_CONNECT_TIMEOUT /
 * UND_ERR_HEADERS_TIMEOUT, and `TypeError: fetch failed` whose real code lives
 * in `err.cause?.code`.
 */
export function isCloudTimeoutError(error: unknown): boolean {
  const seen = new Set<unknown>()
  const visit = (value: unknown, depth: number): boolean => {
    if (value === null || value === undefined || depth > 6) return false
    if (seen.has(value)) return false
    seen.add(value)
    if (typeof value === 'string') return timeoutMentionedInText(value)
    if (typeof value !== 'object') return false
    const record = value as Record<string, unknown>
    const name = typeof record.name === 'string' ? record.name : ''
    if (name === 'TimeoutError' || name === 'AbortError') return true
    const code = typeof record.code === 'string' ? record.code.toUpperCase() : ''
    if (code && TIMEOUT_CODES.has(code)) return true
    const message = typeof record.message === 'string' ? record.message : ''
    // `fetch failed` alone is a generic network error unless its cause carries
    // a timeout code or timeout message; recurse into cause/errors to tell.
    if (message && message !== 'fetch failed' && TIMEOUT_MESSAGE_RE.test(message)) return true
    if (visit(record.cause, depth + 1)) return true
    if (Array.isArray(record.errors)) {
      for (const item of record.errors) if (visit(item, depth + 1)) return true
    }
    if (Array.isArray(record.causes)) {
      for (const item of record.causes) if (visit(item, depth + 1)) return true
    }
    return false
  }
  return visit(error, 0)
}

function resolveTimeoutMs(options?: CloudRequestOptions, context?: PanelRpcDeadlineContext): number {
  return positiveFinite(options?.timeoutMs) ??
    positiveFinite(context?.timeoutMs) ??
    (context ? positiveFinite(panelRpcTestOverrides.timeoutMs) : undefined) ??
    DEFAULT_CLOUD_TIMEOUT_MS
}

function resolveRetryDelayMs(options?: CloudRequestOptions, context?: PanelRpcDeadlineContext): number {
  return nonNegativeFinite(options?.retryDelayMs) ??
    nonNegativeFinite(context?.retryDelayMs) ??
    (context ? nonNegativeFinite(panelRpcTestOverrides.retryDelayMs) : undefined) ??
    CLOUD_TIMEOUT_RETRY_DELAY_MS
}

function resolveMinRetryReserveMs(options?: CloudRequestOptions, context?: PanelRpcDeadlineContext): number {
  return positiveFinite(options?.minRetryReserveMs) ??
    positiveFinite(context?.minRetryReserveMs) ??
    (context ? positiveFinite(panelRpcTestOverrides.minRetryReserveMs) : undefined) ??
    MIN_RETRY_RESERVE_MS
}

function computeAttemptPlan(
  attempt: number,
  retryable: boolean,
  options: CloudRequestOptions | undefined,
  context: PanelRpcDeadlineContext | undefined
): { immediateTimeout: boolean; timeoutMs: number; retryDelayMs: number; minRetryReserveMs: number } {
  const baseTimeoutMs = resolveTimeoutMs(options, context)
  const retryDelayMs = resolveRetryDelayMs(options, context)
  const minRetryReserveMs = resolveMinRetryReserveMs(options, context)
  if (!context) {
    return { immediateTimeout: false, timeoutMs: baseTimeoutMs, retryDelayMs, minRetryReserveMs }
  }
  const remainingMs = context.deadlineAt - Date.now()
  // New panel RPC / serial request entry: <=250ms left means no useful attempt can run.
  if (attempt === 0 && remainingMs <= PANEL_RPC_MIN_REMAINING_MS) {
    return { immediateTimeout: true, timeoutMs: 0, retryDelayMs, minRetryReserveMs }
  }
  if (!retryable) {
    if (remainingMs <= 0) {
      return { immediateTimeout: true, timeoutMs: 0, retryDelayMs, minRetryReserveMs }
    }
    return {
      immediateTimeout: false,
      timeoutMs: Math.max(1, Math.min(baseTimeoutMs, remainingMs)),
      retryDelayMs,
      minRetryReserveMs
    }
  }
  if (attempt === 0) {
    // Default: min(20_000, max(4_000, 26_800 - 800 - 6_000)) = 20_000ms.
    // Scaled test overrides keep the same ratios (e.g. 268/200/8/60 -> 200ms).
    const firstFloorMs = Math.floor((minRetryReserveMs * 2) / 3)
    const firstTimeoutMs = Math.min(
      baseTimeoutMs,
      Math.max(firstFloorMs, remainingMs - retryDelayMs - minRetryReserveMs)
    )
    return { immediateTimeout: false, timeoutMs: Math.max(1, firstTimeoutMs), retryDelayMs, minRetryReserveMs }
  }
  if (remainingMs <= 0) {
    return { immediateTimeout: true, timeoutMs: 0, retryDelayMs, minRetryReserveMs }
  }
  // Retry attempt gets the remaining budget (default ~6_000ms) capped by base timeout.
  const secondFloorMs = Math.min(1_000, minRetryReserveMs)
  const secondTimeoutMs = Math.min(baseTimeoutMs, Math.max(secondFloorMs, remainingMs))
  return { immediateTimeout: false, timeoutMs: Math.max(1, secondTimeoutMs), retryDelayMs, minRetryReserveMs }
}

function canRetryWithinBudget(
  context: PanelRpcDeadlineContext | undefined,
  retryDelayMs: number,
  minRetryReserveMs: number
): boolean {
  if (!context) return true
  // Default: 1_500ms guard (6_000 / 4), matching the spec's `retryDelayMs + 1_500`.
  const guardMs = Math.floor(minRetryReserveMs / 4)
  return context.deadlineAt - Date.now() > retryDelayMs + guardMs
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

async function fetchWithCloudTimeout(
  url: string,
  init: RequestInit,
  options?: CloudRequestOptions
): Promise<Response> {
  const timeoutMs = resolveTimeoutMs(options, panelRpcDeadlineStorage.getStore())
  const controller = new AbortController()
  let timedOut = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true
      try {
        controller.abort()
      } catch {
        // ignore abort errors from custom transports
      }
      reject(createCloudTimeoutError())
    }, timeoutMs)
    timer.unref?.()
  })
  try {
    const response = await Promise.race([
      fetch(url, { ...init, signal: controller.signal }),
      timeoutPromise
    ])
    return response
  } catch (error) {
    if (timedOut || controller.signal.aborted || isCloudTimeoutError(error)) {
      throw createCloudTimeoutError(error)
    }
    throw error
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

async function runCloudAttempts<T>(
  retryable: boolean,
  options: CloudRequestOptions | undefined,
  attemptFn: (attemptOptions: CloudRequestOptions) => Promise<T>
): Promise<T> {
  const context = panelRpcDeadlineStorage.getStore()
  const maxAttempts = retryable ? MAX_CLOUD_ATTEMPTS : 1
  let lastTimeout: unknown
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const plan = computeAttemptPlan(attempt, retryable, options, context)
    if (plan.immediateTimeout) {
      throw createCloudTimeoutError(lastTimeout)
    }
    const attemptOptions: CloudRequestOptions = {
      ...(options ?? {}),
      timeoutMs: plan.timeoutMs,
      retryDelayMs: plan.retryDelayMs,
      minRetryReserveMs: plan.minRetryReserveMs
    }
    try {
      return await attemptFn(attemptOptions)
    } catch (error) {
      if (!isCloudTimeoutError(error)) throw error
      lastTimeout = error
      if (attempt + 1 < maxAttempts) {
        if (!canRetryWithinBudget(context, plan.retryDelayMs, plan.minRetryReserveMs)) {
          throw createCloudTimeoutError(lastTimeout)
        }
        await delay(plan.retryDelayMs)
        continue
      }
    }
  }
  throw createCloudTimeoutError(lastTimeout)
}

function isRetryableBridgePath(path: string): boolean {
  if (typeof path !== 'string') return false
  const normalized = path.split('?')[0] ?? path
  return (
    normalized.endsWith('/nodes/heartbeat') ||
    normalized.endsWith('/skills/resolve') ||
    normalized.endsWith('/me') ||
    normalized.endsWith('/team')
  )
}

function assertTrustedOrigin(origin: string): URL {
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    fail('cloud origin is invalid', 'invalid_params')
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    fail('cloud origin must not include credentials, query, or fragment', 'invalid_params')
  }
  return parsed
}

function bridgeHeaders(auth: BridgeAuth, protocolVersion: '1' | '2'): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${auth.token}`,
    'x-node-id': auth.nodeId,
    'x-protocol-version': protocolVersion,
    'idempotency-key': auth.idempotencyKey ?? randomUUID()
  }
  if (auth.claimEpoch !== undefined) headers['x-claim-epoch'] = String(auth.claimEpoch)
  return headers
}

function assertBridgePath(path: string, version: '1' | '2'): void {
  if (path.includes('?') || path.includes('#') || path.includes('..')) {
    fail('bridge path is invalid', 'invalid_params')
  }
  if (version === '1') {
    if (!path.startsWith('/api/bridge/') || path.startsWith('/api/bridge/v2/')) {
      fail('bridge path is invalid', 'invalid_params')
    }
    return
  }
  if (!path.startsWith('/api/bridge/v2/')) fail('bridge path is invalid', 'invalid_params')
}

async function readJson(response: Response, label: string): Promise<unknown> {
  if (response.status === 401 || response.status === 403) {
    throw Object.assign(new Error('当前授权已失效，已拒绝继续'), { code: 'unavailable', status: response.status })
  }
  const text = await response.text()
  let json: unknown = null
  if (text) {
    try {
      json = JSON.parse(text) as unknown
    } catch {
      fail(`${label}响应无效`)
    }
  }
  if (!response.ok) {
    const errorObj = (json as { error?: { code?: unknown; message?: unknown } } | null)?.error
    const serverCode = typeof errorObj?.code === 'string' ? errorObj.code.trim() : ''
    const serverMessage = typeof errorObj?.message === 'string' ? errorObj.message.trim() : ''
    if (serverCode === 'bot_quota_exceeded' && response.status === 409) {
      const message = serverMessage || '当前套餐已购 Bots 席位配额已满，请先停用其他席位或升级席位配额。'
      throw Object.assign(new Error(message), {
        code: 'bot_quota_exceeded',
        status: response.status,
        conflict: false,
        serverCode,
        serverMessage: serverMessage || message
      })
    }
    if (serverCode && serverMessage) {
      throw Object.assign(new Error(serverMessage), {
        code: serverCode,
        status: response.status,
        conflict: response.status === 409 && serverCode === 'state_conflict',
        serverCode,
        serverMessage
      })
    }
    throw Object.assign(new Error(`${label}请求被拒绝`), {
      code: 'unavailable', status: response.status, conflict: response.status === 409 && serverCode === 'state_conflict'
    })
  }
  return json
}

function rethrowStructuredOrUnavailable(error: unknown, fallback: string): never {
  if (isCloudTimeoutError(error)) throw createCloudTimeoutError(error)
  if (error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    throw error
  }
  fail(fallback)
}

async function postRegisterLive(
  origin: string,
  body: RegisterStartBody | RegisterPollBody,
  options?: CloudRequestOptions
): Promise<unknown> {
  const parsed = assertTrustedOrigin(origin)
  const url = `${parsed.origin}/api/bridge/register`
  try {
    const response = await fetchWithCloudTimeout(
      url,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-protocol-version': '1',
          'idempotency-key': randomUUID()
        },
        body: JSON.stringify(body)
      },
      options
    )
    return await readJson(response, '云端配对')
  } catch (error) {
    rethrowStructuredOrUnavailable(error, '云端配对服务暂不可用')
  }
}

async function getBridgeLive(
  origin: string,
  path: string,
  auth: BridgeAuth,
  options?: CloudRequestOptions
): Promise<unknown> {
  const parsed = assertTrustedOrigin(origin)
  if (typeof path !== 'string' || path.length === 0 || path.length > 400) fail('bridge path is invalid', 'invalid_params')
  if (!path.startsWith('/api/bridge/') || path.startsWith('/api/bridge/v2/')) fail('bridge path is invalid', 'invalid_params')
  let target: URL
  try {
    target = new URL(`${parsed.origin}${path}`)
  } catch {
    fail('bridge path is invalid', 'invalid_params')
  }
  if (target.origin !== parsed.origin) fail('bridge path must stay on the trusted cloud origin', 'invalid_params')
  if (target.pathname.includes('..') || target.hash) fail('bridge path is invalid', 'invalid_params')
  for (const key of target.searchParams.keys()) {
    if (key !== 'storeId') fail('bridge query is invalid', 'invalid_params')
    const value = target.searchParams.get(key) ?? ''
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)) {
      fail('bridge query is invalid', 'invalid_params')
    }
  }
  try {
    const response = await fetchWithCloudTimeout(
      target.toString(),
      {
        method: 'GET',
        cache: 'no-store',
        headers: {
          authorization: `Bearer ${auth.token}`,
          'x-node-id': auth.nodeId,
          'x-protocol-version': '1'
        }
      },
      options
    )
    return await readJson(response, '云端桥接')
  } catch (error) {
    rethrowStructuredOrUnavailable(error, '云端桥接服务暂不可用')
  }
}

async function postBridgeLive(
  origin: string,
  path: string,
  body: unknown,
  auth: BridgeAuth,
  options?: CloudRequestOptions
): Promise<unknown> {
  const parsed = assertTrustedOrigin(origin)
  assertBridgePath(path, '1')
  try {
    const response = await fetchWithCloudTimeout(
      `${parsed.origin}${path}`,
      {
        method: 'POST',
        headers: bridgeHeaders(auth, '1'),
        body: JSON.stringify(body)
      },
      options
    )
    return await readJson(response, '云端桥接')
  } catch (error) {
    rethrowStructuredOrUnavailable(error, '云端桥接服务暂不可用')
  }
}

async function postBridgeV2Live(
  origin: string,
  path: string,
  body: unknown,
  auth: BridgeAuth,
  options?: CloudRequestOptions
): Promise<unknown> {
  const result = await postBridgeV2LiveWithMeta(origin, path, body, auth, options)
  return result.body
}

async function postBridgeV2LiveWithMeta(
  origin: string,
  path: string,
  body: unknown,
  auth: BridgeAuth,
  options?: CloudRequestOptions
): Promise<BridgeV2HttpResult> {
  const parsed = assertTrustedOrigin(origin)
  assertBridgePath(path, '2')
  try {
    const response = await fetchWithCloudTimeout(
      `${parsed.origin}${path}`,
      {
        method: 'POST',
        headers: bridgeHeaders(auth, '2'),
        body: JSON.stringify(body)
      },
      options
    )
    const json = await readJson(response, '云端桥接')
    return { body: json, dataClassHeader: response.headers.get(DATA_CLASS_RESPONSE_HEADER) }
  } catch (error) {
    rethrowStructuredOrUnavailable(error, '云端桥接服务暂不可用')
  }
}

async function uploadArtifactLive(
  origin: string,
  taskId: string,
  auth: BridgeAuth,
  fields: { artifactId: string; claimEpoch: number; bytes: Uint8Array; mime: string; filename: string },
  options?: CloudRequestOptions
): Promise<unknown> {
  const parsed = assertTrustedOrigin(origin)
  const form = new FormData()
  form.set('artifactId', fields.artifactId)
  form.set('claimEpoch', String(fields.claimEpoch))
  form.set('file', new Blob([fields.bytes], { type: fields.mime }), fields.filename)
  const headers: Record<string, string> = {
    authorization: `Bearer ${auth.token}`,
    'x-node-id': auth.nodeId,
    'x-protocol-version': '1',
    'idempotency-key': auth.idempotencyKey ?? randomUUID(),
    'x-claim-epoch': String(fields.claimEpoch)
  }
  try {
    const response = await fetchWithCloudTimeout(
      `${parsed.origin}/api/bridge/tasks/${taskId}/artifacts`,
      {
        method: 'POST',
        headers,
        body: form
      },
      options
    )
    return await readJson(response, '云端产物')
  } catch (error) {
    rethrowStructuredOrUnavailable(error, '云端产物上传暂不可用')
  }
}

async function downloadBytesLive(
  origin: string,
  url: string,
  auth: BridgeAuth,
  options?: CloudRequestOptions
): Promise<Uint8Array> {
  const parsed = assertTrustedOrigin(origin)
  let target: URL
  try {
    target = new URL(url)
  } catch {
    fail('downloadUrl is invalid', 'invalid_params')
  }
  if (target.origin !== parsed.origin) fail('downloadUrl must stay on the trusted cloud origin', 'invalid_params')
  if (target.username || target.password) fail('downloadUrl must not include credentials', 'invalid_params')
  try {
    const response = await fetchWithCloudTimeout(
      target.toString(),
      {
        headers: {
          authorization: `Bearer ${auth.token}`,
          'x-node-id': auth.nodeId,
          'x-protocol-version': '1'
        }
      },
      options
    )
    if (!response.ok) fail('云端下载被拒绝')
    return new Uint8Array(await response.arrayBuffer())
  } catch (error) {
    rethrowStructuredOrUnavailable(error, '云端下载暂不可用')
  }
}

async function postBootstrapLive(
  origin: string,
  storeId: string,
  auth: NodeAuth,
  body: BootstrapBody,
  options?: CloudRequestOptions
): Promise<BootstrapHttpResult> {
  const parsed = assertTrustedOrigin(origin)
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(storeId)) {
    fail('storeId is invalid', 'invalid_params')
  }
  const url = `${parsed.origin}/api/bridge/stores/${storeId}/bootstrap`
  try {
    const response = await fetchWithCloudTimeout(
      url,
      {
        method: 'POST',
        cache: 'no-store',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${auth.nodeToken}`,
          'x-node-id': auth.nodeId,
          'x-protocol-version': '1',
          'idempotency-key': randomUUID(),
          [REVIEW_TARGET_REQUEST_HEADER]: REVIEW_TARGET_REQUEST_VALUE
        },
        body: JSON.stringify(body)
      },
      options
    )
    const json = await readJson(response, '云端同步')
    if (response.status === 401 || response.status === 403) {
      fail('当前授权已失效，已拒绝继续')
    }
    if (!response.ok) {
      fail('云端同步请求被拒绝')
    }
    const reviewTargetHeader = response.headers.get(REVIEW_TARGET_RESPONSE_HEADER)
    const idempotentReplay = isIdempotentReplayHeader(response.headers.get(IDEMPOTENT_REPLAY_RESPONSE_HEADER))
    return {
      body: json,
      reviewTargetHeader,
      idempotentReplay,
      dataClassHeader: response.headers.get(DATA_CLASS_RESPONSE_HEADER)
    }
  } catch (error) {
    rethrowStructuredOrUnavailable(error, '云端同步服务暂不可用')
  }
}

const liveTransport: CloudTransport = {
  postRegister: postRegisterLive,
  postBridge: postBridgeLive,
  getBridge: getBridgeLive,
  postBridgeV2: postBridgeV2Live,
  postBridgeV2WithMeta: postBridgeV2LiveWithMeta,
  uploadArtifact: uploadArtifactLive,
  downloadBytes: downloadBytesLive,
  postBootstrap: postBootstrapLive
}

let transport: CloudTransport = liveTransport

export function setCloudTransportForTest(next: CloudTransport | null): void {
  transport = next ?? liveTransport
}

export function cloudTransportSupportsBridge(): boolean {
  return typeof transport.postBridge === 'function'
}

export function cloudTransportSupportsBridgeGet(): boolean {
  return typeof transport.getBridge === 'function'
}

export function cloudTransportSupportsBridgeV2(): boolean {
  return typeof transport.postBridgeV2 === 'function'
}

export function cloudTransportSupportsBootstrap(): boolean {
  return typeof transport.postBootstrap === 'function'
}

export async function deviceStart(
  origin: string,
  body: Omit<RegisterStartBody, 'mode'>,
  options?: CloudRequestOptions
): Promise<unknown> {
  return await runCloudAttempts(true, options, (attemptOptions) =>
    transport.postRegister(origin, { mode: 'device_start', ...body }, attemptOptions)
  )
}

export async function devicePoll(origin: string, deviceCode: string, options?: CloudRequestOptions): Promise<unknown> {
  return await runCloudAttempts(true, options, (attemptOptions) =>
    transport.postRegister(origin, { mode: 'device_poll', deviceCode }, attemptOptions)
  )
}

export async function postBridge(
  origin: string,
  path: string,
  body: unknown,
  auth: BridgeAuth,
  options?: CloudRequestOptions
): Promise<unknown> {
  if (!transport.postBridge) fail('当前测试传输未提供桥接接口')
  return await runCloudAttempts(isRetryableBridgePath(path), options, (attemptOptions) =>
    transport.postBridge!(origin, path, body, auth, attemptOptions)
  )
}

export async function getBridge(
  origin: string,
  path: string,
  auth: BridgeAuth,
  options?: CloudRequestOptions
): Promise<unknown> {
  if (!transport.getBridge) fail('当前测试传输未提供桥接读取接口')
  return await runCloudAttempts(true, options, (attemptOptions) =>
    transport.getBridge!(origin, path, auth, attemptOptions)
  )
}

export async function postBridgeV2(
  origin: string,
  path: string,
  body: unknown,
  auth: BridgeAuth,
  options?: CloudRequestOptions
): Promise<unknown> {
  if (!transport.postBridgeV2) fail('当前测试传输未提供 v2 桥接接口')
  return await runCloudAttempts(isRetryableBridgePath(path), options, (attemptOptions) =>
    transport.postBridgeV2!(origin, path, body, auth, attemptOptions)
  )
}

export async function postBridgeV2WithMeta(
  origin: string,
  path: string,
  body: unknown,
  auth: BridgeAuth,
  options?: CloudRequestOptions
): Promise<BridgeV2HttpResult> {
  if (transport.postBridgeV2WithMeta) {
    return await runCloudAttempts(isRetryableBridgePath(path), options, (attemptOptions) =>
      transport.postBridgeV2WithMeta!(origin, path, body, auth, attemptOptions)
    )
  }
  if (!transport.postBridgeV2) fail('当前测试传输未提供 v2 桥接接口')
  const bodyJson = await runCloudAttempts(isRetryableBridgePath(path), options, (attemptOptions) =>
    transport.postBridgeV2!(origin, path, body, auth, attemptOptions)
  )
  return { body: bodyJson, dataClassHeader: null }
}

export async function uploadArtifact(
  origin: string,
  taskId: string,
  auth: BridgeAuth,
  fields: { artifactId: string; claimEpoch: number; bytes: Uint8Array; mime: string; filename: string },
  options?: CloudRequestOptions
): Promise<unknown> {
  if (!transport.uploadArtifact) fail('当前测试传输未提供产物上传')
  return await runCloudAttempts(false, options, (attemptOptions) =>
    transport.uploadArtifact!(origin, taskId, auth, fields, attemptOptions)
  )
}

export async function downloadBytes(
  origin: string,
  url: string,
  auth: BridgeAuth,
  options?: CloudRequestOptions
): Promise<Uint8Array> {
  if (!transport.downloadBytes) fail('当前测试传输未提供下载')
  return await runCloudAttempts(true, options, (attemptOptions) =>
    transport.downloadBytes!(origin, url, auth, attemptOptions)
  )
}

export async function bootstrapStore(
  origin: string,
  storeId: string,
  auth: NodeAuth,
  body: BootstrapBody = { localState: { bots: [], skills: {}, agentKinds: {} } },
  options?: CloudRequestOptions
): Promise<BootstrapHttpResult> {
  if (!transport.postBootstrap) fail('当前测试传输未提供同步接口')
  return await runCloudAttempts(false, options, (attemptOptions) =>
    transport.postBootstrap!(origin, storeId, auth, body, attemptOptions)
  )
}
