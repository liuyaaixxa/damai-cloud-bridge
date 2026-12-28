import { spawn as nodeSpawn } from 'node:child_process'

/**
 * Native system clipboard writer for the trusted Node worker process.
 *
 * Orca's panel iframe runs in a sandbox without clipboard permission, so the
 * worker writes the OS clipboard directly. The payload is NEVER placed in argv:
 * it is streamed only through `child.stdin.end(text, 'utf8')`.
 */
export type ClipboardSpawnOptions = {
  shell: false
  stdio: ['pipe', 'ignore', 'pipe']
}

export type ClipboardStdin = {
  end(chunk?: string, encoding?: BufferEncoding): unknown
  on?(event: string, listener: (...args: unknown[]) => void): unknown
}

export type ClipboardChild = {
  stdin: ClipboardStdin | null
  stderr?: { on?(event: string, listener: (...args: unknown[]) => void): unknown } | null
  on(event: string, listener: (...args: unknown[]) => void): unknown
  kill?(signal?: string): unknown
}

export type ClipboardSpawnFn = (
  command: string,
  args: readonly string[],
  options: ClipboardSpawnOptions
) => ClipboardChild

export type WriteSystemClipboardOptions = {
  platform?: NodeJS.Platform | string
  spawn?: ClipboardSpawnFn
  spawnImpl?: ClipboardSpawnFn
  timeoutMs?: number
}

type ClipboardCandidate = { command: string; args: string[] }

const DEFAULT_TIMEOUT_MS = 3000

function candidatesForPlatform(platform: string): ClipboardCandidate[] {
  if (platform === 'darwin') return [{ command: '/usr/bin/pbcopy', args: [] }]
  if (platform === 'win32') return [{ command: 'clip', args: [] }]
  return [
    { command: 'wl-copy', args: [] },
    { command: 'xclip', args: ['-selection', 'clipboard'] },
    { command: 'xsel', args: ['--clipboard', '--input'] }
  ]
}

function runClipboardWriter(
  spawnFn: ClipboardSpawnFn,
  candidate: ClipboardCandidate,
  text: string,
  timeoutMs: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    let child: ClipboardChild
    try {
      child = spawnFn(candidate.command, [...candidate.args], {
        shell: false,
        stdio: ['pipe', 'ignore', 'pipe']
      })
    } catch (error) {
      reject(error)
      return
    }
    try {
      child.stderr?.on?.('data', () => undefined)
    } catch {
      // stderr consumption is best-effort only.
    }
    const timer = setTimeout(() => {
      try {
        child.kill?.('SIGKILL')
      } catch {
        // ignore kill failure on exited child
      }
      finish(() =>
        reject(Object.assign(new Error('clipboard_write_timeout'), { code: 'clipboard_timeout' }))
      )
    }, timeoutMs)
    ;(timer as { unref?: () => void } | undefined)?.unref?.()
    child.on('error', (error) => {
      finish(() => reject(error instanceof Error ? error : new Error('clipboard_write_failed')))
    })
    child.on('close', (code, signal) => {
      if (code === 0) {
        finish(() => resolve())
        return
      }
      finish(() =>
        reject(
          Object.assign(new Error(`clipboard_write_failed:${String(code ?? signal ?? 'unknown')}`), {
            code: 'clipboard_write_failed'
          })
        )
      )
    })
    try {
      const stdin = child.stdin
      if (!stdin || typeof stdin.end !== 'function') {
        throw Object.assign(new Error('clipboard_stdin_unavailable'), { code: 'clipboard_write_failed' })
      }
      stdin.on?.('error', () => undefined)
      stdin.end(text, 'utf8')
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error('clipboard_write_failed')))
    }
  })
}

/**
 * Write text to the OS clipboard via a fixed executable + fixed argv list.
 * The text goes exclusively through stdin with a hard 3000ms timeout.
 */
export async function writeSystemClipboard(
  text: string,
  options: WriteSystemClipboardOptions | ClipboardSpawnFn = {}
): Promise<void> {
  if (typeof text !== 'string') {
    throw Object.assign(new Error('clipboard_text_invalid'), { code: 'invalid_params' })
  }
  const normalized = typeof options === 'function' ? { spawn: options } : options
  const platform = normalized.platform ?? process.platform
  const spawnFn =
    normalized.spawn ??
    normalized.spawnImpl ??
    (nodeSpawn as unknown as ClipboardSpawnFn)
  const timeoutMs =
    typeof normalized.timeoutMs === 'number' && Number.isFinite(normalized.timeoutMs) && normalized.timeoutMs > 0
      ? normalized.timeoutMs
      : DEFAULT_TIMEOUT_MS
  const candidates = candidatesForPlatform(platform)
  let lastError: unknown = null
  for (const candidate of candidates) {
    try {
      await runClipboardWriter(spawnFn, candidate, text, timeoutMs)
      return
    } catch (error) {
      lastError = error
      if (platform === 'darwin' || platform === 'win32') break
    }
  }
  throw lastError instanceof Error
    ? lastError
    : Object.assign(new Error('clipboard_write_failed'), { code: 'clipboard_write_failed' })
}

type ClipboardWriter = (text: string) => Promise<void>

let clipboardWriterOverride: ClipboardWriter | null = null

/** Test-only hook: inject a mock clipboard writer (pass null to restore). */
export function setClipboardWriterForTest(writer: ClipboardWriter | null): void {
  clipboardWriterOverride = typeof writer === 'function' ? writer : null
}

/** Write clipboard text through the injected test writer or the real OS writer. */
export async function writeClipboardText(text: string): Promise<void> {
  if (clipboardWriterOverride) {
    await clipboardWriterOverride(text)
    return
  }
  await writeSystemClipboard(text)
}
