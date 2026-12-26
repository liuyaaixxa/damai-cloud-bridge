import { createHash } from 'node:crypto'
import { isWriteSkillSlug } from './capabilities.ts'
import {
  cloudTransportSupportsBridge,
  cloudTransportSupportsBridgeV2,
  downloadBytes,
  postBridge,
  postBridgeV2,
  type BridgeAuth
} from './cloud-client.ts'
import {
  parseBootstrapRes,
  parseBootstrapResV2,
  parseResolveRes,
  parseResolveResV2,
  parseSearchRes,
  type BootstrapModified,
  type BootstrapRes,
  type ResolveRes,
  type ResolveResV2,
  type TeamBotManifestItem
} from './schema.ts'
import {
  clearTeamSkillContents,
  getTeamSkillContents,
  inspectLocalTeam,
  mountSkills,
  resetTeamState,
  setTeamManifest,
  setTeamSkillContent,
  type LocalTeamInspection
} from './team.ts'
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
  localMatchedCount?: number
  cloudBotCount?: number
  mountedSkillCount?: number
  expectedSkillMountCount?: number
}

const SECRET_KB = 'kbToken'
const skillCache = new Map<string, string>()
let assembly: AssemblyState | null = null

function fail(message: string, code = 'unavailable'): never {
  throw Object.assign(new Error(message), { code })
}

function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex')
}

export function resetAssembly(): void {
  assembly = null
  skillCache.clear()
  resetTeamState()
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

function honestLabels(inspection: LocalTeamInspection): { staffLabel: string; skillsLabel: string } {
  const matched = inspection.localMatchedCount
  const cloud = inspection.cloudBotCount
  const mounted = inspection.mountedSkillCount
  const expected = inspection.expectedSkillMountCount
  if (matched < cloud) {
    return {
      staffLabel: `本机已就位 ${matched} / ${cloud} 席 · 待同步 ${cloud - matched} 席`,
      skillsLabel: expected > 0 ? `已挂载 ${mounted} / ${expected} 项（待补挂）` : '待同步'
    }
  }
  if (mounted < expected) {
    return {
      staffLabel: `${matched} / ${cloud} 位本机已就位`,
      skillsLabel: `已挂载 ${mounted} / ${expected} 项（待补挂）`
    }
  }
  return {
    staffLabel: `${matched} / ${cloud} 位本机已就绪`,
    skillsLabel: `${mounted} / ${expected} 项技能已落盘挂载`
  }
}

function slugifyStoreName(name: string, storeId: string): string {
  const clean = String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return clean.length >= 2 ? clean : `store-${storeId.slice(0, 8)}`
}

function extractSkillMdFromBundle(bytes: Uint8Array): { skillMd: string; skillMdSha256: string } | null {
  const buf = Buffer.from(bytes)
  const text = buf.toString('utf8')
  if (buf.length <= 262_144 && (text.startsWith('---\n') || text.startsWith('---\r\n'))) {
    return { skillMd: text, skillMdSha256: sha256Hex(buf) }
  }
  if (buf.length >= 1024 && buf.subarray(257, 262).toString('ascii') === 'ustar') {
    let offset = 0
    while (offset + 512 <= buf.length) {
      const header = buf.subarray(offset, offset + 512)
      if (header.every((byte) => byte === 0)) break
      const name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '')
      const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '')
      const entryPath = prefix ? `${prefix}/${name}` : name
      const rawSize = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim()
      const size = rawSize === '' ? 0 : Number.parseInt(rawSize, 8)
      if (!Number.isFinite(size) || size < 0 || offset + 512 + size > buf.length) break
      const data = buf.subarray(offset + 512, offset + 512 + size)
      if (entryPath === 'SKILL.md' && data.length > 0 && data.length <= 262_144) {
        return { skillMd: data.toString('utf8'), skillMdSha256: sha256Hex(data) }
      }
      offset += 512 + Math.ceil(size / 512) * 512
    }
  }
  if (buf.length > 0 && buf.length <= 262_144 && text.includes('name:')) {
    return { skillMd: text, skillMdSha256: sha256Hex(buf) }
  }
  return null
}

function applySkillContent(skill: ResolveRes['changed'][number], bytes?: Uint8Array): void {
  if (skill.skillMd && skill.skillMdSha256) {
    const mdSha = sha256Hex(Buffer.from(skill.skillMd, 'utf8'))
    if (mdSha !== skill.skillMdSha256) fail('技能校验失败，已停止使用该版本')
    setTeamSkillContent(skill.slug, {
      skillMd: skill.skillMd,
      skillMdSha256: skill.skillMdSha256,
      bundleSha256: skill.sha256
    })
    return
  }
  if (!bytes) return
  const extracted = extractSkillMdFromBundle(bytes)
  if (extracted) {
    setTeamSkillContent(skill.slug, {
      skillMd: extracted.skillMd,
      skillMdSha256: extracted.skillMdSha256,
      bundleSha256: skill.sha256
    })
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

  const localState = {
    bots: [],
    skills: localSkillHave(),
    agentKinds: {}
  }
  let boot: BootstrapRes | null = null
  let teamManifest: TeamBotManifestItem[] = []
  let usedV2 = false
  if (cloudTransportSupportsBridgeV2()) {
    try {
      const rawV2 = await postBridgeV2(
        input.origin,
        `/api/bridge/v2/stores/${input.storeId}/bootstrap`,
        { localState },
        input.auth
      )
      const parsedV2 = parseBootstrapResV2(rawV2, input.storeId)
      boot = parsedV2.result
      teamManifest = parsedV2.teamManifest
      usedV2 = true
    } catch {
      boot = null
    }
  }
  if (!boot) {
    const bootRaw = await postBridge(
      input.origin,
      `/api/bridge/stores/${input.storeId}/bootstrap`,
      { localState },
      input.auth
    )
    boot = parseBootstrapRes(bootRaw)
    teamManifest = []
    usedV2 = false
  }
  if (boot.notModified) {
    if (!assembly || assembly.storeId !== input.storeId) fail('装配状态缺失，请重新同步')
    assembly = labelsFrom({ ...assembly, configVersion: boot.configVersion, lastSyncAt: new Date().toISOString() })
    return assembly
  }
  return applyBootstrap(boot, { ...input, teamManifest, usedV2 })
}

async function applyBootstrap(
  boot: BootstrapModified,
  input: {
    origin: string
    storeId: string
    auth: BridgeAuth
    secrets: SessionSecrets
    teamManifest: TeamBotManifestItem[]
    usedV2: boolean
  }
): Promise<AssemblyState> {
  if (boot.storeId !== input.storeId) fail('装配店铺与当前选择不一致')
  if (boot.kbCredential.scope.storeId !== input.storeId) fail('知识库授权店铺不一致')
  for (const bot of boot.bots) {
    for (const skill of bot.skills) {
      if (isWriteSkillSlug(skill.slug)) fail('禁止下发写技能')
    }
  }
  await input.secrets.set(SECRET_KB, boot.kbCredential.token)

  const previousStoreId = assembly?.storeId
  if (input.teamManifest.length > 0) {
    if (previousStoreId && previousStoreId !== boot.storeId) clearTeamSkillContents()
    setTeamManifest(input.teamManifest, slugifyStoreName(boot.store.name, boot.storeId))
  } else {
    setTeamManifest([])
    clearTeamSkillContents()
  }

  const have = localSkillHave()
  let resolved: ResolveRes | null = null
  let v2Resolved: ResolveResV2 | null = null
  if (cloudTransportSupportsBridgeV2()) {
    try {
      const rawResolveV2 = await postBridgeV2(
        input.origin,
        '/api/bridge/v2/skills/resolve',
        { storeId: input.storeId, have, includeFiles: false },
        input.auth
      )
      v2Resolved = parseResolveResV2(rawResolveV2)
      resolved = {
        changed: v2Resolved.changed,
        removed: v2Resolved.removed.map((item) => item.slug),
        unchanged: v2Resolved.unchanged
      }
    } catch {
      v2Resolved = null
    }
  }
  if (!resolved) {
    const resolveRaw = await postBridge(
      input.origin,
      '/api/bridge/skills/resolve',
      { storeId: input.storeId, have },
      input.auth
    )
    resolved = parseResolveRes(resolveRaw)
  }
  for (const slug of resolved.removed) skillCache.delete(slug)

  for (const skill of resolved.changed) {
    if (isWriteSkillSlug(skill.slug)) fail('禁止下发写技能')
    if (skill.skillMd && skill.skillMdSha256) {
      applySkillContent(skill)
      skillCache.set(skill.slug, skill.sha256)
    } else {
      const bytes = await downloadBytes(input.origin, skill.downloadUrl, input.auth)
      const digest = sha256Hex(bytes)
      if (digest !== skill.sha256) fail('技能校验失败，已停止使用该版本')
      applySkillContent(skill, bytes)
      skillCache.set(skill.slug, skill.sha256)
    }
  }
  for (const bot of boot.bots) {
    for (const skill of bot.skills) {
      if (skillCache.get(skill.slug) !== skill.sha256 && !resolved.changed.some((item) => item.slug === skill.slug)) {
        skillCache.set(skill.slug, skill.sha256)
      }
    }
  }

  let teamInspection: LocalTeamInspection | null = null
  if (input.teamManifest.length > 0) {
    teamInspection = await inspectLocalTeam(input.teamManifest)
    if (
      teamInspection.missingBots.length === 0 &&
      teamInspection.mountedSkillCount < teamInspection.expectedSkillMountCount
    ) {
      try {
        const mounted = await mountSkills(input.teamManifest, getTeamSkillContents())
        teamInspection = mounted.inspection
      } catch {
        // A refused mount stays visible in the next inspection; sync itself still reports honestly.
      }
    }
  }

  const skillCount = new Set(boot.bots.flatMap((bot) => bot.skills.map((skill) => skill.slug))).size
  const base = labelsFrom({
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
  if (teamInspection) {
    const labels = honestLabels(teamInspection)
    assembly = {
      ...base,
      ...labels,
      localMatchedCount: teamInspection.localMatchedCount,
      cloudBotCount: teamInspection.cloudBotCount,
      mountedSkillCount: teamInspection.mountedSkillCount,
      expectedSkillMountCount: teamInspection.expectedSkillMountCount
    }
  } else {
    assembly = base
  }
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

export { inspectLocalTeam, mountSkills, syncBots } from './team.ts'
export type { LocalTeamInspection } from './team.ts'
