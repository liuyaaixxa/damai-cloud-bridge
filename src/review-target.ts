/**
 * Read-only bootstrap review-target header. This is not an authorization or
 * execution credential. Values are never cached across requests.
 */

import { canonicalUuid } from './uuid.ts'

export const REVIEW_TARGET_REQUEST_HEADER = 'x-damai-review-target'
export const REVIEW_TARGET_REQUEST_VALUE = '1'
export const REVIEW_TARGET_RESPONSE_HEADER = 'x-damai-review-target'
export const REVIEW_SAFETY_MARGIN_MS = 30_000

let reviewNowForTest: (() => number) | null = null

export function reviewNowMs(): number {
  return reviewNowForTest ? reviewNowForTest() : Date.now()
}

export function setReviewNowForTest(next: (() => number) | null): void {
  reviewNowForTest = next
}

export type ReviewTargetHeader = {
  storeId: string
  taskId: string
  claimEpoch: number
  approvalId: string
  expiresAtUnixMs: number
}

function fail(message: string): never {
  throw Object.assign(new Error(message), { code: 'invalid_params' })
}

function parsePositiveSafeInt(value: string, label: string): number {
  if (!/^[1-9][0-9]*$/.test(value)) fail(`${label} is invalid`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) fail(`${label} is invalid`)
  return parsed
}

export function parseReviewTargetHeader(value: string | null | undefined): ReviewTargetHeader | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') fail('review target header is invalid')
  const parts = value.split('.')
  if (parts.length !== 6 || parts[0] !== 'v1') fail('review target header is invalid')
  const storeId = canonicalUuid(parts[1])
  const taskId = canonicalUuid(parts[2])
  const approvalId = canonicalUuid(parts[4])
  if (!storeId || !taskId || !approvalId) fail('review target header is invalid')
  return {
    storeId,
    taskId,
    claimEpoch: parsePositiveSafeInt(parts[3] ?? '', 'claimEpoch'),
    approvalId,
    expiresAtUnixMs: parsePositiveSafeInt(parts[5] ?? '', 'expiresAtUnixMs')
  }
}

export function reviewTargetExpired(expiresAtUnixMs: number, now = reviewNowMs()): boolean {
  return now >= expiresAtUnixMs - REVIEW_SAFETY_MARGIN_MS
}

export function formatReviewTargetHeader(target: ReviewTargetHeader): string {
  return `v1.${target.storeId}.${target.taskId}.${target.claimEpoch}.${target.approvalId}.${target.expiresAtUnixMs}`
}
