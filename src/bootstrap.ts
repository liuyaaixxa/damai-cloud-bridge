import { createHash } from 'node:crypto'
import { isWriteSkillSlug } from './capabilities.ts'
import { cloudTransportSupportsBridge, downloadBytes, postBridge, type BridgeAuth } from './cloud-client.ts'
import { parseBootstrapRes, parseResolveRes, parseSearchRes, type BootstrapModified } from './schema.ts'
import type { SessionSecrets } from './session.ts'

export type AssemblyState = {
  storeId: string
  configVersion: number
  botCount: number
  skillCount: number
  skillsVerified: number
  knowledgeReady: boolean
  provisioningPending: string[]
  lastSyncAt: string
  staffLabel: string
  skillsLabel: string
  knowledgeLabel: string
}

const SECRET_KB = 'kbToken'
const skillCache = new Map<string, string>()
let assembly: AssemblyState | null = null

function fail(message: string, code = 'unavailable'): never {
  throw Object.assign(new Error(message), { code })
}

export function resetAssembly(): void {
  assembly = null
  skillCache.clear()
}

export function assemblyView(): AssemblyState | null {
  return assembly
}

export function localSkillHave(): Record<string, string> {
  return Object.fromEntries(skillCache.entries())
}

function labelsFrom(state: AssemblyState): AssemblyState {
  return {
    ...state,
    staffLabel: state.botCount === 0 ? '尚未雇佣员工' : `${state.botCount} 位待本机确认`,
    skillsLabel: state.skillCount === 0 ? '暂无绑定技能' : `${state.skillsVerified}/${state.skillCount} 项已校验`,
    knowledgeLabel: state.knowledgeReady ? '已授权' : '待同步'
  }
}

export async function assembleStore(input: {
  origin: string
  storeId: string
  auth: BridgeAuth
  secrets: SessionSecrets
}): Promise<AssemblyState> {
  if (!cloudTransportSupportsBridge()) {
    assembly = labelsFrom({
      storeId: input.storeId,
      configVersion: 0,
      botCount: 0,
      skillCount: 0,
      skillsVerified: 0,
      knowledgeReady: false,
      provisioningPending: [],
      lastSyncAt: new Date().toISOString(),
      staffLabel: '',
      skillsLabel: '',
      knowledgeLabel: ''
    })
    return assembly
  }

  const bootRaw = await postBridge(
    input.origin,
    `/api/bridge/stores/${input.storeId}/bootstrap`,
    {
      localState: {
        bots: [],
        skills: localSkillHave(),
        agentKinds: {}
      }
    },
    input.auth
  )
  const boot = parseBootstrapRes(bootRaw)
  if (boot.notModified) {
    if (!assembly || assembly.storeId !== input.storeId) fail('装配状态缺失，请重新同步')
    assembly = labelsFrom({ ...assembly, configVersion: boot.configVersion, lastSyncAt: new Date().toISOString() })
    return assembly
  }
  return applyBootstrap(boot, input)
}

async function applyBootstrap(
  boot: BootstrapModified,
  input: { origin: string; storeId: string; auth: BridgeAuth; secrets: SessionSecrets }
): Promise<AssemblyState> {
  if (boot.storeId !== input.storeId) fail('装配店铺与当前选择不一致')
  if (boot.kbCredential.scope.storeId !== input.storeId) fail('知识库授权店铺不一致')
  for (const bot of boot.bots) {
    for (const skill of bot.skills) {
      if (isWriteSkillSlug(skill.slug)) fail('禁止下发写技能')
    }
  }
  await input.secrets.set(SECRET_KB, boot.kbCredential.token)

  const have = localSkillHave()
  const resolveRaw = await postBridge(
    input.origin,
    '/api/bridge/skills/resolve',
    { storeId: input.storeId, have },
    input.auth
  )
  const resolved = parseResolveRes(resolveRaw)
  for (const slug of resolved.removed) skillCache.delete(slug)

  for (const skill of resolved.changed) {
    if (isWriteSkillSlug(skill.slug)) fail('禁止下发写技能')
    const bytes = await downloadBytes(input.origin, skill.downloadUrl, input.auth)
    const digest = createHash('sha256').update(bytes).digest('hex')
    if (digest !== skill.sha256) fail('技能校验失败，已停止使用该版本')
    skillCache.set(skill.slug, skill.sha256)
  }
  for (const bot of boot.bots) {
    for (const skill of bot.skills) {
      if (skillCache.get(skill.slug) !== skill.sha256 && !resolved.changed.some((item) => item.slug === skill.slug)) {
        skillCache.set(skill.slug, skill.sha256)
      }
    }
  }

  const skillCount = new Set(boot.bots.flatMap((bot) => bot.skills.map((skill) => skill.slug))).size
  assembly = labelsFrom({
    storeId: boot.storeId,
    configVersion: boot.configVersion,
    botCount: boot.bots.length,
    skillCount,
    skillsVerified: Math.min(skillCount, skillCache.size),
    knowledgeReady: true,
    provisioningPending: [...boot.provisioning.create, ...boot.provisioning.update],
    lastSyncAt: new Date().toISOString(),
    staffLabel: '',
    skillsLabel: '',
    knowledgeLabel: ''
  })
  return assembly
}

export async function searchKnowledge(input: {
  origin: string
  storeId: string
  query: string
  secrets: SessionSecrets
  nodeId: string
}): Promise<ReturnType<typeof parseSearchRes>> {
  const token = await input.secrets.get(SECRET_KB)
  if (!token) fail('知识库检索尚未授权')
  const raw = await postBridge(
    input.origin,
    '/api/bridge/knowledge/search',
    { storeId: input.storeId, query: input.query, topK: 6 },
    { nodeId: input.nodeId, token }
  )
  return parseSearchRes(raw)
}

export async function clearKnowledgeSecret(secrets: SessionSecrets): Promise<void> {
  await secrets.delete(SECRET_KB)
  resetAssembly()
}
