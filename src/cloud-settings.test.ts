import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { setCloudTransportForTest } from './cloud-client'
import { fixtureRegisterPending, fixtureRegisterRegistered } from './fixtures'
import * as main from './worker'

const CAPABILITIES = ['secrets:own', 'settings:own', 'notifications:show', 'agent:read'] as const

function captureOrigin(origin: string) {
  const seen: string[] = []
  setCloudTransportForTest({
    async postRegister(postOrigin, body) {
      seen.push(postOrigin)
      if (body.mode === 'device_start') return fixtureRegisterPending(origin)
      return { status: 'pending' }
    }
  })
  return seen
}

function hostWith(settings: Record<string, unknown>) {
  return mockHost({
    capabilities: [...CAPABILITIES],
    settings,
    results: { 'secrets.protection': { status: 'os-keyring' } }
  })
}

test('empty cloudUrl falls back to the public SaaS origin for status and login', async () => {
  const seen = captureOrigin('https://damai.fckvip.cn')
  try {
    for (const settings of [{}, { cloudUrl: '' }, { cloudUrl: '   ' }]) {
      const worker = await mountWorker(main, { host: hostWith(settings) })
      const status = await worker.request('sidebar.status')
      assert.equal(status.cloudUrl, 'https://damai.fckvip.cn')
      const started = (await worker.request('login.start')) as { url: string; userCode: string; openExternal: boolean }
      assert.equal(started.url, 'https://damai.fckvip.cn/pair')
      assert.equal(started.openExternal, true)
      assert.match(started.userCode, /^[BCDFGHJKLMNPQRSTVWXZ2-9]{8}$/)
      await worker.deactivate()
    }
    assert.deepEqual(seen, [
      'https://damai.fckvip.cn',
      'https://damai.fckvip.cn',
      'https://damai.fckvip.cn'
    ])
  } finally {
    setCloudTransportForTest(null)
  }
})

test('a private https cloudUrl override is honored without touching the default', async () => {
  const origin = 'https://cloud.example.test'
  const seen = captureOrigin(origin)
  try {
    const worker = await mountWorker(main, { host: hostWith({ cloudUrl: origin }) })
    const status = await worker.request('sidebar.status')
    assert.equal(status.cloudUrl, origin)
    const started = (await worker.request('login.start')) as { url: string }
    assert.equal(started.url, `${origin}/pair`)
    assert.deepEqual(seen, [origin])
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
  }
})

test('loopback http debugging with a port is honored', async () => {
  const origin = 'http://127.0.0.1:8787'
  const seen = captureOrigin(origin)
  try {
    const worker = await mountWorker(main, { host: hostWith({ cloudUrl: origin }) })
    const status = await worker.request('sidebar.status')
    assert.equal(status.cloudUrl, origin)
    const started = (await worker.request('login.start')) as { url: string }
    assert.equal(started.url, `${origin}/pair`)
    assert.deepEqual(seen, [origin])
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
  }
})

test('plain http outside loopback is rejected', async () => {
  setCloudTransportForTest({
    async postRegister(_origin, body) {
      if (body.mode === 'device_start') return fixtureRegisterPending('http://cloud.example.test')
      return fixtureRegisterRegistered('http://cloud.example.test')
    }
  })
  try {
    const worker = await mountWorker(main, { host: hostWith({ cloudUrl: 'http://cloud.example.test' }) })
    await assert.rejects(() => worker.request('login.start'), /cloudUrl must be https, or http on loopback/)
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
  }
})

test('settings changes update the effective cloud shown by later status and pushed events', async () => {
  setCloudTransportForTest({
    async postRegister(origin) {
      return fixtureRegisterPending(origin)
    }
  })
  try {
    const host = hostWith({ cloudUrl: 'https://cloud.example.test' })
    const worker = await mountWorker(main, { host })
    const first = await worker.request('sidebar.status')
    assert.equal(first.cloudUrl, 'https://cloud.example.test')
    const bridge = (host as unknown as {
      bridge: { call(method: string, params: unknown): Promise<unknown> }
    }).bridge
    await bridge.call('settings.set', { key: 'cloudUrl', value: 'https://private.example.test' })
    const second = await worker.request('sidebar.status')
    assert.equal(second.cloudUrl, 'https://private.example.test')
    const posted = worker.posts
      .filter((post) => post.event === 'sidebar.changed')
      .map((post) => post.payload as { cloudUrl?: string })
      .some((payload) => payload.cloudUrl === 'https://private.example.test')
    assert.equal(posted, true)
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
  }
})
