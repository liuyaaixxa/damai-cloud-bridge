import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { setCloudTransportForTest } from './cloud-client.ts'
import {
  claimAndWake,
  resetDispatchForTest,
  setCliRunnerForTest,
  setHandoffWriterForTest
} from './dispatch.ts'
import { fixtureClaimRes, SYNTHETIC } from './fixtures.ts'
import { disableManagedEntry } from './managed-sessions.ts'
import { resetPending } from './pending.ts'

const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
const LOCAL_CEO_ID = '198e6640-cba3-4dab-9c32-1d982d229d36'
const LOCAL_CEO_BOT_LIST = JSON.stringify({
  ok: true,
  result: { bots: [{ id: LOCAL_CEO_ID, name: '大麦 CEO', agent: 'antigravity', paused: false }] }
})
const LOCAL_TERMINALS = JSON.stringify({
  ok: true,
  result: {
    terminals: [
      { handle: 'term_local_fixture_1', connected: true, orphaned: false, executionHostId: 'local' }
    ]
  }
})
const TEST_HOME = mkdtempSync(join(tmpdir(), 'damai-dispatch-restart-home-'))
mkdirSync(join(TEST_HOME, '.orca', 'bots', 'ceo'), { recursive: true })
writeFileSync(
  join(TEST_HOME, '.orca', 'bots', 'ceo', 'bot.json'),
  JSON.stringify({ id: LOCAL_CEO_ID, name: '大麦 CEO', agent: 'antigravity' }),
  'utf8'
)
process.env.HOME = TEST_HOME

function memoryFileSecrets(file: string) {
  const data: Record<string, string> = {}
  const persist = () => writeFileSync(file, JSON.stringify(data), { mode: 0o600 })
  persist()
  return {
    data,
    async set(key: string, value: string) {
      data[key] = value
      persist()
    },
    async delete(key: string) {
      delete data[key]
      persist()
    },
    async get(key: string) {
      return data[key] ?? null
    }
  }
}

function claimPayload(epoch: number) {
  const base = fixtureClaimRes(SYNTHETIC.storeUsId)
  return {
    ...base,
    task: { ...base.task, taskId: SYNTHETIC.taskId, storeId: SYNTHETIC.storeUsId, claimEpoch: epoch },
    held: [{ taskId: SYNTHETIC.taskId, claimEpoch: epoch, status: 'running' }]
  }
}

function installClaim(epoch = 1) {
  setCloudTransportForTest({
    async postRegister() {
      return {}
    },
    async postBridge(_origin, path) {
      if (path.endsWith('/tasks/claim')) return claimPayload(epoch)
      return {}
    }
  })
}

async function wake(secrets: ReturnType<typeof memoryFileSecrets>) {
  return claimAndWake({
    origin: 'https://cloud.example.test',
    storeId: SYNTHETIC.storeUsId,
    taskId: SYNTHETIC.taskId,
    auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
    secrets,
    authorizedStoreIds: [SYNTHETIC.storeUsId],
    selectedStoreId: SYNTHETIC.storeUsId
  })
}

function persistedReceipt(file: string): string | null {
  const data = JSON.parse(readFileSync(file, 'utf8')) as { pendingTasks?: string }
  if (!data.pendingTasks) return null
  const parsed = JSON.parse(data.pendingTasks) as { dispatchReceipt?: string }[]
  return parsed[0]?.dispatchReceipt ?? null
}

function restartLoad(secretsFile: string, retryEpoch: number) {
  const script = `
    import { readFileSync } from 'node:fs'
    import { pathToFileURL } from 'node:url'
    const pluginRoot = process.env.DAMAI_PLUGIN_ROOT
    const secretsFile = process.env.DAMAI_SECRETS_FILE
    const retryEpoch = Number(process.env.DAMAI_RETRY_EPOCH || '1')
    const src = (name) => pathToFileURL(pluginRoot + '/src/' + name).href
    const dispatch = await import(src('dispatch.ts'))
    const pending = await import(src('pending.ts'))
    const managed = await import(src('managed-sessions.ts'))
    const cloud = await import(src('cloud-client.ts'))
    const fixtures = await import(src('fixtures.ts'))
    const capabilities = await import(src('capabilities.ts'))
    const SYNTHETIC = fixtures.SYNTHETIC
    const data = JSON.parse(readFileSync(secretsFile, 'utf8'))
    const secrets = {
      async set(key, value) { data[key] = value },
      async delete(key) { delete data[key] },
      async get(key) { return data[key] ?? null }
    }
    pending.resetPending()
    dispatch.resetDispatchForTest()
    managed.disableManagedEntry()
    await pending.restorePending(secrets)
    dispatch.restoreManagedFromPending()
    const held = pending.heldTask(SYNTHETIC.taskId)
    const managedNow = managed.isManagedSession({ workspaceId: 'task:' + SYNTHETIC.taskId })
    const canClaimBeforeRetry = pending.canClaimTask(SYNTHETIC.taskId)
    const pendingReviewBeforeRetry = held?.pendingReview ?? false
    let retrySends = 0
    let claimPosts = 0
    cloud.setCloudTransportForTest({
      async postRegister() { return {} },
      async postBridge(_origin, path) {
        if (!path.endsWith('/tasks/claim')) return {}
        claimPosts += 1
        const base = fixtures.fixtureClaimRes(SYNTHETIC.storeUsId)
        return {
          ...base,
          task: { ...base.task, taskId: SYNTHETIC.taskId, storeId: SYNTHETIC.storeUsId, claimEpoch: retryEpoch },
          held: [{ taskId: SYNTHETIC.taskId, claimEpoch: retryEpoch, status: 'running' }]
        }
      }
    })
    dispatch.setCliRunnerForTest(async (_path, commandId, slots) => {
      if (commandId === 'bot.listLocal') {
        return {
          stdout: JSON.stringify({ ok: true, result: { bots: [{ id: '${LOCAL_CEO_ID}', name: '大麦 CEO', agent: 'antigravity', paused: false }] } }),
          stderr: ''
        }
      }
      if (commandId === 'terminal.listLocal') {
        return {
          stdout: JSON.stringify({ ok: true, result: { terminals: [{ handle: 'term_dispatch_restart_1', connected: true, orphaned: false, executionHostId: 'local' }] } }),
          stderr: ''
        }
      }
      retrySends += 1
      return { stdout: '{}', stderr: '' }
    })
    let retryReturned = null
    try {
      const claimed = await dispatch.claimAndWake({
        origin: 'https://cloud.example.test',
        storeId: SYNTHETIC.storeUsId,
        taskId: SYNTHETIC.taskId,
        auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
        secrets,
        authorizedStoreIds: [SYNTHETIC.storeUsId],
        selectedStoreId: SYNTHETIC.storeUsId
      })
      retryReturned = claimed?.claimEpoch ?? null
    } catch {}
    const afterRetry = pending.heldTask(SYNTHETIC.taskId)
    console.log(JSON.stringify({
      pid: process.pid,
      receipt: held?.dispatchReceipt ?? null,
      status: held?.status ?? null,
      managed: managedNow,
      canClaim: canClaimBeforeRetry,
      highRiskDenied: 'deny' in capabilities.decideToolBefore({ engine: 'claude', managed: managedNow, tool: 'change_price' }),
      retrySends,
      claimPosts,
      retryReturned,
      afterRetryReceipt: afterRetry?.dispatchReceipt ?? null,
      afterRetryEpoch: afterRetry?.claimEpoch ?? null,
      pendingReview: pendingReviewBeforeRetry
    }))
  `
  const child = spawnSync(process.execPath, ['--experimental-strip-types', '--input-type=module', '-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      DAMAI_PLUGIN_ROOT: pluginRoot,
      DAMAI_SECRETS_FILE: secretsFile,
      DAMAI_RETRY_EPOCH: String(retryEpoch)
    }
  })
  assert.equal(child.status, 0, child.stderr)
  return JSON.parse(child.stdout.trim().split('\n').at(-1) ?? '{}') as {
    pid: number
    receipt: string | null
    status: string | null
    managed: boolean
    canClaim: boolean
    highRiskDenied: boolean
    retrySends: number
    claimPosts: number
    retryReturned: number | null
    afterRetryReceipt: string | null
    afterRetryEpoch: number | null
    pendingReview: boolean
  }
}

function writePersistedPending(file: string, item: Record<string, unknown>) {
  writeFileSync(file, JSON.stringify({ pendingTasks: JSON.stringify([item]) }), { mode: 0o600 })
}

function heldRecord(receipt: string | undefined) {
  const record: Record<string, unknown> = {
    taskId: SYNTHETIC.taskId,
    storeId: SYNTHETIC.storeUsId,
    nodeId: SYNTHETIC.nodeId,
    claimEpoch: 1,
    tool: 'dispatch',
    toolFingerprint: 'd'.repeat(64),
    payloadSha256: 'e'.repeat(64),
    approvalId: null,
    status: 'held',
    leaseReleased: false,
    holderCleared: false,
    expiresAt: null,
    decidedAt: null,
    uiLabel: null
  }
  if (receipt !== undefined) record.dispatchReceipt = receipt
  return record
}

describe('dispatch restart from persisted secrets', () => {
  test('write-file failure does not restore a fake managed approval', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    const dir = mkdtempSync(join(tmpdir(), 'damai-restart-write-'))
    const secretsFile = join(dir, 'secrets.json')
    const secrets = memoryFileSecrets(secretsFile)
    installClaim(1)
    let sends = 0
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      return { stdout: '{}', stderr: '' }
    })
    setHandoffWriterForTest(async () => {
      throw Object.assign(new Error('write handoff'), { code: 'EACCES' })
    })
    await assert.rejects(() => wake(secrets))
    assert.equal(sends, 0)
    assert.equal(persistedReceipt(secretsFile), 'not_started')
    const restarted = restartLoad(secretsFile, 2)
    assert.notEqual(restarted.pid, process.pid)
    assert.equal(restarted.managed, false)
    assert.equal(restarted.highRiskDenied, false)
    assert.equal(restarted.retrySends, 1)
    assert.equal(restarted.retryReturned, 2)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    setHandoffWriterForTest(null)
    resetDispatchForTest()
  })

  test('pre-send unknown persist failure does not send and stays unsent after restart', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    const dir = mkdtempSync(join(tmpdir(), 'damai-restart-presend-'))
    const secretsFile = join(dir, 'secrets.json')
    const secrets = memoryFileSecrets(secretsFile)
    installClaim(1)
    let sends = 0
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      return { stdout: '{}', stderr: '' }
    })
    const originalSet = secrets.set.bind(secrets)
    secrets.set = async (key: string, value: string) => {
      if (key === 'pendingTasks') {
        const parsed = JSON.parse(value) as { dispatchReceipt?: string }[]
        if (parsed[0]?.dispatchReceipt === 'unknown' && sends === 0) {
          throw Object.assign(new Error('persist unknown'), { code: 'EACCES' })
        }
      }
      return originalSet(key, value)
    }
    await assert.rejects(() => wake(secrets))
    assert.equal(sends, 0)
    const restarted = restartLoad(secretsFile, 1)
    assert.equal(restarted.managed, false)
    assert.equal(restarted.retrySends, 1)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('post-send started persist failure keeps protection after restart and does not resend', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    const dir = mkdtempSync(join(tmpdir(), 'damai-restart-started-'))
    const secretsFile = join(dir, 'secrets.json')
    const secrets = memoryFileSecrets(secretsFile)
    installClaim(1)
    let sends = 0
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      return { stdout: '{}', stderr: '' }
    })
    const originalSet = secrets.set.bind(secrets)
    secrets.set = async (key: string, value: string) => {
      if (key === 'pendingTasks') {
        const parsed = JSON.parse(value) as { dispatchReceipt?: string }[]
        if (parsed[0]?.dispatchReceipt === 'started' || parsed[0]?.dispatchReceipt === 'slow') {
          throw Object.assign(new Error('persist started'), { code: 'EACCES' })
        }
      }
      return originalSet(key, value)
    }
    await assert.rejects(() => wake(secrets))
    assert.equal(sends, 1)
    assert.equal(persistedReceipt(secretsFile), 'unknown')
    const restarted = restartLoad(secretsFile, 1)
    assert.equal(restarted.receipt, 'unknown')
    assert.equal(restarted.managed, true)
    assert.equal(restarted.highRiskDenied, true)
    assert.equal(restarted.retrySends, 0)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('unknown send keeps protection after restart and does not resend', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    const dir = mkdtempSync(join(tmpdir(), 'damai-restart-unknown-'))
    const secretsFile = join(dir, 'secrets.json')
    const secrets = memoryFileSecrets(secretsFile)
    installClaim(1)
    let sends = 0
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      throw Object.assign(new Error('child timeout'), { killed: true, signal: 'SIGTERM' })
    })
    await assert.rejects(() => wake(secrets))
    assert.equal(sends, 1)
    assert.equal(persistedReceipt(secretsFile), 'unknown')
    const restarted = restartLoad(secretsFile, 1)
    assert.equal(restarted.managed, true)
    assert.equal(restarted.highRiskDenied, true)
    assert.equal(restarted.retrySends, 0)
    assert.equal(restarted.claimPosts, 0)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('old none stays uncertain after restart and does not resend or claim', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'damai-restart-old-none-'))
    const secretsFile = join(dir, 'secrets.json')
    writePersistedPending(secretsFile, heldRecord('none'))
    const restarted = restartLoad(secretsFile, 2)
    assert.notEqual(restarted.pid, process.pid)
    assert.equal(restarted.receipt, 'none')
    assert.equal(restarted.managed, true)
    assert.equal(restarted.highRiskDenied, true)
    assert.equal(restarted.canClaim, false)
    assert.equal(restarted.pendingReview, true)
    assert.equal(restarted.retrySends, 0)
    assert.equal(restarted.claimPosts, 0)
    assert.equal(restarted.afterRetryReceipt, 'none')
    assert.equal(restarted.afterRetryEpoch, 1)
  })

  test('missing held receipt stays unknown after restart and does not resend or claim', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'damai-restart-missing-'))
    const secretsFile = join(dir, 'secrets.json')
    writePersistedPending(secretsFile, heldRecord(undefined))
    const restarted = restartLoad(secretsFile, 2)
    assert.equal(restarted.receipt, 'unknown')
    assert.equal(restarted.managed, true)
    assert.equal(restarted.highRiskDenied, true)
    assert.equal(restarted.canClaim, false)
    assert.equal(restarted.pendingReview, true)
    assert.equal(restarted.retrySends, 0)
    assert.equal(restarted.claimPosts, 0)
    assert.equal(restarted.afterRetryReceipt, 'unknown')
  })

  test('clearly unsent not_started can recover claim after restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'damai-restart-unsent-'))
    const secretsFile = join(dir, 'secrets.json')
    writePersistedPending(secretsFile, heldRecord('not_started'))
    const restarted = restartLoad(secretsFile, 2)
    assert.equal(restarted.receipt, 'not_started')
    assert.equal(restarted.managed, false)
    assert.equal(restarted.canClaim, true)
    assert.equal(restarted.retrySends, 1)
    assert.equal(restarted.claimPosts, 1)
    assert.equal(restarted.retryReturned, 2)
  })
})
