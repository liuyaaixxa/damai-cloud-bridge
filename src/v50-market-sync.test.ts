import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { CloudTeamSeat, CloudTeamSkill, CloudTeamSnapshot } from './schema.ts'
import { parseTeamSnapshot } from './schema.ts'
import { parseServerFrame } from './frames.ts'
import {
  applyTeamSnapshot,
  buildOfficialMarketPublishPayload,
  buildOwnerSyncInstruction,
  collectLocalChangesForPush,
  inspectLocalTeam,
  hydrateLocalSouls,
  inspectLocalChanges,
  inspectLocalMarket,
  OFFICIAL_MARKET_SEAT_META,
  reconcilePushedLocalSouls,
  resetTeamState,
  resolveSoulConflictLocally,
  setLastSyncedSoulShas,
  getLastSyncedSoulShas,
  getKeptLocalSoulShas,
  setTeamCliRunnerForTest
} from './team.ts'
import {
  OFFICIAL_CLIENT_SKILL_SLUGS,
  sanitizeAndGateReadOnlySkill,
  sanitizeMarketText,
  scanLocalPayloadPrivacy
} from './sanitizer.ts'

const DEMO_STORE = 'ACME_DEMO_SHOP'
const DEMO_WORKSPACE = 'demo-workspace'
const DEMO_LEAD = 'DemoLead'
const DEMO_CLIENT_GROUP = 'Demo Client Group'
const DEMO_INTERNAL_GROUP = 'Demo Internal Group'
const DEMO_REPLACEMENTS = {
  [DEMO_STORE]: '{{store_name}}',
  [DEMO_WORKSPACE]: '{{workspace_slug}}',
  [DEMO_CLIENT_GROUP]: '{{client_group_name}}',
  [DEMO_INTERNAL_GROUP]: '{{internal_group_name}}',
  [DEMO_LEAD]: '店铺主理人'
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function skillMd(slug: string, title = slug): string {
  return `---\nname: ${slug}\ndescription: "${title} 只读岗位技能"\n---\n\n# ${title}\n\n仅作只读核对，不执行外部写入。\n`
}

function makeSkill(slug: string, title = slug): CloudTeamSkill {
  const content = skillMd(slug, title)
  return {
    slug,
    title,
    summary: `${title} 只读说明`,
    version: '1.0.0',
    sha256: sha256(content),
    skillMd: content,
    sizeBytes: Buffer.byteLength(content, 'utf8'),
    source: 'official_market'
  }
}

function makeSeat(input: {
  slug: string
  name: string
  displayName?: string
  soul?: string
  skills?: CloudTeamSkill[]
  isRequired?: boolean
  isStarter5?: boolean
  storeName?: string
}): CloudTeamSeat {
  const displayName = input.displayName ?? input.name
  const effectiveSoulMarkdown = input.soul ?? `# ${input.name}\n\n${'负责店铺只读核对与交付复核，保持四维职责边界清晰。'.repeat(12)}\n\n## How I work\n\n1. **主要负责什么**：负责对客 13 席店铺只读巡岗。\n2. **核心交付是什么**：交付带证据的只读报告。\n3. **汇报对象**：统一向 大麦 CEO 汇报。\n4. **目前不做什么**：不执行外部写入。\n\n## Never\n\n- Change anything until my owner says I can. I start by reading and reporting only.\n`
  const skills = input.skills ?? []
  return {
    id: '00000000-0000-4000-8000-000000000001',
    slug: input.slug,
    name: input.name,
    displayName,
    roleGroup: input.slug === 'ceo' ? '统筹' : '运营',
    summary: `${input.name} 只读职责`,
    purposeSummary: `${input.name} 负责只读核对。`,
    watchesSummary: '持续监测店铺经营与内容风险。',
    doesSummary: '输出只读报告与待补清单。',
    reportsSummary: '统一向 大麦 CEO 汇报。',
    effectiveSoulMarkdown,
    soulMarkdown: effectiveSoulMarkdown,
    storeSoulAppendix: '',
    soulSha256: sha256(effectiveSoulMarkdown),
    soulVersion: '1.0.0',
    skillSlugs: skills.map((skill) => skill.slug),
    skills,
    sourceKind: 'official_market',
    marketPackSlug: 'tts-us-13-standard',
    marketPackVersion: '1.0.0',
    sortOrder: 1,
    tierGroup: input.slug === 'ceo' ? 'core' : 'operations',
    defaultAgent: 'antigravity',
    isRequired: input.isRequired === true,
    isStarter5: input.isStarter5 === true,
    isEnabled: true
  }
}

function makeSnapshot(seats: CloudTeamSeat[]): CloudTeamSnapshot {
  return parseTeamSnapshot({
    storeId: '11111111-1111-4111-8111-111111111111',
    storeName: '示例店铺',
    storeSlug: 'demo-store',
    marketplaceRegion: 'US',
    workspaceSlug: 'demo-store',
    clientGroupName: '示例企业客户运营群',
    internalGroupName: '示例企业内部协作群',
    packSlug: 'tts-us-13-standard',
    packVersion: '1.0.0',
    packName: 'TikTok Shop 美区全托管 13 席标准战队',
    seats,
    allStoreBotNames: seats.map((seat) => seat.name),
    generatedAt: new Date().toISOString()
  })
}

async function tempHome(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'damai-v50-team-'))
}

async function writeBot(home: string, dir: string, name: string, soul?: string, skills: Record<string, string> = {}): Promise<string> {
  const botDir = path.join(home, '.orca', 'bots', dir)
  await fs.mkdir(botDir, { recursive: true })
  const id = `11111111-1111-4111-8111-${sha256(`v50:${dir}`).slice(0, 12)}`
  await fs.writeFile(path.join(botDir, 'bot.json'), JSON.stringify({ id, name, agent: 'antigravity' }), 'utf8')
  await fs.writeFile(path.join(botDir, 'AGENTS.md'), 'orchestration kernel file', 'utf8')
  await fs.writeFile(path.join(botDir, 'CLAUDE.md'), 'kernel', 'utf8')
  await fs.writeFile(path.join(botDir, 'MEMORY.md'), 'kernel memory', 'utf8')
  if (soul !== undefined) await fs.writeFile(path.join(botDir, 'SOUL.md'), soul, 'utf8')
  for (const [slug, content] of Object.entries(skills)) {
    const dirPath = path.join(botDir, 'skills', slug)
    await fs.mkdir(dirPath, { recursive: true })
    await fs.writeFile(path.join(dirPath, 'SKILL.md'), content, 'utf8')
  }
  return botDir
}

async function withHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = await tempHome()
  // Pass homeDir explicitly to every function under test; never mutate shared
  // process.env.HOME because node:test runs files concurrently in one process.
  // Fake CLI mounts the real production argv path and returns the live registry
  // built from this temp home's bot.json ids.
  setTeamCliRunnerForTest(async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      const botsDir = path.join(home, '.orca', 'bots')
      const entries = await fs.readdir(botsDir).catch(() => [] as string[])
      const bots: { id: string; name: string }[] = []
      for (const entry of entries.sort()) {
        try {
          const parsed = JSON.parse(await fs.readFile(path.join(botsDir, entry, 'bot.json'), 'utf8')) as { id?: string; name?: string }
          if (typeof parsed.id === 'string' && typeof parsed.name === 'string') bots.push({ id: parsed.id, name: parsed.name })
        } catch {
          // ignore non-bot dirs
        }
      }
      return JSON.stringify({ ok: true, result: { bots } })
    }
    return JSON.stringify({ ok: true })
  })
  try {
    await fn(home)
  } finally {
    resetTeamState()
    setTeamCliRunnerForTest(null)
    await fs.rm(home, { recursive: true, force: true })
  }
}

test('sanitizer parametrizes synthetic tokens from external map and gates read-only skill markdown', async () => {
  const hostRoot = '/' + 'Users' + '/'
  const email = ['ops', 'example.test'].join(String.fromCodePoint(64))
  const expectedIp = ['198', '51', '100', '20'].join('.')
  const ip = expectedIp + ':8080'
  const source = `${DEMO_STORE} 店铺使用 跟进 \`${DEMO_WORKSPACE}\`（及 \`${DEMO_WORKSPACE}\` 工作区），客户群「${DEMO_CLIENT_GROUP}」，内部微信群「${DEMO_INTERNAL_GROUP}」，联系人 ${DEMO_LEAD}，路径 ${hostRoot}demo/orca/workspaces/${DEMO_WORKSPACE}/scripts/a.py，邮箱 ${email}，地址 ${ip}，文档 https://docs.example.test/doc`
  const sanitized = sanitizeMarketText(source, { customReplacements: DEMO_REPLACEMENTS })
  assert.equal(sanitized.includes('{{store_name}}'), true)
  assert.equal(sanitized.includes('{{workspace_slug}}'), true)
  assert.equal(sanitized.includes('{{client_group_name}}'), true)
  assert.equal(sanitized.includes('{{internal_group_name}}'), true)
  assert.equal(sanitized.includes('店铺主理人'), true)
  assert.equal(sanitized.includes(DEMO_STORE), false)
  assert.equal(sanitized.includes(hostRoot), false)
  assert.equal(sanitized.includes(email), false)
  assert.equal(sanitized.includes(expectedIp), false)
  assert.equal(sanitized.includes('https://docs.example.test/doc'), false)
  assert.equal(sanitizeMarketText('客户群「X」 内部群「Y」', { customReplacements: [] }).includes('客户群「{{client_group_name}}」'), true)
  assert.equal(scanLocalPayloadPrivacy([sanitized], { denyTerms: [DEMO_STORE, DEMO_LEAD, hostRoot] }).clean, true)
  assert.equal(scanLocalPayloadPrivacy([sanitized], { denyTerms: [DEMO_STORE, DEMO_LEAD, hostRoot] }).label, 'PASS · 0 凭据泄漏')

  // 0600 out-of-band map file and env JSON are supported; insecure mode is ignored.
  const home = await tempHome()
  try {
    const dir = path.join(home, '.damai-cloud-bridge')
    await fs.mkdir(dir, { recursive: true })
    const mapFile = path.join(dir, 'market-publish-map.json')
    await fs.writeFile(mapFile, JSON.stringify({ [DEMO_STORE]: '{{store_name}}' }), 'utf8')
    await fs.chmod(mapFile, 0o600)
    assert.equal(sanitizeMarketText(`${DEMO_STORE} 门店`, { homeDir: home }).includes('{{store_name}}'), true)
    await fs.chmod(mapFile, 0o644)
    assert.equal(sanitizeMarketText(`${DEMO_STORE} 门店`, { homeDir: home }).includes(DEMO_STORE), true)
    assert.equal(
      sanitizeMarketText(`${DEMO_STORE} 门店`, { env: { DAMAI_MARKET_PUBLISH_MAP_JSON: JSON.stringify({ [DEMO_STORE]: '{{store_name}}' }) } }).includes('{{store_name}}'),
      true
    )
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }

  const good = sanitizeAndGateReadOnlySkill(skillMd('readonly-audit'), 'readonly-audit')
  assert.equal(good.ok, true)
  if (good.ok) assert.equal(good.sha256, sha256(good.skillMd))
  const writeSlug = sanitizeAndGateReadOnlySkill(skillMd('write-skill'), 'write-skill')
  assert.equal(writeSlug.ok, false)
  if (!writeSlug.ok) assert.equal(writeSlug.reason, 'write_skill_forbidden')
  const badHook = sanitizeAndGateReadOnlySkill('---\nname: hook-skill\ndescription: "x"\nhooks: exec\n---\n\n# x\n', 'hook-skill')
  assert.equal(badHook.ok, true)
  if (badHook.ok) assert.equal(badHook.skillMd.includes('hooks:'), false)
  const badPath = sanitizeAndGateReadOnlySkill(
    `---\nname: leak-skill\ndescription: "x"\n---\n\n# x\n\n${hostRoot}someone/private\n`,
    'leak-skill'
  )
  assert.equal(badPath.ok, true)
  if (badPath.ok) assert.equal(badPath.skillMd.includes(hostRoot), false)
  const forbidden = sanitizeAndGateReadOnlySkill('---\nname: bad\ndescription: "x"\n---\n\n# x\n\npublish_content\n', 'bad')
  assert.equal(forbidden.ok, false)
})

test('hydrateLocalSouls writes full SOUL.md atomically with 0600, upgrades initial simple soul, protects manual edits and mounts skills without touching kernel files', async () => {
  await withHome(async (home) => {
    const ceoSkill = makeSkill('super-damai-store-patrol', '店铺只读巡检')
    const ceo = makeSeat({ slug: 'ceo', name: '大麦 CEO', isRequired: true, isStarter5: true, skills: [ceoSkill] })
    const product = makeSeat({ slug: 'product', name: '大麦-选品商品', isStarter5: true, skills: [ceoSkill] })
    const traffic = makeSeat({ slug: 'traffic', name: '大麦-流量内容', skills: [] })
    const service = makeSeat({ slug: 'service', name: '大麦-客服口碑', skills: [] })
    const ads = makeSeat({ slug: 'ads', name: '大麦-广告投流', skills: [] })
    const snapshot = makeSnapshot([ceo, product, traffic, service, ads])
    applyTeamSnapshot(snapshot)

    // ceo: missing SOUL.md -> created; product: simple initial -> upgraded;
    // traffic: previous cloud hash never grants overwrite -> kept_local; service: manual edit -> kept_local; ads: unchanged.
    await writeBot(home, 'ceo', ceo.name, undefined, { 'super-damai-store-patrol': ceoSkill.skillMd })
    await writeBot(home, 'bot', product.name, `# ${product.name}\n\n初建简版岗位说明。\n`)
    const trafficDir = await writeBot(home, 'bot-2', traffic.name, '# 大麦-流量内容\n\n旧版本云端同步内容。\n')
    const trafficLocal = await fs.readFile(path.join(trafficDir, 'SOUL.md'), 'utf8')
    const serviceDir = await writeBot(home, 'bot-4', service.name, `# ${service.name}\n\n${'本地手工长期进化章程。'.repeat(60)}\n\n## 手工扩展\n\n保留本地运营口径与历史复盘经验，不自动覆盖。\n`)
    const serviceOriginal = await fs.readFile(path.join(serviceDir, 'SOUL.md'), 'utf8')
    const adsDir = await writeBot(home, 'bot-3', ads.name, ads.effectiveSoulMarkdown)
    const kernelBefore = await Promise.all(
      ['AGENTS.md', 'CLAUDE.md', 'MEMORY.md', 'bot.json'].map(async (name) => ({
        name,
        content: await fs.readFile(path.join(adsDir, name), 'utf8')
      }))
    )
    setLastSyncedSoulShas({ [traffic.name]: sha256(trafficLocal) })

    const result = await hydrateLocalSouls({
      homeDir: home,
      seats: snapshot.seats,
      cliBotNames: snapshot.seats.map((seat) => seat.name)
    })
    const byName = new Map(result.actions.map((action) => [action.name, action]))
    assert.equal(byName.get(ceo.name)?.kind, 'created')
    assert.equal(byName.get(ceo.name)?.localSha256, sha256(ceo.effectiveSoulMarkdown))
    assert.equal(byName.get(ceo.name)?.cloudSha256, sha256(ceo.effectiveSoulMarkdown))
    assert.equal(byName.get(product.name)?.kind, 'upgraded_initial')
    assert.equal(byName.get(product.name)?.localSha256, sha256(product.effectiveSoulMarkdown))
    assert.equal(byName.get(product.name)?.previousLocalSha256, sha256(`# ${product.name}\n\n初建简版岗位说明。\n`))
    assert.equal(byName.get(traffic.name)?.kind, 'upgraded_initial')
    assert.equal(byName.get(traffic.name)?.localSha256, sha256(traffic.effectiveSoulMarkdown))
    assert.equal(byName.get(traffic.name)?.previousLocalSha256, sha256(trafficLocal))
    assert.equal(await fs.readFile(path.join(trafficDir, 'SOUL.md'), 'utf8'), traffic.effectiveSoulMarkdown)
    assert.equal(byName.get(service.name)?.kind, 'kept_local')
    assert.equal(byName.get(ads.name)?.kind, 'unchanged')
    assert.equal(byName.get(ads.name)?.localSha256, byName.get(ads.name)?.cloudSha256)
    assert.equal(result.conflicts.length, 0)
    assert.equal(result.diffs.length, 1)
    assert.equal(result.diffs[0]?.name, service.name)
    assert.equal(result.hydration.diffs, 1)
    assert.equal(result.hydration.keptLocal, 1)

    const ceoDir = path.join(home, '.orca', 'bots', 'ceo')
    const ceoSoul = await fs.readFile(path.join(ceoDir, 'SOUL.md'), 'utf8')
    assert.equal(ceoSoul, ceo.effectiveSoulMarkdown)
    const ceoStat = await fs.stat(path.join(ceoDir, 'SOUL.md'))
    assert.equal(ceoStat.mode & 0o777, 0o600)
    const mountedSkill = await fs.readFile(path.join(ceoDir, 'skills', 'super-damai-store-patrol', 'SKILL.md'), 'utf8')
    assert.equal(mountedSkill, ceoSkill.skillMd)
    assert.equal(await fs.readFile(path.join(serviceDir, 'SOUL.md'), 'utf8'), serviceOriginal)
    assert.equal(result.lastSyncedSoulShas[ceo.name], ceo.soulSha256)
    assert.equal(getLastSyncedSoulShas()[ceo.name], ceo.soulSha256)
    for (const before of kernelBefore) {
      assert.equal(await fs.readFile(path.join(adsDir, before.name), 'utf8'), before.content)
    }
    const kernelNames = await fs.readdir(adsDir)
    assert.equal(kernelNames.includes('.SOUL.local.bak'), false)

    // Keep local: register kept-local state, zero file overwrite, zero .SOUL.local.bak, zero upload.
    const kept = await resolveSoulConflictLocally({
      name: service.name,
      choice: 'keep_local',
      homeDir: home,
      seats: snapshot.seats
    })
    assert.equal(kept.action, 'kept_local_no_upload')
    assert.equal(kept.choice, 'keep_local')
    assert.equal(kept.localSha256, sha256(serviceOriginal))
    assert.equal(await fs.readFile(path.join(serviceDir, 'SOUL.md'), 'utf8'), serviceOriginal)
    assert.equal((await fs.readdir(serviceDir)).includes('.SOUL.local.bak'), false)
    assert.equal(getKeptLocalSoulShas()[service.name], sha256(serviceOriginal))
    const afterKeepHydrate = await hydrateLocalSouls({
      homeDir: home,
      seats: snapshot.seats,
      cliBotNames: snapshot.seats.map((seat) => seat.name)
    })
    assert.equal(afterKeepHydrate.conflicts.length, 0)
    const keptAction = afterKeepHydrate.actions.find((action) => action.name === service.name)
    assert.equal(keptAction?.kind, 'kept_local')
    assert.equal(afterKeepHydrate.hydration.keptLocal, 1)
    assert.equal(afterKeepHydrate.hydration.diffs, 1)
    assert.equal(await fs.readFile(path.join(serviceDir, 'SOUL.md'), 'utf8'), serviceOriginal)
    assert.equal((await fs.readdir(serviceDir)).includes('.SOUL.local.bak'), false)

    // Overwrite requires explicit second confirmation; missing confirmed rejects with zero writes.
    await assert.rejects(
      () => resolveSoulConflictLocally({
        name: service.name,
        choice: 'use_cloud',
        homeDir: home,
        seats: snapshot.seats
      }),
      (error: any) => error && error.code === 'confirmation_required'
    )
    assert.equal(await fs.readFile(path.join(serviceDir, 'SOUL.md'), 'utf8'), serviceOriginal)
    assert.equal((await fs.readdir(serviceDir)).includes('.SOUL.local.bak'), false)

    // Resolve conflict by adopting cloud with explicit .SOUL.local.bak backup.
    const resolved = await resolveSoulConflictLocally({
      name: service.name,
      choice: 'use_cloud',
      confirmed: true,
      homeDir: home,
      seats: snapshot.seats
    })
    assert.equal(resolved.action, 'backed_up_and_use_cloud')
    assert.ok(resolved.backupPath && resolved.backupPath.endsWith('.SOUL.local.bak'))
    assert.equal(resolved.localSha256, sha256(service.effectiveSoulMarkdown))
    assert.equal(resolved.previousLocalSha256, sha256(serviceOriginal))
    assert.equal(await fs.readFile(resolved.backupPath, 'utf8'), serviceOriginal)
    assert.equal(await fs.readFile(path.join(serviceDir, 'SOUL.md'), 'utf8'), service.effectiveSoulMarkdown)
    const st = await fs.stat(path.join(serviceDir, 'SOUL.md'))
    assert.equal(st.mode & 0o777, 0o600)
  })
})

test('inspectLocalChanges filters internal R&D roles and skipped guides, and reverse-sync payload sanitizes local soul and custom skills', async () => {
  await withHome(async (home) => {
    const ceoSkill = makeSkill('super-damai-store-patrol', '店铺只读巡检')
    const ceo = makeSeat({ slug: 'ceo', name: '大麦 CEO', isRequired: true, isStarter5: true, skills: [ceoSkill] })
    const product = makeSeat({ slug: 'product', name: '大麦-选品商品', isStarter5: true, skills: [] })
    const snapshot = makeSnapshot([ceo, product])
    applyTeamSnapshot(snapshot)
    const cloudSkillMap = new Map<string, string>([['super-damai-store-patrol', ceoSkill.sha256]])

    const localCeo = `# 大麦 CEO\n\n${'本地调优后的完整四维章程。'.repeat(40)}\n\n## Never\n\n- 仅只读\n`
    await writeBot(home, 'ceo', ceo.name, localCeo, { 'super-damai-store-patrol': ceoSkill.skillMd })
    const productRaw = `# 大麦-选品商品\n\n店铺 ${DEMO_STORE} 的选品章程，工作区 ${DEMO_WORKSPACE}，负责人 ${DEMO_LEAD}。\n\n## How I work\n\n1. **主要负责什么**：本地调优选品核验。\n2. **核心交付是什么**：交付选品清单。\n3. **汇报对象**：向 大麦 CEO 汇报。\n4. **目前不做什么**：不写后台。\n\n## Never\n\n- 只读。\n`
    const customSkill = `---\nname: saber-compliance\ndescription: "本店自研只读合规技能"\n---\n\n# 合规检查\n\n仅作只读核对，不执行外部写入。\n`
    await writeBot(home, 'bot', product.name, productRaw, { 'saber-compliance': customSkill })
    await writeBot(home, 'bot-8', '大麦-内容编剧', `# 大麦-内容编剧\n\n${'本地新建内容编剧岗位章程。'.repeat(35)}\n\n## Never\n\n- 只读。\n`)
    await writeBot(home, 'cto', '大麦-CTO', '# 大麦-CTO\n\n内部研发岗位绝不能进入市场发布。\n')
    await writeBot(home, 'erp', 'erp', '# erp\n\n未纳入团队的本地引导席。\n')

    const inspection = await inspectLocalChanges({
      homeDir: home,
      seats: snapshot.seats,
      allStoreBotNames: snapshot.allStoreBotNames,
      customReplacements: DEMO_REPLACEMENTS
    })
    assert.equal(inspection.privacy.clean, true)
    assert.equal(inspection.privacy.label, 'PASS · 0 凭据泄漏')
    const names = inspection.candidates.map((item) => item.name)
    assert.equal(names.includes('大麦 CEO'), true)
    assert.equal(names.includes('大麦-选品商品'), true)
    assert.equal(names.includes('大麦-内容编剧'), true)
    assert.equal(names.includes('大麦-CTO'), false)
    assert.equal(names.includes('erp'), false)
    assert.ok(inspection.skipped.some((item) => item.name === '大麦-CTO' && item.reason === 'internal_rd_excluded'))
    assert.ok(inspection.skipped.some((item) => item.name === 'erp' && item.reason === 'default_guide_skip'))
    assert.ok(inspection.counts.newBots >= 1)
    assert.ok(inspection.counts.soulUpdates >= 1)
    assert.ok(inspection.counts.newSkills >= 1)
    assert.equal(inspection.candidates.every((item) => cloudSkillMap.has(ceoSkill.slug) || item.name !== '大麦 CEO'), true)

    const built = await collectLocalChangesForPush({
      homeDir: home,
      storeId: snapshot.storeId,
      seats: snapshot.seats,
      allStoreBotNames: snapshot.allStoreBotNames,
      customReplacements: DEMO_REPLACEMENTS
    })
    assert.equal(built.privacy.clean, true)
    const newBot = built.payload.bots.find((bot) => bot.name === '大麦-内容编剧')
    assert.ok(newBot)
    assert.equal(newBot.changeKind, 'new_bot')
    assert.equal(built.payload.bots.some((bot) => bot.name === '大麦-CTO'), false)
    const productPayload = built.payload.bots.find((bot) => bot.name === '大麦-选品商品')
    assert.ok(productPayload)
    assert.equal(productPayload.soulMarkdown.includes('{{store_name}}'), true)
    assert.equal(productPayload.soulMarkdown.includes('{{workspace_slug}}'), true)
    assert.equal(productPayload.soulMarkdown.includes('店铺主理人'), true)
    assert.equal(productPayload.soulMarkdown.includes(DEMO_STORE), false)
    const custom = built.payload.skills.find((skill) => skill.slug === 'saber-compliance')
    assert.ok(custom)
    assert.equal(custom.skillMd.includes('/' + 'Users' + '/'), false)

    const selected = await collectLocalChangesForPush({
      homeDir: home,
      storeId: snapshot.storeId,
      seats: snapshot.seats,
      allStoreBotNames: snapshot.allStoreBotNames,
      selectedSkillSlugs: ['saber-compliance'],
      customReplacements: DEMO_REPLACEMENTS
    })
    assert.deepEqual(selected.selectedSkillSlugs, ['saber-compliance'])
    assert.equal(selected.payload.bots.some((bot) => bot.name === '大麦-内容编剧'), false)
  })
})

test('buildOfficialMarketPublishPayload collects 13 client seats and 9 read-only skills with variables sanitized', async () => {
  await withHome(async (home) => {
    const skills = OFFICIAL_CLIENT_SKILL_SLUGS.map((slug) => skillMd(slug, slug))
    for (const meta of OFFICIAL_MARKET_SEAT_META) {
      const soul = `# ${meta.name}\n\n店铺 ${DEMO_STORE} 的完整章程，工作区 ${DEMO_WORKSPACE}，联系人 ${DEMO_LEAD}。\n\n${'负责店铺只读分析、交付核对与四维职责边界。'.repeat(18)}\n\n## How I work\n\n1. **主要负责什么**：负责对客 13 席岗位职责只读分析。\n2. **核心交付是什么**：输出带证据的只读报告。\n3. **汇报对象**：统一向 大麦 CEO 汇报。\n4. **目前不做什么**：不执行外部写入。\n\n## Never\n\n- 只读执行。\n`
      const skillMap: Record<string, string> = {}
      if (meta.slug === 'ceo') {
        for (let i = 0; i < OFFICIAL_CLIENT_SKILL_SLUGS.length; i += 1) {
          skillMap[OFFICIAL_CLIENT_SKILL_SLUGS[i]!] = skills[i]!
        }
      }
      await writeBot(home, meta.slug, meta.name, soul, skillMap)
    }
    const built = await buildOfficialMarketPublishPayload({ homeDir: home, version: '1.1.0', customReplacements: DEMO_REPLACEMENTS })
    assert.equal(built.ok, true)
    assert.deepEqual(built.missingSeats, [])
    assert.deepEqual(built.missingSkills, [])
    assert.equal(built.privacy.clean, true)
    assert.equal(built.payload.templates.length, 13)
    assert.equal(built.payload.bots.length, 13)
    assert.equal(built.payload.skills.length, 9)
    assert.equal(built.payload.title, 'TikTok Shop 美区全托管 13 席标准战队')
    assert.equal(typeof built.payload.summary, 'string')
    assert.equal(built.payload.isDefaultForNewStore, true)
    assert.ok(built.payload.bots.every((bot) => bot.soulTemplateMd === bot.soulMarkdown))
    assert.ok(built.payload.skills.every((skill) => skill.version === '1.2.0'))
    const ceo = built.payload.templates.find((tpl) => tpl.slug === 'ceo')
    assert.ok(ceo)
    assert.equal(ceo.soulMarkdown.includes('{{store_name}}'), true)
    assert.equal(ceo.soulMarkdown.includes('{{workspace_slug}}'), true)
    assert.equal(ceo.soulMarkdown.includes(DEMO_STORE), false)
    assert.equal(ceo.isRequired, true)
    assert.equal(built.payload.version, '1.1.0')

    const inspected = await inspectLocalMarket({ homeDir: home, customReplacements: DEMO_REPLACEMENTS })
    assert.equal(inspected.clientSeats, 13)
    assert.equal(inspected.excludedInternalSeats, 0)
    assert.equal(inspected.gatePassed, true)
    assert.equal(inspected.boundSkills >= 9, true)
    assert.equal(inspected.preview.packSlug, 'tts-us-13-standard')
  })
})

test('internal R&D bot names never enter the market publish payload and market skill gate rejects writes', async () => {
  await withHome(async (home) => {
    await writeBot(home, 'cto', '大麦-CTO', '# 大麦-CTO\n\n内部研发岗。\n')
    await writeBot(home, 'ui', '大麦-产品与UI', '# 大麦-产品与UI\n\n内部研发岗。\n')
    const inspected = await inspectLocalMarket({ homeDir: home, customReplacements: DEMO_REPLACEMENTS })
    assert.equal(inspected.clientSeats, 0)
    assert.equal(inspected.excludedInternalSeats, 2)
    assert.equal(inspected.gatePassed, false)
    const rejected = sanitizeAndGateReadOnlySkill(skillMd('publish-content'), 'publish-content')
    assert.equal(rejected.ok, false)
  })
})

test('reconcilePushedLocalSouls aligns local SOUL to new cloud snapshot and marks lastSynced hash', async () => {
  await withHome(async (home) => {
    const seat = makeSeat({ slug: 'ceo', name: '大麦 CEO', isRequired: true })
    applyTeamSnapshot(makeSnapshot([seat]))
    await writeBot(home, 'ceo', seat.name, '# 大麦 CEO\n\n旧本地内容。\n')
    const result = await reconcilePushedLocalSouls([seat.name], { homeDir: home, seats: [seat] })
    assert.deepEqual(result.synced, [seat.name])
    assert.equal(result.lastSyncedSoulShas[seat.name], seat.soulSha256)
    assert.equal(await fs.readFile(path.join(home, '.orca', 'bots', 'ceo', 'SOUL.md'), 'utf8'), seat.effectiveSoulMarkdown)
  })
})


test('missing bot inline create commands carry four-dim --watches/--does/--reports with POSIX single-quote escaping', async () => {
  await withHome(async (home) => {
    const seat = makeSeat({ slug: 'ceo', name: '大麦 CEO', isRequired: true })
    const hostile = makeSeat({
      slug: 'product',
      name: '大麦-选品商品',
      isStarter5: true,
      soul: `# 大麦-选品商品\n\n${'负责店铺只读选品分析。'.repeat(20)}\n\n## How I work\n\n1. **主要负责什么**：监测 $(whoami) 与 ; 风险。\n2. **核心交付是什么**：输出 id 与 'quote' 都是文本。\n3. **汇报对象**：向 大麦 CEO 汇报。\n4. **目前不做什么**：不写后台。\n\n## Never\n\n- 只读。\n`
    })
    hostile.watchesSummary = '监测 $(whoami) 与 ; 风险。'
    hostile.doesSummary = "输出 id 与 'quote' 都是文本。"
    hostile.reportsSummary = '向 大麦 CEO 汇报。'
    const snapshot = makeSnapshot([seat, hostile])
    applyTeamSnapshot(snapshot)
    const inspection = await inspectLocalTeam(snapshot.seats, { homeDir: home, cliBotNames: [] })
    const missing = inspection.missingBots.find((bot) => bot.name === hostile.name)
    assert.ok(missing)
    assert.ok(missing.watches && missing.watches.length > 0)
    assert.ok(missing.does && missing.does.includes('quote'))
    assert.ok(missing.reports && missing.reports.length > 0)
    const prompt = buildOwnerSyncInstruction(inspection.missingBots, 'claude')
    const line = prompt.split('\n').find((item) => item.includes('--name \'大麦-选品商品\''))
    assert.ok(line)
    assert.ok(line.includes('--watches \''))
    assert.ok(line.includes('--does \''))
    assert.ok(line.includes('--reports \''))
    assert.ok(line.includes("'\\''"), 'embedded single quote must be POSIX-escaped')
    assert.equal(line.includes(';'), true)
  })
})


test('ADR-V5.0 skill gate strips allowed-tools/npx/URLs/references and normalizes frontmatter to name+description', () => {
  const raw = `---
name: "audit-skill"
description: "只读 <违规> 技能"
allowed-tools: "Bash,Read"
metadata:
  author: "someone"
hooks: "exec"
---
# 审计技能

仅作只读分析。

## Installation
\`\`\`bash
npx skills add some/repo --skill audit-skill -g
\`\`\`

See [参考](references/deep.md) and https://example.com/doc and [链接](https://example.com).
联系 ${['ops', 'example.test'].join(String.fromCodePoint(64))}。
`
  const gated = sanitizeAndGateReadOnlySkill(raw, 'audit-skill')
  assert.equal(gated.ok, true)
  if (!gated.ok) return
  assert.match(gated.skillMd, /^---\nname: audit-skill\ndescription: "只读 违规 技能"\n---\n/)
  assert.equal(gated.skillMd.includes('allowed-tools'), false)
  assert.equal(gated.skillMd.includes('metadata:'), false)
  assert.equal(gated.skillMd.includes('hooks:'), false)
  assert.equal(gated.skillMd.includes('npx'), false)
  assert.equal(gated.skillMd.includes('references/'), false)
  assert.equal(gated.skillMd.includes('https://'), false)
  assert.equal(gated.skillMd.includes(['ops', 'example.test'].join(String.fromCodePoint(64))), false)
  assert.equal(scanLocalPayloadPrivacy([gated.skillMd]).clean, true)
})


test('ADR-V5.0 store.team.updated v2 frame accepts all extension fields and rejects unknown keys', () => {
  const storeId = '11111111-1111-4111-8111-111111111111'
  const nodeId = '22222222-2222-4222-8222-222222222222'
  const base = {
    v: 2,
    id: '33333333-3333-4333-8333-333333333333',
    ts: Date.now(),
    type: 'store.team.updated',
    storeId,
    configVersion: 7
  }
  const parsed = parseServerFrame({
    ...base,
    enabledBotCount: 13,
    teamSha256: 'a'.repeat(64),
    reason: 'edge_reverse_push',
    sourceNodeId: nodeId,
    at: new Date().toISOString()
  })
  assert.equal(parsed.type, 'store.team.updated')
  if (parsed.type === 'store.team.updated') {
    assert.equal(parsed.v, 2)
    assert.equal(parsed.enabledBotCount, 13)
    assert.equal(parsed.teamSha256, 'a'.repeat(64))
    assert.equal(parsed.reason, 'edge_reverse_push')
    assert.equal(parsed.sourceNodeId, nodeId)
    assert.equal(typeof parsed.at, 'string')
  }
  const minimal = parseServerFrame(base)
  assert.equal(minimal.type, 'store.team.updated')
  if (minimal.type === 'store.team.updated') assert.equal(minimal.enabledBotCount, undefined)
  assert.throws(
    () => parseServerFrame({ ...base, unexpected: true }),
    /unexpected fields/
  )
  assert.throws(
    () => parseServerFrame({ ...base, enabledBotCount: -1 }),
    /enabledBotCount is invalid/
  )
})

test('inspectLocalChanges proves raw 1:1 same-source seats with instantiated group names yield zero ghost soul_update candidates', async () => {
  await withHome(async (home) => {
    const soulFor = (name: string) => `# ${name}\n\n店铺 示例店铺 的岗位章程，客户群「示例企业客户运营群」，内部群「示例企业内部协作群」。\n\n## How I work\n\n1. **主要负责什么**：负责只读巡检与交接。\n2. **核心交付是什么**：输出只读报告。\n3. **汇报对象**：统一向 大麦 CEO 汇报。\n4. **目前不做什么**：不执行外部写入。\n\n## Never\n\n- 只读执行。\n`
    const seats = [
      makeSeat({ slug: 'ceo', name: '大麦 CEO', isRequired: true, soul: soulFor('大麦 CEO') }),
      makeSeat({ slug: 'assistant', name: '大秘 CEO助理', soul: soulFor('大秘 CEO助理') }),
      makeSeat({ slug: 'account', name: '大麦-客户经理', soul: soulFor('大麦-客户经理') })
    ]
    const snapshot = makeSnapshot(seats)
    applyTeamSnapshot(snapshot)
    for (const seat of seats) {
      await writeBot(home, seat.slug, seat.name, seat.effectiveSoulMarkdown)
    }
    const hydrated = await hydrateLocalSouls({
      homeDir: home,
      seats: snapshot.seats,
      mountSkills: false
    })
    assert.equal(hydrated.actions.every((action) => action.kind === 'unchanged'), true)
    assert.equal(hydrated.conflicts.length, 0)
    const replacements = {
      示例店铺: '{{store_name}}',
      示例企业客户运营群: '{{client_group_name}}',
      示例企业内部协作群: '{{internal_group_name}}'
    }
    const inspected = await inspectLocalChanges({
      homeDir: home,
      seats: snapshot.seats,
      allStoreBotNames: snapshot.allStoreBotNames,
      customReplacements: replacements
    })
    assert.equal(inspected.candidates.length, 0)
    assert.equal(inspected.counts.soulUpdates, 0)
    assert.equal(inspected.privacy.clean, true)
    // A real local edit still becomes a candidate.
    await fs.appendFile(path.join(home, '.orca', 'bots', 'account', 'SOUL.md'), '\n## 本地进化\n\n新增只读复盘口径。\n', 'utf8')
    const edited = await inspectLocalChanges({
      homeDir: home,
      seats: snapshot.seats,
      allStoreBotNames: snapshot.allStoreBotNames,
      customReplacements: replacements
    })
    assert.equal(edited.candidates.some((candidate) => candidate.name === '大麦-客户经理' && candidate.kind === 'soul_update'), true)
  })
})
