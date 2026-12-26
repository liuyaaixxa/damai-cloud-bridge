export type SessionRef = {
  terminalId?: string
  workspaceId: string | null
}

export type ManagedBinding = {
  taskId: string
  storeId: string
  nodeId: string
  claimEpoch: number
}

const managedSessions = new Map<string, true>()
const managedBindings = new Map<string, ManagedBinding>()

/** W1 keeps the managed-session entry closed. Production activate never opens it. */
let managedEntryEnabled = false

function terminalKey(terminalId: string): string {
  return `terminal:${terminalId}`
}

function workspaceKey(workspaceId: string): string {
  return `workspace:${workspaceId}`
}

function failClosed(message: string): never {
  throw Object.assign(new Error(message), { code: 'unavailable' })
}

export function isManagedEntryEnabled(): boolean {
  return managedEntryEnabled
}

export function disableManagedEntry(): void {
  managedEntryEnabled = false
  managedSessions.clear()
  managedBindings.clear()
}

/** Test-only. Production worker must not call this. */
export function enableManagedEntryForTest(): void {
  managedEntryEnabled = true
}

/** Open managed interception only after this plugin claims a cloud task. */
export function enableManagedDispatch(): void {
  managedEntryEnabled = true
}

function terminalRegistered(session: SessionRef): boolean {
  return Boolean(session.terminalId && managedSessions.has(terminalKey(session.terminalId)))
}

function workspaceRegistered(session: SessionRef): boolean {
  return Boolean(session.workspaceId && managedSessions.has(workspaceKey(session.workspaceId)))
}

/**
 * Host API 1.10 agent.tool.before may carry terminalId and workspaceId together.
 * Read both. A session is managed only when a registered identity matches.
 * Production claim registers workspaceId `task:{taskId}` and does not invent a terminal.
 */
export function isManagedSession(session: SessionRef): boolean {
  if (!managedEntryEnabled) return false
  const terminalHit = terminalRegistered(session)
  const workspaceHit = workspaceRegistered(session)
  if (session.terminalId && session.workspaceId) return terminalHit || workspaceHit
  if (session.terminalId) return terminalHit
  if (session.workspaceId) return workspaceHit
  return false
}

export function managedLookup(session: SessionRef): {
  terminalId: string | undefined
  workspaceId: string | null
  terminalHit: boolean
  workspaceHit: boolean
  managed: boolean
} {
  return {
    terminalId: session.terminalId,
    workspaceId: session.workspaceId,
    terminalHit: terminalRegistered(session),
    workspaceHit: workspaceRegistered(session),
    managed: isManagedSession(session)
  }
}

export function managedBindingFor(session: SessionRef): ManagedBinding | null {
  if (!isManagedSession(session)) return null
  if (session.workspaceId) {
    const bound = managedBindings.get(workspaceKey(session.workspaceId))
    if (bound) return bound
  }
  if (session.terminalId) {
    const bound = managedBindings.get(terminalKey(session.terminalId))
    if (bound) return bound
  }
  return null
}

export function registerManagedSession(session: SessionRef, binding?: ManagedBinding): void {
  if (!managedEntryEnabled) {
    failClosed('managed session entry is disabled')
  }
  if (session.terminalId) managedSessions.set(terminalKey(session.terminalId), true)
  if (session.workspaceId) managedSessions.set(workspaceKey(session.workspaceId), true)
  if (binding) {
    if (session.terminalId) managedBindings.set(terminalKey(session.terminalId), binding)
    if (session.workspaceId) managedBindings.set(workspaceKey(session.workspaceId), binding)
  }
}

function bindingMatches(current: ManagedBinding | undefined, expected: ManagedBinding): boolean {
  return Boolean(
    current &&
      current.taskId === expected.taskId &&
      current.storeId === expected.storeId &&
      current.nodeId === expected.nodeId &&
      current.claimEpoch === expected.claimEpoch
  )
}

/** Drop only this task and epoch. Neighbor registrations stay. */
export function unregisterManagedSession(session: SessionRef, binding: ManagedBinding): void {
  if (session.workspaceId) {
    const key = workspaceKey(session.workspaceId)
    if (bindingMatches(managedBindings.get(key), binding)) {
      managedSessions.delete(key)
      managedBindings.delete(key)
    }
  }
  if (session.terminalId) {
    const key = terminalKey(session.terminalId)
    if (bindingMatches(managedBindings.get(key), binding)) {
      managedSessions.delete(key)
      managedBindings.delete(key)
    }
  }
  if (managedSessions.size === 0) managedEntryEnabled = false
}

export function clearManagedSessions(): void {
  managedSessions.clear()
  managedBindings.clear()
}

export function managedSessionCount(): number {
  return managedSessions.size
}
