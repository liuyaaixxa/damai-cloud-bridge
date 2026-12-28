import { spawnSync } from 'node:child_process'
import { EventEmitter } from 'node:events'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mockHost, mountWorker } from 'orca/testing'
import {
  setClipboardWriterForTest,
  writeSystemClipboard,
  type ClipboardSpawnFn,
  type ClipboardSpawnOptions
} from './clipboard'
import { resetTeamState, setTeamCliRunnerForTest, setTeamManifest, type TeamBotManifestItem } from './team'
import * as workerMain from './worker'

const CAPABILITIES = ['secrets:own', 'settings:own', 'notifications:show', 'agent:read'] as const

type MockChild = EventEmitter & {
  stdin: { end: (chunk?: string, encoding?: BufferEncoding) => unknown; on: (event: string, listener: (...args: unknown[]) => void) => unknown }
  stderr: { on: (event: string, listener: (...args: unknown[]) => void) => unknown }
  kill: (signal?: string) => unknown
}

function makeMockChild(options: { closeCode?: number | null; emitClose?: boolean } = {}): {
  child: MockChild
  writes: { chunk?: string; encoding?: BufferEncoding }[]
  kills: string[]
} {
  const child = new EventEmitter() as MockChild
  const writes: { chunk?: string; encoding?: BufferEncoding }[] = []
  const kills: string[] = []
  child.stdin = {
    end(chunk?: string, encoding?: BufferEncoding) {
      writes.push({ chunk, encoding })
      if (options.emitClose !== false) {
        const code = options.closeCode === undefined ? 0 : options.closeCode
        setImmediate(() => child.emit('close', code, null))
      }
    },
    on() {
      return child.stdin
    }
  }
  child.stderr = {
    on() {
      return child.stderr
    }
  }
  child.kill = (signal?: string) => {
    kills.push(String(signal ?? ''))
    return true
  }
  return { child, writes, kills }
}

type SpawnCall = { command: string; args: readonly string[]; options: ClipboardSpawnOptions }

function installMockSpawn(behavior: (call: SpawnCall, index: number) => MockChild) {
  const calls: SpawnCall[] = []
  const spawn: ClipboardSpawnFn = (command, args, options) => {
    const call = { command, args: [...args], options }
    calls.push(call)
    return behavior(call, calls.length - 1)
  }
  return { spawn, calls }
}

describe('S_541_r3 native system clipboard writer', () => {
  test('darwin writes /usr/bin/pbcopy via stdin only (text never in argv)', async () => {
    const mocks: ReturnType<typeof makeMockChild>[] = []
    const { spawn, calls } = installMockSpawn(() => {
      const mock = makeMockChild()
      mocks.push(mock)
      return mock.child
    })
    const payload = "orca bot create --environment local --offer --name '大麦 CEO'"
    await writeSystemClipboard(payload, { platform: 'darwin', spawn })
    assert.equal(calls.length, 1)
    assert.equal(calls[0]!.command, '/usr/bin/pbcopy')
    assert.deepEqual(calls[0]!.args, [])
    assert.equal(calls[0]!.options.shell, false)
    assert.deepEqual(calls[0]!.options.stdio, ['pipe', 'ignore', 'pipe'])
    assert.equal(calls[0]!.args.join(' ').includes(payload), false)
    assert.deepEqual(mocks[0]!.writes, [{ chunk: payload, encoding: 'utf8' }])
  })

  test('win32 uses clip and non-zero exit rejects', async () => {
    const { spawn, calls } = installMockSpawn(() => makeMockChild({ closeCode: 1 }).child)
    await assert.rejects(() => writeSystemClipboard('hello', { platform: 'win32', spawn }))
    assert.equal(calls[0]!.command, 'clip')
    assert.deepEqual(calls[0]!.args, [])
  })

  test('linux tries wl-copy -> xclip -> xsel in order', async () => {
    const mocks: ReturnType<typeof makeMockChild>[] = []
    const { spawn, calls } = installMockSpawn((call, index) => {
      if (index === 0) throw Object.assign(new Error('spawn wl-copy ENOENT'), { code: 'ENOENT' })
      if (index === 1) {
        const mock = makeMockChild({ closeCode: 1 })
        mocks.push(mock)
        return mock.child
      }
      const mock = makeMockChild({ closeCode: 0 })
      mocks.push(mock)
      return mock.child
    })
    await writeSystemClipboard('linux-payload', { platform: 'linux', spawn })
    assert.deepEqual(calls.map((call) => call.command), ['wl-copy', 'xclip', 'xsel'])
    assert.deepEqual(calls[1]!.args, ['-selection', 'clipboard'])
    assert.deepEqual(calls[2]!.args, ['--clipboard', '--input'])
    assert.deepEqual(mocks[1]!.writes, [{ chunk: 'linux-payload', encoding: 'utf8' }])
  })

  test('3000ms timeout guard kills hung clipboard process and rejects clipboard_timeout', async () => {
    const mock = makeMockChild({ emitClose: false })
    const { spawn } = installMockSpawn(() => mock.child)
    await assert.rejects(
      () => writeSystemClipboard('slow', { platform: 'darwin', spawn, timeoutMs: 25 }),
      (error: unknown) => (error as { code?: string })?.code === 'clipboard_timeout'
    )
    assert.deepEqual(mock.kills, ['SIGKILL'])
  })

  test('macOS real pbcopy/pbpaste smoke round-trips and clears clipboard', async () => {
    if (process.platform !== 'darwin') return
    const token = `r3-clipboard-smoke-${Date.now()}`
    try {
      await writeSystemClipboard(token)
      const read = spawnSync('/usr/bin/pbpaste', [], { encoding: 'utf8' })
      assert.equal(read.status, 0)
      assert.equal(read.stdout, token)
    } finally {
      writeSystemClipboard('').catch(() => undefined)
      spawnSync('/usr/bin/pbcopy', [], { input: '', encoding: 'utf8' })
    }
  })
})

const seatNames = [
  '大麦 CEO',
  '大麦-选品商品',
  '大麦-流量内容',
  '大麦-达人BD与竞品',
  '大麦-内容编剧',
  '大麦-视觉生成',
  '大麦-后期质检',
  '大麦-广告投流',
  '大麦-客服口碑',
  '大麦-客户经理',
  '大秘 CEO助理',
  '大麦-HR',
  '大麦-战略参谋部'
]

function makeManifest(): TeamBotManifestItem[] {
  return seatNames.map((name, index) => ({
    botId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
    slug: `seat-${String(index + 1).padStart(2, '0')}`,
    name,
    displayName: name,
    roleGroup: index === 0 ? '统筹' : '运营',
    purpose: `${name} 负责店铺只读核对。`,
    recommendedAgent: 'claude',
    skills: []
  }))
}

async function writeLocalBot(home: string, dirName: string, name: string, id: string, padded = false): Promise<void> {
  const dir = path.join(home, '.orca', 'bots', dirName)
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(
    path.join(dir, 'bot.json'),
    JSON.stringify({ id, name: padded ? `  ${name}  ` : name, agent: 'antigravity' }),
    'utf8'
  )
}

function remoteBotList(): string {
  return JSON.stringify({
    ok: true,
    result: {
      bots: seatNames.map((name, index) => ({
        id: `d1b0f89a-aba6-4275-94ac-0cb35c89${String(index + 1000).slice(-4)}`,
        name,
        agent: 'opencode',
        paused: false,
        server: { name: 'paired-host', on: 'paired-host' }
      }))
    }
  })
}

function plainHost() {
  return mockHost({
    capabilities: [...CAPABILITIES],
    settings: { cloudUrl: 'https://cloud.example.test' },
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
}

describe('S_541_r3 worker copyBootstrapPrompt / ui.copyText RPCs', () => {
  test('paired remote 13 seats with local disk erp/LocalFounderBot yields 13 missing seats and writes clipboard', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'damai-r3-copy-'))
    const previousHome = process.env.HOME
    const copiedTexts: string[] = []
    let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
    try {
      await writeLocalBot(home, 'erp', 'erp', '33333333-3333-4333-8333-333333333333')
      await writeLocalBot(home, 'local-founder', 'LocalFounderBot', '11111111-1111-4111-8111-111111111111')
      process.env.HOME = home
      worker = await mountWorker(workerMain, { host: plainHost() })
      setTeamManifest(makeManifest(), 'paired-store')
      setTeamCliRunnerForTest(async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') return remoteBotList()
        return JSON.stringify({ ok: true })
      })
      setClipboardWriterForTest(async (text) => {
        copiedTexts.push(text)
      })
      const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<Record<string, any>>
      const result = await request('team.copyBootstrapPrompt', { agent: 'claude' })
      assert.equal(result.ok, true)
      assert.equal(result.copied, true)
      assert.equal(result.missingCount, 13)
      assert.equal(
        result.message,
        '已复制 13 席建席指令到系统剪贴板，请直接粘贴到本机任意 Bot 对话框'
      )
      assert.equal(copiedTexts.length, 1)
      assert.equal(copiedTexts[0], result.promptText)
      assert.equal(result.promptText.match(/^orca bot create --environment local --offer/gm)?.length, 13)
      assert.equal(result.promptText.includes(`--agent 'claude'`), true)
      assert.equal(result.promptText.includes('d1b0f89a-aba6-4275-94ac-0cb35c89'), false)
      assert.equal(JSON.stringify(JSON.parse(JSON.stringify(result))) === JSON.stringify(result), true)

      let invalidCopy = false
      try {
        await request('team.copyBootstrapPrompt', { unknown: 'x' })
      } catch {
        invalidCopy = true
      }
      assert.equal(invalidCopy, true)

      const uiCopied = await request('ui.copyText', { text: 'PAIR1234' })
      assert.equal(uiCopied.ok, true)
      assert.equal(uiCopied.copied, true)
      assert.equal(copiedTexts[1], 'PAIR1234')
      for (const invalid of [{ text: '' }, { text: 123 }, { text: 'x'.repeat(262145) }, { text: 'ok', extra: true }, null]) {
        let rejected = false
        try {
          await request('ui.copyText', invalid)
        } catch {
          rejected = true
        }
        assert.equal(rejected, true)
      }
      assert.equal(copiedTexts.length, 2)
    } finally {
      setClipboardWriterForTest(null)
      setTeamCliRunnerForTest(null)
      resetTeamState()
      if (worker) await worker.deactivate().catch(() => undefined)
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      await fs.rm(home, { recursive: true, force: true })
    }
  })

  test('remote-only registry with 13 same-name local ghost dirs still yields copied=true missingCount=13', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'damai-r3-copy-full-'))
    const previousHome = process.env.HOME
    const copiedTexts: string[] = []
    let worker: Awaited<ReturnType<typeof mountWorker>> | null = null
    try {
      for (let index = 0; index < seatNames.length; index += 1) {
        await writeLocalBot(
          home,
          `seat-${index}`,
          seatNames[index]!,
          `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`,
          index % 2 === 0
        )
      }
      process.env.HOME = home
      worker = await mountWorker(workerMain, { host: plainHost() })
      setTeamManifest(makeManifest(), 'paired-store')
      setTeamCliRunnerForTest(async (args) => {
        if (args[0] === 'bot' && args[1] === 'list') return remoteBotList()
        return JSON.stringify({ ok: true })
      })
      setClipboardWriterForTest(async (text) => {
        copiedTexts.push(text)
      })
      const request = worker.request.bind(worker) as (name: string, input?: unknown) => Promise<Record<string, any>>
      const result = await request('team.copyBootstrapPrompt', { selectedAgent: 'antigravity' })
      assert.equal(result.ok, true)
      assert.equal(result.copied, true)
      assert.equal(result.missingCount, 13)
      assert.equal(result.promptText.match(/^orca bot create --environment local --offer/gm)?.length, 13)
      assert.equal(result.message, '已复制 13 席建席指令到系统剪贴板，请直接粘贴到本机任意 Bot 对话框')
      assert.equal(copiedTexts.length, 1)
    } finally {
      setClipboardWriterForTest(null)
      setTeamCliRunnerForTest(null)
      resetTeamState()
      if (worker) await worker.deactivate().catch(() => undefined)
      if (previousHome === undefined) delete process.env.HOME
      else process.env.HOME = previousHome
      await fs.rm(home, { recursive: true, force: true })
    }
  })
})
