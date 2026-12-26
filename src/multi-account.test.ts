import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { setCloudTransportForTest, type CloudTransport } from './cloud-client'
import {
  fixtureBootstrapRes,
  fixtureSnapshotFrame,
  SYNTHETIC,
  SYNTHETIC_STORES
} from './fixtures'
import type { RegisterPending, RegisterRegistered } from './schema'
import { setWsTransportForTest, type BridgeWsCloseInfo } from './ws-client'
import * as main from './worker'

const CAPABILITIES = ['secrets:own', 'settings:own', 'notifications:show', 'agent:read'] as const
const GLOBAL_ORIGIN = 'https://cloud.example.test'
const LOCAL_ORIGIN = 'http://127.0.0.1:8080'
const PRIVATE_ORIGIN = 'https://private.example.test'
const OTHER_ORIGIN = 'https://other.example.test'
const MIGRATED_ORIGIN = 'https://migrated.example.test'

type StoreFixture = typeof SYNTHETIC_STORES.us | typeof SYNTHETIC_STORES.ksa

type AccountSpec = {
  origin: string
  nodeId: string
  tenantId: string
  tenantName: string
  tokenChar: string
  deviceChar: string
  userCode: string
  allowedStores: StoreFixture[]
}

function tokenOf(spec: AccountSpec): string {
  return `dmb_${spec.tokenChar.repeat(43)}`
}

function pendingOf(spec: AccountSpec): RegisterPending {
  return {
    status: 'device_pending',
    deviceCode: `dmd_${spec.deviceChar.repeat(43)}`,
    userCode: spec.userCode,
    verificationUrl: `${spec.origin}/pair`,
    intervalSec: 5,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString()
  }
}

function registeredOf(spec: AccountSpec): RegisterRegistered {
  return {
    status: 'registered',
    nodeId: spec.nodeId,
    nodeToken: tokenOf(spec),
    tenant: { id: spec.tenantId, name: spec.tenantName },
    allowedStores: spec.allowedStores,
    heartbeatIntervalSec: 30,
    leaseSec: 300,
    protocolVersion: 1,
    wsUrl: `${spec.origin.replace(/^http/, 'ws')}/api/bridge/ws`
  }
}

function makeSpec(
  origin: string,
  nodeId: string,
  tenantId: string,
  tenantName: string,
  tokenChar: string,
  deviceChar: string,
  userCode: string,
  allowedStores: StoreFixture[]
): AccountSpec {
  return { origin, nodeId, tenantId, tenantName, tokenChar, deviceChar, userCode, allowedStores }
}

const SPEC_A = makeSpec(
  GLOBAL_ORIGIN,
  '123e4567-e89b-42d3-a456-426614174000',
  '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab',
  'Global Store US',
  'A',
  'C',
  'BCDFGHJK',
  [SYNTHETIC_STORES.us, SYNTHETIC_STORES.ksa]
)

const SPEC_B = makeSpec(
  LOCAL_ORIGIN,
  '223e4567-e89b-42d3-a456-426614174000',
  '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ac',
  'Local Edge Studio',
  'B',
  'D',
  'CDFGHJKL',
  [SYNTHETIC_STORES.us]
)

const SPEC_C = makeSpec(
  PRIVATE_ORIGIN,
  '323e4567-e89b-42d3-a456-426614174000',
  '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ad',
  'Private Cloud Workspace',
  'E',
  'F',
  'DFGHJKLM',
  [SYNTHETIC_STORES.us]
)

const SPEC_SAME_CLOUD = makeSpec(
  GLOBAL_ORIGIN,
  '423e4567-e89b-42d3-a456-426614174000',
  '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ae',
  'Global Store KSA',
  'G',
  'H',
  'FGHJKLMN',
  [SYNTHETIC_STORES.us]
)

const SPEC_MIGRATED = makeSpec(
  MIGRATED_ORIGIN,
  SYNTHETIC.nodeId,
  SYNTHETIC.tenantId,
  SYNTHETIC.enterpriseName,
  'J',
  'K',
  'GHJKLMNP',
  [SYNTHETIC_STORES.us]
)

type TransportState = {
  starts: { origin: string; body: Record<string, unknown> }[]
  bootstraps: { origin: string; storeId: string; nodeId: string; token: string }[]
  wsCalls: { wsUrl: string; nodeId: string; nodeToken: string; closed: boolean }[]
  origins: string[]
}

function installTransport(byOrigin: Record<string, AccountSpec[]>): { state: TransportState } {
  const state: TransportState = { starts: [], bootstraps: [], wsCalls: [], origins: [] }
  const cursors = new Map<string, number>()
  const devices = new Map<string, AccountSpec>()
  const transport: CloudTransport = {
    async postRegister(origin, body) {
      state.starts.push({ origin, body: body as unknown as Record<string, unknown> })
      if (body.mode === 'device_start') {
        const list = byOrigin[origin]
        if (!list || list.length === 0) throw new Error(`unexpected origin ${origin}`)
        const cursor = cursors.get(origin) ?? 0
        const spec = list[Math.min(cursor, list.length - 1)] as AccountSpec
        cursors.set(origin, cursor + 1)
        const pending = pendingOf(spec)
        devices.set(pending.deviceCode, spec)
        if (!state.origins.includes(origin)) state.origins.push(origin)
        return pending
      }
      const spec = devices.get(body.deviceCode)
      if (!spec) throw new Error('unknown device code')
      return registeredOf(spec)
    },
    async postBootstrap(origin, storeId, auth) {
      state.bootstraps.push({ origin, storeId, nodeId: auth.nodeId, token: auth.nodeToken })
      return {
        body: fixtureBootstrapRes(storeId, origin),
        reviewTargetHeader: null,
        idempotentReplay: false
      }
    }
  }
  setCloudTransportForTest(transport)
  setWsTransportForTest({
    async connect(input) {
      const call = { wsUrl: input.wsUrl, nodeId: input.nodeId, nodeToken: input.nodeToken, closed: false }
      state.wsCalls.push(call)
      await input.onFrame(fixtureSnapshotFrame())
      let closed = false
      const finish = (info: BridgeWsCloseInfo) => {
        if (closed) return
        closed = true
        call.closed = true
        input.onClose(info)
      }
      return {
        close() {
          finish({ code: 1000, reason: '' })
        }
      }
    }
  })
  return { state }
}

function hostWith(settings: Record<string, unknown>, secrets: Record<string, string> = {}) {
  return mockHost({
    capabilities: [...CAPABILITIES],
    settings,
    results: { 'secrets.protection': { status: 'os-keyring' } },
    secrets
  })
}

async function setSetting(host: unknown, key: string, value: unknown): Promise<void> {
  const bridge = (host as { bridge: { call(method: string, params: unknown): Promise<unknown> } }).bridge
  await bridge.call('settings.set', { key, value })
}

async function connectAccounts(
  specs: AccountSpec[],
  options: { settings?: Record<string, unknown>; secrets?: Record<string, string> } = {}
) {
  const byOrigin: Record<string, AccountSpec[]> = {}
  for (const spec of specs) {
    const list = byOrigin[spec.origin] ?? []
    list.push(spec)
    byOrigin[spec.origin] = list
  }
  const { state } = installTransport(byOrigin)
  const host = hostWith(options.settings ?? { cloudUrl: specs[0]?.origin ?? GLOBAL_ORIGIN }, options.secrets ?? {})
  const worker = await mountWorker(main, { host })
  if (specs.length > 0) {
    await worker.request('login.start', { cloudUrl: specs[0]?.origin })
    await worker.request('login.poll')
    await worker.request('sync.connect')
    for (let i = 1; i < specs.length; i += 1) {
      await worker.request('login.start', { cloudUrl: specs[i]?.origin, addAccount: true })
      await worker.request('login.poll')
    }
  }
  return { host, worker, state }
}

function _accountFor(status: { savedAccounts: Array<{ profileId: string }> }, origin: string, nodeId: string) {
  const profileId = `${origin}::${nodeId}`
  return status.savedAccounts.find((account) => account.profileId === profileId)
}

function noSecretText(value: unknown): void {
  const text = JSON.stringify(value)
  assert.equal(text.includes('nodeToken'), false)
  assert.equal(text.includes('dmb_'), false)
}

test('0.1.0 single-account secrets migrate losslessly to savedAccounts without re-pairing', async () => {
  const legacyIdentity = {
    nodeId: SPEC_MIGRATED.nodeId,
    tenantId: SPEC_MIGRATED.tenantId,
    tenantName: SPEC_MIGRATED.tenantName,
    allowedStores: [SYNTHETIC_STORES.us],
    selectedStoreId: SYNTHETIC.storeUsId,
    wsUrl: 'wss://migrated.example.test:8443/api/bridge/ws',
    protocolVersion: 1
  }
  const { state } = installTransport({ [MIGRATED_ORIGIN]: [SPEC_MIGRATED] })
  try {
    const host = hostWith(
      { cloudUrl: MIGRATED_ORIGIN, cloudPort: '8443', pilotStoreSlug: 'ops-space' },
      {
        nodeId: SPEC_MIGRATED.nodeId,
        nodeToken: tokenOf(SPEC_MIGRATED),
        sessionIdentity: JSON.stringify(legacyIdentity)
      }
    )
    const worker = await mountWorker(main, { host })
    const status = await worker.request('sidebar.status')
    const profileId = `${MIGRATED_ORIGIN}:8443::${SPEC_MIGRATED.nodeId}`
    assert.equal(status.loggedIn, true)
    assert.equal(status.savedAccounts.length, 1)
    const migrated = status.savedAccounts[0]
    assert.equal(migrated.profileId, profileId)
    assert.equal(migrated.nodeId, SPEC_MIGRATED.nodeId)
    assert.equal(migrated.cloudUrl, `${MIGRATED_ORIGIN}:8443`)
    assert.equal(migrated.cloudPort, '8443')
    assert.equal(migrated.pilotStoreSlug, 'ops-space')
    assert.equal(migrated.enterpriseName, SPEC_MIGRATED.tenantName)
    assert.equal(migrated.label, `${SPEC_MIGRATED.tenantName} (migrated.example.test:8443)`)
    assert.equal(migrated.selectedStoreId, SYNTHETIC.storeUsId)
    assert.equal(status.activeProfileId, profileId)
    assert.equal(status.cloudUrl, `${MIGRATED_ORIGIN}:8443`)
    noSecretText(status)

    const stored = JSON.parse(String(host.data().secrets.savedAccounts)) as Array<Record<string, unknown>>
    assert.equal(stored.length, 1)
    assert.equal(stored[0]?.nodeToken, tokenOf(SPEC_MIGRATED))
    assert.equal(host.data().secrets.activeProfileId, profileId)
    assert.equal(typeof host.data().secrets.sessionIdentity, 'string')

    const connected = await worker.request('sync.connect')
    assert.equal(connected.connected, true)
    assert.equal(connected.activeProfileId, profileId)
    assert.equal(state.bootstraps.at(-1)?.origin, `${MIGRATED_ORIGIN}:8443`)
    assert.equal(state.bootstraps.at(-1)?.nodeId, SPEC_MIGRATED.nodeId)
    assert.equal(state.bootstraps.at(-1)?.token, tokenOf(SPEC_MIGRATED))
    assert.equal(
      state.wsCalls.at(-1)?.wsUrl,
      'wss://migrated.example.test:8443/api/bridge/ws'
    )
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
  }
})

test('adding a second and third account appends without overwriting earlier credentials', async () => {
  const { state } = installTransport({
    [GLOBAL_ORIGIN]: [SPEC_A, SPEC_SAME_CLOUD, SPEC_SAME_CLOUD],
    [LOCAL_ORIGIN]: [SPEC_B]
  })
  try {
    const host = hostWith({ cloudUrl: GLOBAL_ORIGIN })
    const worker = await mountWorker(main, { host })
    await worker.request('login.start', { cloudUrl: GLOBAL_ORIGIN })
    const pairing = await worker.request('sidebar.status')
    assert.match(String(pairing.pairingCode), /^[BCDFGHJKLMNPQRSTVWXZ2-9]{8}$/)
    assert.equal(pairing.pairingPending, true)
    noSecretText(pairing)
    await worker.request('login.poll')
    await worker.request('sync.connect')

    const beforeAdd = await worker.request('sidebar.status')
    assert.equal(beforeAdd.savedAccounts.length, 1)
    const profileA = `${GLOBAL_ORIGIN}::${SPEC_A.nodeId}`
    assert.equal(beforeAdd.activeProfileId, profileA)

    const addLocal = (await worker.request('login.start', {
      cloudUrl: LOCAL_ORIGIN,
      addAccount: true
    })) as { url: string; userCode: string; openExternal: boolean }
    assert.equal(addLocal.url, `${LOCAL_ORIGIN}/pair`)
    assert.equal(addLocal.userCode, SPEC_B.userCode)
    const localPairing = await worker.request('sidebar.status')
    assert.equal(localPairing.loggedIn, true)
    assert.equal(localPairing.addingAccount, true)
    assert.equal(localPairing.pairingPending, true)
    assert.equal(localPairing.pairingCode, SPEC_B.userCode)
    assert.equal(localPairing.cloudUrl, GLOBAL_ORIGIN)
    assert.equal(localPairing.pairingCloudUrl, LOCAL_ORIGIN)
    assert.equal(localPairing.savedAccounts.length, 1)
    noSecretText(localPairing)
    const afterLocal = await worker.request('login.poll')
    const profileB = `${LOCAL_ORIGIN}::${SPEC_B.nodeId}`
    assert.equal(afterLocal.savedAccounts.length, 2)
    assert.equal(afterLocal.activeProfileId, profileB)
    assert.equal(afterLocal.addingAccount, false)
    assert.equal(afterLocal.connected, true)
    assert.equal(afterLocal.cloudUrl, LOCAL_ORIGIN)
    assert.equal(afterLocal.savedAccounts[0]?.profileId, profileA)
    assert.equal(afterLocal.savedAccounts[1]?.profileId, profileB)
    assert.equal(afterLocal.savedAccounts[1]?.label, `${SPEC_B.tenantName} (127.0.0.1:8080)`)
    noSecretText(afterLocal)
    const storedAfterTwo = JSON.parse(String(host.data().secrets.savedAccounts)) as Array<Record<string, unknown>>
    assert.equal(storedAfterTwo.length, 2)
    assert.equal(storedAfterTwo[0]?.nodeToken, tokenOf(SPEC_A))
    assert.equal(storedAfterTwo[1]?.nodeToken, tokenOf(SPEC_B))

    await worker.request('login.start', { cloudUrl: GLOBAL_ORIGIN, addAccount: true })
    const afterThird = await worker.request('login.poll')
    const profileC = `${GLOBAL_ORIGIN}::${SPEC_SAME_CLOUD.nodeId}`
    assert.equal(afterThird.savedAccounts.length, 3)
    assert.equal(afterThird.activeProfileId, profileC)
    assert.equal(afterThird.cloudUrl, GLOBAL_ORIGIN)
    assert.equal(afterThird.savedAccounts[0]?.profileId, profileA)
    assert.equal(afterThird.savedAccounts[1]?.profileId, profileB)
    assert.equal(afterThird.savedAccounts[2]?.profileId, profileC)
    assert.notEqual(profileA, profileC)
    assert.equal(afterThird.savedAccounts[2]?.selectedStoreId, SYNTHETIC.storeUsId)
    noSecretText(afterThird)

    const repeat = (await worker.request('login.start', {
      cloudUrl: GLOBAL_ORIGIN,
      addAccount: true
    })) as { userCode: string }
    assert.equal(repeat.userCode, SPEC_SAME_CLOUD.userCode)
    const afterRepeat = await worker.request('login.poll')
    assert.equal(afterRepeat.savedAccounts.length, 3)
    assert.equal(afterRepeat.activeProfileId, profileC)
    const storedAfterRepeat = JSON.parse(
      String(host.data().secrets.savedAccounts)
    ) as Array<Record<string, unknown>>
    assert.equal(storedAfterRepeat.length, 3)
    assert.equal(storedAfterRepeat.find((item) => item.profileId === profileA)?.nodeToken, tokenOf(SPEC_A))
    assert.equal(storedAfterRepeat.find((item) => item.profileId === profileB)?.nodeToken, tokenOf(SPEC_B))
    assert.equal(storedAfterRepeat.find((item) => item.profileId === profileC)?.nodeToken, tokenOf(SPEC_SAME_CLOUD))
    assert.deepEqual(
      state.starts.filter((item) => item.body.mode === 'device_start').map((item) => item.origin),
      [GLOBAL_ORIGIN, LOCAL_ORIGIN, GLOBAL_ORIGIN, GLOBAL_ORIGIN]
    )
    const startCaps = state.starts[0]?.body.capabilities as string[]
    assert.deepEqual(startCaps, ['secrets-own', 'settings-own', 'notifications-show', 'agent-read'])
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
  }
})

test('account.switch closes the old socket, reconnects to the active profile cloud, and keeps nodeToken out of status', async () => {
  const { host, worker, state } = await connectAccounts([SPEC_A, SPEC_B], {
    settings: { cloudUrl: GLOBAL_ORIGIN }
  })
  try {
    const profileA = `${GLOBAL_ORIGIN}::${SPEC_A.nodeId}`
    const profileB = `${LOCAL_ORIGIN}::${SPEC_B.nodeId}`
    const before = await worker.request('sidebar.status')
    assert.equal(before.activeProfileId, profileB)
    assert.equal(before.connected, true)
    assert.equal(state.wsCalls.length, 2)
    assert.equal(state.wsCalls[0]?.closed, true)
    assert.equal(state.wsCalls[1]?.nodeId, SPEC_B.nodeId)
    assert.equal(state.wsCalls[1]?.closed, false)

    await setSetting(host, 'cloudUrl', OTHER_ORIGIN)
    const afterSettings = await worker.request('sidebar.status')
    assert.equal(afterSettings.cloudUrl, LOCAL_ORIGIN)
    assert.equal(JSON.stringify(afterSettings).includes(OTHER_ORIGIN), false)

    const switchedA = await worker.request('account.switch', { profileId: profileA })
    assert.equal(switchedA.activeProfileId, profileA)
    assert.equal(switchedA.loggedIn, true)
    assert.equal(switchedA.connected, true)
    assert.equal(switchedA.cloudUrl, GLOBAL_ORIGIN)
    assert.equal(switchedA.enterpriseName, SPEC_A.tenantName)
    assert.equal(switchedA.staffReady, '1 位已就绪')
    assert.equal(switchedA.skillsReady, '1 项已同步')
    assert.equal(switchedA.selectedStoreId, SYNTHETIC.storeUsId)
    noSecretText(switchedA)
    assert.equal(state.wsCalls.length, 3)
    assert.equal(state.wsCalls[1]?.closed, true)
    assert.equal(state.wsCalls[1]?.nodeId, SPEC_B.nodeId)
    assert.equal(state.wsCalls[2]?.wsUrl, 'wss://cloud.example.test/api/bridge/ws')
    assert.equal(state.wsCalls[2]?.nodeId, SPEC_A.nodeId)
    assert.equal(state.wsCalls[2]?.nodeToken, tokenOf(SPEC_A))
    assert.equal(state.bootstraps.at(-1)?.origin, GLOBAL_ORIGIN)
    assert.equal(state.bootstraps.at(-1)?.nodeId, SPEC_A.nodeId)
    assert.equal(state.wsCalls[2]?.closed, false)

    const switchedStore = await worker.request('store.select', { storeId: SYNTHETIC.storeKsaId })
    assert.equal(switchedStore.selectedStoreId, SYNTHETIC.storeKsaId)
    const storedAfterStore = JSON.parse(
      String(host.data().secrets.savedAccounts)
    ) as Array<Record<string, unknown>>
    assert.equal(
      storedAfterStore.find((item) => item.profileId === profileA)?.selectedStoreId,
      SYNTHETIC.storeKsaId
    )

    const switchedB = await worker.request('account.switch', { profileId: profileB })
    assert.equal(switchedB.activeProfileId, profileB)
    assert.equal(switchedB.connected, true)
    assert.equal(switchedB.cloudUrl, LOCAL_ORIGIN)
    assert.equal(state.wsCalls.at(-1)?.wsUrl, 'ws://127.0.0.1:8080/api/bridge/ws')
    assert.equal(state.wsCalls.at(-1)?.nodeId, SPEC_B.nodeId)
    assert.equal(state.wsCalls.at(-1)?.nodeToken, tokenOf(SPEC_B))
    assert.equal(state.wsCalls.at(-2)?.closed, true)

    const backA = await worker.request('account.switch', { profileId: profileA })
    assert.equal(backA.activeProfileId, profileA)
    assert.equal(backA.connected, true)
    assert.equal(backA.cloudUrl, GLOBAL_ORIGIN)
    assert.equal(backA.selectedStoreId, SYNTHETIC.storeKsaId)
    assert.equal(state.bootstraps.at(-1)?.origin, GLOBAL_ORIGIN)
    assert.equal(state.bootstraps.at(-1)?.storeId, SYNTHETIC.storeKsaId)
    assert.equal(host.data().secrets.nodeId, SPEC_A.nodeId)
    assert.equal(host.data().secrets.nodeToken, tokenOf(SPEC_A))
    noSecretText(backA)
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
  }
})

test('account.remove drops only the current account, reconnects to the most recent remaining one, and clears all secrets when empty', async () => {
  const { host, worker, state } = await connectAccounts([SPEC_A, SPEC_B, SPEC_C], {
    settings: { cloudUrl: GLOBAL_ORIGIN }
  })
  try {
    const profileA = `${GLOBAL_ORIGIN}::${SPEC_A.nodeId}`
    const profileB = `${LOCAL_ORIGIN}::${SPEC_B.nodeId}`
    const profileC = `${PRIVATE_ORIGIN}::${SPEC_C.nodeId}`
    const initial = await worker.request('sidebar.status')
    assert.equal(initial.activeProfileId, profileC)
    assert.equal(initial.savedAccounts.length, 3)

    const removedC = await worker.request('account.remove')
    assert.equal(removedC.savedAccounts.length, 2)
    assert.equal(removedC.activeProfileId, profileB)
    assert.equal(removedC.loggedIn, true)
    assert.equal(removedC.connected, true)
    assert.equal(removedC.cloudUrl, LOCAL_ORIGIN)
    assert.equal(removedC.savedAccounts.some((account: { profileId: string }) => account.profileId === profileC), false)
    assert.equal(host.data().secrets.nodeId, SPEC_B.nodeId)
    assert.equal(host.data().secrets.nodeToken, tokenOf(SPEC_B))
    assert.equal(state.wsCalls.at(-1)?.nodeId, SPEC_B.nodeId)
    assert.equal(state.wsCalls.at(-1)?.nodeToken, tokenOf(SPEC_B))
    assert.equal(state.wsCalls.at(-1)?.wsUrl, 'ws://127.0.0.1:8080/api/bridge/ws')
    noSecretText(removedC)

    const removedB = await worker.request('account.remove')
    assert.equal(removedB.savedAccounts.length, 1)
    assert.equal(removedB.activeProfileId, profileA)
    assert.equal(removedB.connected, true)
    assert.equal(removedB.cloudUrl, GLOBAL_ORIGIN)
    assert.equal(host.data().secrets.nodeId, SPEC_A.nodeId)
    assert.equal(host.data().secrets.nodeToken, tokenOf(SPEC_A))
    assert.equal(state.wsCalls.at(-1)?.nodeId, SPEC_A.nodeId)

    const removedA = await worker.request('account.remove')
    assert.equal(removedA.savedAccounts.length, 0)
    assert.equal(removedA.activeProfileId, '')
    assert.equal(removedA.loggedIn, false)
    assert.equal(removedA.connected, false)
    assert.equal(removedA.pairingPending, false)
    assert.equal(removedA.cloudUrl, GLOBAL_ORIGIN)
    assert.deepEqual(host.data().secrets, {})
    noSecretText(removedA)

    const relogin = (await worker.request('login.start', { cloudUrl: GLOBAL_ORIGIN })) as {
      userCode: string
    }
    assert.match(relogin.userCode, /^[BCDFGHJKLMNPQRSTVWXZ2-9]{8}$/)
    const rePolled = await worker.request('login.poll')
    assert.equal(rePolled.loggedIn, true)
    assert.equal(rePolled.savedAccounts.length, 1)
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
  }
})

test('auth.reset is compatible with account.remove for saved accounts', async () => {
  const { host, worker } = await connectAccounts([SPEC_A, SPEC_B], {
    settings: { cloudUrl: GLOBAL_ORIGIN }
  })
  try {
    const profileA = `${GLOBAL_ORIGIN}::${SPEC_A.nodeId}`
    const reset = await worker.request('auth.reset')
    assert.equal(reset.savedAccounts.length, 1)
    assert.equal(reset.activeProfileId, profileA)
    assert.equal(reset.loggedIn, true)
    assert.equal(reset.connected, true)
    assert.equal(reset.cloudUrl, GLOBAL_ORIGIN)
    const stored = JSON.parse(String(host.data().secrets.savedAccounts)) as Array<Record<string, unknown>>
    assert.equal(stored.length, 1)
    assert.equal(stored[0]?.profileId, profileA)

    const cleared = await worker.request('auth.reset')
    assert.equal(cleared.savedAccounts.length, 0)
    assert.equal(cleared.loggedIn, false)
    assert.equal(cleared.connected, false)
    assert.deepEqual(host.data().secrets, {})
    await worker.deactivate()
  } finally {
    setCloudTransportForTest(null)
    setWsTransportForTest(null)
  }
})
