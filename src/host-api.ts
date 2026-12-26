export type HostApiVersion = { readonly major: number; readonly minor: number }

export const MIN_HOST_API: HostApiVersion = { major: 1, minor: 10 }

export function hostApiAtLeast(
  api: HostApiVersion | undefined,
  minimum: HostApiVersion = MIN_HOST_API
): boolean {
  if (!api || typeof api.major !== 'number' || typeof api.minor !== 'number') return false
  if (api.major > minimum.major) return true
  if (api.major < minimum.major) return false
  return api.minor >= minimum.minor
}

export function requireHostApi(api: HostApiVersion | undefined): void {
  if (hostApiAtLeast(api)) return
  throw Object.assign(new Error('需要 Host API 1.10 或更高版本。'), { code: 'unavailable' })
}
