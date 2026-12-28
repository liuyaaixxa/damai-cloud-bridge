import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mockHost, mountWorker } from 'orca/testing'
import { setCloudTransportForTest } from './cloud-client'
import { setWsTransportForTest } from './ws-client'
import {
  fixtureBootstrapRes,
  fixtureRegisterPending,
  fixtureRegisterRegistered,
  fixtureSnapshotFrame,
  SYNTHETIC
} from './fixtures'
import { parseTeamSnapshot } from './schema'
import { OFFICIAL_CLIENT_SKILL_SLUGS } from './sanitizer'
import {
  applyTeamSnapshot,
  getTeamManifest,
  getTeamSkillContents,
  hydrateLocalSouls,
  inspectLocalTeam,
  mountSkills,
  resetTeamState,
  setTeamCliRunnerForTest
} from './team'
import * as workerMain from './worker'

const CAPABILITIES = ['secrets:own', 'settings:own', 'notifications:show', 'agent:read'] as const
const SEAT_DEFS: ReadonlyArray<readonly [string, string, '统筹' | '运营' | '支持']> = [
  ['ceo', '大麦 CEO', '统筹'],
  ['product', '大麦-选品商品', '运营'],
  ['traffic', '大麦-流量内容', '运营'],
  ['bd', '大麦-达人BD与竞品', '运营'],
  ['writer', '大麦-内容编剧', '运营'],
  ['visual', '大麦-视觉生成', '运营'],
  ['post-qc', '大麦-后期质检', '运营'],
  ['ads', '大麦-广告投流', '运营'],
  ['service', '大麦-客服口碑', '运营'],
  ['account', '大麦-客户经理', '支持'],
  ['assistant', '大秘 CEO助理', '支持'],
  ['hr', '大麦-HR', '支持'],
  ['strategy', '大麦-战略参谋部', '支持']
]
const MOUNT_COUNTS = [9, 4, 4, 4, 4, 4, 4, 4, 4, 3, 2, 0, 0]
const INTERNAL_RD_NAMES = [
  '大麦-CTO',
  '大麦-全栈工程师',
  '大麦-全栈工程师2',
  '大麦-全栈工程师3',
  '大麦-系统架构师',
  '大麦-测试运维',
  '大麦-产品与UI'
]

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function cloudSoul(name: string): string {
  return `# ${name}\n\n${'负责店铺只读分析、交付核对与四维职责边界。'.repeat(16)}\n\n## How I work\n\n1. **主要负责什么**：负责对客岗位职责只读分析。\n2. **核心交付是什么**：输出带证据的只读报告。\n3. **汇报对象**：统一向 大麦 CEO 汇报。\n4. **目前不做什么**：不执行外部写入。\n\n## Never\n\n- 只读执行。\n`
}

function evolvedSoul(name: string, suffix = ''): string {
  return `# ${name}\n\n${('本机手工长期演化章程' + suffix + '，保留本地运营口径与历史复盘经验。').repeat(60)}\n\n## 手工扩展\n\n保留本机改动，不自动覆盖。\n`
}

function oldSkillMd(slug: string, tag = '旧版'): string {
  return `---\nname: ${slug}\ndescription: "旧版只读岗位技能"\n---\n\n# ${slug}\n\n${tag}本地手工缓存内容，不执行外部写入。\n`
}

function makeSkill(slug: string) {
  const skillMd = `---\nname: ${slug}\ndescription: "只读岗位技能 ${slug}"\n---\n\n# ${slug}\n\n仅作只读核对，不执行外部写入。\n`
  return {
    slug,
    title: slug,
    summary: `${slug} 只读说明`,
    version: '1.0.0',
    sha256: sha256(skillMd),
    skillMd,
    sizeBytes: Buffer.byteLength(skillMd, 'utf8'),
    source: 'official_market' as const
  }
}

function buildTeamFixture() {
  const storeId = SYNTHETIC.storeUsId
  const skillDocs = new Map(OFFICIAL_CLIENT_SKILL_SLUGS.map((slug) => [slug, makeSkill(slug)]))
  const seats = SEAT_DEFS.map(([slug, name, roleGroup], index) => {
    const soul = cloudSoul(name)
    const count = MOUNT_COUNTS[index] ?? 0
    const seatSkillSlugs = Array.from(
      { length: count },
      (_, offset) => OFFICIAL_CLIENT_SKILL_SLUGS[(index + offset) % OFFICIAL_CLIENT_SKILL_SLUGS.length]!
    )
    const skills = seatSkillSlugs.map((skillSlug) => {
      const doc = skillDocs.get(skillSlug)!
      return { ...doc }
    })
    return {
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      slug,
      name,
      displayName: name,
      roleGroup,
      summary: `${name} 只读职责`,
      purposeSummary: `${name} 负责只读核对。`,
      watchesSummary: '持续监测经营与内容风险。',
      doesSummary: '输出只读报告与待补清单。',
      reportsSummary: '统一向 大麦 CEO 汇报。',
      effectiveSoulMarkdown: soul,
      soulMarkdown: soul,
      storeSoulAppendix: '',
      soulSha256: sha256(soul),
      soulVersion: '1.0.0',
      skillSlugs: seatSkillSlugs,
      skills,
      sourceKind: 'official_market' as const,
      marketPackSlug: 'tts-us-13-standard',
      marketPackVersion: '1.0.0',
      sortOrder: index + 1,
      tierGroup: slug === 'ceo' ? 'core' : roleGroup === '支持' ? 'support' : 'operations',
      defaultAgent: 'antigravity',
      isRequired: slug === 'ceo',
      isStarter5: ['ceo', 'product', 'traffic', 'service', 'account'].includes(slug),
      isEnabled: true
    }
  })
  const teamFixture = {
    storeId,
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
  }
  const seatSkillPairs = seats.flatMap((seat) =>
    seat.skills.map((skill) => ({
      seatName: seat.name,
      seatSlug: seat.slug,
      skill
    }))
  )
  return { storeId, seats, teamFixture, skillDocs, seatSkillPairs }
}

async function tempHome(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'damai-v041-conflict-'))
}

const SEAT_ID_BY_NAME = new Map(
  SEAT_DEFS.map(([, name], index) => [name, `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`])
)

async function writeBot(home: string, dir: string, name: string, soul: string): Promise<string> {
  const botDir = path.join(home, '.orca', 'bots', dir)
  await fs.mkdir(botDir, { recursive: true })
  const id = SEAT_ID_BY_NAME.get(name.trim()) ?? `22222222-2222-4222-8222-${sha256(dir).slice(0, 12)}`
  await fs.writeFile(path.join(botDir, 'bot.json'), JSON.stringify({ id, name, agent: 'antigravity' }), 'utf8')
  await fs.writeFile(path.join(botDir, 'SOUL.md'), soul, 'utf8')
  return botDir
}

async function writeSkill(botDir: string, slug: string, content: string): Promise<string> {
  const dir = path.join(botDir, 'skills', slug)
  await fs.mkdir(dir, { recursive: true })
  const filePath = path.join(dir, 'SKILL.md')
  await fs.writeFile(filePath, content, 'utf8')
  return filePath
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      await fn(items[index]!)
    }
  })
  await Promise.all(workers)
}

test('v0.4.2 hydrateSouls decouples 13 SOUL.md conflicts from SKILL.md mounting and fills 25/46 to 46/46', async () => {
  await mapLimit([0], 1, async () => {
    const home = await tempHome()
    try {
      const { seats, teamFixture, seatSkillPairs } = buildTeamFixture()
      const snapshot = parseTeamSnapshot(teamFixture)
      applyTeamSnapshot(snapshot)
      const localSouls = new Map<string, Buffer>()
      const botDirs = new Map<string, string>()
      for (const seat of seats) {
        const botDir = await writeBot(home, seat.slug, seat.name, evolvedSoul(seat.name))
        botDirs.set(seat.name, botDir)
        localSouls.set(seat.name, await fs.readFile(path.join(botDir, 'SOUL.md')))
      }
      // Mount exactly 25 of 46 official read-only skills; leave 21 missing.
      for (const pair of seatSkillPairs.slice(0, 25)) {
        await writeSkill(botDirs.get(pair.seatName)!, pair.skill.slug, pair.skill.skillMd)
      }
      const before = await inspectLocalTeam(getTeamManifest(), {
        homeDir: home,
        cliBotNames: seats.map((seat) => seat.name)
      })
      assert.equal(before.expectedSkillMountCount, 46)
      assert.equal(before.mountedSkillCount, 25)

      const hydrated = await hydrateLocalSouls({
        homeDir: home,
        seats: snapshot.seats,
        cliBotNames: seats.map((seat) => seat.name)
      })
      assert.equal(hydrated.conflicts.length, 0)
      assert.equal(hydrated.diffs.length, 13)
      assert.equal(hydrated.hydration.conflicts, 0)
      assert.equal(hydrated.hydration.diffs, 13)
      assert.equal(hydrated.hydration.keptLocal, 13)
      assert.equal(hydrated.inspection?.mountedSkillCount, 46)
      assert.equal(hydrated.inspection?.expectedSkillMountCount, 46)
      assert.equal(hydrated.hydration.mountedSkillTotal, 46)
      assert.equal(hydrated.hydration.pendingSkillCount, 0)
      assert.equal(hydrated.hydration.failedSkills, 0)
      for (const seat of seats) {
        const dir = botDirs.get(seat.name)!
        assert.deepEqual(await fs.readFile(path.join(dir, 'SOUL.md')), localSouls.get(seat.name))
        assert.equal((await fs.readdir(dir)).includes('.SOUL.local.bak'), false)
      }
      for (const pair of seatSkillPairs) {
        const filePath = path.join(botDirs.get(pair.seatName)!, 'skills', pair.skill.slug, 'SKILL.md')
        assert.equal(sha256(await fs.readFile(filePath)), pair.skill.sha256)
        const stat = await fs.stat(filePath)
        assert.equal(stat.mode & 0o777, 0o644)
      }
    } finally {
      resetTeamState()
      await fs.rm(home, { recursive: true, force: true })
    }
  })
})

test('v0.4.2 one-click official read-only skill completion backs up old hashes to .SKILL.local.bak and keeps 13 local SOUL.md bytes unchanged', async () => {
  const home = await tempHome()
  try {
    const { seats, teamFixture, seatSkillPairs } = buildTeamFixture()
    const snapshot = parseTeamSnapshot(teamFixture)
    applyTeamSnapshot(snapshot)
    const localSouls = new Map<string, Buffer>()
    const botDirs = new Map<string, string>()
    for (const seat of seats) {
      const botDir = await writeBot(home, seat.slug, seat.name, evolvedSoul(seat.name))
      botDirs.set(seat.name, botDir)
      localSouls.set(seat.name, await fs.readFile(path.join(botDir, 'SOUL.md')))
    }
    // 25 correct mounts + 1 stale old-hash official read-only SKILL.md + 20 missing.
    for (const pair of seatSkillPairs.slice(0, 25)) {
      await writeSkill(botDirs.get(pair.seatName)!, pair.skill.slug, pair.skill.skillMd)
    }
    const stalePair = seatSkillPairs[25]!
    const staleText = oldSkillMd(stalePair.skill.slug, '旧版哈希')
    const stalePath = await writeSkill(botDirs.get(stalePair.seatName)!, stalePair.skill.slug, staleText)
    const staleBackup = path.join(path.dirname(stalePath), '.SKILL.local.bak')
    const privateDir = await writeSkill(botDirs.get(seats[0]!.name)!, 'user-private-skill', '---\nname: user-private-skill\ndescription: "用户自建"\n---\n\n# private\n\n未上云私有技能。\n')
    const privateBefore = await fs.readFile(privateDir, 'utf8')

    const before = await inspectLocalTeam(getTeamManifest(), {
      homeDir: home,
      cliBotNames: seats.map((seat) => seat.name)
    })
    assert.equal(before.mountedSkillCount, 25)
    assert.equal(before.expectedSkillMountCount, 46)

    const mounted = await mountSkills(getTeamManifest(), getTeamSkillContents(), {
      homeDir: home,
      cliBotNames: seats.map((seat) => seat.name)
    })
    assert.equal(mounted.failed.length, 0)
    assert.equal(mounted.inspection.mountedSkillCount, 46)
    assert.equal((await fs.readdir(path.dirname(stalePath))).includes('.SKILL.local.bak'), true)
    assert.equal(await fs.readFile(staleBackup, 'utf8'), staleText)
    const staleBackupStat = await fs.stat(staleBackup)
    assert.equal(staleBackupStat.mode & 0o777, 0o600)
    assert.equal(sha256(await fs.readFile(stalePath)), stalePair.skill.sha256)
    assert.equal(await fs.readFile(privateDir, 'utf8'), privateBefore)
    for (const seat of seats) {
      const dir = botDirs.get(seat.name)!
      assert.deepEqual(await fs.readFile(path.join(dir, 'SOUL.md')), localSouls.get(seat.name))
      assert.equal((await fs.readdir(dir)).includes('.SOUL.local.bak'), false)
    }

    // hydrateSouls also auto-updates manifest-recorded official skill changes with the same backup.
    const secondStale = seatSkillPairs[26]!
    const secondText = oldSkillMd(secondStale.skill.slug, '第二旧版')
    await writeSkill(botDirs.get(secondStale.seatName)!, secondStale.skill.slug, secondText)
    const hydrated = await hydrateLocalSouls({
      homeDir: home,
      seats: snapshot.seats,
      cliBotNames: seats.map((seat) => seat.name)
    })
    assert.equal(hydrated.conflicts.length, 0)
    assert.equal(hydrated.diffs.length, 13)
    assert.equal(hydrated.hydration.diffs, 13)
    assert.equal(hydrated.inspection?.mountedSkillCount, 46)
    const secondDir = path.join(botDirs.get(secondStale.seatName)!, 'skills', secondStale.skill.slug)
    assert.equal(await fs.readFile(path.join(secondDir, '.SKILL.local.bak'), 'utf8'), secondText)
    for (const seat of seats) {
      assert.deepEqual(await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md')), localSouls.get(seat.name))
    }
  } finally {
    resetTeamState()
    await fs.rm(home, { recursive: true, force: true })
  }
})

type WorkerFixtureControl = {
  pushCalls: { payload: any }[]
  setPushError(error: unknown): void
  teamFixture: ReturnType<typeof buildTeamFixture>['teamFixture']
}

function installWorkerTransport(input: {
  teamFixture: ReturnType<typeof buildTeamFixture>['teamFixture']
  origin?: string
  mutateTeamOnPush?: boolean
}): WorkerFixtureControl {
  const origin = input.origin ?? 'https://cloud.example.test'
  const teamFixture = input.teamFixture
  const pushCalls: { payload: any }[] = []
  let pushError: unknown = null
  const meFixture = {
    ok: true,
    nodeId: SYNTHETIC.nodeId,
    tenantId: SYNTHETIC.tenantId,
    tenantName: '示例企业',
    canPublishOfficialMarket: false,
    publisherUserId: '99999999-9999-4999-8999-999999999999',
    publisherEmailMasked: 'ops***@example.test',
    publisherRole: 'ops_admin',
    storeIds: [teamFixture.storeId],
    pluginVersion: '0.4.2'
  }
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending(origin)
      return fixtureRegisterRegistered(origin, 'us')
    },
    async postBootstrap(_origin, id) {
      return { body: fixtureBootstrapRes(id, origin), reviewTargetHeader: null, idempotentReplay: false }
    },
    async getBridge(_origin, path) {
      if (path === '/api/bridge/me') return meFixture
      if (path.startsWith('/api/bridge/team')) return teamFixture
      throw new Error(`unexpected get ${path}`)
    },
    async postBridge(_origin, path, body) {
      if (path.includes('/bootstrap')) return fixtureBootstrapRes(teamFixture.storeId, origin)
      if (path === '/api/bridge/skills/resolve') return { changed: [], removed: [], unchanged: 0 }
      if (path === '/api/bridge/team/push') {
        const payload = body as { bots?: { name: string; soulMarkdown: string }[]; skills?: unknown[] }
        pushCalls.push({ payload })
        if (pushError) throw pushError
        const updatedBots: string[] = []
        for (const bot of payload.bots ?? []) {
          const seat = teamFixture.seats.find((item) => item.name === bot.name)
          if (!seat) continue
          seat.effectiveSoulMarkdown = bot.soulMarkdown
          seat.soulMarkdown = bot.soulMarkdown
          seat.soulSha256 = sha256(bot.soulMarkdown)
          updatedBots.push(seat.name)
        }
        return {
          ok: true,
          storeId: teamFixture.storeId,
          createdBots: [],
          updatedBots,
          upsertedSkills: [],
          skipped: [],
          rejected: [],
          configVersion: 8
        }
      }
      throw new Error(`unexpected post ${path}`)
    }
  })
  setWsTransportForTest({
    async connect(connectInput) {
      await connectInput.onFrame(fixtureSnapshotFrame())
      return { close() { connectInput.onClose({ code: 1000, reason: '' }) } }
    }
  })
  return {
    pushCalls,
    setPushError(error: unknown) {
      pushError = error
    },
    teamFixture
  }
}

function createMockHost(origin = 'https://cloud.example.test') {
  return mockHost({
    capabilities: [...CAPABILITIES],
    settings: { cloudUrl: origin },
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
}

async function mountV041Worker(options: {
  home: string
  seats: { id: string; name: string }[]
  teamFixture: ReturnType<typeof buildTeamFixture>['teamFixture']
  mutateTeamOnPush?: boolean
}): Promise<{ control: WorkerFixtureControl; request: (name: string, input?: unknown) => Promise<Record<string, any>>; worker: any }> {
  const control = installWorkerTransport({ teamFixture: options.teamFixture })
  setTeamCliRunnerForTest(async (args) => {
    if (args[0] === 'bot' && args[1] === 'list') {
      return JSON.stringify({ ok: true, result: { bots: options.seats.map((seat) => ({ id: seat.id, name: seat.name })) } })
    }
    return JSON.stringify({ ok: true })
  })
  process.env.HOME = options.home
  const host = createMockHost()
  const worker = await mountWorker(workerMain, { host })
  const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<Record<string, any>>
  return { control, request, worker }
}

test('v0.4.2 13-seat batch keep_local changes zero files, uploads nothing, collapses conflicts, and manual recheck re-expands them', async () => {
  const home = await tempHome()
  const previousHome = process.env.HOME
  let worker: any = null
  try {
    const { seats, teamFixture } = buildTeamFixture()
    const botDirs = new Map<string, string>()
    for (const seat of seats) {
      botDirs.set(seat.name, await writeBot(home, seat.slug, seat.name, evolvedSoul(seat.name)))
    }
    const mounted = await mountV041Worker({ home, seats, teamFixture })
    worker = mounted.worker
    const { request, control } = mounted
    await request('login.start')
    await request('login.poll')
    const connected = await request('sync.connect')
    assert.equal(connected.team.cloudBotCount, 13)
    assert.equal(connected.team.mountedSkillCount, 46)
    const conflictsBefore = await request('team.inspect')
    assert.equal(Array.isArray(conflictsBefore.soulConflicts) ? conflictsBefore.soulConflicts.length : 0, 0)
    assert.equal(conflictsBefore.soulDiffs.length, 13)
    assert.equal(conflictsBefore.hydration.conflicts, 0)
    assert.equal(conflictsBefore.hydration.diffs, 13)
    assert.equal(conflictsBefore.hydration.keptLocal, 13)
    assert.equal(conflictsBefore.soulReuseSummary, '已复用本机同名团队 13/13 席（本地 SOUL 已保留）')
    const beforeSouls = new Map<string, Buffer>()
    for (const seat of seats) {
      beforeSouls.set(seat.name, await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md')))
    }
    const pushCountBefore = control.pushCalls.length

    const kept = await request('team.resolveSoulConflict', { scope: 'all', choice: 'keep_local' })
    assert.equal(Array.isArray(kept.soulConflicts) ? kept.soulConflicts.length : 0, 0)
    assert.equal(kept.hydration.conflicts, 0)
    assert.equal(kept.hydration.diffs, 13)
    assert.equal(kept.hydration.keptLocal, 13)
    assert.equal(kept.hydration.actions.filter((action: any) => action.kind === 'kept_local').length, 13)
    assert.equal(control.pushCalls.length, pushCountBefore)
    for (const seat of seats) {
      const dir = botDirs.get(seat.name)!
      assert.deepEqual(await fs.readFile(path.join(dir, 'SOUL.md')), beforeSouls.get(seat.name))
      assert.equal((await fs.readdir(dir)).includes('.SOUL.local.bak'), false)
    }

    // Background-style refresh keeps silent local reuse with zero conflicts.
    const background = await request('team.inspect')
    assert.equal(Array.isArray(background.soulConflicts) ? background.soulConflicts.length : 0, 0)
    assert.equal(background.hydration.keptLocal, 13)
    assert.equal(background.hydration.diffs, 13)
    assert.equal(background.hydration.conflicts, 0)
    assert.equal(control.pushCalls.length, pushCountBefore)

    // Manual recheck refreshes the diff summary, never overwrites local SOUL, never opens a conflict wall.
    const manual = await request('team.hydrateSouls', { manualRecheck: true })
    assert.equal(Array.isArray(manual.soulConflicts) ? manual.soulConflicts.length : 0, 0)
    assert.equal(manual.soulDiffs.length, 13)
    assert.equal(manual.hydration.conflicts, 0)
    assert.equal(manual.hydration.diffs, 13)
    assert.equal(manual.hydration.keptLocal, 13)
    assert.equal(manual.hydration.actions.filter((action: any) => action.kind === 'kept_local').length, 13)
    for (const seat of seats) {
      assert.deepEqual(await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md')), beforeSouls.get(seat.name))
    }
    assert.equal(control.pushCalls.length, pushCountBefore)

    // Alias resolves the exact same batch contract.
    const alias = await request('team.resolveSoulConflicts', { scope: 'all', choice: 'keep_local' })
    assert.equal(alias.hydration.keptLocal, 13)
    assert.equal(alias.hydration.conflicts, 0)
    await request('team.stopWatch')
  } finally {
    if (worker) await worker.deactivate().catch(() => undefined)
    resetTeamState()
    setTeamCliRunnerForTest(null)
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('v0.4.2 13-seat batch use_cloud backs up 13 SOUL.md byte-for-byte and fills pending SKILL.md to 46/46', async () => {
  const home = await tempHome()
  const previousHome = process.env.HOME
  let worker: any = null
  try {
    const { seats, teamFixture, seatSkillPairs } = buildTeamFixture()
    const botDirs = new Map<string, string>()
    for (const seat of seats) {
      botDirs.set(seat.name, await writeBot(home, seat.slug, seat.name, evolvedSoul(seat.name)))
    }
    const mounted = await mountV041Worker({ home, seats, teamFixture })
    worker = mounted.worker
    const { request, control } = mounted
    await request('login.start')
    await request('login.poll')
    await request('sync.connect')
    const statusBefore = await request('team.inspect')
    assert.equal(statusBefore.soulDiffs.length, 13)
    assert.equal(statusBefore.hydration.conflicts, 0)
    const previousSouls = new Map<string, Buffer>()
    for (const seat of seats) {
      previousSouls.set(seat.name, await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md')))
    }
    // Recreate 25/46 pending state after connect: keep 25 mounted, replace one slot with an old-hash
    // official read-only file, and remove the remaining 20 slots.
    for (const pair of seatSkillPairs.slice(25)) {
      await fs.rm(path.join(botDirs.get(pair.seatName)!, 'skills', pair.skill.slug), { recursive: true, force: true })
    }
    const stalePair = seatSkillPairs[25]!
    const staleText = oldSkillMd(stalePair.skill.slug, '旧版待补挂')
    const stalePath = await writeSkill(botDirs.get(stalePair.seatName)!, stalePair.skill.slug, staleText)
    const staleBackup = path.join(path.dirname(stalePath), '.SKILL.local.bak')
    const pushCountBefore = control.pushCalls.length

    const resolved = await request('team.resolveSoulConflict', { scope: 'all', choice: 'use_cloud', confirmed: true })
    assert.equal(Array.isArray(resolved.soulConflicts) ? resolved.soulConflicts.length : 0, 0)
    assert.equal(Array.isArray(resolved.soulDiffs) ? resolved.soulDiffs.length : 0, 0)
    assert.equal(resolved.hydration.conflicts, 0)
    assert.equal(resolved.hydration.diffs, 0)
    assert.equal(resolved.hydration.keptLocal, 0)
    assert.equal(resolved.hydration.actions.length, 13)
    assert.equal(resolved.hydration.actions.every((action: any) => action.kind === 'unchanged'), true)
    assert.equal(resolved.hydration.actions.every((action: any) => action.localSha256 === action.cloudSha256), true)
    assert.equal(resolved.team.mountedSkillCount, 46)
    assert.equal(resolved.team.expectedSkillMountCount, 46)
    assert.equal(resolved.team.pendingSkillCount, 0)
    assert.equal(resolved.hydration.pendingSkillCount, 0)
    assert.equal(resolved.team.allReady, true)
    assert.equal(control.pushCalls.length, pushCountBefore)

    for (const seat of seats) {
      const dir = botDirs.get(seat.name)!
      const backupPath = path.join(dir, '.SOUL.local.bak')
      assert.deepEqual(await fs.readFile(backupPath), previousSouls.get(seat.name))
      assert.equal((await fs.stat(backupPath)).mode & 0o777, 0o600)
      assert.equal(await fs.readFile(path.join(dir, 'SOUL.md'), 'utf8'), seat.effectiveSoulMarkdown)
      assert.equal((await fs.stat(path.join(dir, 'SOUL.md'))).mode & 0o777, 0o600)
    }
    assert.equal(await fs.readFile(staleBackup, 'utf8'), staleText)
    assert.equal(sha256(await fs.readFile(stalePath)), stalePair.skill.sha256)
    for (const pair of seatSkillPairs) {
      const filePath = path.join(botDirs.get(pair.seatName)!, 'skills', pair.skill.slug, 'SKILL.md')
      assert.equal(sha256(await fs.readFile(filePath)), pair.skill.sha256)
    }
    await request('team.stopWatch')
  } finally {
    if (worker) await worker.deactivate().catch(() => undefined)
    resetTeamState()
    setTeamCliRunnerForTest(null)
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('v0.4.2 13-seat batch push_local blocks before network on credential/deny-term, hard-filters 7 internal RD seats, passes 409 quota, then syncs all 13', async () => {
  const home = await tempHome()
  const previousHome = process.env.HOME
  const previousDeny = process.env.PRIVACY_DENY_TERMS
  let worker: any = null
  try {
    const { seats, teamFixture } = buildTeamFixture()
    const botDirs = new Map<string, string>()
    const cleanSouls = new Map<string, string>()
    for (const seat of seats) {
      const clean = evolvedSoul(seat.name)
      cleanSouls.set(seat.name, clean)
      botDirs.set(seat.name, await writeBot(home, seat.slug, seat.name, clean))
    }
    const internalSouls = new Map<string, Buffer>()
    for (let index = 0; index < INTERNAL_RD_NAMES.length; index += 1) {
      const name = INTERNAL_RD_NAMES[index]!
      const dir = await writeBot(home, `rd-${index}`, name, evolvedSoul(name, '内部研发'))
      internalSouls.set(name, await fs.readFile(path.join(dir, 'SOUL.md')))
    }
    const mounted = await mountV041Worker({ home, seats, teamFixture })
    worker = mounted.worker
    const { request, control } = mounted
    await request('login.start')
    await request('login.poll')
    await request('sync.connect')
    const initial = await request('team.inspect')
    assert.equal(initial.soulDiffs.length, 13)
    assert.equal(initial.hydration.conflicts, 0)

    // 1) Credential injection blocks the whole batch before any network write.
    const firstSeat = seats[0]!
    const credentialText = evolvedSoul(firstSeat.name, '凭据') + '\n\n-----BEGIN ' + 'RSA ' + 'PRIVATE KEY-----\nMIIB\n'
    await fs.writeFile(path.join(botDirs.get(firstSeat.name)!, 'SOUL.md'), credentialText, 'utf8')
    let blocked: any = null
    try {
      await request('team.resolveSoulConflict', { scope: 'all', choice: 'push_local' })
    } catch (error) {
      blocked = error
    }
    assert.ok(blocked)
    assert.equal(blocked.code, 'privacy_blocked')
    assert.match(blocked.message, /发网前隐私自检阻断/)
    assert.match(blocked.message, new RegExp(firstSeat.name))
    assert.match(blocked.message, /credential/)
    assert.match(blocked.message, /敏感凭据/)
    assert.equal(control.pushCalls.length, 0)
    for (const seat of seats) {
      if (seat.name === firstSeat.name) continue
      assert.equal(await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md'), 'utf8'), cleanSouls.get(seat.name))
    }
    for (const name of INTERNAL_RD_NAMES) {
      const dir = path.join(home, '.orca', 'bots', `rd-${INTERNAL_RD_NAMES.indexOf(name)}`)
      assert.deepEqual(await fs.readFile(path.join(dir, 'SOUL.md')), internalSouls.get(name))
    }
    const blockedStatus = await request('sidebar.status')
    assert.equal(blockedStatus.localPush.ok, false)
    assert.equal(blockedStatus.localPush.code, 'privacy_blocked')

    // 2) Deny-term injection also blocks the whole batch before network write.
    await fs.writeFile(path.join(botDirs.get(firstSeat.name)!, 'SOUL.md'), cleanSouls.get(firstSeat.name)!, 'utf8')
    const secondSeat = seats[1]!
    const denyWord = ['模拟', '敏感禁词'].join('')
    process.env.PRIVACY_DENY_TERMS = denyWord
    await fs.writeFile(
      path.join(botDirs.get(secondSeat.name)!, 'SOUL.md'),
      evolvedSoul(secondSeat.name, '禁词') + `\n\n本机记录：${denyWord}\n`,
      'utf8'
    )
    let denied: any = null
    try {
      await request('team.resolveSoulConflict', { scope: 'all', choice: 'push_local' })
    } catch (error) {
      denied = error
    }
    assert.ok(denied)
    assert.equal(denied.code, 'privacy_blocked')
    assert.match(denied.message, new RegExp(secondSeat.name))
    assert.match(denied.message, /禁词/)
    assert.match(denied.message, /deny-term/)
    assert.equal(control.pushCalls.length, 0)
    assert.equal(await fs.readFile(path.join(botDirs.get(firstSeat.name)!, 'SOUL.md'), 'utf8'), cleanSouls.get(firstSeat.name))
    delete process.env.PRIVACY_DENY_TERMS
    if (previousDeny !== undefined) process.env.PRIVACY_DENY_TERMS = previousDeny
    await fs.writeFile(path.join(botDirs.get(secondSeat.name)!, 'SOUL.md'), cleanSouls.get(secondSeat.name)!, 'utf8')

    // 3) Structured 409 bot_quota_exceeded is preserved with the server message.
    control.setPushError(Object.assign(new Error('当前套餐已购 Bots 席位配额已满，请先停用其他席位或升级席位配额。'), {
      code: 'bot_quota_exceeded',
      status: 409
    }))
    let quota: any = null
    try {
      await request('team.resolveSoulConflict', { scope: 'all', choice: 'push_local' })
    } catch (error) {
      quota = error
    }
    assert.ok(quota)
    assert.equal(quota.code, 'bot_quota_exceeded')
    assert.match(quota.message, /当前套餐已购 Bots 席位配额已满/)
    const quotaStatus = await request('sidebar.status')
    assert.equal(quotaStatus.localPush.ok, false)
    assert.equal(quotaStatus.localPush.code, 'bot_quota_exceeded')
    assert.equal(control.pushCalls.length, 1)
    control.setPushError(null)

    // 4) All-compliant batch pushes once, excludes the 7 internal R&D roles, and closes hash alignment.
    const pushed = await request('team.resolveSoulConflict', { scope: 'all', choice: 'push_local' })
    assert.equal(control.pushCalls.length, 2)
    const payload = control.pushCalls[1]!.payload
    assert.equal(payload.bots.length, 13)
    const pushedNames = payload.bots.map((bot: any) => bot.name).sort()
    const expectedNames = seats.map((seat) => seat.name).sort()
    assert.deepEqual(pushedNames, expectedNames)
    for (const internalName of INTERNAL_RD_NAMES) {
      assert.equal(pushedNames.includes(internalName), false)
    }
    for (const name of INTERNAL_RD_NAMES) {
      const dir = path.join(home, '.orca', 'bots', `rd-${INTERNAL_RD_NAMES.indexOf(name)}`)
      assert.deepEqual(await fs.readFile(path.join(dir, 'SOUL.md')), internalSouls.get(name))
    }
    assert.equal(pushed.localPush.ok, true)
    assert.equal(pushed.localPush.selectedBotNames.length, 13)
    assert.equal(Array.isArray(pushed.soulConflicts) ? pushed.soulConflicts.length : 0, 0)
    assert.equal(Array.isArray(pushed.soulDiffs) ? pushed.soulDiffs.length : 0, 0)
    assert.equal(pushed.hydration.conflicts, 0)
    assert.equal(pushed.hydration.diffs, 0)
    assert.equal(pushed.hydration.keptLocal, 0)
    assert.equal(pushed.team.mountedSkillCount, 46)
    assert.equal(pushed.team.expectedSkillMountCount, 46)
    assert.equal(pushed.team.allReady, true)
    assert.equal(pushed.team.pendingSkillCount, 0)
    assert.equal(pushed.hydration.pendingSkillCount, 0)
    for (const seat of seats) {
      const localText = await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md'), 'utf8')
      assert.equal(localText, seat.effectiveSoulMarkdown)
      assert.equal(sha256(localText), seat.soulSha256)
    }
    await request('team.stopWatch')
  } finally {
    if (previousDeny === undefined) delete process.env.PRIVACY_DENY_TERMS
    else process.env.PRIVACY_DENY_TERMS = previousDeny
    if (worker) await worker.deactivate().catch(() => undefined)
    resetTeamState()
    setTeamCliRunnerForTest(null)
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true })
  }
})
