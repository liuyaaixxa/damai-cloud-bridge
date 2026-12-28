import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { assertArgvSafe, buildCliArgv } from './cli.ts'
import {
  CLOUD_TIMEOUT_MESSAGE,
  CLOUD_TIMEOUT_RETRY_DELAY_MS,
  DEFAULT_CLOUD_TIMEOUT_MS,
  MIN_RETRY_RESERVE_MS,
  PANEL_RPC_BUDGET_MS,
  bootstrapStore,
  devicePoll,
  deviceStart,
  getBridge,
  isCloudTimeoutError,
  postBridge,
  postBridgeV2,
  runWithPanelRpcDeadline,
  setCloudTransportForTest
} from './cloud-client.ts'
import { EdgeCeoCoordinator } from './edge-ceo.ts'
import { fixtureClaimRes, fixtureRegisterPending, fixtureRegisterRegistered, SYNTHETIC, SYNTHETIC_STORES } from './fixtures.ts'
import { LOCAL_REGISTRY_ERROR_MESSAGE, pickHelperBot, resolveLiveLocalBots } from './local-bots.ts'
import {
  buildOfficialMarketPublishPayload,
  collectLocalChangesForPush,
  computeMissingSeatsFromDisk,
  hydrateLocalSouls,
  inspectLocalTeam,
  mountSkills,
  resetTeamState,
  resolveSoulConflictLocally,
  syncBots,
  type TeamBotManifestItem,
  type TeamSkillContent
} from './team.ts'

const CEO_NAME = '大麦 CEO'
const REMOTE_GHOST_ID = 'd1b0f89a-aba6-4275-94ac-0cb35c89621d'
const THREE_GHOST_ONE = '11111111-1111-4111-8111-111111111101'
const THREE_LIVE_ID = '33333333-3333-4333-8333-333333333303'

const SEAT_DEFS: ReadonlyArray<readonly [string, string]> = [
  ['ceo', '大麦 CEO'],
  ['product', '大麦-选品商品'],
  ['traffic', '大麦-流量内容'],
  ['bd', '大麦-达人BD与竞品'],
  ['writer', '大麦-内容编剧'],
  ['visual', '大麦-视觉生成'],
  ['post-qc', '大麦-后期质检'],
  ['ads', '大麦-广告投流'],
  ['service', '大麦-客服口碑'],
  ['account', '大麦-客户经理'],
  ['assistant', '大秘 CEO助理'],
  ['hr', '大麦-HR'],
  ['strategy', '大麦-战略参谋部']
]

function makeGhostManifest(skillSlug = 'super-damai-store-patrol'): { manifest: TeamBotManifestItem[]; contents: Map<string, TeamSkillContent> } {
  const skillMd = `---\nname: ${skillSlug}\ndescription: "只读技能 ${skillSlug}"\n---\n\n# ${skillSlug}\n\n只读核对。\n`
  const sha = 'a'.repeat(64)
  const contents = new Map<string, TeamSkillContent>([
    [skillSlug, { skillMd, skillMdSha256: sha, bundleSha256: 'b'.repeat(64) }]
  ])
  const manifest = SEAT_DEFS.map(([slug, name], index) => ({
    botId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    slug,
    name,
    displayName: name,
    roleGroup: index === 0 ? '统筹' : '运营',
    purpose: `${name} 只读核对。`,
    recommendedAgent: 'antigravity' as const,
    skills: index === 0
      ? [{ slug: skillSlug, version: '1.1.0', bundleSha256: 'b'.repeat(64), skillMdSha256: sha }]
      : []
  }))
  return { manifest, contents }
}

async function tempHome(): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'damai-v042-root-'))
}

async function writeBotDir(
  home: string,
  dirName: string,
  name: string,
  id: string,
  soul = '',
  skill?: { slug: string; text: string }
): Promise<string> {
  const dir = path.join(home, '.orca', 'bots', dirName)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'bot.json'), JSON.stringify({ id, name, agent: 'antigravity' }), 'utf8')
  if (soul) await fs.writeFile(path.join(dir, 'SOUL.md'), soul, 'utf8')
  if (skill) {
    const skillDir = path.join(dir, 'skills', skill.slug)
    await fs.mkdir(skillDir, { recursive: true })
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), skill.text, 'utf8')
  }
  return dir
}

function liveBotsJson(bots: { id: string; name: string }[]): string {
  return JSON.stringify({ ok: true, result: { bots: bots.map((bot) => ({ id: bot.id, name: bot.name, agent: 'antigravity', paused: false })) } })
}

function fakeRunner(handler: (args: readonly string[]) => Promise<string> | string) {
  const calls: string[][] = []
  const run = async (args: readonly string[]): Promise<string> => {
    assertArgvSafe([...args])
    calls.push([...args])
    const out = await handler(args)
    return typeof out === 'string' ? out : JSON.stringify(out)
  }
  return { calls, run }
}

function abortableHangingFetch(signal?: AbortSignal | null): Promise<Response> {
  return new Promise<Response>((_, reject) => {
    const abortError = () => {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      reject(error)
    }
    if (signal?.aborted) {
      abortError()
      return
    }
    signal?.addEventListener('abort', abortError, { once: true })
  })
}

async function snapshotTree(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {}
  const walk = async (dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => [])
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) out[path.relative(root, full)] = await fs.readFile(full, 'utf8')
    }
  }
  await walk(root)
  return out
}

test('v0.4.2 P0-1: 13 deleted ghost seats with full SOUL/skills are 100% silently ignored by every local flow', async () => {
  const home = await tempHome()
  try {
    const { manifest, contents } = makeGhostManifest()
    const ghostDirs: string[] = []
    const ghostSnapshotBefore: string[] = []
    for (let index = 0; index < manifest.length; index += 1) {
      const seat = manifest[index]!
      const id = index === 0 ? REMOTE_GHOST_ID : `aaaaaaaa-aaaa-4aaa-8aaa-${String(index + 1).padStart(12, '0')}`
      const dirName = index === 0 ? 'ceo-2' : `ghost-${String(index + 1).padStart(2, '0')}`
      const soul = `# ${seat.name}\n\nGHOST_ONLY_MARKER_${index}\n`
      const dir = await writeBotDir(home, dirName, seat.name, id, soul, {
        slug: 'super-damai-store-patrol',
        text: `---\nname: super-damai-store-patrol\ndescription: "幽灵技能"\n---\n\nGHOST_SKILL_MARKER_${index}\n`
      })
      ghostDirs.push(dir)
      ghostSnapshotBefore.push(JSON.stringify(await snapshotTree(dir)))
    }
    const liveBots = Array.from({ length: 15 }, (_, index) => ({
      id: `55555555-5555-4555-8555-${String(index + 1).padStart(12, '0')}`,
      name: `live-seat-${String(index + 1).padStart(2, '0')}`
    }))
    for (const bot of liveBots) {
      await writeBotDir(home, bot.name, bot.name, bot.id, `# ${bot.name}\n\n存活席位 ${bot.name}\n`)
    }
    const sentArgs: string[][] = []
    const { calls, run } = fakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') return liveBotsJson(liveBots)
      if (args[0] === 'terminal' && args[1] === 'list') {
        return JSON.stringify({
          ok: true,
          result: { terminals: [{ handle: 'term_v042_live_1', connected: true, orphaned: false, executionHostId: 'local' }] }
        })
      }
      if (args[0] === 'orchestration' && args[1] === 'send') {
        sentArgs.push([...args])
        return JSON.stringify({ ok: true, result: { chatId: 'chat-v042-1' } })
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return JSON.stringify({ ok: true, result: { chats: [{ id: 'chat-v042-1', closed: false, lastActivityAt: 1 }] } })
      }
      return JSON.stringify({ ok: true, result: { agents: [] } })
    })

    const inspection = await inspectLocalTeam(manifest, { homeDir: home, runCli: run })
    assert.equal(inspection.localMatchedCount, 0)
    assert.equal(inspection.missingCount, 13)
    assert.equal(inspection.localBotCount, 15)
    assert.equal(inspection.matchedBots.length, 0)
    assert.equal(inspection.localBotDirs.has(CEO_NAME), false)
    assert.equal(inspection.botIds.has(CEO_NAME), false)
    assert.deepEqual(inspection.localBots.map((bot) => bot.name).sort(), liveBots.map((bot) => bot.name).sort())
    assert.equal(pickHelperBot(inspection.localBots)?.name, 'live-seat-01')

    const hydrated = await hydrateLocalSouls({
      homeDir: home,
      manifest,
      seats: manifest.map((seat) => ({
        id: seat.botId,
        slug: seat.slug,
        name: seat.name,
        displayName: seat.name,
        roleGroup: '运营',
        summary: seat.purpose,
        purposeSummary: seat.purpose,
        watchesSummary: '',
        doesSummary: '',
        reportsSummary: '',
        effectiveSoulMarkdown: `# ${seat.name}\n\nCLOUD_MARKER_${seat.slug}\n`,
        soulMarkdown: '',
        storeSoulAppendix: '',
        soulSha256: '',
        soulVersion: '1.0.0',
        skillSlugs: seat.skills.map((skill) => skill.slug),
        skills: seat.skills.map((skill) => ({
          slug: skill.slug,
          title: skill.slug,
          summary: '',
          version: skill.version,
          sha256: skill.skillMdSha256,
          skillMd: contents.get(skill.slug)!.skillMd,
          sizeBytes: Buffer.byteLength(contents.get(skill.slug)!.skillMd, 'utf8'),
          source: 'official_market' as const
        })),
        sourceKind: 'official_market' as const,
        marketPackSlug: null,
        marketPackVersion: null,
        sortOrder: 1,
        tierGroup: 'operations',
        defaultAgent: 'antigravity',
        isRequired: false,
        isStarter5: false,
        isEnabled: true
      })),
      mountSkills: true,
      runCli: run
    })
    assert.equal(hydrated.hydration.localMatched, 0)
    assert.equal(hydrated.hydration.missing, 13)
    assert.equal(hydrated.hydration.mountedSkills, 0)
    assert.deepEqual(hydrated.lastSyncedSoulShas, {})
    assert.equal(hydrated.actions.every((action) => action.kind === 'missing'), true)

    const mounted = await mountSkills(manifest, contents, { homeDir: home, runCli: run })
    assert.equal(mounted.mounted, 0)
    assert.equal(mounted.inspection.localMatchedCount, 0)
    for (let index = 0; index < ghostDirs.length; index += 1) {
      assert.equal(JSON.stringify(await snapshotTree(ghostDirs[index]!)), ghostSnapshotBefore[index])
    }

    const synced = await syncBots({
      selectedAgent: 'antigravity',
      teamManifest: manifest,
      storeSlug: 'ghost-store',
      homeDir: home,
      runCli: run
    })
    assert.equal(synced.mode, 'handoff')
    assert.equal(synced.missingCount, 13)
    assert.equal(synced.bootstrapBot, 'live-seat-01')
    assert.equal(synced.delivered, true)
    assert.equal(sentArgs.length, 1)
    const sendArgs = sentArgs[0]!
    const toValue = sendArgs[sendArgs.indexOf('--to') + 1] ?? ''
    assert.equal(toValue, 'bot:live-seat-01')
    assert.equal(sendArgs.some((arg) => arg.includes(REMOTE_GHOST_ID)), false)
    assert.equal(sendArgs.some((arg) => arg.includes('ceo-2')), false)

    const built = await buildOfficialMarketPublishPayload({ homeDir: home, version: '1.1.0', runCli: run })
    assert.equal(built.ok, false)
    assert.equal(built.payload.bots.length, 0)
    assert.equal(built.payload.skills.length, 0)
    assert.equal(built.missingSeats.length, 13)
    assert.equal(JSON.stringify(built).includes('GHOST_ONLY_MARKER'), false)
    assert.equal(JSON.stringify(built).includes('GHOST_SKILL_MARKER'), false)

    const coordinator = new EdgeCeoCoordinator({
      cliRunner: async (_orcaPath, commandId, slots = {}) => {
        const argv = buildCliArgv(commandId, slots)
        assertArgvSafe(argv)
        if (commandId === 'bot.listLocal') return { stdout: liveBotsJson(liveBots), stderr: '' }
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      },
      resolveCliPath: () => '/usr/bin/orca',
      homeDir: home
    })
    assert.equal(await coordinator.probeSeat(), false)
    for (let index = 0; index < ghostDirs.length; index += 1) {
      assert.equal(JSON.stringify(await snapshotTree(ghostDirs[index]!)), ghostSnapshotBefore[index])
    }
    assert.equal(calls.filter((args) => args[0] === 'bot' && args[1] === 'list').length >= 2, true)
  } finally {
    resetTeamState()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('v0.4.2 P0-2: same-name ceo ghost, ceo-2 ghost and live ceo-3 always route SOUL/SKILL/reverse-sync/CEO delivery to ceo-3', async () => {
  const home = await tempHome()
  try {
    const skillSlug = 'super-damai-store-patrol'
    const skillMd = `---\nname: ${skillSlug}\ndescription: "只读技能"\n---\n\n# ${skillSlug}\n\n只读核对。\n`
    const skillSha = (await import('node:crypto')).createHash('sha256').update(skillMd).digest('hex')
    const ghostOne = await writeBotDir(home, 'ceo', CEO_NAME, THREE_GHOST_ONE, '# CEO\n\nGHOST_ONE_SOUL\n', { slug: skillSlug, text: 'GHOST_ONE_SKILL\n' })
    const ghostTwo = await writeBotDir(home, 'ceo-2', CEO_NAME, REMOTE_GHOST_ID, '# CEO\n\nGHOST_TWO_SOUL\n', { slug: skillSlug, text: 'GHOST_TWO_SKILL\n' })
    const localEvolvedSoul = `# ${CEO_NAME}\n\n${'本机长期演化章程与运营口径保留内容。'.repeat(50)}\n\n## 本地扩展\n\nLOCAL_EVOLVED_CEO_MARKER\n`
    const liveDir = await writeBotDir(home, 'ceo-3', CEO_NAME, THREE_LIVE_ID, localEvolvedSoul)
    const ghostOneBefore = JSON.stringify(await snapshotTree(ghostOne))
    const ghostTwoBefore = JSON.stringify(await snapshotTree(ghostTwo))
    const { run } = fakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return liveBotsJson([{ id: THREE_LIVE_ID, name: CEO_NAME }])
      }
      if (args[0] === 'terminal' && args[1] === 'list') return JSON.stringify({ ok: true, result: { terminals: [] } })
      if (args[0] === 'agent' && args[1] === 'list') return JSON.stringify({ ok: true, result: { agents: [] } })
      if (args[0] === 'worktree' && args[1] === 'list') return JSON.stringify({ ok: true, result: { worktrees: [] } })
      if (args[0] === 'terminal' && args[1] === 'create') {
        return JSON.stringify({ ok: true, result: { terminal: { handle: 'term_v042_ephemeral' } } })
      }
      if (args[0] === 'terminal' && args[1] === 'close') return JSON.stringify({ ok: true })
      if (args[0] === 'orchestration' && args[1] === 'send') return JSON.stringify({ ok: true, result: { reply: '交付完成' } })
      return JSON.stringify({ ok: true })
    })
    const manifest: TeamBotManifestItem[] = [
      {
        botId: '00000000-0000-4000-8000-000000000001',
        slug: 'ceo',
        name: CEO_NAME,
        displayName: CEO_NAME,
        roleGroup: '统筹',
        purpose: '统筹。',
        recommendedAgent: 'antigravity',
        skills: [{ slug: skillSlug, version: '1.1.0', bundleSha256: 'b'.repeat(64), skillMdSha256: skillSha }]
      }
    ]
    const contents = new Map<string, TeamSkillContent>([[skillSlug, { skillMd, skillMdSha256: skillSha, bundleSha256: 'b'.repeat(64) }]])
    const cloudSeat = {
      id: manifest[0]!.botId,
      slug: 'ceo',
      name: CEO_NAME,
      displayName: CEO_NAME,
      roleGroup: '统筹' as const,
      summary: '统筹。',
      purposeSummary: '统筹。',
      watchesSummary: '',
      doesSummary: '',
      reportsSummary: '',
      effectiveSoulMarkdown: '# 大麦 CEO\n\nCLOUD_CEO_SOUL\n',
      soulMarkdown: '',
      storeSoulAppendix: '',
      soulSha256: (await import('node:crypto')).createHash('sha256').update('# 大麦 CEO\n\nCLOUD_CEO_SOUL\n').digest('hex'),
      soulVersion: '1.0.0',
      skillSlugs: [skillSlug],
      skills: [{
        slug: skillSlug,
        title: skillSlug,
        summary: '',
        version: '1.1.0',
        sha256: skillSha,
        skillMd,
        sizeBytes: Buffer.byteLength(skillMd, 'utf8'),
        source: 'official_market' as const
      }],
      sourceKind: 'official_market' as const,
      marketPackSlug: null,
      marketPackVersion: null,
      sortOrder: 1,
      tierGroup: 'operations' as const,
      defaultAgent: 'antigravity' as const,
      isRequired: true,
      isStarter5: true,
      isEnabled: true
    }
    const inspection = await inspectLocalTeam(manifest, { homeDir: home, runCli: run })
    assert.equal(inspection.localMatchedCount, 1)
    assert.equal(inspection.missingCount, 0)
    assert.equal(inspection.localBots.length, 1)
    assert.equal(inspection.localBots[0]!.id, THREE_LIVE_ID)
    assert.equal(await fs.realpath(inspection.localBotDirs.get(CEO_NAME)!), await fs.realpath(liveDir))
    assert.equal(inspection.matchedBots[0]!.botDir, await fs.realpath(liveDir))

    const hydrated = await hydrateLocalSouls({
      homeDir: home,
      manifest,
      seats: [cloudSeat],
      skillContents: contents,
      mountSkills: false,
      runCli: run
    })
    assert.equal(hydrated.hydration.localMatched, 1)
    assert.equal(hydrated.hydration.keptLocal, 1)
    assert.equal(hydrated.actions[0]!.kind, 'kept_local')
    assert.equal(await fs.readFile(path.join(liveDir, 'SOUL.md'), 'utf8'), localEvolvedSoul)
    assert.equal(JSON.stringify(await snapshotTree(ghostOne)), ghostOneBefore)
    assert.equal(JSON.stringify(await snapshotTree(ghostTwo)), ghostTwoBefore)

    const adopted = await resolveSoulConflictLocally({
      name: CEO_NAME,
      choice: 'use_cloud',
      confirmed: true,
      homeDir: home,
      seats: [cloudSeat],
      runCli: run
    })
    assert.equal(adopted.action, 'backed_up_and_use_cloud')
    assert.match(adopted.backupPath ?? '', /ceo-3\/\.SOUL\.local\.bak$/)
    assert.equal(await fs.readFile(path.join(liveDir, '.SOUL.local.bak'), 'utf8'), localEvolvedSoul)
    assert.equal(await fs.readFile(path.join(liveDir, 'SOUL.md'), 'utf8'), '# 大麦 CEO\n\nCLOUD_CEO_SOUL\n')
    assert.equal((await fs.readdir(ghostOne)).includes('.SOUL.local.bak'), false)
    assert.equal((await fs.readdir(ghostTwo)).includes('.SOUL.local.bak'), false)

    const mounted = await mountSkills(manifest, contents, { homeDir: home, runCli: run })
    assert.equal(mounted.mounted, 1)
    assert.equal(mounted.failed.length, 0)
    assert.equal(await fs.readFile(path.join(liveDir, 'skills', skillSlug, 'SKILL.md'), 'utf8'), skillMd)
    assert.equal(await fs.readFile(path.join(ghostOne, 'skills', skillSlug, 'SKILL.md'), 'utf8'), 'GHOST_ONE_SKILL\n')
    assert.equal(await fs.readFile(path.join(ghostTwo, 'skills', skillSlug, 'SKILL.md'), 'utf8'), 'GHOST_TWO_SKILL\n')

    await fs.writeFile(path.join(liveDir, 'SOUL.md'), '# 大麦 CEO\n\nREVERSE_SYNC_LIVE_MARKER\n', 'utf8')
    const built = await collectLocalChangesForPush({
      homeDir: home,
      runCli: run,
      storeId: SYNTHETIC_STORES.us.storeId,
      seats: [cloudSeat],
      allStoreBotNames: [CEO_NAME],
      selectedBotNames: [CEO_NAME]
    })
    const candidate = built.payload.bots.find((bot) => bot.name === CEO_NAME)
    assert.ok(candidate)
    assert.equal(candidate.soulMarkdown.includes('REVERSE_SYNC_LIVE_MARKER'), true)
    assert.equal(candidate.soulMarkdown.includes('GHOST_'), false)

    const task = fixtureClaimRes(SYNTHETIC_STORES.us.storeId).task
    const cliCalls: { commandId: string; slots: Record<string, string> }[] = []
    const coordinator = new EdgeCeoCoordinator({
      cliRunner: async (_orcaPath, commandId, slots = {}) => {
        const argv = buildCliArgv(commandId, slots)
        assertArgvSafe(argv)
        cliCalls.push({ commandId, slots: { ...slots } })
        if (commandId === 'bot.listLocal') return { stdout: liveBotsJson([{ id: THREE_LIVE_ID, name: CEO_NAME }]), stderr: '' }
        if (commandId === 'terminal.listLocal') return { stdout: JSON.stringify({ ok: true, result: { terminals: [] } }), stderr: '' }
        if (commandId === 'agent.listLocal') return { stdout: JSON.stringify({ ok: true, result: { agents: [] } }), stderr: '' }
        if (commandId === 'worktree.listLocal') return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }), stderr: '' }
        if (commandId === 'terminal.createSender') {
          return { stdout: JSON.stringify({ ok: true, result: { terminal: { handle: 'term_v042_live_ephemeral' } } }), stderr: '' }
        }
        if (commandId === 'terminal.closeSenderTab') return { stdout: JSON.stringify({ ok: true }), stderr: '' }
        if (commandId === 'orch.ceo') return { stdout: JSON.stringify({ ok: true, result: { reply: '本地 CEO 已接单' } }), stderr: '' }
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      },
      resolveCliPath: () => '/usr/bin/orca',
      homeDir: home
    })
    const stdout = await coordinator.wake(task, {
      origin: 'https://cloud.example.test',
      auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken }
    })
    assert.match(stdout, /本地 CEO 已接单/)
    const createCall = cliCalls.find((call) => call.commandId === 'terminal.createSender')
    assert.ok(createCall)
    const liveReal = await fs.realpath(liveDir)
    assert.equal(createCall.slots.worktree, `path:${liveReal}`)
    assert.equal(createCall.slots.worktree.includes('ceo-2'), false)
    const orchCall = cliCalls.find((call) => call.commandId === 'orch.ceo')
    assert.ok(orchCall)
    assert.equal(orchCall.slots.to, THREE_LIVE_ID)
    assert.equal(orchCall.slots.from, 'term_v042_live_ephemeral')
    assert.equal(cliCalls.some((call) => call.slots.to === REMOTE_GHOST_ID || call.slots.to === THREE_GHOST_ONE), false)
    assert.equal(await fs.readFile(path.join(ghostOne, 'SOUL.md'), 'utf8'), '# CEO\n\nGHOST_ONE_SOUL\n')
    assert.equal(await fs.readFile(path.join(ghostTwo, 'SOUL.md'), 'utf8'), '# CEO\n\nGHOST_TWO_SOUL\n')
  } finally {
    resetTeamState()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('v0.4.2 P0-3: paired remote same-name CEO plus local deleted ghost dir still yields 0 live CEO', async () => {
  const home = await tempHome()
  try {
    await writeBotDir(home, 'ceo-2', CEO_NAME, REMOTE_GHOST_ID, '# 大麦 CEO\n\nDELETED_GHOST\n')
    const remoteJson = JSON.stringify({
      ok: true,
      result: {
        bots: [
          { id: '44444444-4444-4444-8444-444444444441', name: CEO_NAME, server: { name: 'paired-host', on: 'paired-host' } },
          { id: '44444444-4444-4444-8444-444444444442', name: CEO_NAME, client: { name: 'paired-host' }, onClient: true },
          { id: '44444444-4444-4444-8444-444444444443', name: CEO_NAME, hostId: 'paired-host' },
          { id: '44444444-4444-4444-8444-444444444444', name: CEO_NAME, identity: { executionHostId: 'paired-host' } }
        ]
      }
    })
    const { run } = fakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') return remoteJson
      return JSON.stringify({ ok: true })
    })
    const { manifest } = makeGhostManifest()
    const inspection = await inspectLocalTeam([manifest[0]!], { homeDir: home, runCli: run })
    assert.equal(inspection.localMatchedCount, 0)
    assert.equal(inspection.missingCount, 1)
    assert.equal(inspection.localBotCount, 0)
    assert.equal(inspection.localBotDirs.size, 0)

    const missing = await computeMissingSeatsFromDisk([manifest[0]!], { homeDir: home, runCli: run })
    assert.equal(missing.length, 1)
    assert.equal(missing[0]!.name, CEO_NAME)

    const synced = await syncBots({
      selectedAgent: 'antigravity',
      teamManifest: [manifest[0]!],
      storeSlug: 'remote-ghost',
      homeDir: home,
      runCli: run
    })
    assert.equal(synced.mode, 'zero_bot_guide')
    assert.equal(synced.missingCount, 1)
    assert.equal(await fs.readFile(path.join(home, '.orca', 'bots', 'ceo-2', 'SOUL.md'), 'utf8'), '# 大麦 CEO\n\nDELETED_GHOST\n')

    const coordinator = new EdgeCeoCoordinator({
      cliRunner: async (_orcaPath, commandId, slots = {}) => {
        const argv = buildCliArgv(commandId, slots)
        assertArgvSafe(argv)
        if (commandId === 'bot.listLocal') return { stdout: remoteJson, stderr: '' }
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      },
      resolveCliPath: () => '/usr/bin/orca',
      homeDir: home
    })
    assert.equal(await coordinator.probeSeat(), false)
  } finally {
    resetTeamState()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('v0.4.2 P0-4: rc!==0 / invalid output is a hard conservative error; rc===0 empty and text output are valid', async () => {
  const home = await tempHome()
  try {
    const { manifest, contents } = makeGhostManifest()
    const ghostDir = await writeBotDir(home, 'ceo-2', CEO_NAME, REMOTE_GHOST_ID, '# 大麦 CEO\n\nGHOST_UNTOUCHED\n', {
      slug: 'super-damai-store-patrol',
      text: 'GHOST_SKILL_UNTOUCHED\n'
    })
    const ghostBefore = JSON.stringify(await snapshotTree(ghostDir))
    const failing = fakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') throw Object.assign(new Error('Command failed with exit code 1'), { code: 1 })
      return JSON.stringify({ ok: true })
    })
    const inspection = await inspectLocalTeam(manifest, { homeDir: home, runCli: failing.run })
    assert.equal(inspection.localRegistryError, LOCAL_REGISTRY_ERROR_MESSAGE)
    assert.equal(inspection.localMatchedCount, 0)
    assert.equal(inspection.missingCount, 13)
    assert.equal(inspection.localBotCount, 0)
    assert.equal(inspection.localBots.length, 0)
    assert.equal(inspection.localBotDirs.size, 0)

    await assert.rejects(
      () => hydrateLocalSouls({ homeDir: home, manifest, runCli: failing.run, mountSkills: false }),
      (error: any) => error?.code === 'local_registry_unavailable' && error.message === LOCAL_REGISTRY_ERROR_MESSAGE
    )
    await assert.rejects(
      () => mountSkills(manifest, contents, { homeDir: home, runCli: failing.run }),
      (error: any) => error?.code === 'local_registry_unavailable' && error.message === LOCAL_REGISTRY_ERROR_MESSAGE
    )
    await assert.rejects(
      () => syncBots({ selectedAgent: 'antigravity', teamManifest: manifest, homeDir: home, runCli: failing.run }),
      (error: any) => error?.code === 'local_registry_unavailable' && error.message === LOCAL_REGISTRY_ERROR_MESSAGE
    )
    await assert.rejects(
      () => buildOfficialMarketPublishPayload({ homeDir: home, version: '1.1.0', runCli: failing.run }),
      (error: any) => error?.code === 'local_registry_unavailable' && error.message === LOCAL_REGISTRY_ERROR_MESSAGE
    )
    await assert.rejects(
      () => computeMissingSeatsFromDisk(manifest, { homeDir: home, runCli: failing.run }),
      (error: any) => error?.message === LOCAL_REGISTRY_ERROR_MESSAGE
    )
    const invalidFake = fakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') return 'command crashed without JSON'
      return JSON.stringify({ ok: true })
    })
    const invalidInspection = await inspectLocalTeam(manifest, { homeDir: home, runCli: invalidFake.run })
    assert.equal(invalidInspection.localRegistryError, LOCAL_REGISTRY_ERROR_MESSAGE)

    const ghostCoordinator = new EdgeCeoCoordinator({
      cliRunner: async (_orcaPath, commandId, slots = {}) => {
        const argv = buildCliArgv(commandId, slots)
        assertArgvSafe(argv)
        if (commandId === 'bot.listLocal') throw Object.assign(new Error('Command failed'), { code: 1 })
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      },
      resolveCliPath: () => '/usr/bin/orca',
      homeDir: home
    })
    assert.equal(await ghostCoordinator.probeSeat(), false)
    assert.equal(JSON.stringify(await snapshotTree(ghostDir)), ghostBefore)

    // rc===0 empty local list is valid: 13 missing, no registry error, zero_bot_guide (never blind ghost delivery).
    const emptyFake = fakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') return JSON.stringify({ ok: true, result: { bots: [] } })
      if (args[0] === 'terminal' || args[0] === 'orchestration') throw new Error('must not deliver to ghosts')
      return JSON.stringify({ ok: true })
    })
    const emptyInspection = await inspectLocalTeam(manifest, { homeDir: home, runCli: emptyFake.run })
    assert.equal(emptyInspection.localRegistryError, null)
    assert.equal(emptyInspection.localMatchedCount, 0)
    assert.equal(emptyInspection.missingCount, 13)
    assert.equal(emptyInspection.localBotCount, 0)
    const emptyMissing = await computeMissingSeatsFromDisk(manifest, { homeDir: home, runCli: emptyFake.run })
    assert.equal(emptyMissing.length, 13)
    const emptySync = await syncBots({
      selectedAgent: 'antigravity',
      teamManifest: manifest,
      storeSlug: 'empty-store',
      homeDir: home,
      runCli: emptyFake.run
    })
    assert.equal(emptySync.mode, 'zero_bot_guide')
    assert.equal(emptySync.missingCount, 13)
    assert.equal(emptyFake.calls.some((args) => args[0] === 'terminal' || args[0] === 'orchestration'), false)

    // rc===0 text fallback parses exact local lines and strictly skips paired remote sections.
    const liveId = '66666666-6666-4666-8666-666666666666'
    await writeBotDir(home, 'ceo-3', CEO_NAME, liveId, '# 大麦 CEO\n\nTEXT_LIVE\n')
    const remoteId = '77777777-7777-4777-8777-777777777777'
    const textOutput = [
      `"bot:${CEO_NAME}" (antigravity)  id address: bot:${liveId}`,
      '  For: "只读统筹"',
      '',
      'Paired servers:',
      `"bot:${CEO_NAME}" (opencode)  id address: bot:${remoteId} --on paired-host`,
      `"bot:${CEO_NAME}" (opencode)  id address: bot:${REMOTE_GHOST_ID} (on "paired-host")`,
      ''
    ].join('\n')
    const textFake = fakeRunner((args) => {
      if (args[0] === 'bot' && args[1] === 'list') return textOutput
      return JSON.stringify({ ok: true })
    })
    const textInspection = await inspectLocalTeam([manifest[0]!], { homeDir: home, runCli: textFake.run })
    assert.equal(textInspection.localRegistryError, null)
    assert.equal(textInspection.localMatchedCount, 1)
    assert.equal(textInspection.localBots.length, 1)
    assert.equal(textInspection.localBots[0]!.id, liveId)
    assert.equal(textInspection.botIds.get(CEO_NAME), liveId)
    assert.equal(textInspection.botIds.has(remoteId), false)

    const live = await resolveLiveLocalBots({
      homeDir: home,
      listLocal: async () => {
        assertArgvSafe(['bot', 'list', '--environment', 'local', '--json'])
        return textOutput
      }
    })
    assert.equal(live.ok, true)
    assert.equal(live.liveBotsById.has(liveId), true)
    assert.equal(live.liveBotsById.has(remoteId), false)
    assert.equal(live.localBots.some((bot) => bot.botDir.endsWith(`${path.sep}ceo-2`)), false)
  } finally {
    resetTeamState()
    await fs.rm(home, { recursive: true, force: true })
  }
})

test('v0.4.2 P1: cloud-client 20s default timeout, 800ms single retry for read-only/idempotent calls, Chinese timeout diagnostic', async () => {
  assert.equal(DEFAULT_CLOUD_TIMEOUT_MS, 20_000)
  assert.equal(CLOUD_TIMEOUT_RETRY_DELAY_MS, 800)
  assert.equal(CLOUD_TIMEOUT_MESSAGE, '连接云端超时（请检查本机系统代理如 10808 节点延迟后重试）')
  assert.equal(isCloudTimeoutError(Object.assign(new Error('x'), { name: 'TimeoutError' })), true)
  assert.equal(isCloudTimeoutError(new DOMException('This operation was aborted', 'AbortError')), true)
  assert.equal(isCloudTimeoutError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_CONNECT_TIMEOUT' } })), true)
  assert.equal(isCloudTimeoutError(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } })), true)
  assert.equal(isCloudTimeoutError(Object.assign(new Error('connect timeout'), { code: 'ETIMEDOUT' })), true)
  assert.equal(isCloudTimeoutError(new Error('cloud origin is invalid')), false)

  const origin = 'https://cloud.example.test'
  const auth = { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken }
  const originalFetch = globalThis.fetch
  setCloudTransportForTest(null)
  try {
    // First TimeoutError then 200 OK: deviceStart retries exactly once after retryDelayMs.
    let calls = 0
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls += 1
      if (calls === 1) {
        const err = new Error('The operation timed out.')
        err.name = 'TimeoutError'
        throw err
      }
      assert.match(String(input), /\/api\/bridge\/register$/)
      return new Response(JSON.stringify(fixtureRegisterPending(origin)), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof fetch
    const startTime = Date.now()
    const pending = await deviceStart(origin, {
      nodeName: '超级达麦云桥接',
      orcaVersion: '1.4.323',
      hostApiVersion: '1.10',
      pluginVersion: '0.4.2',
      capabilities: ['secrets:own']
    }, { timeoutMs: 40, retryDelayMs: 20 })
    assert.equal(calls, 2)
    assert.equal(Date.now() - startTime >= 10, true)
    assert.match(JSON.stringify(pending), /verificationUrl/)

    // AbortError first, then 200 OK: login.poll retries.
    calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      if (calls === 1) throw new DOMException('This operation was aborted', 'AbortError')
      return new Response(JSON.stringify(fixtureRegisterRegistered(origin, 'us')), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof fetch
    const registered = await devicePoll(origin, 'ABCD1234', { timeoutMs: 40, retryDelayMs: 1 })
    assert.equal(calls, 2)
    assert.match(JSON.stringify(registered), /registered|wsUrl/)

    // TypeError: fetch failed with undici cause code: team config GET retries and succeeds.
    calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      if (calls === 1) {
        throw new TypeError('fetch failed', { cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }) })
      }
      return new Response(JSON.stringify({ ok: true, nodeId: SYNTHETIC.nodeId }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof fetch
    const me = await getBridge(origin, '/api/bridge/me', auth, { timeoutMs: 40, retryDelayMs: 1 })
    assert.equal(calls, 2)
    assert.equal((me as { ok?: boolean }).ok, true)

    // Heartbeat POST is naturally idempotent and retries once on timeout.
    calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      if (calls === 1) {
        throw new TypeError('fetch failed', { cause: { code: 'UND_ERR_HEADERS_TIMEOUT' } })
      }
      return new Response(JSON.stringify({ ok: true, heartbeatIntervalSec: 30, queuedTaskCount: 0 }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }) as typeof fetch
    const heartbeat = await postBridgeV2(origin, '/api/bridge/v2/nodes/heartbeat', { activeRuns: 0 }, auth, { timeoutMs: 40, retryDelayMs: 1 })
    assert.equal(calls, 2)
    assert.equal((heartbeat as { ok?: boolean }).ok, true)

    // Continuous timeout (2 attempts) normalizes to exact Chinese diagnosis with zero raw English.
    calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      const err = new Error('The operation timed out.')
      err.name = 'TimeoutError'
      throw err
    }) as typeof fetch
    await assert.rejects(
      () => deviceStart(origin, {
        nodeName: '超级达麦云桥接',
        orcaVersion: '1.4.323',
        hostApiVersion: '1.10',
        pluginVersion: '0.4.2',
        capabilities: ['secrets:own']
      }, { timeoutMs: 40, retryDelayMs: 1 }),
      (error: any) => {
        assert.equal(error.message, '连接云端超时（请检查本机系统代理如 10808 节点延迟后重试）')
        assert.equal(String(error.message).includes('The operation timed out.'), false)
        assert.equal(error.code, 'cloud_timeout')
        return true
      }
    )
    assert.equal(calls, 2)

    // A hanging fetch is aborted by the timeout instead of hanging forever, then retried once.
    calls = 0
    const abortableSignals: AbortSignal[] = []
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
      calls += 1
      const signal = init?.signal ?? null
      if (signal) abortableSignals.push(signal)
      if (calls === 1) return abortableHangingFetch(signal)
      return Promise.resolve(new Response(JSON.stringify(fixtureRegisterRegistered(origin, 'us')), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      }))
    }) as typeof fetch
    const recovered = await devicePoll(origin, 'EFGH5678', { timeoutMs: 20, retryDelayMs: 1 })
    assert.equal(calls, 2)
    assert.equal(abortableSignals.length, 2)
    assert.equal(abortableSignals[0]!.aborted, true)
    assert.equal(abortableSignals[1]!.aborted, false)
    assert.match(JSON.stringify(recovered), /registered|wsUrl/)

    // Non-retryable mutating POST times out once and still gets the Chinese diagnostic.
    calls = 0
    globalThis.fetch = (async () => {
      calls += 1
      throw new DOMException('The operation was aborted', 'AbortError')
    }) as typeof fetch
    await assert.rejects(
      () => postBridge(origin, '/api/bridge/team/push', { storeId: SYNTHETIC_STORES.us.storeId }, auth, { timeoutMs: 40, retryDelayMs: 1 }),
      (error: any) => error.message === '连接云端超时（请检查本机系统代理如 10808 节点延迟后重试）'
    )
    assert.equal(calls, 1)
  } finally {
    globalThis.fetch = originalFetch
    setCloudTransportForTest(null)
  }
})

test('v0.4.2 r2: panel RPC deadline caps serial cloud requests at 26,800ms and preserves 20s default outside panels', async () => {
  assert.equal(PANEL_RPC_BUDGET_MS, 26_800)
  assert.equal(MIN_RETRY_RESERVE_MS, 6_000)
  assert.equal(DEFAULT_CLOUD_TIMEOUT_MS, 20_000)
  assert.equal(CLOUD_TIMEOUT_RETRY_DELAY_MS, 800)
  assert.equal(DEFAULT_CLOUD_TIMEOUT_MS + CLOUD_TIMEOUT_RETRY_DELAY_MS + MIN_RETRY_RESERVE_MS, 26_800)
  assert.equal(PANEL_RPC_BUDGET_MS < 30_000, true)

  const origin = 'https://cloud.example.test'
  const nodeAuth = { nodeId: SYNTHETIC.nodeId, nodeToken: SYNTHETIC.nodeToken }
  const originalFetch = globalThis.fetch
  setCloudTransportForTest(null)
  let calls = 0
  const serialSignals: AbortSignal[] = []
  globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) => {
    calls += 1
    const signal = init?.signal ?? null
    if (signal) serialSignals.push(signal)
    return abortableHangingFetch(signal)
  }) as typeof fetch
  try {
    const started = Date.now()
    const messages = await runWithPanelRpcDeadline(async () => {
      const out: string[] = []
      for (let index = 0; index < 2; index += 1) {
        try {
          await bootstrapStore(origin, SYNTHETIC_STORES.us.storeId, nodeAuth, {
            localState: { bots: [], skills: {}, agentKinds: {} }
          })
        } catch (error: any) {
          out.push(String(error?.message ?? ''))
        }
      }
      return out
    }, {
      panelBudgetMs: 300,
      timeoutMs: 200,
      retryDelayMs: 8,
      minRetryReserveMs: 60
    })
    const elapsed = Date.now() - started
    assert.equal(calls, 1)
    assert.equal(serialSignals.length, 1)
    assert.equal(serialSignals[0]!.aborted, true)
    assert.deepEqual(messages, [CLOUD_TIMEOUT_MESSAGE, CLOUD_TIMEOUT_MESSAGE])
    assert.equal(elapsed < 400, true)
    assert.equal(messages.some((message) => message.includes('aborted') || message.includes('timed out')), false)
  } finally {
    globalThis.fetch = originalFetch
    setCloudTransportForTest(null)
  }
})
