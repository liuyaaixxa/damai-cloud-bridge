import { resolveCloudOrigin } from './cloud-origin.ts'
import { assertCanonicalUuid } from './uuid.ts'

export type ApprovalJumpInput = {
  cloudUrl: string
  cloudPort?: number | string | null
  approvalId: string
  responseApprovalId: string
  approvalUrl: string
}

function reject(reason: string): never {
  throw Object.assign(new Error(reason), { code: 'invalid_params' })
}

function hasEncodingBypass(raw: string): boolean {
  return /%|\\|\s/.test(raw)
}

export function expectedApprovalUrl(cloudUrl: string, approvalId: string, cloudPort?: number | string | null): string {
  const id = assertCanonicalUuid(approvalId, 'approvalId')
  const origin = resolveCloudOrigin(cloudUrl, cloudPort).origin
  return `${origin}/approvals/${id}`
}

export function validateApprovalJump(input: ApprovalJumpInput): string {
  const approvalId = assertCanonicalUuid(input.approvalId, 'approvalId')
  const responseId = assertCanonicalUuid(input.responseApprovalId, 'response.approvalId')
  if (approvalId !== responseId) reject('approvalId does not match the response')

  const raw = input.approvalUrl
  if (typeof raw !== 'string' || raw.length === 0) reject('approvalUrl is missing')
  if (hasEncodingBypass(raw)) reject('approvalUrl encoding is not allowed')
  if (raw.includes('?') || raw.includes('#')) reject('approvalUrl must not include query or fragment')
  if (raw.includes('@')) reject('approvalUrl must not include credentials')

  const expected = expectedApprovalUrl(input.cloudUrl, approvalId, input.cloudPort)
  if (raw !== expected) reject('approvalUrl must equal trusted origin plus /approvals/{approvalId}')

  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    reject('approvalUrl is not a URL')
  }
  if (parsed.username || parsed.password) reject('approvalUrl must not include credentials')
  if (parsed.search || parsed.hash) reject('approvalUrl must not include query or fragment')
  if (parsed.pathname !== `/approvals/${approvalId}`) reject('approvalUrl path is not the review page')

  const trusted = resolveCloudOrigin(input.cloudUrl, input.cloudPort)
  if (parsed.origin !== trusted.origin) reject('approvalUrl origin is not the trusted cloud origin')
  return expected
}

export function validatePairingJump(cloudUrl: string, verificationUrl: string, cloudPort?: number | string | null): string {
  if (typeof verificationUrl !== 'string' || verificationUrl.length === 0) reject('verificationUrl is missing')
  if (hasEncodingBypass(verificationUrl)) reject('verificationUrl encoding is not allowed')
  if (verificationUrl.includes('?') || verificationUrl.includes('#')) {
    reject('verificationUrl must not include query or fragment')
  }
  if (verificationUrl.includes('@')) reject('verificationUrl must not include credentials')

  const trusted = resolveCloudOrigin(cloudUrl, cloudPort)
  let parsed: URL
  try {
    parsed = new URL(verificationUrl)
  } catch {
    reject('verificationUrl is not a URL')
  }
  if (parsed.username || parsed.password) reject('verificationUrl must not include credentials')
  if (parsed.search || parsed.hash) reject('verificationUrl must not include query or fragment')
  if (parsed.origin !== trusted.origin) reject('verificationUrl must be a same-origin pairing page')
  if (parsed.pathname !== '/pair' && parsed.pathname !== '/pilot/nodes') {
    reject('verificationUrl must equal trusted origin plus /pair or /pilot/nodes')
  }
  const expected = `${trusted.origin}${parsed.pathname}`
  if (verificationUrl !== expected) {
    reject('verificationUrl must equal trusted origin plus /pair or /pilot/nodes')
  }
  return expected
}

export function urlContainsToken(url: string): boolean {
  return /dmb_|dmk_|dmd_|nodeToken|token=/i.test(url)
}
