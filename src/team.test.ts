import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { hasShellMeta } from './argv-safety.ts'
import { assertArgvSafe } from './cli.ts'
import {
  ALLOWED_AGENTS,
  defaultAvailableAgent,
  inspectLocalTeam,
  mountSkills,
  probeAvailableAgents,
  syncBots,
  type TeamBotManifestItem,
  type TeamSkillContent,
  type TeamBotSkillRef
} from './team.ts'

function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex')
}

function skillMdFor(slug: string, title: string): string {
  return `---\nname: ${slug}\ndescription: "${title} 只读岗位技能"\n---\n\n# ${title}\n\n只读执行说明。\n`
}

function makeManifest(count = 13): { manifest: TeamBotManifestItem[]; contents: Map<string, TeamSkillContent> } {
  const manifest: TeamBotManifestItem[] = []
  const contents = new Map<string, TeamSkillContent>()
  for (let i = 0; i < count; i += 1) {
    const slug = `seat-${String(i + 1).padStart(2, '0')}`
    const name = i === 0 ? '大麦 CEO' : `专岗-${i + 1}`
    const skillSlug = `skill-${String(i + 1).padStart(2, '0')}`
    const skillMd = skillMdFor(skillSlug, name)
    const skillMdSha256 = sha256Hex(skillMd)
    const bundleSha256 = 'b'.repeat(64)
    contents.set(skillSlug, { skillMd, skillMdSha256, bundleSha256 })
    const skill: TeamBotSkillRef = {
      slug: skillSlug,
      version: '1.1.0',
      bundleSha256,
      skillMdSha256
    }
    manifest.push({
      botId: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      slug,
      name,
      displayName: name,
      roleGroup: i === 0 ? '统筹' : '运营',
      purpose: `${name} 负责店铺只读核对并列出待补项。`,
      recommendedAgent: 'antigravity',
      skills: [skill]
    })
  }
  return { manifest, contents }
}

async function tempHome(): Promise<string> {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'damai-bridge-team-test-'))
}

async function writeBot(home: string, dirName: string, name: string, id?: string): Promise<string> {
  const dir = path.join(home, '.orca', 'bots', dirName)
  await fs.mkdir(dir, { recursive: true })
  const payload: Record<string, unknown> = { name, agent: 'antigravity' }
  if (id) payload.id = id
  await fs.writeFile(path.join(dir, 'bot.json'), JSON.stringify(payload), 'utf8')
  return dir
}

async function withTempHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = await tempHome()
  try {
    await fn(home)
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
}

describe('local team inspection and honest sync state', () => {
  test('machine with only erp reports 0 / 13 local seats and 13 missing', async () => {
    await withTempHome(async (home) => {
      const { manifest } = makeManifest(13)
      await writeBot(home, 'erp', 'erp')
      const inspection = await inspectLocalTeam(manifest, {
        homeDir: home,
        cliBotNames: ['erp']
      })
      assert.equal(inspection.cloudBotCount, 13)
      assert.equal(inspection.localBotCount, 1)
      assert.equal(inspection.localMatchedCount, 0)
      assert.equal(inspection.missingCount, 13)
      assert.equal(inspection.missingBots.length, 13)
      assert.equal(inspection.expectedSkillMountCount, 13)
      assert.equal(inspection.mountedSkillCount, 0)
      assert.equal(inspection.allReady, false)
      const emptyHome = await tempHome()
      try {
        const zero = await inspectLocalTeam(manifest, { homeDir: emptyHome, cliBotNames: [] })
        assert.equal(zero.localMatchedCount, 0)
        assert.equal(zero.cloudBotCount, 13)
        assert.equal(zero.missingCount, 13)
      } finally {
        await fs.rm(emptyHome, { recursive: true, force: true })
      }
    })
  })

  test('all 13 bots matched report 13 / 13 and skills mount to 13 / 13', async () => {
    await withTempHome(async (home) => {
      const { manifest, contents } = makeManifest(13)
      for (let i = 0; i < manifest.length; i += 1) {
        await writeBot(home, `bot-${i}`, manifest[i]!.name)
      }
      const before = await inspectLocalTeam(manifest, {
        homeDir: home,
        cliBotNames: manifest.map((seat) => seat.name)
      })
      assert.equal(before.localMatchedCount, 13)
      assert.equal(before.missingCount, 0)
      assert.equal(before.mountedSkillCount, 0)
      assert.equal(before.expectedSkillMountCount, 13)
      const mounted = await mountSkills(manifest, contents, {
        homeDir: home,
        cliBotNames: manifest.map((seat) => seat.name)
      })
      assert.equal(mounted.failed.length, 0)
      assert.equal(mounted.mounted, 13)
      assert.equal(mounted.inspection.mountedSkillCount, 13)
      assert.equal(mounted.inspection.allReady, true)
      for (let i = 0; i < manifest.length; i += 1) {
        const seat = manifest[i]!
        const slug = seat.skills[0]!.slug
        const target = path.join(home, '.orca', 'bots', `bot-${i}`, 'skills', slug, 'SKILL.md')
        const disk = await fs.readFile(target, 'utf8')
        assert.equal(disk, contents.get(slug)!.skillMd)
        const stat = await fs.stat(target)
        assert.equal(stat.mode & 0o777, 0o644)
      }
      const again = await mountSkills(manifest, contents, {
        homeDir: home,
        cliBotNames: manifest.map((seat) => seat.name)
      })
      assert.equal(again.mounted, 0)
      assert.equal(again.skipped, 13)
    })
  })

  test('agent probe filters to the whitelist and picks the first ready engine', async () => {
    const options = await probeAvailableAgents({
      runCli: async (args) => {
        assert.deepEqual([...args], ['agent', 'installed', '--json'])
        return JSON.stringify({
          ok: true,
          result: { agents: [{ id: 'claude' }, { id: 'antigravity' }, { id: 'grok' }] }
        })
      }
    })
    assert.equal(options.length, ALLOWED_AGENTS.length)
    assert.equal(options.find((item) => item.id === 'antigravity')?.available, true)
    assert.equal(options.find((item) => item.id === 'claude')?.available, true)
    assert.equal(options.find((item) => item.id === 'opencode')?.available, false)
    assert.equal(options.find((item) => item.id === 'codex')?.available, false)
    assert.equal(defaultAvailableAgent(options), 'antigravity')
  })
})

describe('team.syncBots two compliant build paths', () => {
  test('path A hands off escaped bot create cards through orchestration send and removes temp dir', async () => {
    await withTempHome(async (home) => {
      const { manifest } = makeManifest(13)
      await writeBot(home, 'ceo', '大麦 CEO')
      let capturedArgs: string[] = []
      let capturedBody = ''
      let capturedDirMode = 0
      let capturedFileMode = 0
      let bodyPathSeen = ''
      let focusArgs: string[] = []
      const result = await syncBots({
        selectedAgent: 'antigravity',
        teamManifest: manifest,
        storeSlug: 'demo-store',
        homeDir: home,
        cliBotNames: ['大麦 CEO'],
        runCli: async (args) => {
          assertArgvSafe([...args])
          for (const part of args) assert.equal(hasShellMeta(part), false)
          if (args[0] === 'orchestration') {
            capturedArgs = [...args]
            const bodyIdx = args.indexOf('--body-file')
            bodyPathSeen = args[bodyIdx + 1] ?? ''
            capturedBody = await fs.readFile(bodyPathSeen, 'utf8')
            const fileStat = await fs.stat(bodyPathSeen)
            capturedFileMode = fileStat.mode & 0o777
            const dirStat = await fs.stat(path.dirname(bodyPathSeen))
            capturedDirMode = dirStat.mode & 0o777
            assert.equal(existsSync(bodyPathSeen), true)
            return JSON.stringify({ ok: true, result: { chatId: 'chat-test-001' } })
          }
          if (args[0] === 'terminal' && args[1] === 'list') {
            return JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term_live_1', connected: true, orphaned: false }] } })
          }
          if (args[0] === 'bot' && args[1] === 'chats' && args[2] !== 'open') {
            return JSON.stringify({ ok: true, result: { chats: [{ id: '11111111-1111-4111-8111-111111111111', home: true, closed: false }] } })
          }
          focusArgs = [...args]
          return JSON.stringify({ ok: true })
        }
      })
      assert.equal(result.mode, 'handoff')
      assert.equal(result.bootstrapBot, '大麦 CEO')
      assert.equal(result.delivered, true)
      assert.equal(result.missingCount, 12)
      assert.equal(result.chatId, 'chat-test-001')
      assert.equal(result.focused, true)
      assert.deepEqual(focusArgs, [
        'bot',
        'chats',
        'open',
        'chat-test-001',
        '--bot',
        '大麦 CEO',
        '--focus',
        '--environment',
        'local',
        '--json'
      ])
      assert.deepEqual(capturedArgs, [
        'orchestration',
        'send',
        '--from',
        'term_live_1',
        '--to',
        'bot:大麦 CEO',
        '--chat',
        'new',
        '--type',
        'handoff',
        '--subject',
        '【超级达麦云桥】同步创建本店 AI 专岗团队（待建 12 席） · demo-store',
        '--body-file',
        bodyPathSeen,
        '--environment',
        'local',
        '--json'
      ])
      assert.equal(capturedArgs.includes('--full'), false)
      assert.equal(capturedArgs.includes('handoff'), true)
      assert.equal(capturedArgs[capturedArgs.indexOf('--body-file') + 1], bodyPathSeen)
      assert.match(bodyPathSeen, /^[A-Za-z0-9._/-]+$/)
      assert.equal(capturedFileMode, 0o600)
      assert.equal(capturedDirMode, 0o700)
      assert.equal(capturedArgs.some((arg) => arg === 'create'), false)
      assert.equal(capturedArgs.includes('--body'), false)
      assert.equal(existsSync(path.dirname(bodyPathSeen)), false)
      assert.equal(hasShellMeta(capturedArgs[capturedArgs.indexOf('--subject') + 1] ?? ''), false)
      assert.match(capturedBody, /orca bot create --environment local --offer --name '专岗-2' --agent 'antigravity' --purpose '专岗-2 负责店铺只读核对并列出待补项。'/)
      assert.equal(capturedBody.match(/^orca bot create --environment local --offer/gm)?.length, 12)
      assert.match(capturedBody, /orca bot create --help/)
      assert.match(capturedBody, /orca bot list --environment local/)
      assert.match(capturedBody, /--offer/)
      assert.match(capturedBody, /100% 零文件\/状态修改/)
      assert.match(capturedBody, /Create bot/)
      assert.match(capturedBody, /同步创建团队 Bots/)
      assert.equal(capturedBody.includes('.sh'), false)
      assert.equal(capturedBody.includes('#415'), false)
      assert.equal(capturedBody.includes('--on'), false)
      assert.equal(result.copyPrompt?.match(/^orca bot create --environment local --offer/gm)?.length, 12)
      assert.match(result.copyPrompt ?? '', /--agent 'antigravity'/)
    })
  })

  test('path A falls back to latest chats listing and calls focus when send omits chatId', async () => {
    await withTempHome(async (home) => {
      const { manifest } = makeManifest(13)
      await writeBot(home, 'ceo', '大麦 CEO')
      const calls: string[][] = []
      const result = await syncBots({
        selectedAgent: 'codex',
        teamManifest: manifest,
        storeSlug: 'demo-store',
        homeDir: home,
        cliBotNames: ['大麦 CEO'],
        runCli: async (args) => {
          assertArgvSafe([...args])
          for (const part of args) assert.equal(hasShellMeta(part), false)
          calls.push([...args])
          if (args[0] === 'orchestration') return JSON.stringify({ ok: true })
          if (args[0] === 'terminal' && args[1] === 'list') {
            return JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term_live_2', connected: true }] } })
          }
          if (args[0] === 'bot' && args[1] === 'chats' && args[2] !== 'open') {
            return JSON.stringify({
              ok: true,
              result: {
                bot: '大麦 CEO',
                chats: [
                  { id: '11111111-1111-4111-8111-111111111111', home: true, closed: false, lastActivityAt: 5 },
                  { id: 'older-chat', lastActivityAt: 10, closed: false },
                  { id: 'latest-chat', lastActivityAt: 20, closed: false }
                ]
              }
            })
          }
          return JSON.stringify({ ok: true })
        }
      })
      assert.equal(result.chatId, 'latest-chat')
      assert.equal(result.focused, true)
      const focus = calls.find((args) => args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open')
      assert.deepEqual(focus, [
        'bot',
        'chats',
        'open',
        'latest-chat',
        '--bot',
        '大麦 CEO',
        '--focus',
        '--environment',
        'local',
        '--json'
      ])
    })
  })

  test('path A sanitizes hostile store and bootstrap names with real assertArgvSafe', async () => {
    await withTempHome(async (home) => {
      const { manifest } = makeManifest(13)
      const hostileStore = `(US) $498.94 [VIP] 'test' & "demo"`
      const uuid = '198e6640-cba3-4dab-9c32-1d982d229d36'
      await writeBot(home, 'devbot', 'mybot (dev)', uuid)
      const calls: string[][] = []
      let capturedBody = ''
      let bodyFileSeen = ''
      const result = await syncBots({
        selectedAgent: 'claude',
        teamManifest: manifest,
        storeSlug: hostileStore,
        storeName: hostileStore,
        homeDir: home,
        runCli: async (args) => {
          assertArgvSafe([...args])
          for (const part of args) assert.equal(hasShellMeta(part), false)
          calls.push([...args])
          if (args[0] === 'bot' && args[1] === 'list') {
            return JSON.stringify({
              id: uuid,
              ok: true,
              result: { bots: [{ id: uuid, name: 'mybot (dev)' }] }
            })
          }
          if (args[0] === 'terminal' && args[1] === 'list') {
            return JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term_live_hostile', connected: true, orphaned: false }] } })
          }
          if (args[0] === 'bot' && args[1] === 'chats' && args[2] !== 'open') {
            return JSON.stringify({ ok: true, result: { chats: [{ id: '11111111-1111-4111-8111-111111111111', home: true, closed: false }] } })
          }
          if (args[0] === 'orchestration') {
            bodyFileSeen = args[args.indexOf('--body-file') + 1] ?? ''
            assert.match(bodyFileSeen, /^[A-Za-z0-9._/-]+$/)
            capturedBody = await fs.readFile(bodyFileSeen, 'utf8')
            const fileStat = await fs.stat(bodyFileSeen)
            assert.equal(fileStat.mode & 0o777, 0o600)
            const dirStat = await fs.stat(path.dirname(bodyFileSeen))
            assert.equal(dirStat.mode & 0o777, 0o700)
            return JSON.stringify({ ok: true, result: { chatId: 'chat-hostile-001' } })
          }
          return JSON.stringify({ ok: true })
        }
      })
      assert.equal(result.mode, 'handoff')
      assert.equal(result.delivered, true)
      assert.equal(result.bootstrapBot, 'mybot (dev)')
      assert.equal(result.chatId, 'chat-hostile-001')
      assert.equal(result.focused, true)
      const send = calls.find((args) => args[0] === 'orchestration')
      assert.ok(send)
      assert.deepEqual(send.slice(0, 11), [
        'orchestration',
        'send',
        '--from',
        'term_live_hostile',
        '--to',
        `bot:${uuid}`,
        '--chat',
        'new',
        '--type',
        'handoff',
        '--subject'
      ])
      assert.equal(send.includes('--body'), false)
      const subject = send[send.indexOf('--subject') + 1] ?? ''
      assert.equal(hasShellMeta(subject), false)
      assert.match(subject, /【超级达麦云桥】/)
      assert.match(subject, /（US）/)
      assert.match(subject, /【VIP】/)
      for (const part of send) assert.equal(hasShellMeta(part), false)
      const focus = calls.find((args) => args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open')
      assert.ok(focus)
      assert.equal(focus[focus.indexOf('--bot') + 1], uuid)
      for (const part of focus) assert.equal(hasShellMeta(part), false)
      assert.equal(calls.every((args) => args.every((part) => !hasShellMeta(part))), true)
      assert.match(capturedBody, /--name '大麦 CEO' --agent 'claude' --purpose /)
      assert.equal(existsSync(path.dirname(bodyFileSeen)), false)
    })
  })

  test('path B zero-bot guidance writes private bootstrap file and copy prompt', async () => {
    await withTempHome(async (home) => {
      const { manifest } = makeManifest(13)
      const result = await syncBots({
        selectedAgent: 'claude',
        teamManifest: manifest,
        storeSlug: 'demo-store',
        homeDir: home,
        cliBotNames: [],
        runCli: async () => {
          throw new Error('must not run CLI for zero-bot guidance')
        }
      })
      assert.equal(result.mode, 'zero_bot_guide')
      assert.ok(result.zeroBotGuide)
      const guide = result.zeroBotGuide
      assert.equal(guide.firstSeat.name, '大麦 CEO')
      assert.equal(guide.filePath, path.join(home, '.damai-cloud-bridge', 'bootstrap', 'bootstrap-team-demo-store.md'))
      assert.equal(existsSync(guide.filePath), true)
      const fileStat = await fs.stat(guide.filePath)
      const dirStat = await fs.stat(path.dirname(guide.filePath))
      assert.equal(fileStat.mode & 0o777, 0o600)
      assert.equal(dirStat.mode & 0o777, 0o700)
      const text = await fs.readFile(guide.filePath, 'utf8')
      assert.match(text, /orca bot create --environment local --offer --name '大麦 CEO'/)
      assert.equal(result.copyPrompt.match(/orca bot create/g)?.length, 13)
      assert.match(result.copyPrompt, /--agent 'claude'/)
      assert.match(result.message, /一键复制引导指令/)
    })
  })

  test('r7 path A zero terminals creates ephemeral term_ sender via agent worktree then closes sender tab', async () => {
    await withTempHome(async (home) => {
      const { manifest } = makeManifest(13)
      const botDir = await writeBot(home, 'ceo', '大麦 CEO')
      const calls: string[][] = []
      let send: string[] = []
      const result = await syncBots({
        selectedAgent: 'antigravity',
        teamManifest: manifest,
        storeSlug: 'demo-store',
        homeDir: home,
        cliBotNames: ['大麦 CEO'],
        runCli: async (args) => {
          assertArgvSafe([...args])
          for (const part of args) assert.equal(hasShellMeta(part), false)
          calls.push([...args])
          if (args[0] === 'terminal' && args[1] === 'list') {
            return JSON.stringify({ ok: true, result: { terminals: [] } })
          }
          if (args[0] === 'agent' && args[1] === 'list') {
            return JSON.stringify({
              ok: true,
              result: {
                agents: [
                  { id: 'other', workspace: 'other-bot', title: '其他', worktreeId: 'folder:00000000-0000-4000-8000-000000000000' },
                  { id: 'target', workspace: '大麦 CEO', title: '大麦 CEO', worktreeId: 'folder:70bb8726-1234-4234-8234-123456789abc' }
                ]
              }
            })
          }
          if (args[0] === 'terminal' && args[1] === 'create') {
            return JSON.stringify({ ok: true, result: { terminal: { handle: 'term_ephemeral' } } })
          }
          if (args[0] === 'terminal' && args[1] === 'close') {
            return JSON.stringify({ ok: true })
          }
          if (args[0] === 'orchestration') {
            send = [...args]
            return JSON.stringify({ ok: true, result: { chatId: 'chat-zero-term' } })
          }
          return JSON.stringify({ ok: true })
        }
      })
      assert.equal(result.delivered, true)
      assert.equal(botDir.length > 0, true)
      const create = calls.find((args) => args[0] === 'terminal' && args[1] === 'create')
      assert.deepEqual(create, [
        'terminal', 'create', '--worktree', 'folder:70bb8726-1234-4234-8234-123456789abc',
        '--title', 'damai-team-sync-sender', '--environment', 'local', '--json'
      ])
      assert.equal(send[send.indexOf('--from') + 1], 'term_ephemeral')
      assert.equal(send[send.indexOf('--chat') + 1], 'new')
      const closeTab = calls.find((args) => args[0] === 'terminal' && args[1] === 'close' && args.includes('--tab'))
      assert.deepEqual(closeTab, [
        'terminal', 'close', '--terminal', 'term_ephemeral', '--tab', '--environment', 'local', '--json'
      ])
      assert.equal(calls.some((args) => args[0] === 'terminal' && args[1] === 'close' && !args.includes('--tab')), false)
      assert.equal(calls.indexOf(closeTab!), calls.length - 1)
    })
  })

  test('r7 path A closes ephemeral sender terminal in finally when handoff throws and falls back to closeSender', async () => {
    await withTempHome(async (home) => {
      const { manifest } = makeManifest(13)
      await writeBot(home, 'ceo', '大麦 CEO')
      const calls: string[][] = []
      let failed = false
      try {
        await syncBots({
          selectedAgent: 'codex',
          teamManifest: manifest,
          storeSlug: 'demo-store',
          homeDir: home,
          cliBotNames: ['大麦 CEO'],
          runCli: async (args) => {
            assertArgvSafe([...args])
            calls.push([...args])
            if (args[0] === 'terminal' && args[1] === 'list') return JSON.stringify({ ok: true, result: { terminals: [] } })
            if (args[0] === 'agent' && args[1] === 'list') {
              return JSON.stringify({ ok: true, result: { agents: [{ title: '大麦 CEO', worktreeId: 'folder:70bb8726-1234-4234-8234-123456789abc' }] } })
            }
            if (args[0] === 'terminal' && args[1] === 'create') {
              return JSON.stringify({ ok: true, result: { terminal: { handle: 'term_ephemeral_fail' } } })
            }
            if (args[0] === 'terminal' && args[1] === 'close' && args.includes('--tab')) {
              throw new Error('tab close unsupported')
            }
            if (args[0] === 'terminal' && args[1] === 'close') return JSON.stringify({ ok: true })
            if (args[0] === 'orchestration') throw new Error('handoff failed')
            return JSON.stringify({ ok: true })
          }
        })
      } catch (error) {
        failed = true
        assert.match(String((error as Error).message), /handoff failed/)
      }
      assert.equal(failed, true)
      const closeTab = calls.find((args) => args[0] === 'terminal' && args[1] === 'close' && args.includes('--tab'))
      assert.deepEqual(closeTab, [
        'terminal', 'close', '--terminal', 'term_ephemeral_fail', '--tab', '--environment', 'local', '--json'
      ])
      const closeFallback = calls.find((args) => args[0] === 'terminal' && args[1] === 'close' && !args.includes('--tab'))
      assert.deepEqual(closeFallback, [
        'terminal', 'close', '--terminal', 'term_ephemeral_fail', '--environment', 'local', '--json'
      ])
    })
  })

  test('r7 path A with multiple live terminals reuses first connected terminal and never creates or closes terminals', async () => {
    await withTempHome(async (home) => {
      const { manifest } = makeManifest(13)
      await writeBot(home, 'ceo', '大麦 CEO')
      const calls: string[][] = []
      let send: string[] = []
      const result = await syncBots({
        selectedAgent: 'codex',
        teamManifest: manifest,
        storeSlug: 'demo-store',
        homeDir: home,
        cliBotNames: ['大麦 CEO'],
        runCli: async (args) => {
          assertArgvSafe([...args])
          calls.push([...args])
          if (args[0] === 'terminal' && args[1] === 'list') {
            return JSON.stringify({
              ok: true,
              result: {
                terminals: [
                  { handle: 'term_orphan_skip', connected: true, orphaned: true },
                  { handle: 'term_disconnected', connected: false, orphaned: false },
                  { handle: 'term_one_1', connected: true, orphaned: false },
                  { handle: 'term_two_2', connected: true, orphaned: false }
                ]
              }
            })
          }
          if (args[0] === 'orchestration') {
            send = [...args]
            return JSON.stringify({ ok: true, result: { chatId: 'chat-multi-term' } })
          }
          return JSON.stringify({ ok: true })
        }
      })
      assert.equal(result.delivered, true)
      assert.equal(send[send.indexOf('--from') + 1], 'term_one_1')
      assert.equal(send[send.indexOf('--to') + 1], 'bot:大麦 CEO')
      assert.equal(calls.some((args) => args[0] === 'terminal' && args[1] === 'create'), false)
      assert.equal(calls.some((args) => args[0] === 'terminal' && args[1] === 'close'), false)
      assert.equal(calls.some((args) => args[0] === 'agent' && args[1] === 'list'), false)
      assert.equal(calls.some((args) => args[0] === 'worktree' && args[1] === 'list'), false)
    })
  })
})

describe('read-only SKILL.md mount security gates', () => {
  test('rejects SHA mismatch, malformed frontmatter, write slugs and traversal slugs without writing', async () => {
    await withTempHome(async (home) => {
      const dir = await writeBot(home, 'ceo', '大麦 CEO')
      const validMd = skillMdFor('ok-skill', '大麦 CEO')
      const validSha = sha256Hex(validMd)
      const badFrontmatter = 'no frontmatter here\n'
      const forbiddenHook = '---\nname: hook-skill\ndescription: "x"\nhooks: exec\n---\n\n# x\n'
      const manifest = [
        {
          botId: '00000000-0000-4000-8000-000000000001',
          slug: 'ceo',
          name: '大麦 CEO',
          displayName: '大麦 CEO',
          roleGroup: '统筹',
          purpose: '统筹店铺只读核对。',
          recommendedAgent: 'antigravity',
          skills: [
            { slug: 'write-skill', version: '1.1.0', bundleSha256: 'b'.repeat(64), skillMdSha256: validSha },
            { slug: 'sha-mismatch', version: '1.1.0', bundleSha256: 'b'.repeat(64), skillMdSha256: 'c'.repeat(64) },
            { slug: 'bad-frontmatter', version: '1.1.0', bundleSha256: 'b'.repeat(64), skillMdSha256: sha256Hex(badFrontmatter) },
            { slug: 'hook-skill', version: '1.1.0', bundleSha256: 'b'.repeat(64), skillMdSha256: sha256Hex(forbiddenHook) },
            { slug: '../escape', version: '1.1.0', bundleSha256: 'b'.repeat(64), skillMdSha256: validSha }
          ]
        }
      ] as unknown as TeamBotManifestItem[]
      const contents = new Map<string, TeamSkillContent>([
        ['write-skill', { skillMd: skillMdFor('write-skill', '大麦 CEO'), skillMdSha256: sha256Hex(skillMdFor('write-skill', '大麦 CEO')), bundleSha256: 'b'.repeat(64) }],
        ['sha-mismatch', { skillMd: validMd, skillMdSha256: validSha, bundleSha256: 'b'.repeat(64) }],
        ['bad-frontmatter', { skillMd: badFrontmatter, skillMdSha256: sha256Hex(badFrontmatter), bundleSha256: 'b'.repeat(64) }],
        ['hook-skill', { skillMd: forbiddenHook, skillMdSha256: sha256Hex(forbiddenHook), bundleSha256: 'b'.repeat(64) }],
        ['../escape', { skillMd: validMd, skillMdSha256: validSha, bundleSha256: 'b'.repeat(64) }]
      ])
      const result = await mountSkills(manifest, contents, { homeDir: home, cliBotNames: ['大麦 CEO'] })
      assert.equal(result.mounted, 0)
      assert.equal(result.failed.length, 5)
      const reasons = Object.fromEntries(result.failed.map((item) => [item.slug, item.reason]))
      assert.equal(reasons['write-skill'], 'write_skill_forbidden')
      assert.equal(reasons['sha-mismatch'], 'sha256_mismatch')
      assert.equal(reasons['bad-frontmatter'], 'frontmatter_missing')
      assert.equal(reasons['hook-skill'], 'frontmatter_forbidden_key')
      assert.equal(reasons['../escape'], 'invalid_slug')
      assert.equal(existsSync(path.join(dir, 'skills')), false)
      assert.equal(existsSync(path.join(home, '.orca', 'bots', 'escape')), false)
    })
  })

  test('rejects a symlinked SKILL.md with symlink_forbidden and preserves bot files', async () => {
    await withTempHome(async (home) => {
      const dir = await writeBot(home, 'ceo', '大麦 CEO')
      const outside = path.join(home, 'outside.txt')
      await fs.writeFile(outside, 'outside-original', 'utf8')
      const skillDir = path.join(dir, 'skills', 'ok-skill')
      await fs.mkdir(skillDir, { recursive: true })
      await fs.symlink(outside, path.join(skillDir, 'SKILL.md'))
      const md = skillMdFor('ok-skill', '大麦 CEO')
      const manifest: TeamBotManifestItem[] = [
        {
          botId: '00000000-0000-4000-8000-000000000002',
          slug: 'ceo',
          name: '大麦 CEO',
          displayName: '大麦 CEO',
          roleGroup: '统筹',
          purpose: '统筹店铺只读核对。',
          recommendedAgent: 'antigravity',
          skills: [{ slug: 'ok-skill', version: '1.1.0', bundleSha256: 'b'.repeat(64), skillMdSha256: sha256Hex(md) }]
        }
      ]
      const contents = new Map<string, TeamSkillContent>([
        ['ok-skill', { skillMd: md, skillMdSha256: sha256Hex(md), bundleSha256: 'b'.repeat(64) }]
      ])
      await assert.rejects(
        () => mountSkills(manifest, contents, { homeDir: home, cliBotNames: ['大麦 CEO'] }),
        /symlink_forbidden/
      )
      assert.equal(await fs.readFile(outside, 'utf8'), 'outside-original')
      assert.equal(await fs.readFile(path.join(dir, 'bot.json'), 'utf8'), JSON.stringify({ name: '大麦 CEO', agent: 'antigravity' }))
    })
  })

  test('atomic mount writes only SKILL.md and never touches host-managed bot files', async () => {
    await withTempHome(async (home) => {
      const dir = await writeBot(home, 'ceo', '大麦 CEO')
      const sentinels = ['SOUL.md', 'AGENTS.md', 'CLAUDE.md', 'MEMORY.md']
      for (const name of sentinels) {
        await fs.writeFile(path.join(dir, name), `sentinel:${name}`, 'utf8')
      }
      const botJsonBefore = await fs.readFile(path.join(dir, 'bot.json'), 'utf8')
      const md = skillMdFor('ok-skill', '大麦 CEO')
      const manifest: TeamBotManifestItem[] = [
        {
          botId: '00000000-0000-4000-8000-000000000003',
          slug: 'ceo',
          name: '大麦 CEO',
          displayName: '大麦 CEO',
          roleGroup: '统筹',
          purpose: '统筹店铺只读核对。',
          recommendedAgent: 'antigravity',
          skills: [{ slug: 'ok-skill', version: '1.1.0', bundleSha256: 'b'.repeat(64), skillMdSha256: sha256Hex(md) }]
        }
      ]
      const contents = new Map<string, TeamSkillContent>([
        ['ok-skill', { skillMd: md, skillMdSha256: sha256Hex(md), bundleSha256: 'b'.repeat(64) }]
      ])
      const result = await mountSkills(manifest, contents, { homeDir: home, cliBotNames: ['大麦 CEO'] })
      assert.equal(result.mounted, 1)
      assert.equal(await fs.readFile(path.join(dir, 'bot.json'), 'utf8'), botJsonBefore)
      for (const name of sentinels) {
        assert.equal(await fs.readFile(path.join(dir, name), 'utf8'), `sentinel:${name}`)
      }
      const targetDir = path.join(dir, 'skills', 'ok-skill')
      const entries = await fs.readdir(targetDir)
      assert.deepEqual(entries, ['SKILL.md'])
      assert.equal(await fs.readFile(path.join(targetDir, 'SKILL.md'), 'utf8'), md)
      assert.equal(entries.some((name) => name.startsWith('.SKILL.md.tmp-')), false)
    })
  })
})
