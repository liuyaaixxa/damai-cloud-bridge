import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { setCloudTransportForTest } from './cloud-client'
import { fixtureRegisterPending, fixtureRegisterRegistered, SYNTHETIC } from './fixtures'
import * as main from './worker'

const CAPABILITIES = ['secrets:own', 'settings:own', 'notifications:show', 'agent:read'] as const

function host(settings: Record<string, unknown>) {
  return mockHost({
    capabilities: [...CAPABILITIES],
    settings,
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
}

test('login.start returns the 8-character code immediately and pushes pairing status before any browser jump', async () => {
  const starts: unknown[] = []
  const origin = 'https://cloud.example.test'
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') {
        starts.push(body)
        return fixtureRegisterPending(origin)
      }
      return fixtureRegisterRegistered(origin)
    }
  })
  try {
    const worker = await mountWorker(main, { host: host({ cloudUrl: origin }) })
    const started = (await worker.request('login.start')) as {
      url: string
      userCode: string
      openExternal: boolean
    }
    assert.match(started.userCode, /^[BCDFGHJKLMNPQRSTVWXZ2-9]{8}$/)
    assert.equal(started.userCode, SYNTHETIC.userCode)
    assert.equal(started.url, `${origin}/pair`)
    assert.equal(started.openExternal, true)
    const body = starts[0] as {
      nodeName?: string
      pluginVersion?: string
      capabilities?: string[]
    }
    assert.equal(body.nodeName, '超级达麦云桥接')
    assert.equal(body.pluginVersion, '0.3.1')
    assert.deepEqual(body.capabilities, [
      'secrets-own',
      'settings-own',
      'notifications-show',
      'agent-read'
    ])
    const pushed = worker.posts.filter((post) => post.event === 'sidebar.changed')
    assert.ok(pushed.length >= 1)
    const pairingStatus = pushed[pushed.length - 1]?.payload as Record<string, unknown>
    assert.equal(pairingStatus.pairingPending, true)
    assert.equal(pairingStatus.pairingCode, SYNTHETIC.userCode)
    assert.equal(JSON.stringify(pairingStatus).includes(SYNTHETIC.deviceCode), false)
    assert.equal(JSON.stringify(pairingStatus).includes(SYNTHETIC.nodeToken), false)

    const pending = await worker.request('sidebar.status')
    assert.equal(pending.pairingPending, true)
    assert.equal(pending.pairingCode, SYNTHETIC.userCode)
    assert.equal(JSON.stringify(pending).includes(SYNTHETIC.deviceCode), false)
    assert.equal(JSON.stringify(pending).includes(SYNTHETIC.nodeToken), false)
    const again = await worker.request('sidebar.status')
    assert.equal(again.pairingCode, SYNTHETIC.userCode)
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
  }
})

test('expired pairing clears the code and in-memory pairing state', async () => {
  const origin = 'https://cloud.example.test'
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending(origin)
      return { status: 'expired' }
    }
  })
  try {
    const worker = await mountWorker(main, { host: host({ cloudUrl: origin }) })
    await worker.request('login.start')
    let expired = false
    try {
      await worker.request('login.poll')
    } catch {
      expired = true
    }
    assert.equal(expired, true)
    const after = await worker.request('sidebar.status')
    assert.equal(after.pairingPending, false)
    assert.equal(after.pairingCode, '')
    assert.equal(JSON.stringify(after).includes(SYNTHETIC.userCode), false)
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
  }
})

test('denied pairing clears the code and allows a fresh login attempt', async () => {
  const origin = 'https://cloud.example.test'
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending(origin)
      return { status: 'denied' }
    }
  })
  try {
    const worker = await mountWorker(main, { host: host({ cloudUrl: origin }) })
    await worker.request('login.start')
    let denied = false
    try {
      await worker.request('login.poll')
    } catch {
      denied = true
    }
    assert.equal(denied, true)
    const after = await worker.request('sidebar.status')
    assert.equal(after.pairingPending, false)
    assert.equal(after.pairingCode, '')
    const restarted = (await worker.request('login.start')) as { userCode: string }
    assert.equal(restarted.userCode, SYNTHETIC.userCode)
    const pending = await worker.request('sidebar.status')
    assert.equal(pending.pairingPending, true)
    assert.equal(pending.pairingCode, SYNTHETIC.userCode)
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
  }
})

test('auth.reset during pairing clears the pending code and secrets, then login works again', async () => {
  const origin = 'https://cloud.example.test'
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending(origin)
      return fixtureRegisterRegistered(origin)
    }
  })
  try {
    const worker = await mountWorker(main, { host: host({ cloudUrl: origin }) })
    await worker.request('login.start')
    const before = await worker.request('sidebar.status')
    assert.equal(before.pairingPending, true)
    const cleared = await worker.request('auth.reset')
    assert.equal(cleared.pairingPending, false)
    assert.equal(cleared.pairingCode, '')
    assert.equal(cleared.loggedIn, false)
    assert.equal(cleared.connected, false)
    const restarted = (await worker.request('login.start')) as { userCode: string }
    assert.equal(restarted.userCode, SYNTHETIC.userCode)
    const pending = await worker.request('sidebar.status')
    assert.equal(pending.pairingPending, true)
    assert.equal(pending.pairingCode, SYNTHETIC.userCode)
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
  }
})
