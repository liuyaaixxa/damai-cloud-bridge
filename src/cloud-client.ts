/**
 * Cloud register, bootstrap, and bridge client. Field names follow the shared protocol.
 * Tests may install a transport; production never uses fixtures.
 */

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

export const DATA_CLASS_RESPONSE_HEADER = 'x-damai-data-class'

export const IDEMPOTENT_REPLAY_RESPONSE_HEADER = 'idempotent-replay'

export function isIdempotentReplayHeader(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.trim().toLowerCase() === 'true'
}

export type CloudTransport = {
  postRegister(origin: string, body: RegisterStartBody | RegisterPollBody): Promise<unknown>
  postBridge?(origin: string, path: string, body: unknown, auth: BridgeAuth): Promise<unknown>
  getBridge?(origin: string, path: string, auth: BridgeAuth): Promise<unknown>
  postBridgeV2?(origin: string, path: string, body: unknown, auth: BridgeAuth): Promise<unknown>
  postBridgeV2WithMeta?(origin: string, path: string, body: unknown, auth: BridgeAuth): Promise<BridgeV2HttpResult>
  uploadArtifact?(
    origin: string,
    taskId: string,
    auth: BridgeAuth,
    fields: { artifactId: string; claimEpoch: number; bytes: Uint8Array; mime: string; filename: string }
  ): Promise<unknown>
  downloadBytes?(origin: string, url: string, auth: BridgeAuth): Promise<Uint8Array>
  postBootstrap?(origin: string, storeId: string, auth: NodeAuth, body: BootstrapBody): Promise<BootstrapHttpResult>
}

function fail(message: string, code = 'unavailable'): never {
  throw Object.assign(new Error(message), { code })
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
  if (!path.startsWith('/api/bridge/v2/')) fail('bridge v2 path is invalid', 'invalid_params')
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

async function postRegisterLive(origin: string, body: RegisterStartBody | RegisterPollBody): Promise<unknown> {
  const parsed = assertTrustedOrigin(origin)
  const url = `${parsed.origin}/api/bridge/register`
  let response: Response
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-protocol-version': '1',
        'idempotency-key': randomUUID()
      },
      body: JSON.stringify(body)
    })
  } catch {
    fail('云端配对服务暂不可用')
  }
  return readJson(response, '云端配对')
}

async function getBridgeLive(origin: string, path: string, auth: BridgeAuth): Promise<unknown> {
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
  let response: Response
  try {
    response = await fetch(target.toString(), {
      method: 'GET',
      cache: 'no-store',
      headers: {
        authorization: `Bearer ${auth.token}`,
        'x-node-id': auth.nodeId,
        'x-protocol-version': '1'
      }
    })
  } catch {
    fail('云端桥接服务暂不可用')
  }
  return readJson(response, '云端桥接')
}

async function postBridgeLive(origin: string, path: string, body: unknown, auth: BridgeAuth): Promise<unknown> {
  const parsed = assertTrustedOrigin(origin)
  assertBridgePath(path, '1')
  let response: Response
  try {
    response = await fetch(`${parsed.origin}${path}`, {
      method: 'POST',
      headers: bridgeHeaders(auth, '1'),
      body: JSON.stringify(body)
    })
  } catch {
    fail('云端桥接服务暂不可用')
  }
  return readJson(response, '云端桥接')
}

async function postBridgeV2Live(origin: string, path: string, body: unknown, auth: BridgeAuth): Promise<unknown> {
  const result = await postBridgeV2LiveWithMeta(origin, path, body, auth)
  return result.body
}

async function postBridgeV2LiveWithMeta(
  origin: string,
  path: string,
  body: unknown,
  auth: BridgeAuth
): Promise<BridgeV2HttpResult> {
  const parsed = assertTrustedOrigin(origin)
  assertBridgePath(path, '2')
  let response: Response
  try {
    response = await fetch(`${parsed.origin}${path}`, {
      method: 'POST',
      headers: bridgeHeaders(auth, '2'),
      body: JSON.stringify(body)
    })
  } catch {
    fail('云端桥接服务暂不可用')
  }
  const json = await readJson(response, '云端桥接')
  return { body: json, dataClassHeader: response.headers.get(DATA_CLASS_RESPONSE_HEADER) }
}

async function uploadArtifactLive(
  origin: string,
  taskId: string,
  auth: BridgeAuth,
  fields: { artifactId: string; claimEpoch: number; bytes: Uint8Array; mime: string; filename: string }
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
  let response: Response
  try {
    response = await fetch(`${parsed.origin}/api/bridge/tasks/${taskId}/artifacts`, {
      method: 'POST',
      headers,
      body: form
    })
  } catch {
    fail('云端产物上传暂不可用')
  }
  return readJson(response, '云端产物')
}

async function downloadBytesLive(origin: string, url: string, auth: BridgeAuth): Promise<Uint8Array> {
  const parsed = assertTrustedOrigin(origin)
  let target: URL
  try {
    target = new URL(url)
  } catch {
    fail('downloadUrl is invalid', 'invalid_params')
  }
  if (target.origin !== parsed.origin) fail('downloadUrl must stay on the trusted cloud origin', 'invalid_params')
  if (target.username || target.password) fail('downloadUrl must not include credentials', 'invalid_params')
  let response: Response
  try {
    response = await fetch(target.toString(), {
      headers: {
        authorization: `Bearer ${auth.token}`,
        'x-node-id': auth.nodeId,
        'x-protocol-version': '1'
      }
    })
  } catch {
    fail('云端下载暂不可用')
  }
  if (!response.ok) fail('云端下载被拒绝')
  return new Uint8Array(await response.arrayBuffer())
}

async function postBootstrapLive(
  origin: string,
  storeId: string,
  auth: NodeAuth,
  body: BootstrapBody
): Promise<BootstrapHttpResult> {
  const parsed = assertTrustedOrigin(origin)
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(storeId)) {
    fail('storeId is invalid', 'invalid_params')
  }
  const url = `${parsed.origin}/api/bridge/stores/${storeId}/bootstrap`
  let response: Response
  try {
    response = await fetch(url, {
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
    })
  } catch {
    fail('云端同步服务暂不可用')
  }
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

export async function deviceStart(origin: string, body: Omit<RegisterStartBody, 'mode'>): Promise<unknown> {
  return transport.postRegister(origin, { mode: 'device_start', ...body })
}

export async function devicePoll(origin: string, deviceCode: string): Promise<unknown> {
  return transport.postRegister(origin, { mode: 'device_poll', deviceCode })
}

export async function postBridge(origin: string, path: string, body: unknown, auth: BridgeAuth): Promise<unknown> {
  if (!transport.postBridge) fail('当前测试传输未提供桥接接口')
  return transport.postBridge(origin, path, body, auth)
}

export async function getBridge(origin: string, path: string, auth: BridgeAuth): Promise<unknown> {
  if (!transport.getBridge) fail('当前测试传输未提供桥接读取接口')
  return transport.getBridge(origin, path, auth)
}

export async function postBridgeV2(origin: string, path: string, body: unknown, auth: BridgeAuth): Promise<unknown> {
  if (!transport.postBridgeV2) fail('当前测试传输未提供 v2 桥接接口')
  return transport.postBridgeV2(origin, path, body, auth)
}

export async function postBridgeV2WithMeta(
  origin: string,
  path: string,
  body: unknown,
  auth: BridgeAuth
): Promise<BridgeV2HttpResult> {
  if (transport.postBridgeV2WithMeta) return transport.postBridgeV2WithMeta(origin, path, body, auth)
  if (!transport.postBridgeV2) fail('当前测试传输未提供 v2 桥接接口')
  const bodyJson = await transport.postBridgeV2(origin, path, body, auth)
  return { body: bodyJson, dataClassHeader: null }
}

export async function uploadArtifact(
  origin: string,
  taskId: string,
  auth: BridgeAuth,
  fields: { artifactId: string; claimEpoch: number; bytes: Uint8Array; mime: string; filename: string }
): Promise<unknown> {
  if (!transport.uploadArtifact) fail('当前测试传输未提供产物上传')
  return transport.uploadArtifact(origin, taskId, auth, fields)
}

export async function downloadBytes(origin: string, url: string, auth: BridgeAuth): Promise<Uint8Array> {
  if (!transport.downloadBytes) fail('当前测试传输未提供下载')
  return transport.downloadBytes(origin, url, auth)
}

export async function bootstrapStore(
  origin: string,
  storeId: string,
  auth: NodeAuth,
  body: BootstrapBody = { localState: { bots: [], skills: {}, agentKinds: {} } }
): Promise<BootstrapHttpResult> {
  if (!transport.postBootstrap) fail('当前测试传输未提供同步接口')
  return transport.postBootstrap(origin, storeId, auth, body)
}
