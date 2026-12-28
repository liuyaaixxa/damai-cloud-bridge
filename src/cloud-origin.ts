const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** Default public SaaS origin preconfigured for every customer install. */
export const DEFAULT_CLOUD_URL = 'https://damai.fckvip.cn'

export type CloudOrigin = {
  origin: string
  protocol: 'https:' | 'http:'
  hostname: string
  port: string
}

function rejectOrigin(message: string): never {
  throw Object.assign(new Error(message), { code: 'invalid_params' })
}

export function resolveCloudOrigin(cloudUrl: string, cloudPort?: number | string | null): CloudOrigin {
  if (typeof cloudUrl !== 'string' || cloudUrl.trim() === '') {
    rejectOrigin('cloudUrl is required')
  }
  if (cloudUrl.length > 300) rejectOrigin('cloudUrl is too long')
  if (cloudUrl.includes('\\') || cloudUrl.includes('%') || cloudUrl.includes('@')) {
    rejectOrigin('cloudUrl encoding or credentials are not allowed')
  }
  if (cloudUrl.includes('?') || cloudUrl.includes('#')) {
    rejectOrigin('cloudUrl must not include query or fragment')
  }
  if (/\s/.test(cloudUrl)) rejectOrigin('cloudUrl must not include whitespace')

  let parsed: URL
  try {
    parsed = new URL(cloudUrl)
  } catch {
    rejectOrigin('cloudUrl is not a URL')
  }
  if (parsed.username || parsed.password) {
    rejectOrigin('cloudUrl must not include credentials')
  }
  if (parsed.search || parsed.hash) {
    rejectOrigin('cloudUrl must not include query or fragment')
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    rejectOrigin('cloudUrl must not include a path')
  }
  const host = parsed.hostname
  const loopback = LOOPBACK_HOSTS.has(host)
  if (parsed.protocol === 'https:') {
    // ok: any public or private HTTPS endpoint
  } else if (parsed.protocol === 'http:' && loopback) {
    // ok: local loopback debugging only
  } else {
    rejectOrigin('cloudUrl must be https, or http on loopback')
  }

  const settingPort =
    cloudPort === undefined || cloudPort === null || cloudPort === ''
      ? undefined
      : String(cloudPort)
  const port = parsed.port || settingPort || (parsed.protocol === 'https:' ? '443' : '80')
  if (!/^[0-9]{1,5}$/.test(port)) {
    rejectOrigin('cloud port is invalid')
  }

  const defaultPort = parsed.protocol === 'https:' ? '443' : '80'
  const origin =
    port === defaultPort ? `${parsed.protocol}//${host}` : `${parsed.protocol}//${host}:${port}`
  return { origin, protocol: parsed.protocol as 'https:' | 'http:', hostname: host, port }
}

export function isLoopbackHost(hostname: string): boolean {
  return LOOPBACK_HOSTS.has(hostname)
}
