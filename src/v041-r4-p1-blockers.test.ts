import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { buildCliArgv } from './cli.ts'
import { setCloudTransportForTest } from './cloud-client.ts'
import {
  claimAndWake,
  drainStoreQueue,
  resetDispatchForTest,
  setCliRunnerForTest,
  type CliRunner
} from './dispatch.ts'
import { EdgeCeoCoordinator } from './edge-ceo.ts'
import { fixtureClaimRes, SYNTHETIC, SYNTHETIC_STORES } from './fixtures.ts'
import { disableManagedEntry } from './managed-sessions.ts'
import { resetPending } from './pending.ts'
import { parseClaimRes } from './schema.ts'

const LOCAL_CEO_ID = '198e6640-cba3-4dab-9c32-1d982d229d36'
const TASK_B3 = '44444444-4444-4444-8444-444444444443'

function memorySecrets() {
  const data: Record<string, string> = {}
  return {
    data,
    async set(key: string, value: string) {
      data[key] = value
    },
    async delete(key: string) {
      delete data[key]
    },
    async get(key: string) {
      return data[key] ?? null
    }
  }
}

async function writeLocalCeoBot(home: string): Promise<string> {
  const ceoDir = path.join(home, '.orca', 'bots', 'ceo')
  await fs.mkdir(ceoDir, { recursive: true })
  await fs.writeFile(
    path.join(ceoDir, 'bot.json'),
    JSON.stringify({ id: LOCAL_CEO_ID, name: '大麦 CEO', agent: 'antigravity' }),
    'utf8'
  )
  return fs.realpath(ceoDir)
}

async function withTempHome(fn: (home: string) => Promise<void>): Promise<void> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'damai-r4-p1-'))
  try {
    await fn(home)
  } finally {
    await fs.rm(home, { recursive: true, force: true })
  }
}

async function withProcessHome<T>(home: string, fn: () => Promise<T>): Promise<T> {
  const previousHome = process.env.HOME
  process.env.HOME = home
  try {
    return await fn()
  } finally {
    if (previousHome === undefined) delete process.env.HOME
    else process.env.HOME = previousHome
  }
}

function localCeoBotList(): string {
  return JSON.stringify({
    ok: true,
    result: { bots: [{ id: LOCAL_CEO_ID, name: '大麦 CEO', agent: 'antigravity', paused: false }] }
  })
}

function terminalListPayload(terminals: Record<string, unknown>[]): string {
  return JSON.stringify({ ok: true, result: { terminals } })
}

describe('B-541-V041-01: ClaimResV2 parse compatibility', () => {
  test('parseClaimRes accepts real v2 {task,held,contractVersion,policy} and v1 while staying strict on unknown keys', () => {
    const base = fixtureClaimRes(SYNTHETIC.storeUsId)
    const v2 = { ...base, contractVersion: 2, policy: { maxConcurrent: 1 } }
    const parsedV2 = parseClaimRes(v2)
    assert.equal(parsedV2.task?.taskId, SYNTHETIC.taskId)
    assert.equal(parsedV2.task?.storeId, SYNTHETIC.storeUsId)
    assert.deepEqual(parsedV2.held, base.held)
    assert.equal(parsedV2.contractVersion, 2)
    assert.deepEqual(parsedV2.policy, { maxConcurrent: 1 })

    const emptyV2 = parseClaimRes({
      task: null,
      held: false,
      contractVersion: '2.0',
      policy: {}
    })
    assert.equal(emptyV2.task, null)
    assert.equal(emptyV2.contractVersion, '2.0')
    assert.deepEqual(emptyV2.policy, {})
    assert.deepEqual(emptyV2.held, [])

    const emptyArrayV2 = parseClaimRes({
      task: null,
      held: [],
      contractVersion: 2,
      policy: { draftOnly: true, leaseSec: 300 }
    })
    assert.equal(emptyArrayV2.task, null)
    assert.equal(emptyArrayV2.contractVersion, 2)
    assert.deepEqual(emptyArrayV2.policy, { draftOnly: true, leaseSec: 300 })

    const v1 = parseClaimRes({ task: null, held: [] })
    assert.equal(v1.task, null)
    assert.deepEqual(v1.held, [])
    assert.equal('contractVersion' in v1, false)
    assert.equal('policy' in v1, false)

    // Unknown top-level keys and invalid typed extras stay rejected.
    assert.throws(() => parseClaimRes({ ...v2, extra: true }), /unexpected fields/)
    assert.throws(() => parseClaimRes({ task: null, held: [], contractVersion: { v: 2 } }))
    assert.throws(() => parseClaimRes({ task: null, held: [], contractVersion: Number.NaN }))
    assert.throws(() => parseClaimRes({ task: null, held: [], policy: 'policy' }))
    assert.throws(() => parseClaimRes({ task: null, held: 'bad' }))
    assert.throws(() => parseClaimRes({ task: null, held: true }))
    // task/held strict parsing stays intact.
    assert.throws(() => parseClaimRes({ ...v2, task: { ...base.task, claimEpoch: 0 } }))
    assert.throws(() => parseClaimRes({ task: null, held: [{ taskId: 'not-a-uuid', claimEpoch: 1, status: 'running' }] }))
  })
})

describe('B-541-V041-01: unique drain batch idempotency keys', () => {
  test('two consecutive drain batches use different idempotency keys and the second claims/dispatches B3 with store B context', async () => {
    await withTempHome(async (home) => {
      const ceoDir = await writeLocalCeoBot(home)
      const storeA = {
        storeId: SYNTHETIC.storeUsId,
        storeName: SYNTHETIC_STORES.us.name,
        platform: SYNTHETIC_STORES.us.platform,
        region: SYNTHETIC_STORES.us.region
      }
      const storeB = {
        storeId: SYNTHETIC.storeKsaId,
        storeName: SYNTHETIC_STORES.ksa.name,
        platform: SYNTHETIC_STORES.ksa.platform,
        region: SYNTHETIC_STORES.ksa.region
      }
      const claimKeys: string[] = []
      const claimBodies: Record<string, unknown>[] = []
      const orchCalls: { from: string; to: string; subject: string; body: string }[] = []
      const createCalls: Record<string, string>[] = []
      const closeCalls: Record<string, string>[] = []
      let localTerminals: string[] = []

      const baseB3 = fixtureClaimRes(SYNTHETIC.storeKsaId)
      const b3 = {
        ...baseB3,
        contractVersion: 2,
        policy: { maxConcurrent: 1 },
        task: {
          ...baseB3.task,
          taskId: TASK_B3,
          storeId: SYNTHETIC.storeKsaId,
          title: '店铺B排队任务B3',
          instruction: '只读执行店铺B运营核对',
          claimEpoch: 1
        },
        held: [{ taskId: TASK_B3, claimEpoch: 1, status: 'running' }]
      }

      setCloudTransportForTest({
        async postRegister() {
          return {}
        },
        async postBridge(_origin, pathName) {
          if (pathName.endsWith('/artifacts')) {
            return { artifactId: SYNTHETIC.approvalId, uploadStatus: 'verified', upload: null }
          }
          return {}
        },
        async postBridgeV2(_origin, pathName, body, auth) {
          if (pathName.endsWith('/tasks/claim')) {
            claimKeys.push(String(auth.idempotencyKey ?? ''))
            claimBodies.push((body ?? {}) as Record<string, unknown>)
            const storeIds = ((body ?? {}) as { storeIds?: string[] }).storeIds ?? []
            if (storeIds.includes(SYNTHETIC.storeKsaId)) return b3
            return { task: null, held: [], contractVersion: 2, policy: {} }
          }
          return {}
        }
      })

      const cliRunner: CliRunner = async (_orcaPath, commandId, slots = {}) => {
        if (commandId === 'bot.listLocal') return { stdout: localCeoBotList(), stderr: '' }
        if (commandId === 'terminal.listLocal') {
          return {
            stdout: terminalListPayload(
              localTerminals.map((handle) => ({
                handle,
                connected: true,
                orphaned: false,
                executionHostId: 'local'
              }))
            ),
            stderr: ''
          }
        }
        if (commandId === 'terminal.createSender') {
          createCalls.push({ ...slots })
          const handle = 'term_drain_ephemeral_1'
          localTerminals.push(handle)
          return { stdout: JSON.stringify({ ok: true, result: { terminal: { handle } } }), stderr: '' }
        }
        if (commandId === 'terminal.closeSenderTab') {
          closeCalls.push({ ...slots })
          localTerminals = localTerminals.filter((handle) => handle !== slots.terminal)
          return { stdout: JSON.stringify({ ok: true }), stderr: '' }
        }
        if (commandId === 'orch.ceo') {
          const body = await fs.readFile(String(slots.bodyFile ?? ''), 'utf8')
          orchCalls.push({
            from: String(slots.from ?? ''),
            to: String(slots.to ?? ''),
            subject: String(slots.subject ?? ''),
            body
          })
          return { stdout: JSON.stringify({ ok: true, reply: '店铺B任务已统筹' }), stderr: '' }
        }
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      }

      const previousHome = process.env.HOME
      try {
        await withProcessHome(home, async () => {
          resetPending()
          resetDispatchForTest()
          disableManagedEntry()
          setCliRunnerForTest(cliRunner)

          const first = await drainStoreQueue({
            origin: 'https://cloud.example.test',
            storeId: SYNTHETIC.storeUsId,
            trigger: 'heartbeat_autoclaim',
            auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
            secrets: memorySecrets(),
            activeStore: storeA,
            authorizedStoreIds: [SYNTHETIC.storeUsId, SYNTHETIC.storeKsaId],
            selectedStoreId: SYNTHETIC.storeUsId,
            maxTasks: 1
          })
          assert.equal(first.claimed, 0)
          assert.deepEqual(first.tasks, [])
          assert.equal(orchCalls.length, 0)

          const second = await drainStoreQueue({
            origin: 'https://cloud.example.test',
            storeId: SYNTHETIC.storeKsaId,
            trigger: 'heartbeat_autoclaim',
            auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
            secrets: memorySecrets(),
            activeStore: storeB,
            authorizedStoreIds: [SYNTHETIC.storeUsId, SYNTHETIC.storeKsaId],
            selectedStoreId: SYNTHETIC.storeKsaId,
            maxTasks: 1
          })
          assert.equal(second.claimed, 1)
          assert.equal(second.tasks[0]?.taskId, TASK_B3)
          assert.equal(second.tasks[0]?.storeId, SYNTHETIC.storeKsaId)

          assert.equal(claimKeys.length, 2)
          assert.match(claimKeys[0]!, /^[0-9a-f-]{36}$/)
          assert.match(claimKeys[1]!, /^[0-9a-f-]{36}$/)
          assert.notEqual(claimKeys[0], claimKeys[1])
          assert.deepEqual(claimBodies[0]?.storeIds, [SYNTHETIC.storeUsId])
          assert.deepEqual(claimBodies[1]?.storeIds, [SYNTHETIC.storeKsaId])

          assert.equal(orchCalls.length, 1)
          const sent = orchCalls[0]!
          assert.equal(sent.to, LOCAL_CEO_ID)
          assert.match(sent.from, /^term_[A-Za-z0-9_-]{4,128}$/)
          assert.equal(sent.from, 'term_drain_ephemeral_1')
          assert.equal(createCalls.length, 1)
          assert.equal(createCalls[0]?.worktree, `path:${ceoDir}`)
          const createArgv = buildCliArgv('terminal.createSender', createCalls[0]!)
          assert.equal(createArgv.includes('--command'), false)
          assert.equal(createArgv.includes('--shell'), false)
          assert.equal(createArgv.includes('--focus'), false)
          assert.equal(closeCalls.length, 1)
          assert.equal(closeCalls[0]?.terminal, 'term_drain_ephemeral_1')
          assert.equal(localTerminals.length, 0)

          assert.match(sent.subject, /【当前接单店铺上下文 · 云桥动态路由锁定】/)
          assert.match(sent.subject, /Global Store KSA/)
          assert.match(sent.subject, new RegExp(SYNTHETIC.storeKsaId))
          assert.match(sent.subject, /noon_ksa/)
          assert.match(sent.subject, /店铺B排队任务B3/)
          assert.equal(
            sent.body.startsWith(
              '【当前接单店铺上下文 · 云桥动态路由锁定】\n' +
                '店铺名称：Global Store KSA\n' +
                `店铺标识（store_id）：${SYNTHETIC.storeKsaId}\n` +
                '平台与站点：noon_ksa · SA\n' +
                '路由准则：本任务归属当前云桥激活店铺，请本机同名团队严格按该店铺上下文执行。\n'
            ),
            true
          )
          assert.match(sent.body, /只读执行店铺B运营核对/)
        })
      } finally {
        setCliRunnerForTest(null)
        disableManagedEntry()
        setCloudTransportForTest(null)
        resetPending()
        resetDispatchForTest()
        if (previousHome === undefined) delete process.env.HOME
        else process.env.HOME = previousHome
      }
    })
  })
})

describe('B-541-V041-02: orch.ceo local sender terminal across 0/1/2 local terminals', () => {
  test('edge-ceo wake with 0 local terminals (remote terminal present) creates ephemeral term, passes --from, closes with --tab', async () => {
    await withTempHome(async (home) => {
      const ceoDir = await writeLocalCeoBot(home)
      const sequence: string[] = []
      let localTerminals: string[] = []
      const createCalls: Record<string, string>[] = []
      const closeCalls: Record<string, string>[] = []
      const orchCalls: Record<string, string>[] = []
      const cliRunner: CliRunner = async (_orcaPath, commandId, slots = {}) => {
        sequence.push(commandId)
        if (commandId === 'bot.listLocal') return { stdout: localCeoBotList(), stderr: '' }
        if (commandId === 'terminal.listLocal') {
          return {
            stdout: terminalListPayload([
              { handle: 'term_remote_only_exec', connected: true, orphaned: false, executionHostId: 'remote-paired' },
              { handle: 'term_remote_server', connected: true, orphaned: false, server: { name: 'paired-host' } },
              { handle: 'term_orphan_local', connected: true, orphaned: true, executionHostId: 'local' },
              ...localTerminals.map((handle) => ({
                handle,
                connected: true,
                orphaned: false,
                executionHostId: 'local'
              }))
            ]),
            stderr: ''
          }
        }
        if (commandId === 'terminal.createSender') {
          createCalls.push({ ...slots })
          localTerminals.push('term_edge_ephemeral_1')
          return {
            stdout: JSON.stringify({ ok: true, result: { terminal: { handle: 'term_edge_ephemeral_1' } } }),
            stderr: ''
          }
        }
        if (commandId === 'terminal.closeSenderTab') {
          closeCalls.push({ ...slots })
          localTerminals = localTerminals.filter((handle) => handle !== slots.terminal)
          return { stdout: JSON.stringify({ ok: true }), stderr: '' }
        }
        if (commandId === 'orch.ceo') {
          orchCalls.push({ ...slots })
          return { stdout: JSON.stringify({ ok: true, reply: '已统筹' }), stderr: '' }
        }
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      const coordinator = new EdgeCeoCoordinator({
        cliRunner,
        resolveCliPath: () => '/usr/bin/orca',
        homeDir: home
      })
      const task = {
        taskId: SYNTHETIC.taskId,
        storeId: SYNTHETIC.storeUsId,
        botId: SYNTHETIC.botId,
        targetOrcaBot: '大麦 CEO',
        claimEpoch: 1,
        leaseExpiresAt: '2027-01-01T00:00:00.000Z',
        title: '店铺A任务',
        instruction: '只读核对店铺A',
        riskPolicy: { highRiskTools: [], defaultUnknownTool: 'deny', requireClaudeCodeForHighRisk: true },
        designatedPost: {}
      } as never
      await coordinator.wake(task, {
        origin: 'https://cloud.example.test',
        auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
        activeStore: {
          storeId: SYNTHETIC.storeUsId,
          storeName: SYNTHETIC_STORES.us.name,
          platform: SYNTHETIC_STORES.us.platform,
          region: SYNTHETIC_STORES.us.region
        }
      })

      assert.equal(orchCalls.length, 1)
      const sent = orchCalls[0]!
      assert.match(String(sent.from ?? ''), /^term_[A-Za-z0-9_-]{4,128}$/)
      assert.equal(sent.from, 'term_edge_ephemeral_1')
      assert.equal(sent.to, LOCAL_CEO_ID)
      assert.equal(createCalls.length, 1)
      assert.equal(createCalls[0]?.worktree, `path:${ceoDir}`)
      const createArgv = buildCliArgv('terminal.createSender', createCalls[0]!)
      assert.equal(createArgv.includes('--command'), false)
      assert.equal(createArgv.includes('--focus'), false)
      assert.equal(closeCalls.length, 1)
      assert.equal(closeCalls[0]?.terminal, 'term_edge_ephemeral_1')
      const closeArgv = buildCliArgv('terminal.closeSenderTab', closeCalls[0]!)
      assert.equal(closeArgv.includes('--tab'), true)
      assert.equal(localTerminals.length, 0)
      assert.ok(sequence.indexOf('terminal.createSender') < sequence.indexOf('orch.ceo'))
      assert.ok(sequence.indexOf('orch.ceo') < sequence.indexOf('terminal.closeSenderTab'))
    })
  })

  test('edge-ceo wake reuses first of 2+ local active terminals, zero create/close, passes --from', async () => {
    await withTempHome(async (home) => {
      await writeLocalCeoBot(home)
      const localTerminals = ['term_edge_first_1', 'term_edge_second_2']
      const createCalls: Record<string, string>[] = []
      const closeCalls: Record<string, string>[] = []
      const orchCalls: Record<string, string>[] = []
      const cliRunner: CliRunner = async (_orcaPath, commandId, slots = {}) => {
        if (commandId === 'bot.listLocal') return { stdout: localCeoBotList(), stderr: '' }
        if (commandId === 'terminal.listLocal') {
          return {
            stdout: terminalListPayload([
              { handle: 'term_remote_paired_1', connected: true, orphaned: false, executionHostId: 'remote-paired' },
              ...localTerminals.map((handle) => ({
                handle,
                connected: true,
                orphaned: false,
                executionHostId: 'local'
              }))
            ]),
            stderr: ''
          }
        }
        if (commandId === 'terminal.createSender') {
          createCalls.push({ ...slots })
          return {
            stdout: JSON.stringify({ ok: true, result: { terminal: { handle: 'term_edge_should_not_create' } } }),
            stderr: ''
          }
        }
        if (commandId === 'terminal.closeSenderTab') {
          closeCalls.push({ ...slots })
          return { stdout: JSON.stringify({ ok: true }), stderr: '' }
        }
        if (commandId === 'orch.ceo') {
          orchCalls.push({ ...slots })
          assert.doesNotThrow(() => buildCliArgv('orch.ceo', slots))
          return { stdout: JSON.stringify({ ok: true, reply: '已统筹' }), stderr: '' }
        }
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      const coordinator = new EdgeCeoCoordinator({
        cliRunner,
        resolveCliPath: () => '/usr/bin/orca',
        homeDir: home
      })
      const task = {
        taskId: SYNTHETIC.taskId,
        storeId: SYNTHETIC.storeUsId,
        botId: SYNTHETIC.botId,
        targetOrcaBot: '大麦 CEO',
        claimEpoch: 1,
        leaseExpiresAt: '2027-01-01T00:00:00.000Z',
        title: '店铺A任务',
        instruction: '只读核对店铺A',
        riskPolicy: { highRiskTools: [], defaultUnknownTool: 'deny', requireClaudeCodeForHighRisk: true },
        designatedPost: {}
      } as never
      await coordinator.wake(task, {
        origin: 'https://cloud.example.test',
        auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
        activeStore: {
          storeId: SYNTHETIC.storeUsId,
          storeName: SYNTHETIC_STORES.us.name,
          platform: SYNTHETIC_STORES.us.platform,
          region: SYNTHETIC_STORES.us.region
        }
      })
      assert.equal(orchCalls.length, 1)
      assert.equal(orchCalls[0]?.from, 'term_edge_first_1')
      assert.equal(orchCalls[0]?.to, LOCAL_CEO_ID)
      assert.deepEqual(createCalls, [])
      assert.deepEqual(closeCalls, [])
      assert.deepEqual(localTerminals, ['term_edge_first_1', 'term_edge_second_2'])
    })
  })

  test('long Chinese task title (60 chars) plus three-part store routing header dispatches via orch.ceo without invalid_params', async () => {
    await withTempHome(async (home) => {
      await writeLocalCeoBot(home)
      const localTerminals = ['term_edge_long_1']
      const orchCalls: { from: string; to: string; subject: string; body: string }[] = []
      const cliRunner: CliRunner = async (_orcaPath, commandId, slots = {}) => {
        if (commandId === 'bot.listLocal') return { stdout: localCeoBotList(), stderr: '' }
        if (commandId === 'terminal.listLocal') {
          return {
            stdout: terminalListPayload(
              localTerminals.map((handle) => ({
                handle,
                connected: true,
                orphaned: false,
                executionHostId: 'local'
              }))
            ),
            stderr: ''
          }
        }
        if (commandId === 'orch.ceo') {
          // Old 120-char subject limit threw invalid_params here.
          assert.doesNotThrow(() => buildCliArgv('orch.ceo', slots))
          const body = await fs.readFile(String(slots.bodyFile ?? ''), 'utf8')
          orchCalls.push({
            from: String(slots.from ?? ''),
            to: String(slots.to ?? ''),
            subject: String(slots.subject ?? ''),
            body
          })
          return { stdout: JSON.stringify({ ok: true, reply: '长标题任务已统筹' }), stderr: '' }
        }
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      const coordinator = new EdgeCeoCoordinator({
        cliRunner,
        resolveCliPath: () => '/usr/bin/orca',
        homeDir: home
      })
      const longTitle = '门店运营长标题核对'.repeat(7).slice(0, 60)
      assert.equal(longTitle.length, 60)
      const task = {
        taskId: SYNTHETIC.taskId,
        storeId: SYNTHETIC.storeKsaId,
        botId: SYNTHETIC.botId,
        targetOrcaBot: '大麦 CEO',
        claimEpoch: 1,
        leaseExpiresAt: '2027-01-01T00:00:00.000Z',
        title: longTitle,
        instruction: '只读核对店铺B长标题派发任务',
        riskPolicy: { highRiskTools: [], defaultUnknownTool: 'deny', requireClaudeCodeForHighRisk: true },
        designatedPost: {}
      } as never
      await coordinator.wake(task, {
        origin: 'https://cloud.example.test',
        auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
        activeStore: {
          storeId: SYNTHETIC.storeKsaId,
          storeName: SYNTHETIC_STORES.ksa.name,
          platform: SYNTHETIC_STORES.ksa.platform,
          region: SYNTHETIC_STORES.ksa.region
        }
      })
      assert.equal(orchCalls.length, 1)
      const sent = orchCalls[0]!
      assert.equal(sent.from, 'term_edge_long_1')
      assert.equal(sent.to, LOCAL_CEO_ID)
      assert.equal(sent.subject.length > 120, true, `expected >120 subject, got ${sent.subject.length}`)
      assert.equal(sent.subject.length <= 240, true)
      assert.match(sent.subject, /【当前接单店铺上下文 · 云桥动态路由锁定】/)
      assert.match(sent.subject, /Global Store KSA/)
      assert.match(sent.subject, new RegExp(SYNTHETIC.storeKsaId))
      assert.match(sent.subject, /noon_ksa/)
      assert.match(sent.subject, /SA/)
      assert.match(sent.subject, /门店运营长标题核对/)
      assert.match(sent.body, /只读核对店铺B长标题派发任务/)
    })
  })

  async function runDispatchTopology(input: {
    localHandles: string[]
    remoteHandles: Record<string, unknown>[]
    expectHandle: string
    expectCreate: boolean
  }): Promise<{
    orchFrom: string
    createCalls: Record<string, string>[]
    closeCalls: Record<string, string>[]
    remainingLocal: string[]
  }> {
    let result: {
      orchFrom: string
      createCalls: Record<string, string>[]
      closeCalls: Record<string, string>[]
      remainingLocal: string[]
    } | null = null
    await withTempHome(async (home) => {
      const ceoDir = await writeLocalCeoBot(home)
      let localTerminals = [...input.localHandles]
      const createCalls: Record<string, string>[] = []
      const closeCalls: Record<string, string>[] = []
      const orchCalls: Record<string, string>[] = []
      const base = fixtureClaimRes(SYNTHETIC.storeUsId)
      const claim = {
        ...base,
        contractVersion: 2,
        policy: { maxConcurrent: 1 },
        task: { ...base.task, taskId: SYNTHETIC.taskId, storeId: SYNTHETIC.storeUsId, claimEpoch: 1 }
      }
      setCloudTransportForTest({
        async postRegister() {
          return {}
        },
        async postBridge(_origin, pathName) {
          if (pathName.endsWith('/tasks/claim')) return claim
          if (pathName.endsWith('/artifacts')) {
            return { artifactId: SYNTHETIC.approvalId, uploadStatus: 'verified', upload: null }
          }
          return {}
        }
      })
      const cliRunner: CliRunner = async (_orcaPath, commandId, slots = {}) => {
        if (commandId === 'bot.listLocal') return { stdout: localCeoBotList(), stderr: '' }
        if (commandId === 'terminal.listLocal') {
          return {
            stdout: terminalListPayload([
              ...input.remoteHandles,
              ...localTerminals.map((handle) => ({
                handle,
                connected: true,
                orphaned: false,
                executionHostId: 'local'
              }))
            ]),
            stderr: ''
          }
        }
        if (commandId === 'terminal.createSender') {
          createCalls.push({ ...slots })
          localTerminals.push(input.expectHandle)
          return {
            stdout: JSON.stringify({ ok: true, result: { terminal: { handle: input.expectHandle } } }),
            stderr: ''
          }
        }
        if (commandId === 'terminal.closeSenderTab') {
          closeCalls.push({ ...slots })
          localTerminals = localTerminals.filter((handle) => handle !== slots.terminal)
          return { stdout: JSON.stringify({ ok: true }), stderr: '' }
        }
        if (commandId === 'orch.ceo') {
          orchCalls.push({ ...slots })
          return { stdout: JSON.stringify({ ok: true, reply: '已统筹' }), stderr: '' }
        }
        return { stdout: JSON.stringify({ ok: true }), stderr: '' }
      }
      const previousHome = process.env.HOME
      try {
        await withProcessHome(home, async () => {
          resetPending()
          resetDispatchForTest()
          disableManagedEntry()
          setCliRunnerForTest(cliRunner)
          const claimed = await claimAndWake({
            origin: 'https://cloud.example.test',
            storeId: SYNTHETIC.storeUsId,
            taskId: SYNTHETIC.taskId,
            auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
            secrets: memorySecrets(),
            activeStore: {
              storeId: SYNTHETIC.storeUsId,
              storeName: SYNTHETIC_STORES.us.name,
              platform: SYNTHETIC_STORES.us.platform,
              region: SYNTHETIC_STORES.us.region
            },
            authorizedStoreIds: [SYNTHETIC.storeUsId],
            selectedStoreId: SYNTHETIC.storeUsId
          })
          assert.equal(claimed?.taskId, SYNTHETIC.taskId)
          assert.equal(orchCalls.length, 1)
          assert.equal(orchCalls[0]?.to, LOCAL_CEO_ID)
          assert.equal(createCalls.length, input.expectCreate ? 1 : 0)
          assert.equal(closeCalls.length, input.expectCreate ? 1 : 0)
          if (input.expectCreate) {
            assert.equal(createCalls[0]?.worktree, `path:${ceoDir}`)
            const createArgv = buildCliArgv('terminal.createSender', createCalls[0]!)
            assert.equal(createArgv.includes('--command'), false)
            assert.equal(createArgv.includes('--shell'), false)
            assert.equal(createArgv.includes('--focus'), false)
            assert.equal(closeCalls[0]?.terminal, input.expectHandle)
            const closeArgv = buildCliArgv('terminal.closeSenderTab', closeCalls[0]!)
            assert.equal(closeArgv.includes('--tab'), true)
          }
          result = {
            orchFrom: String(orchCalls[0]?.from ?? ''),
            createCalls,
            closeCalls,
            remainingLocal: localTerminals
          }
        })
      } finally {
        setCliRunnerForTest(null)
        disableManagedEntry()
        setCloudTransportForTest(null)
        resetPending()
        resetDispatchForTest()
        if (previousHome === undefined) delete process.env.HOME
        else process.env.HOME = previousHome
      }
    })
    return result!
  }

  test('dispatch orch.ceo reuses first of 2+ local active terminals, zero create/close, valid --from', async () => {
    const out = await runDispatchTopology({
      localHandles: ['term_local_first_1', 'term_local_second_2'],
      remoteHandles: [{ handle: 'term_remote_1', connected: true, orphaned: false, executionHostId: 'remote-paired' }],
      expectHandle: '',
      expectCreate: false
    })
    assert.equal(out.orchFrom, 'term_local_first_1')
    assert.deepEqual(out.createCalls, [])
    assert.deepEqual(out.closeCalls, [])
    assert.deepEqual(out.remainingLocal, ['term_local_first_1', 'term_local_second_2'])
  })

  test('dispatch orch.ceo reuses a single local active terminal, zero create/close, valid --from', async () => {
    const out = await runDispatchTopology({
      localHandles: ['term_local_single_1'],
      remoteHandles: [],
      expectHandle: '',
      expectCreate: false
    })
    assert.equal(out.orchFrom, 'term_local_single_1')
    assert.deepEqual(out.createCalls, [])
    assert.deepEqual(out.closeCalls, [])
    assert.deepEqual(out.remainingLocal, ['term_local_single_1'])
  })

  test('dispatch orch.ceo with 0 local terminals (remote paired terminal present) creates ephemeral term, valid --from, finally closes with --tab restoring totalCount 0', async () => {
    const out = await runDispatchTopology({
      localHandles: [],
      remoteHandles: [
        { handle: 'term_remote_paired_1', connected: true, orphaned: false, executionHostId: 'remote-paired' },
        { handle: 'term_remote_server_1', connected: true, orphaned: false, server: { name: 'paired-host' } }
      ],
      expectHandle: 'term_dispatch_ephemeral_r4',
      expectCreate: true
    })
    assert.equal(out.orchFrom, 'term_dispatch_ephemeral_r4')
    assert.match(out.orchFrom, /^term_[A-Za-z0-9_-]{4,128}$/)
    assert.equal(out.createCalls.length, 1)
    assert.equal(out.closeCalls.length, 1)
    assert.deepEqual(out.remainingLocal, [])
  })
})
