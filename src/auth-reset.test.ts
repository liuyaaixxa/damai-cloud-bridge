import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { setCloudTransportForTest } from './cloud-client'
import { setWsTransportForTest, type BridgeWsCloseInfo } from './ws-client'
import {
  fixtureBootstrapRes,
  fixtureRegisterPending,
  fixtureRegisterRegistered,
  fixtureSnapshotFrame,
  SYNTHETIC
} from './fixtures'
import * as main from './worker'

const CAPABILITIES = ['secrets:own', 'settings:own', 'notifications:show', 'agent:read'] as const
const ORIGIN = 'https://cloud.example.test'

function installTransports() {
  let activeClose: ((info: BridgeWsCloseInfo) => void) | null = null
  let connects = 0
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending(ORIGIN)
      return fixtureRegisterRegistered(ORIGIN)
    },
    async postBootstrap(_origin, storeId) {
      return { body: fixtureBootstrapRes(storeId, ORIGIN), reviewTargetHeader: null, idempotentReplay: false }
    }
  })
  setWsTransportForTest({
    async connect(input) {
      connects += 1
      await input.onFrame(fixtureSnapshotFrame())
      const finish = (info: BridgeWsCloseInfo) => {
        input.onClose(info)
      }
      activeClose = finish
      return {
        close() {
          finish({ code: 1000, reason: '' })
        }
      }
    }
  })
  return {
    connectCount: () => connects,
    triggerClose(info: BridgeWsCloseInfo) {
      activeClose?.(info)
    }
  }
}

function hostWithSecrets() {
  return mockHost({
    capabilities: [...CAPABILITIES],
    settings: { cloudUrl: ORIGIN },
    results: { 'secrets.protection': { status: 'os-keyring' } },
    secrets: {
      pendingTasks: '[]',
      kbToken: `dmk_${'B'.repeat(43)}`,
      bridgePausedNode: SYNTHETIC.nodeId
    }
  })
}

test('auth.reset disconnects, clears stored credentials and pending state, and blocks further retries', async () => {
  const control = installTransports()
  try {
    const host = hostWithSecrets()
    const worker = await mountWorker(main, { host })
    await worker.request('login.start')
    await worker.request('login.poll')
    const connected = await worker.request('sync.connect')
    assert.equal(connected.connected, true)
    assert.equal(typeof host.data().secrets.nodeToken, 'string')
    assert.equal(typeof host.data().secrets.sessionIdentity, 'string')
    const before = control.connectCount()

    const reset = await worker.request('auth.reset')
    assert.equal(reset.loggedIn, false)
    assert.equal(reset.connected, false)
    assert.equal(reset.reconnecting, false)
    assert.equal(reset.pairingPending, false)
    assert.equal(reset.pairingCode, '')
    assert.equal(reset.cloudUrl, ORIGIN)
    assert.equal(reset.reviewEnabled, false)
    assert.equal(reset.pendingApprovalId, '')
    assert.deepEqual(reset.stores, [])
    assert.equal(reset.message, '请先登录企业账号')
    assert.deepEqual(host.data().secrets, {})

    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(control.connectCount(), before)

    const restarted = (await worker.request('login.start')) as { userCode: string }
    assert.equal(restarted.userCode, SYNTHETIC.userCode)
    const pending = await worker.request('sidebar.status')
    assert.equal(pending.pairingPending, true)
    assert.equal(pending.pairingCode, SYNTHETIC.userCode)
    const relogged = await worker.request('login.poll')
    assert.equal(relogged.loggedIn, true)
    assert.equal(relogged.pairingCode, '')
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
  }
})

test('auth.reset is idempotent from the clean unlogged state', async () => {
  installTransports()
  try {
    const host = hostWithSecrets()
    const worker = await mountWorker(main, { host })
    const reset = await worker.request('auth.reset')
    assert.equal(reset.loggedIn, false)
    assert.equal(reset.pairingPending, false)
    assert.equal(reset.cloudUrl, ORIGIN)
    assert.deepEqual(host.data().secrets, {})
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
  }
})

test('auth.reset cancels an in-flight connection attempt and releases the socket', async () => {
  let releaseBootstrap: (() => void) | null = null
  let connects = 0
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending(ORIGIN)
      return fixtureRegisterRegistered(ORIGIN)
    },
    async postBootstrap(_origin, storeId) {
      if (releaseBootstrap === null) {
        await new Promise<void>((resolve) => {
          releaseBootstrap = resolve
        })
      }
      return { body: fixtureBootstrapRes(storeId, ORIGIN), reviewTargetHeader: null, idempotentReplay: false }
    }
  })
  setWsTransportForTest({
    async connect(input) {
      connects += 1
      await input.onFrame(fixtureSnapshotFrame())
      return { close() { input.onClose({ code: 1000, reason: '' }) } }
    }
  })
  try {
    const host = hostWithSecrets()
    const worker = await mountWorker(main, { host })
    await worker.request('login.start')
    await worker.request('login.poll')
    const connectPromise = worker.request('sync.connect')
    await new Promise((resolve) => setTimeout(resolve, 30))
    const reset = await worker.request('auth.reset')
    assert.equal(reset.loggedIn, false)
    assert.equal(reset.connected, false)
    releaseBootstrap?.()
    let failed = false
    try {
      await connectPromise
    } catch {
      failed = true
    }
    assert.equal(failed, true)
    const status = await worker.request('sidebar.status')
    assert.equal(status.loggedIn, false)
    assert.equal(status.connected, false)
    assert.equal(status.pairingPending, false)
    assert.equal(connects, 0)
    assert.deepEqual(host.data().secrets, {})
    await worker.deactivate()
  } finally {
    releaseBootstrap?.()
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
  }
})
