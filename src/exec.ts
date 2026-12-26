import { execFile } from 'node:child_process'
import { accessSync, constants, realpathSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

const BLOCKED_ENV = [
  'ORCA_ENVIRONMENT',
  'ORCA_PAIRING_CODE',
  'ORCA_TERMINAL_HANDLE',
  'ORCA_CLI_COMMAND',
  'ORCA_SESSION_ID'
] as const

export type TrustedExec = (
  file: string,
  args: readonly string[],
  options: { shell: false; stdin?: string; timeout?: number; maxBuffer?: number }
) => Promise<string>

function reject(reason: string): never {
  throw Object.assign(new Error(reason), { code: 'unavailable' })
}

/** Child processes must not inherit session, pairing, or PATH lookup state. */
export function trustedChildEnv(): NodeJS.ProcessEnv {
  return { LANG: 'C', LC_ALL: 'C' }
}

export function inheritedChildEnvHasBlockedKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return BLOCKED_ENV.filter((key) => typeof env[key] === 'string' && env[key] !== '')
}

export function verifyTrustedExecutable(path: string, label: string): string {
  if (typeof path !== 'string' || path.trim().length === 0) reject(`${label} is missing`)
  const value = path.trim()
  if (!isAbsolute(value) || value.includes('\0') || value.includes('\n') || value.includes('..')) {
    reject(`${label} is not a trusted absolute path`)
  }
  let real = ''
  try {
    real = realpathSync(value)
  } catch {
    reject(`${label} realpath failed`)
  }
  if (!isAbsolute(real) || real.includes('\0') || real.includes('..')) reject(`${label} realpath escaped`)
  let stat
  try {
    stat = statSync(real)
  } catch {
    reject(`${label} is missing`)
  }
  if (!stat.isFile()) reject(`${label} is not a file`)
  try {
    accessSync(real, constants.X_OK)
  } catch {
    reject(`${label} is not executable`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && stat.uid !== uid && stat.uid !== 0) reject(`${label} owner is not trusted`)
  return real
}

/**
 * Resolve the Orca CLI executable without hardcoded host paths.
 * Prefers an explicit absolute path exposed by the host process, then searches PATH,
 * and verifies owner, permissions and realpath before use.
 */
export function resolveOrcaCliPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = String(env.ORCA_CLI_PATH ?? env.ORCA_CLI_COMMAND ?? '').trim()
  if (explicit) return verifyTrustedExecutable(explicit, 'orca cli')
  for (const dir of String(env.PATH ?? '').split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, 'orca')
    try {
      return verifyTrustedExecutable(candidate, 'orca cli')
    } catch {
      // Try the next PATH entry.
    }
  }
  reject('orca cli is not available')
}

export async function runTrustedExec(
  file: string,
  args: readonly string[],
  options: { shell: false; stdin?: string; timeout?: number; maxBuffer?: number }
): Promise<string> {
  return await new Promise<string>((resolve, rejectPromise) => {
    const child = execFile(
      file,
      [...args],
      {
        shell: false,
        timeout: options.timeout ?? 15_000,
        maxBuffer: options.maxBuffer ?? 1_048_576,
        env: trustedChildEnv()
      },
      (error: Error | null, stdout: string | Buffer) => {
        if (error) rejectPromise(error)
        else resolve(String(stdout ?? ''))
      }
    )
    if (options.stdin) child.stdin?.end(options.stdin)
  })
}
