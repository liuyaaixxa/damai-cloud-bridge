import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { setCloudTransportForTest } from './cloud-client.ts'
import {
  claimAndWake,
  lastHandoffCleanupWarning,
  lastWakeWasSlow,
  resetDispatchForTest,
  restoreManagedFromPending,
  setClaimDelayForTest,
  setCliRunnerForTest,
  setDispatchClockForTest,
  setHandoffWriterForTest
} from './dispatch.ts'
import { fixtureClaimRes, SYNTHETIC } from './fixtures.ts'
import {
  disableManagedEntry,
  isManagedSession,
  managedSessionCount
} from './managed-sessions.ts'
import { decideToolBefore } from './capabilities.ts'
import { heldTask, resetPending, rewriteHeldEpochForTest } from './pending.ts'

const TASK_B = '44444444-4444-4444-8444-444444444445'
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
const TEST_HOME = mkdtempSync(join(tmpdir(), 'damai-dispatch-lifecycle-home-'))
mkdirSync(join(TEST_HOME, '.orca', 'bots', 'ceo'), { recursive: true })
writeFileSync(
  join(TEST_HOME, '.orca', 'bots', 'ceo', 'bot.json'),
  JSON.stringify({ id: LOCAL_CEO_ID, name: '大麦 CEO', agent: 'antigravity' }),
  'utf8'
)
process.env.HOME = TEST_HOME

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

function claimPayload(taskId: string, storeId: string, extras: { title?: string; instruction?: string; epoch?: number } = {}) {
  const base = fixtureClaimRes(storeId)
  return {
    ...base,
    task: {
      ...base.task,
      taskId,
      storeId,
      title: extras.title ?? base.task.title,
      instruction: extras.instruction ?? base.task.instruction,
      claimEpoch: extras.epoch ?? 1
    },
    held: [{ taskId, claimEpoch: extras.epoch ?? 1, status: 'running' }]
  }
}

function installClaim(taskId: string, storeId: string, extras?: { title?: string; instruction?: string; epoch?: number }) {
  setCloudTransportForTest({
    async postRegister() {
      return {}
    },
    async postBridge(_origin, path) {
      if (path.endsWith('/tasks/claim')) return claimPayload(taskId, storeId, extras)
      return {}
    }
  })
}

async function wake(taskId: string, storeId: string, secrets = memorySecrets()) {
  return claimAndWake({
    origin: 'https://cloud.example.test',
    storeId,
    taskId,
    auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
    secrets,
    authorizedStoreIds: [SYNTHETIC.storeUsId, SYNTHETIC.storeKsaId],
    selectedStoreId: storeId
  })
}

describe('dispatch lifecycle', () => {
  test('same-store fallback dispatches the claimed task once under its own identity', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    const sends: { to?: string; subject?: string; bodyFile?: string }[] = []
    installClaim(TASK_B, SYNTHETIC.storeUsId, {
      title: '合成任务B标题',
      instruction: '合成任务B说明',
      epoch: 3
    })
    setCliRunnerForTest(async (_path, _command, slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends.push({ to: slots?.to, subject: slots?.subject, bodyFile: slots?.bodyFile })
      if (slots?.bodyFile) {
        const text = await import('node:fs/promises').then((fs) => fs.readFile(slots.bodyFile as string, 'utf8'))
        assert.match(text, /合成任务B标题/)
        assert.match(text, /合成任务B说明/)
        assert.equal(text.includes('合成巡店日报'), false)
      }
      return { stdout: '{}', stderr: '' }
    })
    const secrets = memorySecrets()
    const claimed = await wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets)
    assert.equal(claimed?.taskId, TASK_B)
    assert.equal(claimed?.claimEpoch, 3)
    assert.equal(heldTask(SYNTHETIC.taskId), undefined)
    assert.equal(heldTask(TASK_B)?.claimEpoch, 3)
    assert.equal(sends.length, 1)
    assert.equal(sends[0]?.subject, '合成任务B标题')
    const again = await wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets)
    assert.equal(again, null)
    assert.equal(sends.length, 1)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('cross-store claim is not dispatched under the wakeup identity', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    let sends = 0
    installClaim(TASK_B, SYNTHETIC.storeKsaId)
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      return { stdout: '{}', stderr: '' }
    })
    const claimed = await wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId)
    assert.equal(claimed, null)
    assert.equal(heldTask(TASK_B), undefined)
    assert.equal(heldTask(SYNTHETIC.taskId), undefined)
    assert.equal(sends, 0)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('clearly not started cleans this attempt and leaves no managed session', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    let bodyFile = ''
    installClaim(SYNTHETIC.taskId, SYNTHETIC.storeUsId)
    setCliRunnerForTest(async (_path, _command, slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      bodyFile = slots?.bodyFile ?? ''
      throw Object.assign(new Error('spawn missing'), { code: 'ENOENT', syscall: 'spawn' })
    })
    const secrets = memorySecrets()
    await assert.rejects(() => wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets))
    assert.equal(heldTask(SYNTHETIC.taskId)?.status, 'held')
    assert.equal(heldTask(SYNTHETIC.taskId)?.leaseReleased, false)
    assert.equal(heldTask(SYNTHETIC.taskId)?.dispatchReceipt, 'not_started')
    assert.equal(isManagedSession({ workspaceId: `task:${SYNTHETIC.taskId}` }), false)
    assert.equal(managedSessionCount(), 0)
    assert.equal(bodyFile.length > 0, true)
    assert.equal(existsSync(bodyFile), false)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('receipt unknown keeps high-risk protection and does not resend', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    let sends = 0
    installClaim(SYNTHETIC.taskId, SYNTHETIC.storeUsId)
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      throw Object.assign(new Error('child timeout'), { killed: true, signal: 'SIGTERM' })
    })
    const secrets = memorySecrets()
    await assert.rejects(() => wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets))
    assert.equal(heldTask(SYNTHETIC.taskId)?.status, 'held')
    assert.equal(heldTask(SYNTHETIC.taskId)?.dispatchReceipt, 'unknown')
    assert.equal(isManagedSession({ workspaceId: `task:${SYNTHETIC.taskId}` }), true)
    const again = await wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets)
    assert.equal(again, null)
    assert.equal(sends, 1)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('handoff cleanup stays on the same task and epoch', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    const files: string[] = []
    setCloudTransportForTest({
      async postRegister() {
        return {}
      },
      async postBridge(_origin, path, body) {
        if (!path.endsWith('/tasks/claim')) return {}
        const prefer = (body as { preferTaskId?: string }).preferTaskId ?? SYNTHETIC.taskId
        return claimPayload(prefer, SYNTHETIC.storeUsId, { epoch: prefer === TASK_B ? 2 : 1 })
      }
    })
    setCliRunnerForTest(async (_path, _command, slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      files.push(slots?.bodyFile ?? '')
      if (files.length === 1) {
        throw Object.assign(new Error('spawn missing'), { code: 'ENOENT' })
      }
      return { stdout: '{}', stderr: '' }
    })
    const secrets = memorySecrets()
    await assert.rejects(() => wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets))
    const second = await wake(TASK_B, SYNTHETIC.storeUsId, secrets)
    assert.equal(second?.taskId, TASK_B)
    assert.equal(files.length, 2)
    assert.notEqual(files[0], files[1])
    assert.equal(existsSync(files[0] ?? ''), false)
    assert.equal(existsSync(files[1] ?? ''), false)
    assert.equal(heldTask(TASK_B)?.claimEpoch, 2)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('unauthorized store does not dispatch a claimed task', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    let sends = 0
    installClaim(TASK_B, SYNTHETIC.storeUsId)
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      return { stdout: '{}', stderr: '' }
    })
    const claimed = await claimAndWake({
      origin: 'https://cloud.example.test',
      storeId: SYNTHETIC.storeUsId,
      taskId: SYNTHETIC.taskId,
      auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
      secrets: memorySecrets(),
      authorizedStoreIds: [SYNTHETIC.storeKsaId],
      selectedStoreId: SYNTHETIC.storeUsId
    })
    assert.equal(claimed, null)
    assert.equal(heldTask(TASK_B), undefined)
    assert.equal(sends, 0)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('slow success uses the controllable clock', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    installClaim(SYNTHETIC.taskId, SYNTHETIC.storeUsId)
    let now = 50
    setDispatchClockForTest(() => now)
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      now = 3_500
      return { stdout: '{}', stderr: '' }
    })
    const task = await wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId)
    assert.equal(task?.taskId, SYNTHETIC.taskId)
    assert.equal(lastWakeWasSlow(), true)
    assert.equal(heldTask(SYNTHETIC.taskId)?.dispatchReceipt, 'slow')
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('successful send stays protected when receipt persist fails', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    installClaim(SYNTHETIC.taskId, SYNTHETIC.storeUsId)
    let sends = 0
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      return { stdout: '{}', stderr: '' }
    })
    const secrets = memorySecrets()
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
    await assert.rejects(() => wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets))
    assert.equal(sends, 1)
    assert.notEqual(heldTask(SYNTHETIC.taskId)?.dispatchReceipt, 'not_started')
    assert.equal(isManagedSession({ workspaceId: `task:${SYNTHETIC.taskId}` }), true)
    assert.equal('deny' in decideToolBefore({
      engine: 'claude',
      managed: isManagedSession({ workspaceId: `task:${SYNTHETIC.taskId}` }),
      tool: 'change_price'
    }), true)
    disableManagedEntry()
    restoreManagedFromPending()
    assert.equal(isManagedSession({ workspaceId: `task:${SYNTHETIC.taskId}` }), true)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('successful send stays protected when handoff cleanup fails', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    installClaim(SYNTHETIC.taskId, SYNTHETIC.storeUsId)
    let sends = 0
    let dir = ''
    setCliRunnerForTest(async (_path, _command, slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      const bodyFile = slots?.bodyFile ?? ''
      dir = bodyFile.replace(/\/handoff\.txt$/, '')
      const { chmodSync } = await import('node:fs')
      chmodSync(dir, 0o500)
      chmodSync(bodyFile, 0o400)
      return { stdout: '{}', stderr: '' }
    })
    const secrets = memorySecrets()
    const task = await wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets)
    if (dir) {
      const { chmodSync, rmSync } = await import('node:fs')
      chmodSync(dir, 0o700)
      rmSync(dir, { recursive: true, force: true })
    }
    assert.equal(task?.taskId, SYNTHETIC.taskId)
    assert.equal(sends, 1)
    assert.equal(heldTask(SYNTHETIC.taskId)?.dispatchReceipt, 'started')
    assert.equal(isManagedSession({ workspaceId: `task:${SYNTHETIC.taskId}` }), true)
    assert.match(lastHandoffCleanupWarning(), /handoff cleanup failed for this attempt/)
    assert.equal(lastHandoffCleanupWarning().includes('dmb_'), false)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('receipt epoch failure still cleans only this attempt handoff', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    installClaim(SYNTHETIC.taskId, SYNTHETIC.storeUsId)
    let bodyFile = ''
    setCliRunnerForTest(async (_path, _command, slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      bodyFile = slots?.bodyFile ?? ''
      rewriteHeldEpochForTest(SYNTHETIC.taskId, 99)
      return { stdout: '{}', stderr: '' }
    })
    const secrets = memorySecrets()
    await assert.rejects(() => wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets))
    assert.equal(heldTask(SYNTHETIC.taskId)?.dispatchReceipt, 'unknown')
    assert.equal(isManagedSession({ workspaceId: `task:${SYNTHETIC.taskId}` }), true)
    assert.equal(existsSync(bodyFile), false)
    disableManagedEntry()
    restoreManagedFromPending()
    assert.equal(isManagedSession({ workspaceId: `task:${SYNTHETIC.taskId}` }), true)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('writeFile failure cleans this attempt and does not register', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    installClaim(SYNTHETIC.taskId, SYNTHETIC.storeUsId)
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
    const secrets = memorySecrets()
    await assert.rejects(() => wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets))
    assert.equal(sends, 0)
    assert.equal(heldTask(SYNTHETIC.taskId)?.status, 'held')
    assert.equal(heldTask(SYNTHETIC.taskId)?.dispatchReceipt, 'not_started')
    assert.equal(isManagedSession({ workspaceId: `task:${SYNTHETIC.taskId}` }), false)
    disableManagedEntry()
    restoreManagedFromPending()
    assert.equal(isManagedSession({ workspaceId: `task:${SYNTHETIC.taskId}` }), false)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    setHandoffWriterForTest(null)
    resetDispatchForTest()
  })

  test('pre-send unknown persist failure does not send', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    installClaim(SYNTHETIC.taskId, SYNTHETIC.storeUsId)
    let sends = 0
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      return { stdout: '{}', stderr: '' }
    })
    const secrets = memorySecrets()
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
    await assert.rejects(() => wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets))
    assert.equal(sends, 0)
    assert.equal(heldTask(SYNTHETIC.taskId)?.dispatchReceipt, 'not_started')
    assert.equal(isManagedSession({ workspaceId: `task:${SYNTHETIC.taskId}` }), false)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('unstarted hold does not block a later epoch of the same task', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    let sends = 0
    setCloudTransportForTest({
      async postRegister() {
        return {}
      },
      async postBridge(_origin, path) {
        if (!path.endsWith('/tasks/claim')) return {}
        return claimPayload(SYNTHETIC.taskId, SYNTHETIC.storeUsId, { epoch: sends === 0 ? 1 : 2 })
      }
    })
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      if (sends === 1) {
        throw Object.assign(new Error('spawn missing'), { code: 'ENOENT', syscall: 'spawn' })
      }
      return { stdout: '{}', stderr: '' }
    })
    const secrets = memorySecrets()
    await assert.rejects(() => wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets))
    assert.equal(heldTask(SYNTHETIC.taskId)?.dispatchReceipt, 'not_started')
    const second = await wake(SYNTHETIC.taskId, SYNTHETIC.storeUsId, secrets)
    assert.equal(second?.claimEpoch, 2)
    assert.equal(heldTask(SYNTHETIC.taskId)?.claimEpoch, 2)
    assert.equal(heldTask(SYNTHETIC.taskId)?.dispatchReceipt, 'started')
    assert.equal(sends, 2)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })

  test('queued claimAndWake does not dispatch after live store switch or revoke', async () => {
    resetPending()
    resetDispatchForTest()
    disableManagedEntry()
    installClaim(SYNTHETIC.taskId, SYNTHETIC.storeUsId)
    let sends = 0
    setCliRunnerForTest(async (_path, _command, _slots) => {
      if (_command === 'bot.listLocal') return { stdout: LOCAL_CEO_BOT_LIST, stderr: '' }
      if (_command === 'terminal.listLocal') return { stdout: LOCAL_TERMINALS, stderr: '' }
      sends += 1
      return { stdout: '{}', stderr: '' }
    })
    setClaimDelayForTest(40)
    const live = {
      revoked: false,
      connected: true,
      selectedStoreId: SYNTHETIC.storeUsId,
      authorizedStoreIds: [SYNTHETIC.storeUsId, SYNTHETIC.storeKsaId]
    }
    const secrets = memorySecrets()
    const pending = claimAndWake({
      origin: 'https://cloud.example.test',
      storeId: SYNTHETIC.storeUsId,
      taskId: SYNTHETIC.taskId,
      auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
      secrets,
      authorizedStoreIds: live.authorizedStoreIds,
      selectedStoreId: live.selectedStoreId,
      live: () => live
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    live.selectedStoreId = SYNTHETIC.storeKsaId
    const switched = await pending
    assert.equal(switched, null)
    assert.equal(sends, 0)
    assert.equal(heldTask(SYNTHETIC.taskId), undefined)

    live.selectedStoreId = SYNTHETIC.storeUsId
    live.revoked = false
    setClaimDelayForTest(40)
    const pendingRevoke = claimAndWake({
      origin: 'https://cloud.example.test',
      storeId: SYNTHETIC.storeUsId,
      taskId: SYNTHETIC.taskId,
      auth: { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken },
      secrets,
      authorizedStoreIds: live.authorizedStoreIds,
      selectedStoreId: SYNTHETIC.storeUsId,
      live: () => live
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    live.revoked = true
    const revoked = await pendingRevoke
    assert.equal(revoked, null)
    assert.equal(sends, 0)
    disableManagedEntry()
    setCloudTransportForTest(null)
    setCliRunnerForTest(null)
    resetDispatchForTest()
  })
})
