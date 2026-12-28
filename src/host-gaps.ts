/** Host capabilities this release cannot perform. Reported to the coordinator, not shown as jargon in the panel. */
export const HOST_CAPABILITY_GAPS = [
  'Host API 1.10 has no Bot create interface; bootstrap records a provisioning plan and waits for local confirmation',
  'workspace:create, agent:launch, terminal:send, and terminal:read stay undeclared',
  'orca worktree ps is excluded from the CLI whitelist',
  'skill packages stay in the plugin private cache and are not written to a global skills directory',
  'agent.tool.before hard-deny is only guaranteed for Claude Code managed sessions',
  'this release has no real external write or execute path'
] as const

export function hostCapabilityGaps(): string[] {
  return [...HOST_CAPABILITY_GAPS]
}
