import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { setCloudTransportForTest } from './cloud-client.ts'
import {
  claimAndWake,
  probeCeoSeat,
  resetDispatchForTest,
  setCliRunnerForTest
} from './dispatch.ts'
import { EdgeCeoCoordinator, ceoSeatInList } from './edge-ceo.ts'
import { fixtureClaimRes, SYNTHETIC } from './fixtures.ts'
import { disableManagedEntry } from './managed-sessions.ts'
import { resetPending } from './pending.ts'
import {
  inspectLocalTeam,
  resolveSenderWorktreeSelector,
  syncBots,
  withOrchestrationSenderTerminal,
  type TeamBotManifestItem
} from './team.ts'

const REMOTE_CEO_ID = 'd1b0f89a-aba6-4275-94ac-0cb35c89621d'
const LOCAL_FOUNDER_ID = '11111111-1111-4111-8111-111111111111'
const LOCAL_HELPER_ID = '22222222-2222-4222-8222-222222222222'
const LOCAL_CEO_ID = '198e6640-cba3-4dab-9c32-1d982d229d36'
const GHOST_CEO_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const GHOST_FOUNDER_ID = '55555555-5555-4555-8555-555555555555'

function makeManifest(): TeamBotManifestItem[] {
  const seats: TeamBotManifestItem[] = []
  for (let index = 0; index < 13; index += 1) {
    const name = index === 0 ? '大麦 CEO' : `专岗-${String(index + 1).padStart(2, '0')}`
    seats.push({
      botId: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      slug: `seat-${String(index + 1).padStart(2, '0')}`,
      name,
      displayName: name,
      roleGroup: index === 0 ? '统筹' : '运营',
      purpose: `${name} 负责店铺只读核对。`,
      recommendedAgent: 'antigravity',
      skills: []
    })
  }
  return seats
}

async function writeLocalBot(
  home: string,
  dirName: string,
  name: string,
  id?: string,
  paused?: boolean
): Promise<string> {
  const dir = path.join(home, '.orca', 'bots', dirName)
  await fs.mkdir(dir, { recursive: true })
  const payload: Record<string, unknown> = { name, agent: 'antigravity' }
  if (id) payload.id = id
  if (paused !== undefined) payload.paused = paused
  await fs.writeFile(path.join(dir, 'bot.json'), JSON.stringify(payload), 'utf8')
  return dir
}

async function withTempHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'damai-r3-lock-'))
  try {
    await fn(home)
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
}

function pairedBotList(): string {
  return JSON.stringify({
    ok: true,
    result: {
      bots: [
        {
          id: REMOTE_CEO_ID,
          name: '大麦 CEO',
          agent: 'opencode',
          paused: false,
          server: { name: 'paired-host', on: 'paired-host' }
        },
        {
          id: '33333333-3333-4333-8333-333333333333',
          name: 'erp',
          agent: 'opencode',
          paused: false,
          client: { name: 'paired-host' },
          onClient: true
        },
        {
          id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
          name: 'GhostSeat',
          agent: 'opencode',
          paused: false
        },
        {
          id: GHOST_FOUNDER_ID,
          name: 'LocalFounderBot',
          agent: 'antigravity',
          paused: false
        },
        {
          id: LOCAL_FOUNDER_ID,
          name: 'LocalFounderBot',
          agent: 'antigravity',
          paused: false
        },
        {
          id: LOCAL_HELPER_ID,
          name: 'LocalHelperAI',
          agent: 'antigravity',
          paused: false
        }
      ]
    }
  })
}

describe('S_541_r3 lock1: pure-local bot double whitelist', () => {
  test('paired remote CEO/client/ghost uuids are rejected; inspect misses 13 and syncBots picks LocalFounderBot', async () => {
    await withTempHome(async (home) => {
      const manifest = makeManifest()
      await writeLocalBot(home, 'local-founder', 'LocalFounderBot', LOCAL_FOUNDER_ID)
      await writeLocalBot(home, 'local-helper', 'LocalHelperAI', LOCAL_HELPER_ID)
      const inspectCalls: string[][] = []
      const inspection = await inspectLocalTeam(manifest, {
        homeDir: home,
        runCli: async (args) => {
          inspectCalls.push([...args])
          if (args[0] === 'bot' && args[1] === 'list') return pairedBotList()
          return JSON.stringify({ ok: true })
        }
      })
      assert.deepEqual(inspectCalls[0], ['bot', 'list', '--environment', 'local', '--json'])
      assert.equal(inspection.localBotCount, 2)
      assert.equal(inspection.localMatchedCount, 0)
      assert.equal(inspection.missingCount, 13)
      assert.equal(inspection.missingBots.length, 13)
      assert.deepEqual(inspection.localBots.map((bot) => bot.name), ['LocalFounderBot', 'LocalHelperAI'])
      assert.equal(inspection.localBootstrapBots[0], 'LocalFounderBot')
      assert.equal(inspection.botIds.get('大麦 CEO'), undefined)
      assert.equal([...inspection.botIds.values()].includes(REMOTE_CEO_ID), false)
      assert.equal([...inspection.botIds.values()].includes(GHOST_FOUNDER_ID), false)
      assert.equal(inspection.botIds.get('LocalFounderBot'), LOCAL_FOUNDER_ID)

      const calls: string[][] = []
      let sentBody = ''
      let sentArgs: string[] = []
      const synced = await syncBots({
        selectedAgent: 'antigravity',
        teamManifest: manifest,
        storeSlug: 'paired-store',
        homeDir: home,
        runCli: async (args) => {
          calls.push([...args])
          if (args[0] === 'bot' && args[1] === 'list') return pairedBotList()
          if (args[0] === 'terminal' && args[1] === 'list') {
            return JSON.stringify({
              ok: true,
              result: {
                terminals: [
                  {
                    handle: 'term_local_1',
                    connected: true,
                    orphaned: false,
                    executionHostId: 'local'
                  }
                ]
              }
            })
          }
          if (args[0] === 'orchestration' && args[1] === 'send') {
            sentArgs = [...args]
            const bodyFile = args[args.indexOf('--body-file') + 1] ?? ''
            sentBody = await fs.readFile(bodyFile, 'utf8')
            return JSON.stringify({ ok: true, result: { chatId: 'chat-r3-001' } })
          }
          if (args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open') {
            return JSON.stringify({ ok: true })
          }
          return JSON.stringify({ ok: true })
        }
      })
      assert.equal(synced.mode, 'handoff')
      assert.equal(synced.bootstrapBot, 'LocalFounderBot')
      assert.equal(synced.delivered, true)
      assert.equal(synced.missingCount, 13)
      assert.equal(synced.commandLines?.length, 13)
      assert.equal(synced.focused, true)
      assert.equal(sentArgs[sentArgs.indexOf('--to') + 1], 'bot:LocalFounderBot')
      assert.equal(sentArgs[sentArgs.indexOf('--from') + 1], 'term_local_1')
      assert.equal(sentArgs.includes(REMOTE_CEO_ID), false)
      assert.equal(sentArgs.some((part) => part.includes(REMOTE_CEO_ID)), false)
      assert.equal(sentArgs.some((part) => part.includes(GHOST_FOUNDER_ID)), false)
      assert.equal(sentBody.match(/^orca bot create --environment local --offer/gm)?.length, 13)
      const focus = calls.find((args) => args[0] === 'bot' && args[1] === 'chats' && args[2] === 'open')
      assert.ok(focus)
      assert.equal(focus.includes('--focus'), true)
      assert.equal(focus[focus.indexOf('--bot') + 1], 'LocalFounderBot')
      assert.equal(focus[3], 'chat-r3-001')
    })
  })

  test('all-paused local bots fall back to the first real local disk bot', async () => {
    await withTempHome(async (home) => {
      const manifest = makeManifest()
      await writeLocalBot(home, 'local-founder', 'LocalFounderBot', LOCAL_FOUNDER_ID)
      await writeLocalBot(home, 'local-helper', 'LocalHelperAI', LOCAL_HELPER_ID)
      const pausedList = JSON.stringify({
        ok: true,
        result: {
          bots: [
            { id: REMOTE_CEO_ID, name: '大麦 CEO', paused: true, server: { name: 'paired-host' } },
            { id: LOCAL_FOUNDER_ID, name: 'LocalFounderBot', paused: true },
            { id: LOCAL_HELPER_ID, name: 'LocalHelperAI', paused: true }
          ]
        }
      })
      const sent: string[][] = []
      const synced = await syncBots({
        selectedAgent: 'antigravity',
        teamManifest: manifest,
        storeSlug: 'paused-store',
        homeDir: home,
        runCli: async (args) => {
          sent.push([...args])
          if (args[0] === 'bot' && args[1] === 'list') return pausedList
          if (args[0] === 'terminal' && args[1] === 'list') {
            return JSON.stringify({
              ok: true,
              result: { terminals: [{ handle: 'term_local_p', connected: true, executionHostId: 'local' }] }
            })
          }
          if (args[0] === 'orchestration' && args[1] === 'send') {
            return JSON.stringify({ ok: true, result: { chatId: 'chat-r3-paused' } })
          }
          return JSON.stringify({ ok: true })
        }
      })
      assert.equal(synced.mode, 'handoff')
      assert.equal(synced.bootstrapBot, 'LocalFounderBot')
      assert.equal(synced.delivered, true)
      assert.equal(synced.missingCount, 13)
      const send = sent.find((args) => args[0] === 'orchestration' && args[1] === 'send')
      assert.ok(send)
      assert.equal(send[send.indexOf('--to') + 1], 'bot:LocalFounderBot')
      assert.equal(send.some((part) => part.includes(REMOTE_CEO_ID)), false)
    })
  })
})

describe('S_541_r3 lock2: remote terminal and worktree hard filter', () => {
  test('remote terminals and remote worktrees are rejected; ephemeral local terminal is created and closed with --tab', async () => {
    await withTempHome(async (home) => {
      const botDir = await writeLocalBot(home, 'local-founder', 'LocalFounderBot', LOCAL_FOUNDER_ID)
      const calls: string[][] = []
      let senderSeen = ''
      const runCli = async (args: readonly string[]): Promise<string> => {
        calls.push([...args])
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({
            ok: true,
            result: {
              terminals: [
                {
                  handle: 'term_remote_exec',
                  connected: true,
                  orphaned: false,
                  executionHostId: 'remote-paired'
                },
                {
                  handle: 'term_remote_server',
                  connected: true,
                  orphaned: false,
                  server: { name: 'paired-host', on: 'paired-host' }
                },
                {
                  handle: 'term_disconnected_local',
                  connected: false,
                  orphaned: false,
                  executionHostId: 'local'
                }
              ]
            }
          })
        }
        if (args[0] === 'agent' && args[1] === 'list') {
          return JSON.stringify({
            ok: true,
            result: {
              agents: [
                {
                  id: 'agent-remote-server',
                  workspace: '大麦 CEO',
                  title: '大麦 CEO',
                  worktreeId: 'folder:remote-server',
                  server: { name: 'paired-host' }
                },
                {
                  id: 'agent-remote-host',
                  workspace: '大麦 CEO',
                  title: '大麦 CEO',
                  worktreeId: 'folder:remote-host',
                  executionHostId: 'remote-paired'
                }
              ]
            }
          })
        }
        if (args[0] === 'worktree' && args[1] === 'list') {
          return JSON.stringify({
            ok: true,
            result: {
              worktrees: [
                { id: 'w-remote-1', selector: 'folder:remote-1', hostId: 'remote-paired' },
                { id: 'w-remote-2', selector: 'folder:remote-2', server: { name: 'paired-host' } },
                { id: 'w-remote-3', path: '/tmp/remote-worktree', client: { name: 'paired-host' } }
              ]
            }
          })
        }
        if (args[0] === 'terminal' && args[1] === 'create') {
          return JSON.stringify({ ok: true, result: { terminal: { handle: 'term_local_new' } } })
        }
        if (args[0] === 'terminal' && args[1] === 'close') {
          return JSON.stringify({ ok: true })
        }
        return JSON.stringify({ ok: true })
      }
      const result = await withOrchestrationSenderTerminal(
        '大麦 CEO',
        botDir,
        async (handle) => {
          senderSeen = handle
          return 'delivered'
        },
        { homeDir: home, runCli }
      )
      assert.equal(result, 'delivered')
      assert.equal(senderSeen, 'term_local_new')
      const create = calls.find((args) => args[0] === 'terminal' && args[1] === 'create')
      assert.ok(create)
      assert.equal(create[create.indexOf('--worktree') + 1], `path:${botDir}`)
      assert.equal(create.includes('--environment'), true)
      assert.equal(create[create.indexOf('--environment') + 1], 'local')
      assert.equal(calls.some((args) => args[0] === 'orchestration'), false)
      const closeTab = calls.filter((args) => args[0] === 'terminal' && args[1] === 'close' && args.includes('--tab'))
      assert.equal(closeTab.length, 1)
      assert.deepEqual(closeTab[0], [
        'terminal',
        'close',
        '--terminal',
        'term_local_new',
        '--tab',
        '--environment',
        'local',
        '--json'
      ])
      assert.equal(calls[calls.length - 1], closeTab[0])
      for (const args of calls) {
        assert.equal(args.some((part) => part.includes('term_remote_')), false)
        assert.equal(args.includes('folder:remote-server'), false)
        assert.equal(args.includes('folder:remote-host'), false)
        assert.equal(args.includes('folder:remote-1'), false)
        assert.equal(args.includes('folder:remote-2'), false)
        assert.equal(args.includes('id:w-remote-1'), false)
        assert.equal(args.includes('id:w-remote-2'), false)
      }

      const selector = await resolveSenderWorktreeSelector('大麦 CEO', botDir, { homeDir: home, runCli })
      assert.equal(selector, `path:${botDir}`)
      const active = await resolveSenderWorktreeSelector(
        '大麦 CEO',
        path.join(home, 'missing-bot-dir'),
        { homeDir: home, runCli }
      )
      assert.equal(active, 'active')
    })
  })
})

describe('S_541_r3 lock3: cloud dispatch anti-cross-machine', () => {
  test('edge-ceo rejects remote-only CEO and resolves only a local disk CEO uuid', async () => {
    await withTempHome(async (homeNoCeo) => {
      await writeLocalBot(homeNoCeo, 'local-founder', 'LocalFounderBot', LOCAL_FOUNDER_ID)
      const calls: { commandId: string; argv: string[] }[] = []
      const remoteOnly = JSON.stringify({
        ok: true,
        result: {
          bots: [
            { id: REMOTE_CEO_ID, name: '大麦 CEO', paused: false, server: { name: 'paired-host' } },
            { id: GHOST_CEO_ID, name: '大麦 CEO', paused: false }
          ]
        }
      })
      const coordinatorNoLocal = new EdgeCeoCoordinator({
        homeDir: homeNoCeo,
        resolveCliPath: () => '/usr/bin/orca',
        cliRunner: async (_path, commandId) => {
          calls.push({ commandId, argv: [] })
          if (commandId === 'bot.listLocal') return { stdout: remoteOnly, stderr: '' }
          return { stdout: '{"ok":true}', stderr: '' }
        }
      })
      assert.equal(await coordinatorNoLocal.probeSeat(), false)
      await assert.rejects(
        () =>
          coordinatorNoLocal.wake(
            {
              taskId: '11111111-1111-4111-8111-111111111111',
              storeId: '22222222-2222-4222-8222-222222222222',
              botId: '33333333-3333-4333-8333-333333333333',
              targetOrcaBot: '大麦 CEO',
              claimEpoch: 1,
              leaseExpiresAt: '2027-01-01T00:00:00.000Z',
              title: '只读巡检',
              instruction: '只读分析',
              riskPolicy: { highRiskTools: [], defaultUnknownTool: 'deny', requireClaudeCodeForHighRisk: true },
              designatedPost: {}
            } as never,
            { origin: 'https://cloud.example.test', auth: { nodeId: 'node-1', token: 'token-1' } }
          ),
        (error: unknown) => (error as { code?: string })?.code === 'ceo_seat_unavailable'
      )
      assert.equal(calls.some((call) => call.commandId === 'orch.ceo'), false)

      await withTempHome(async (homeWithCeo) => {
        await writeLocalBot(homeWithCeo, 'ceo', '大麦 CEO', LOCAL_CEO_ID)
        const calls2: { commandId: string; to: string }[] = []
        const coordinatorRemoteCliOnly = new EdgeCeoCoordinator({
          homeDir: homeWithCeo,
          resolveCliPath: () => '/usr/bin/orca',
          cliRunner: async (_path, commandId, slots = {}) => {
            calls2.push({ commandId, to: String(slots.to ?? '') })
            if (commandId === 'bot.listLocal') return { stdout: remoteOnly, stderr: '' }
            return { stdout: '{"ok":true}', stderr: '' }
          }
        })
        assert.equal(await coordinatorRemoteCliOnly.probeSeat(), false)
        assert.equal(calls2.some((call) => call.commandId === 'orch.ceo'), false)
        assert.equal(ceoSeatInList(remoteOnly, [{ name: '大麦 CEO', botDir: path.join(homeWithCeo, '.orca', 'bots', 'ceo'), id: LOCAL_CEO_ID }]), false)

        const mixedList = JSON.stringify({
          ok: true,
          result: {
            bots: [
              { id: REMOTE_CEO_ID, name: '大麦 CEO', paused: false, server: { name: 'paired-host' } },
              { id: LOCAL_CEO_ID, name: '大麦 CEO', paused: false }
            ]
          }
        })
        const calls3: { commandId: string; argv: string[] }[] = []
        const coordinatorLocal = new EdgeCeoCoordinator({
          homeDir: homeWithCeo,
          resolveCliPath: () => '/usr/bin/orca',
          cliRunner: async (_path, commandId, slots = {}) => {
            if (commandId === 'bot.listLocal') return { stdout: mixedList, stderr: '' }
            if (commandId === 'terminal.listLocal') {
              return {
                stdout: JSON.stringify({
                  ok: true,
                  result: {
                    terminals: [
                      { handle: 'term_local_ceo_r3', connected: true, orphaned: false, executionHostId: 'local' }
                    ]
                  }
                }),
                stderr: ''
              }
            }
            if (commandId === 'orch.ceo') {
              const argv = ['orchestration', 'send', '--to', `bot:${slots.to}`, '--from', String(slots.from ?? ''), '--environment', 'local']
              calls3.push({ commandId, argv })
            }
            return { stdout: '{"ok":true}', stderr: '' }
          }
        })
        assert.equal(await coordinatorLocal.probeSeat(), true)
        await coordinatorLocal.wake(
          {
            taskId: '11111111-1111-4111-8111-111111111111',
            storeId: '22222222-2222-4222-8222-222222222222',
            botId: '33333333-3333-4333-8333-333333333333',
            targetOrcaBot: '大麦 CEO',
            claimEpoch: 1,
            leaseExpiresAt: '2027-01-01T00:00:00.000Z',
            title: '只读巡检',
            instruction: '只读分析',
            riskPolicy: { highRiskTools: [], defaultUnknownTool: 'deny', requireClaudeCodeForHighRisk: true },
            designatedPost: {}
          } as never,
          { origin: 'https://cloud.example.test', auth: { nodeId: 'node-1', token: 'token-1' } }
        )
        assert.equal(calls3.length, 1)
        assert.equal(calls3[0]!.argv.includes(REMOTE_CEO_ID), false)
        assert.equal(calls3[0]!.argv.includes(`bot:${LOCAL_CEO_ID}`), true)
        assert.equal(calls3[0]!.argv.includes(`bot:${REMOTE_CEO_ID}`), false)
        assert.equal(calls3[0]!.argv[calls3[0]!.argv.indexOf('--from') + 1], 'term_local_ceo_r3')

        const previousHome = process.env.HOME
        try {
          process.env.HOME = homeWithCeo
          const calls4: { commandId: string; to: string; from: string }[] = []
          setCliRunnerForTest(async (_orcaPath, commandId, slots = {}) => {
            if (commandId === 'bot.listLocal') return { stdout: mixedList, stderr: '' }
            if (commandId === 'terminal.listLocal') {
              return {
                stdout: JSON.stringify({
                  ok: true,
                  result: {
                    terminals: [
                      { handle: 'term_local_ceo_dispatch_r3', connected: true, orphaned: false, executionHostId: 'local' }
                    ]
                  }
                }),
                stderr: ''
              }
            }
            calls4.push({ commandId, to: String(slots.to ?? ''), from: String(slots.from ?? '') })
            return { stdout: '{"ok":true}', stderr: '' }
          })
          assert.equal(await probeCeoSeat(), true)
          process.env.HOME = homeNoCeo
          assert.equal(await probeCeoSeat(), false)
          resetPending()
          resetDispatchForTest()
          disableManagedEntry()
          let claimPosts = 0
          setCloudTransportForTest({
            async postRegister() {
              return {}
            },
            async postBridge(_origin, pathName) {
              if (pathName.endsWith('/tasks/claim')) claimPosts += 1
              return fixtureClaimRes(SYNTHETIC.storeUsId)
            }
          })
          const notClaimed = await claimAndWake({
            origin: 'https://cloud.example.test',
            storeId: SYNTHETIC.storeUsId,
            taskId: SYNTHETIC.taskId,
            auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
            secrets: {
              async set() {},
              async delete() {},
              async get() {
                return null
              }
            }
          })
          assert.equal(notClaimed, null)
          assert.equal(claimPosts, 0)
          assert.equal(calls4.some((call) => call.commandId === 'orch.ceo'), false)

          process.env.HOME = homeWithCeo
          const claimed = await claimAndWake({
            origin: 'https://cloud.example.test',
            storeId: SYNTHETIC.storeUsId,
            taskId: SYNTHETIC.taskId,
            auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
            secrets: {
              async set() {},
              async delete() {},
              async get() {
                return null
              }
            }
          })
          assert.equal(claimed?.taskId, SYNTHETIC.taskId)
          assert.equal(claimPosts, 1)
          const orchCall = calls4.filter((call) => call.commandId === 'orch.ceo').at(-1)
          assert.ok(orchCall)
          assert.equal(orchCall.to, LOCAL_CEO_ID)
          assert.notEqual(orchCall.to, REMOTE_CEO_ID)
          assert.equal(orchCall.from, 'term_local_ceo_dispatch_r3')
        } finally {
          disableManagedEntry()
          setCloudTransportForTest(null)
          setCliRunnerForTest(null)
          resetPending()
          resetDispatchForTest()
          if (previousHome === undefined) delete process.env.HOME
          else process.env.HOME = previousHome
        }
      })
    })
  })
})
