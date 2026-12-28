import { createHash } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mockHost, mountWorker } from 'orca/testing'
import { setCloudTransportForTest } from './cloud-client'
import { setCliRunnerForTest } from './dispatch'
import {
  fixtureBootstrapRes,
  fixtureClaimRes,
  fixtureRegisterPending,
  fixtureRegisterRegistered,
  fixtureSnapshotFrame,
  SYNTHETIC,
  SYNTHETIC_STORES
} from './fixtures'
import { OFFICIAL_CLIENT_SKILL_SLUGS } from './sanitizer'
import { resetTeamState, setTeamCliRunnerForTest } from './team'
import { setWsTransportForTest, type BridgeWsCloseInfo, type BridgeWsConnectInput } from './ws-client'
import { heldTask } from './pending'
import * as workerMain from './worker'

const CAPABILITIES = ['secrets:own', 'settings:own', 'notifications:show', 'agent:read'] as const
const US = SYNTHETIC_STORES.us.storeId
const KSA = SYNTHETIC_STORES.ksa.storeId
const GLOBAL_ORIGIN = 'https://cloud.example.test'
const LOCAL_ORIGIN = 'http://127.0.0.1:8080'
const US_TASK = '44444444-4444-4444-8444-444444444441'
const KSA_TASK = '44444444-4444-4444-8444-444444444442'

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

function sha256(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function cloudSoul(name: string, storeName: string): string {
  return `# ${name}\n\n${`${storeName} 只读岗位模板：负责店铺只读分析、交付核对与四维职责边界。`.repeat(16)}\n\n## How I work\n\n1. **主要负责什么**：负责对客岗位职责只读分析。\n2. **核心交付是什么**：输出带证据的只读报告。\n3. **汇报对象**：统一向 大麦 CEO 汇报。\n4. **目前不做什么**：不执行外部写入。\n\n## Never\n\n- 只读执行。\n`
}

function evolvedSoul(name: string, suffix = ''): string {
  return `# ${name}\n\n${(`本机手工长期演化章程${suffix}，保留本地运营口径与历史复盘经验。`).repeat(60)}\n\n## 手工扩展\n\n保留本机改动，不自动覆盖。\n`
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
    sizeBytes: Buffer.byteLength(skillMd, 'utf8')
  }
}

type BuiltTeam = ReturnType<typeof buildTeam>

function buildTeam(options: { storeId: string; storeName: string; enabledSlugs?: string[] } = { storeId: US, storeName: 'Global Store US' }): {
  storeId: string
  storeName: string
  seats: any[]
  skills: Map<string, ReturnType<typeof makeSkill>>
  seatSkillPairs: { seatName: string; seatSlug: string; skill: ReturnType<typeof makeSkill> }[]
  teamFixture: any
} {
  const storeId = options.storeId
  const skillDocs = new Map(OFFICIAL_CLIENT_SKILL_SLUGS.map((slug) => [slug, makeSkill(slug)]))
  const seats = SEAT_DEFS.map(([slug, name, roleGroup], index) => {
    const soul = cloudSoul(name, options.storeName)
    const count = MOUNT_COUNTS[index] ?? 0
    const seatSkillSlugs = Array.from(
      { length: count },
      (_, offset) => OFFICIAL_CLIENT_SKILL_SLUGS[(index + offset) % OFFICIAL_CLIENT_SKILL_SLUGS.length]!
    )
    const skills = seatSkillSlugs.map((skillSlug) => ({ ...skillDocs.get(skillSlug)! }))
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
      sourceKind: 'official_market',
      marketPackSlug: 'tts-us-13-standard',
      marketPackVersion: '1.0.0',
      sortOrder: index + 1,
      tierGroup: slug === 'ceo' ? 'core' : roleGroup === '支持' ? 'support' : 'operations',
      defaultAgent: 'antigravity',
      isRequired: slug === 'ceo',
      isStarter5: ['ceo', 'product', 'traffic', 'service', 'account'].includes(slug),
      isEnabled: options.enabledSlugs ? options.enabledSlugs.includes(slug) : true
    }
  })
  const teamFixture = {
    storeId,
    storeName: options.storeName,
    storeSlug: options.storeName === 'Global Store KSA' ? 'global-store-ksa' : 'global-store-us',
    marketplaceRegion: storeId === KSA ? 'SA' : 'US',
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
    seat.skills.map((skill) => ({ seatName: seat.name, seatSlug: seat.slug, skill }))
  )
  return { storeId, storeName: options.storeName, seats, skills: skillDocs, seatSkillPairs, teamFixture }
}

async function tempHome(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), 'damai-v041-laws-'))
}

const SEAT_ID_BY_NAME = new Map(
  SEAT_DEFS.map(([, name], index) => [name, `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`])
)

async function writeBot(home: string, dir: string, botJsonName: string, soul: string): Promise<string> {
  const botDir = path.join(home, '.orca', 'bots', dir)
  await fs.mkdir(botDir, { recursive: true })
  const id = SEAT_ID_BY_NAME.get(botJsonName.trim()) ?? `22222222-2222-4222-8222-${sha256(dir).slice(0, 12)}`
  await fs.writeFile(path.join(botDir, 'bot.json'), JSON.stringify({ id, name: botJsonName, agent: 'antigravity' }), 'utf8')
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

function meFixture(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    nodeId: SYNTHETIC.nodeId,
    tenantId: SYNTHETIC.tenantId,
    tenantName: '示例企业',
    canPublishOfficialMarket: false,
    publisherUserId: '99999999-9999-4999-8999-999999999999',
    publisherEmailMasked: 'ops***@example.test',
    publisherRole: 'ops_admin',
    storeIds: [US, KSA],
    pluginVersion: '0.4.2',
    ...overrides
  }
}

type TransportControl = {
  teamCalls: { args: string[] }[]
  dispatchCalls: { commandId: string; slots: Record<string, string>; bodyText: string }[]
  claimCalls: { path: string; body: any }[]
  postBridgeCalls: { path: string; body: any }[]
  wsSockets: { input: BridgeWsConnectInput; closed: boolean }[]
}

function installTransports(input: {
  teamsByStore: Record<string, BuiltTeam['teamFixture']>
  allowed?: 'us' | 'both'
  me?: Record<string, unknown>
}): TransportControl {
  const control: TransportControl = {
    teamCalls: [],
    dispatchCalls: [],
    claimCalls: [],
    postBridgeCalls: [],
    wsSockets: []
  }
  setCloudTransportForTest({
    async postRegister(origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending(origin)
      return fixtureRegisterRegistered(origin, input.allowed ?? 'both')
    },
    async postBootstrap(_origin, storeId) {
      return {
        body: fixtureBootstrapRes(storeId, GLOBAL_ORIGIN),
        reviewTargetHeader: null,
        idempotentReplay: false
      }
    },
    async getBridge(_origin, requestPath) {
      if (requestPath === '/api/bridge/me') return input.me ?? meFixture()
      if (requestPath.startsWith('/api/bridge/team')) {
        const match = /storeId=([^&]+)/.exec(requestPath)
        const storeId = match ? decodeURIComponent(match[1]!) : US
        return input.teamsByStore[storeId] ?? input.teamsByStore[US]
      }
      throw new Error(`unexpected getBridge ${requestPath}`)
    },
    async postBridge(_origin, requestPath, body) {
      control.postBridgeCalls.push({ path: requestPath, body })
      const bootstrapMatch = /\/api\/bridge\/stores\/([^/]+)\/bootstrap$/.exec(requestPath)
      if (bootstrapMatch) return fixtureBootstrapRes(bootstrapMatch[1] ?? US, GLOBAL_ORIGIN)
      if (requestPath.endsWith('/skills/resolve')) return { changed: [], removed: [], unchanged: 0 }
      if (requestPath.endsWith('/tasks/claim')) {
        const payload = body as { storeIds?: string[]; preferTaskId?: string }
        control.claimCalls.push({ path: requestPath, body: payload })
        const storeId = payload.storeIds?.[0] ?? US
        const taskId = storeId === KSA ? KSA_TASK : US_TASK
        const base = fixtureClaimRes(storeId)
        return {
          ...base,
          task: {
            ...base.task,
            taskId,
            storeId,
            title: storeId === KSA ? '店铺B任务' : '店铺A任务',
            instruction: storeId === KSA ? '只读执行店铺B运营核对' : '只读执行店铺A运营核对'
          },
          held: [{ taskId, claimEpoch: 1, status: 'running' }]
        }
      }
      if (requestPath.endsWith('/progress')) return {}
      if (requestPath.endsWith('/team/push')) {
        return {
          ok: true,
          storeId: (body as { storeId?: string })?.storeId ?? US,
          createdBots: [],
          updatedBots: [],
          upsertedSkills: [],
          skipped: [],
          rejected: [],
          configVersion: 9
        }
      }
      if (requestPath.endsWith('/market/publish')) {
        throw Object.assign(new Error('market_publish_forbidden'), { code: 'market_publish_forbidden', status: 403 })
      }
      return {}
    },
    async downloadBytes() {
      return new TextEncoder().encode('skill')
    }
  })
  setWsTransportForTest({
    async connect(connectInput) {
      const record = { input: connectInput, closed: false }
      control.wsSockets.push(record)
      await connectInput.onFrame(fixtureSnapshotFrame({
        stores: [
          { storeId: US, configVersion: 1 },
          { storeId: KSA, configVersion: 1 }
        ]
      }))
      return {
        close() {
          if (record.closed) return
          record.closed = true
          connectInput.onClose({ code: 1000, reason: '' } as BridgeWsCloseInfo)
        }
      }
    }
  })
  return control
}

function installCli(input: { seats: { id: string; name: string }[]; botListNames?: string[]; control: TransportControl }) {
  setTeamCliRunnerForTest(async (args) => {
    input.control.teamCalls.push({ args: [...args] })
    if (args[0] === 'bot' && args[1] === 'list') {
      const names = input.botListNames ?? input.seats.map((seat) => seat.name)
      return JSON.stringify({
        ok: true,
        result: { bots: input.seats.map((seat, index) => ({ id: seat.id, name: names[index] ?? seat.name })) }
      })
    }
    if (args[0] === 'terminal' && args[1] === 'list') {
      return JSON.stringify({
        ok: true,
        result: {
          terminals: [
            { handle: 'term_team_fivelaws_1', connected: true, orphaned: false, executionHostId: 'local' }
          ]
        }
      })
    }
    if (args[0] === 'terminal' && args[1] === 'create') {
      return JSON.stringify({ ok: true, result: { terminal: { handle: 'term_team_fivelaws_new' } } })
    }
    if (args[0] === 'terminal' && args[1] === 'close') {
      return JSON.stringify({ ok: true })
    }
    return JSON.stringify({ ok: true, result: { mode: 'handoff', commandLines: [] } })
  })
  setCliRunnerForTest(async (_orcaPath, commandId, slots) => {
    if (commandId === 'bot.listLocal') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { bots: input.seats.map((seat) => ({ id: seat.id, name: seat.name })) }
        }),
        stderr: ''
      }
    }
    if (commandId === 'terminal.listLocal') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            terminals: [
              { handle: 'term_dispatch_fivelaws_1', connected: true, orphaned: false, executionHostId: 'local' }
            ]
          }
        }),
        stderr: ''
      }
    }
    const fields = (slots ?? {}) as Record<string, string>
    let bodyText = ''
    if (fields.bodyFile) {
      try {
        bodyText = await fs.readFile(fields.bodyFile, 'utf8')
      } catch {
        bodyText = ''
      }
    }
    input.control.dispatchCalls.push({ commandId, slots: { ...fields }, bodyText })
    return { stdout: '{}', stderr: '' }
  })
}

function hostWith(origin: string, secrets: Record<string, string> = {}) {
  return mockHost({
    capabilities: [...CAPABILITIES],
    settings: { cloudUrl: origin },
    results: { 'secrets.protection': { status: 'os-keyring' } },
    secrets
  })
}

async function emitWsFrame(control: TransportControl, frame: Record<string, unknown>): Promise<void> {
  const sockets = control.wsSockets.filter((socket) => !socket.closed)
  const active = sockets[sockets.length - 1]
  assert.ok(active, 'expected an active websocket connection')
  await active.input.onFrame(frame)
}

function wakeupFrame(taskId: string, storeId: string): Record<string, unknown> {
  return {
    v: 1,
    id: '33333333-3333-4333-8333-333333333333',
    ts: Date.now(),
    type: 'task.wakeup',
    taskId,
    storeId
  }
}

const PANEL = readFileSync(new URL('./panel.html', import.meta.url), 'utf8')

test('v0.4.2 law1: 13 whitespace-padded same-name bots yield missingCount=0 and hard-block team.syncBots across account and store switches', async () => {
  const home = await tempHome()
  const previousHome = process.env.HOME
  let worker: any = null
  try {
    const us = buildTeam({ storeId: US, storeName: 'Global Store US' })
    const ksa = buildTeam({ storeId: KSA, storeName: 'Global Store KSA' })
    const botDirs = new Map<string, string>()
    const souls = new Map<string, Buffer>()
    const seats = us.seats.map((seat) => ({ id: seat.id, name: seat.name }))
    for (let index = 0; index < seats.length; index += 1) {
      const seat = seats[index]!
      // bot.json names carry leading/trailing spaces for half of the seats.
      const padded = index % 2 === 0 ? `  ${seat.name}  ` : `${seat.name} `
      const botDir = await writeBot(home, seat.name === '大麦 CEO' ? 'ceo' : `seat-${index}`, padded, evolvedSoul(seat.name))
      botDirs.set(seat.name, botDir)
      souls.set(seat.name, await fs.readFile(path.join(botDir, 'SOUL.md')))
      for (const pair of us.seatSkillPairs.filter((item) => item.seatName === seat.name)) {
        await writeSkill(botDir, pair.skill.slug, pair.skill.skillMd)
      }
    }
    // orca bot list names also carry spaces (trimmed alignment required).
    const cliNames = seats.map((seat, index) => index % 2 === 0 ? `${seat.name}   ` : ` ${seat.name}`)
    const control = installTransports({ teamsByStore: { [US]: us.teamFixture, [KSA]: ksa.teamFixture } })
    installCli({ seats, botListNames: cliNames, control })
    process.env.HOME = home
    const host = hostWith(GLOBAL_ORIGIN)
    worker = await mountWorker(workerMain, { host })
    const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<any>

    await request('login.start', { cloudUrl: GLOBAL_ORIGIN })
    await request('login.poll')
    const connected = await request('sync.connect')
    assert.equal(connected.team.localMatchedCount, 13)
    assert.equal(connected.team.missingCount, 0)
    assert.equal(connected.missingCount, 0)
    assert.deepEqual(connected.missingSeats, [])
    assert.equal(connected.team.missingSeats.length, 0)
    assert.equal(connected.soulReuse.matched, 13)
    assert.equal(connected.soulReuse.enabledTotal, 13)

    const syncCallsBefore = control.dispatchCalls.length
    const teamCallsBefore = control.teamCalls.length
    const synced = await request('team.syncBots', { selectedAgent: 'antigravity' })
    assert.equal(synced.mode, 'already_ready')
    assert.equal(synced.missingCount, 0)
    assert.deepEqual(synced.commandLines, [])
    assert.equal(synced.commandLineCount, 0)
    assert.equal(synced.teamSync.mode, 'already_ready')
    assert.equal(synced.teamSync.commandLines.length, 0)
    assert.equal(control.dispatchCalls.length, syncCallsBefore)
    for (const call of control.teamCalls.slice(teamCallsBefore)) {
      assert.equal(call.args.includes('create'), false)
      assert.equal(call.args.includes('--offer'), false)
      assert.equal(call.args.includes('handoff'), false)
      assert.deepEqual([call.args[0], call.args[1]], ['bot', 'list'])
    }
    for (const seat of seats) {
      assert.deepEqual(await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md')), souls.get(seat.name))
    }

    // Same-tenant store switch: still 0 missing, 0 duplicate bot creation, local SOUL untouched.
    const switchedStore = await request('store.select', { storeId: KSA })
    assert.equal(switchedStore.team.localMatchedCount, 13)
    assert.equal(switchedStore.team.missingCount, 0)
    const syncedKsa = await request('team.syncBots', { selectedAgent: 'antigravity' })
    assert.equal(syncedKsa.mode, 'already_ready')
    assert.deepEqual(syncedKsa.commandLines, [])
    assert.equal(syncedKsa.commandLineCount, 0)

    // Add a second account and switch account: still no duplicate proposal cards and no overwrite.
    await request('login.start', { cloudUrl: LOCAL_ORIGIN, addAccount: true })
    await request('login.poll')
    const statusWithTwo = await request('sidebar.status')
    const profileA = statusWithTwo.savedAccounts.find((account: any) => account.cloudUrl === GLOBAL_ORIGIN)
    const profileB = statusWithTwo.savedAccounts.find((account: any) => account.cloudUrl === LOCAL_ORIGIN)
    assert.ok(profileA && profileB)
    assert.equal(statusWithTwo.activeProfileId, profileB.profileId)
    const syncedB = await request('team.syncBots', { selectedAgent: 'antigravity' })
    assert.equal(syncedB.mode, 'already_ready')
    assert.deepEqual(syncedB.commandLines, [])
    assert.equal(syncedB.team.localMatchedCount, 13)
    const switchedAccount = await request('account.switch', { profileId: profileA.profileId })
    assert.equal(switchedAccount.activeProfileId, profileA.profileId)
    assert.equal(switchedAccount.team.missingCount, 0)
    const syncedA = await request('team.syncBots', { selectedAgent: 'antigravity' })
    assert.equal(syncedA.mode, 'already_ready')
    assert.deepEqual(syncedA.commandLines, [])
    assert.equal(control.dispatchCalls.length, syncCallsBefore)
    assert.equal((await fs.readdir(path.join(home, '.orca', 'bots'))).length, 13)
    for (const seat of seats) {
      assert.deepEqual(await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md')), souls.get(seat.name))
      assert.equal((await fs.readdir(botDirs.get(seat.name)!)).includes('.SOUL.local.bak'), false)
    }
    await request('team.stopWatch')
  } finally {
    if (worker) await worker.deactivate().catch(() => undefined)
    resetTeamState()
    setTeamCliRunnerForTest(null)
    setCliRunnerForTest(null)
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('v0.4.2 law2: connect/reconnect/store-switch silently reuse 13 local SOUL.md despite previousHydratedHash and auto-mount missing read-only skills', async () => {
  const home = await tempHome()
  const previousHome = process.env.HOME
  let worker: any = null
  try {
    const us = buildTeam({ storeId: US, storeName: 'Global Store US' })
    const ksa = buildTeam({ storeId: KSA, storeName: 'Global Store KSA' })
    const botDirs = new Map<string, string>()
    const souls = new Map<string, Buffer>()
    const seats = us.seats.map((seat) => ({ id: seat.id, name: seat.name }))
    const lastSynced: Record<string, string> = {}
    for (let index = 0; index < seats.length; index += 1) {
      const seat = seats[index]!
      const botDir = await writeBot(home, `b-${index}`, seat.name, evolvedSoul(seat.name))
      botDirs.set(seat.name, botDir)
      const bytes = await fs.readFile(path.join(botDir, 'SOUL.md'))
      souls.set(seat.name, bytes)
      lastSynced[seat.name] = sha256(bytes)
      // Mount only the first 25 of 46 official read-only skills; 21 remain missing.
      if (index < 25) {
        const pairs = us.seatSkillPairs.filter((item) => item.seatName === seat.name)
        for (const pair of pairs) {
          if (us.seatSkillPairs.indexOf(pair) < 25) {
            await writeSkill(botDir, pair.skill.slug, pair.skill.skillMd)
          }
        }
      }
    }
    const control = installTransports({ teamsByStore: { [US]: us.teamFixture, [KSA]: ksa.teamFixture } })
    installCli({ seats, control })
    process.env.HOME = home
    const host = hostWith(GLOBAL_ORIGIN, { lastSyncedSoulSha: JSON.stringify(lastSynced) })
    worker = await mountWorker(workerMain, { host })
    const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<any>

    await request('login.start', { cloudUrl: GLOBAL_ORIGIN })
    await request('login.poll')
    const connected = await request('sync.connect')
    assert.equal(connected.soulReuseSummary, '已复用本机同名团队 13/13 席（本地 SOUL 已保留）')
    assert.equal(connected.soulReuse.matched, 13)
    assert.equal(connected.soulReuse.enabledTotal, 13)
    assert.equal(connected.soulReuse.localSoulPreserved, true)
    assert.equal(connected.soulReuse.diffCount, 13)
    assert.equal(Array.isArray(connected.soulConflicts) ? connected.soulConflicts.length : 0, 0)
    assert.equal(connected.soulDiffs.length, 13)
    assert.equal(connected.hydration.conflicts, 0)
    assert.equal(connected.hydration.keptLocal, 13)
    assert.equal(connected.team.mountedSkillCount, 46)
    assert.equal(connected.team.expectedSkillMountCount, 46)
    assert.equal(connected.team.pendingSkillCount, 0)
    for (const seat of seats) {
      const dir = botDirs.get(seat.name)!
      assert.deepEqual(await fs.readFile(path.join(dir, 'SOUL.md')), souls.get(seat.name))
      assert.equal((await fs.readdir(dir)).includes('.SOUL.local.bak'), false)
    }
    for (const pair of us.seatSkillPairs) {
      const filePath = path.join(botDirs.get(pair.seatName)!, 'skills', pair.skill.slug, 'SKILL.md')
      assert.equal(sha256(await fs.readFile(filePath)), pair.skill.sha256)
    }

    // Reconnect keeps every local SOUL byte byte-for-byte.
    const reconnected = await request('sync.connect')
    assert.equal(reconnected.soulReuseSummary, '已复用本机同名团队 13/13 席（本地 SOUL 已保留）')
    for (const seat of seats) {
      assert.deepEqual(await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md')), souls.get(seat.name))
      assert.equal((await fs.readdir(botDirs.get(seat.name)!)).includes('.SOUL.local.bak'), false)
    }

    // store.team.updated server push also keeps local SOUL untouched.
    await request('bridge.frame', {
      v: 2,
      id: '33333333-3333-4333-8333-333333333334',
      ts: Date.now(),
      type: 'store.team.updated',
      storeId: US,
      configVersion: 9,
      enabledBotCount: 13,
      teamSha256: 'b'.repeat(64),
      reason: 'edge_reverse_push',
      at: new Date().toISOString()
    })
    for (const seat of seats) {
      assert.deepEqual(await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md')), souls.get(seat.name))
    }

    // Same-tenant store switch to KSA (different cloud SOUL template) still preserves local SOUL.
    const switched = await request('store.select', { storeId: KSA })
    assert.equal(switched.soulReuseSummary, '已复用本机同名团队 13/13 席（本地 SOUL 已保留）')
    assert.equal(switched.soulReuse.diffCount, 13)
    assert.equal(switched.activeStore.name, 'Global Store KSA')
    assert.equal(switched.activeStore.region, 'SA')
    for (const seat of seats) {
      assert.deepEqual(await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md')), souls.get(seat.name))
      assert.equal((await fs.readdir(botDirs.get(seat.name)!)).includes('.SOUL.local.bak'), false)
    }

    // Panel structure: calm reuse card, single action group, inline confirm box, zero orange conflict wall.
    assert.match(PANEL, /id="soul-reuse-panel"/)
    assert.equal(PANEL.includes('id="soul-conflict-wrap"'), false)
    assert.equal((PANEL.match(/id="soul-conflict-actions"/g) ?? []).length, 1)
    assert.equal((PANEL.match(/id="soul-overwrite-confirm-box"/g) ?? []).length, 1)
    assert.match(PANEL, /确认覆盖本机 SOUL（先备份 \.bak）/)
    assert.match(PANEL, /重新校验云端最新 SOUL 与技能哈希/)
    await request('team.stopWatch')
  } finally {
    if (worker) await worker.deactivate().catch(() => undefined)
    resetTeamState()
    setTeamCliRunnerForTest(null)
    setCliRunnerForTest(null)
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('v0.4.2 law2/3: unconfirmed overwrite is rejected with confirmation_required and zero writes; confirmed backup-then-overwrite repairs skills', async () => {
  const home = await tempHome()
  const previousHome = process.env.HOME
  let worker: any = null
  try {
    const us = buildTeam({ storeId: US, storeName: 'Global Store US' })
    const botDirs = new Map<string, string>()
    const souls = new Map<string, Buffer>()
    const seats = us.seats.map((seat) => ({ id: seat.id, name: seat.name }))
    for (let index = 0; index < seats.length; index += 1) {
      const seat = seats[index]!
      const botDir = await writeBot(home, `c-${index}`, seat.name, evolvedSoul(seat.name))
      botDirs.set(seat.name, botDir)
      souls.set(seat.name, await fs.readFile(path.join(botDir, 'SOUL.md')))
    }
    const control = installTransports({ teamsByStore: { [US]: us.teamFixture, [KSA]: us.teamFixture } })
    installCli({ seats, control })
    process.env.HOME = home
    const host = hostWith(GLOBAL_ORIGIN)
    worker = await mountWorker(workerMain, { host })
    const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<any>
    await request('login.start', { cloudUrl: GLOBAL_ORIGIN })
    await request('login.poll')
    const connected = await request('sync.connect')
    assert.equal(connected.team.mountedSkillCount, 46)

    // Remove one official read-only skill so the confirmed overwrite must also repair skills.
    const missingPair = us.seatSkillPairs[30]!
    const missingSkillPath = path.join(botDirs.get(missingPair.seatName)!, 'skills', missingPair.skill.slug, 'SKILL.md')
    await fs.rm(missingSkillPath, { force: true })

    // Batch overwrite without confirmed:true -> rejected before any write or skill mount.
    let unconfirmedBatch: any = null
    try {
      await request('team.resolveSoulConflict', { scope: 'all', choice: 'use_cloud' })
    } catch (error) {
      unconfirmedBatch = error
    }
    assert.ok(unconfirmedBatch)
    assert.equal(unconfirmedBatch.code, 'confirmation_required')
    for (const seat of seats) {
      assert.deepEqual(await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md')), souls.get(seat.name))
      assert.equal((await fs.readdir(botDirs.get(seat.name)!)).includes('.SOUL.local.bak'), false)
    }
    assert.equal(await fs.access(missingSkillPath).then(() => true, () => false), false)

    // Single-seat overwrite without confirmed:true -> same hard reject, zero writes.
    let unconfirmedSingle: any = null
    try {
      await request('team.resolveSoulConflict', { scope: 'single', name: '大麦 CEO', choice: 'use_cloud' })
    } catch (error) {
      unconfirmedSingle = error
    }
    assert.ok(unconfirmedSingle)
    assert.equal(unconfirmedSingle.code, 'confirmation_required')
    assert.deepEqual(await fs.readFile(path.join(botDirs.get('大麦 CEO')!, 'SOUL.md')), souls.get('大麦 CEO'))

    // Confirmed single overwrite: atomically backs up .SOUL.local.bak, writes cloud SOUL, verifies sha256, repairs skill.
    const resolved = await request('team.resolveSoulConflict', {
      scope: 'single',
      name: '大麦 CEO',
      choice: 'use_cloud',
      confirmed: true
    })
    const ceoDir = botDirs.get('大麦 CEO')!
    assert.deepEqual(await fs.readFile(path.join(ceoDir, '.SOUL.local.bak')), souls.get('大麦 CEO'))
    assert.equal((await fs.stat(path.join(ceoDir, '.SOUL.local.bak'))).mode & 0o777, 0o600)
    const cloudCeoSoul = us.seats.find((seat) => seat.name === '大麦 CEO')!.effectiveSoulMarkdown
    assert.equal(await fs.readFile(path.join(ceoDir, 'SOUL.md'), 'utf8'), cloudCeoSoul)
    assert.equal(sha256(await fs.readFile(path.join(ceoDir, 'SOUL.md'))), sha256(cloudCeoSoul))
    assert.equal((await fs.stat(path.join(ceoDir, 'SOUL.md'))).mode & 0o777, 0o600)
    assert.equal(sha256(await fs.readFile(missingSkillPath)), missingPair.skill.sha256)
    assert.equal(resolved.hydration.diffs, 12)
    assert.equal(resolved.soulDiffs.length, 12)
    for (const seat of seats) {
      if (seat.name === '大麦 CEO') continue
      assert.deepEqual(await fs.readFile(path.join(botDirs.get(seat.name)!, 'SOUL.md')), souls.get(seat.name))
      assert.equal((await fs.readdir(botDirs.get(seat.name)!)).includes('.SOUL.local.bak'), false)
    }
    await request('team.stopWatch')
  } finally {
    if (worker) await worker.deactivate().catch(() => undefined)
    resetTeamState()
    setTeamCliRunnerForTest(null)
    setCliRunnerForTest(null)
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('v0.4.2 law4: dynamic store routing fences cross-store WSS frames, clears old pending cache on switch, and injects active store context into subject and body', async () => {
  const home = await tempHome()
  const previousHome = process.env.HOME
  let worker: any = null
  try {
    const us = buildTeam({ storeId: US, storeName: 'Global Store US' })
    const ksa = buildTeam({ storeId: KSA, storeName: 'Global Store KSA' })
    const seats = us.seats.map((seat) => ({ id: seat.id, name: seat.name }))
    for (let index = 0; index < seats.length; index += 1) {
      const seat = seats[index]!
      await writeBot(home, `r-${index}`, seat.name, us.seats[index]!.effectiveSoulMarkdown)
    }
    const control = installTransports({ teamsByStore: { [US]: us.teamFixture, [KSA]: ksa.teamFixture } })
    installCli({ seats, control })
    process.env.HOME = home
    const host = hostWith(GLOBAL_ORIGIN)
    worker = await mountWorker(workerMain, { host })
    const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<any>

    await request('login.start', { cloudUrl: GLOBAL_ORIGIN })
    await request('login.poll')
    const connected = await request('sync.connect')
    assert.equal(connected.connected, true)
    assert.equal(connected.activeStore.name, 'Global Store US')
    assert.equal(connected.activeStore.region, 'US')
    assert.equal(connected.activeStore.platform, 'tiktok_us')
    assert.equal(control.wsSockets.length, 1)
    assert.equal(control.claimCalls.length, 0)

    // WSS task frame for store B while store A is active is dropped by the hard store fence.
    await emitWsFrame(control, wakeupFrame(KSA_TASK, KSA))
    assert.equal(control.claimCalls.length, 0)
    assert.equal(control.dispatchCalls.length, 0)

    // Store A wakeup claims only store A and injects the three-part store context.
    await emitWsFrame(control, wakeupFrame(US_TASK, US))
    assert.equal(control.claimCalls.length, 1)
    assert.deepEqual(control.claimCalls[0]!.body.storeIds, [US])
    assert.equal(control.dispatchCalls.length, 1)
    const first = control.dispatchCalls[0]!
    assert.equal(first.commandId, 'orch.ceo')
    assert.equal(first.slots.to, seats[0]!.id)
    assert.match(first.slots.subject, /【当前接单店铺上下文 · 云桥动态路由锁定】/)
    assert.match(first.slots.subject, /Global Store US/)
    assert.match(first.slots.subject, new RegExp(US))
    assert.match(first.slots.subject, /tiktok_us/)
    assert.match(first.slots.subject, /US/)
    assert.match(first.slots.subject, /店铺A任务/)
    assert.equal(/[;&|`$<>(){}[\]*?'"\\!#~]/.test(first.slots.subject), false)
    assert.equal(
      first.bodyText.startsWith(
        '【当前接单店铺上下文 · 云桥动态路由锁定】\n' +
        '店铺名称：Global Store US\n' +
        `店铺标识（store_id）：${US}\n` +
        '平台与站点：tiktok_us · US\n' +
        '路由准则：本任务归属当前云桥激活店铺，请本机同名团队严格按该店铺上下文执行。\n'
      ),
      true
    )
    assert.match(first.bodyText, /店铺A任务/)
    assert.match(first.bodyText, /只读执行店铺A运营核对/)
    assert.equal(first.bodyText.includes(KSA), false)

    // Switch to store B: old socket closes immediately, old pending cache is cleared, new active store opens.
    const switched = await request('store.select', { storeId: KSA })
    assert.equal(switched.connected, true)
    assert.equal(switched.activeStore.name, 'Global Store KSA')
    assert.equal(switched.activeStore.region, 'SA')
    assert.equal(switched.activeStore.platform, 'noon_ksa')
    assert.equal(control.wsSockets[0]!.closed, true)
    assert.equal(control.wsSockets.length, 2)
    assert.equal(control.wsSockets[1]!.closed, false)
    assert.equal(heldTask(US_TASK), undefined)

    // Old store A frame on the new socket is fenced; store B frame dispatches with store B context.
    await emitWsFrame(control, wakeupFrame(US_TASK, US))
    assert.equal(control.claimCalls.length, 1)
    assert.equal(control.dispatchCalls.length, 1)

    await emitWsFrame(control, wakeupFrame(KSA_TASK, KSA))
    assert.equal(control.claimCalls.length, 2)
    assert.deepEqual(control.claimCalls[1]!.body.storeIds, [KSA])
    assert.equal(control.dispatchCalls.length, 2)
    const second = control.dispatchCalls[1]!
    assert.match(second.slots.subject, /【当前接单店铺上下文 · 云桥动态路由锁定】/)
    assert.match(second.slots.subject, /Global Store KSA/)
    assert.match(second.slots.subject, new RegExp(KSA))
    assert.match(second.slots.subject, /noon_ksa/)
    assert.match(second.slots.subject, /SA/)
    assert.match(second.slots.subject, /店铺B任务/)
    assert.equal(
      second.bodyText.startsWith(
        '【当前接单店铺上下文 · 云桥动态路由锁定】\n' +
        '店铺名称：Global Store KSA\n' +
        `店铺标识（store_id）：${KSA}\n` +
        '平台与站点：noon_ksa · SA\n' +
        '路由准则：本任务归属当前云桥激活店铺，请本机同名团队严格按该店铺上下文执行。\n'
      ),
      true
    )
    assert.match(second.bodyText, /店铺B任务/)
    assert.equal(second.bodyText.includes(US), false)
    await request('team.stopWatch')
  } finally {
    if (worker) await worker.deactivate().catch(() => undefined)
    resetTeamState()
    setTeamCliRunnerForTest(null)
    setCliRunnerForTest(null)
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

test('v0.4.2 law3: disabled store seats reuse 5/5 without deleting any of the 13 local bots and non-publisher market publish is forbidden before network', async () => {
  const home = await tempHome()
  const previousHome = process.env.HOME
  let worker: any = null
  try {
    const enabledSlugs = ['ceo', 'product', 'traffic', 'service', 'account']
    const five = buildTeam({ storeId: US, storeName: 'Global Store US', enabledSlugs })
    const botDirs = new Map<string, string>()
    const souls = new Map<string, Buffer>()
    const seats = SEAT_DEFS.map(([, name], index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      name
    }))
    for (let index = 0; index < seats.length; index += 1) {
      const seat = seats[index]!
      const botDir = await writeBot(home, `d-${index}`, seat.name, evolvedSoul(seat.name))
      botDirs.set(seat.name, botDir)
      souls.set(seat.name, await fs.readFile(path.join(botDir, 'SOUL.md')))
    }
    const control = installTransports({ teamsByStore: { [US]: five.teamFixture, [KSA]: five.teamFixture } })
    installCli({ seats, control })
    process.env.HOME = home
    const host = hostWith(GLOBAL_ORIGIN)
    worker = await mountWorker(workerMain, { host })
    const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<any>

    await request('login.start', { cloudUrl: GLOBAL_ORIGIN })
    await request('login.poll')
    const connected = await request('sync.connect')
    assert.equal(connected.team.cloudBotCount, 5)
    assert.equal(connected.team.localMatchedCount, 5)
    assert.equal(connected.team.missingCount, 0)
    assert.equal(connected.soulReuseSummary, '已复用本机同名团队 5/5 席（本地 SOUL 已保留）')
    assert.equal(connected.soulReuse.matched, 5)
    assert.equal(connected.soulReuse.enabledTotal, 5)
    assert.equal(connected.soulDiffs.length, 5)
    // Every one of the 13 local bot directories remains physically intact.
    assert.equal((await fs.readdir(path.join(home, '.orca', 'bots'))).length, 13)
    for (const seat of seats) {
      const dir = botDirs.get(seat.name)!
      assert.deepEqual(await fs.readFile(path.join(dir, 'SOUL.md')), souls.get(seat.name))
      assert.ok((await fs.readFile(path.join(dir, 'bot.json'), 'utf8')).includes(seat.name))
      assert.equal((await fs.readdir(dir)).includes('.SOUL.local.bak'), false)
    }
    const synced = await request('team.syncBots', { selectedAgent: 'antigravity' })
    assert.equal(synced.mode, 'already_ready')
    assert.deepEqual(synced.commandLines, [])
    assert.equal(synced.commandLineCount, 0)

    // Ordinary customer cannot publish official market: worker blocks before any network write.
    assert.equal(connected.canPublishOfficialMarket, false)
    const marketCallsBefore = control.postBridgeCalls.filter((item) => item.path.includes('/market/publish')).length
    let publishError: any = null
    try {
      await request('market.publishFromLocal', { version: '1.1.0' })
    } catch (error) {
      publishError = error
    }
    assert.ok(publishError)
    assert.equal(publishError.code, 'market_publish_forbidden')
    assert.equal(
      control.postBridgeCalls.filter((item) => item.path.includes('/market/publish')).length,
      marketCallsBefore
    )
    await request('team.stopWatch')
  } finally {
    if (worker) await worker.deactivate().catch(() => undefined)
    resetTeamState()
    setTeamCliRunnerForTest(null)
    setCliRunnerForTest(null)
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})
