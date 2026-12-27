import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildAccountLabel,
  cloudWsUrl,
  deriveSessionIdentity,
  makeProfileId,
  mostRecentAccount,
  normalizeCloudOrigin,
  parseProfileSessions,
  parseSavedAccounts,
  publicAccounts,
  upsertAccount,
  type SavedAccount
} from './profiles.ts'

const GLOBAL = 'https://damai.fckvip.cn'
const LOCAL = 'http://127.0.0.1:8080'
const NODE_A = '123e4567-e89b-42d3-a456-426614174000'
const NODE_B = '223e4567-e89b-42d3-a456-426614174000'
const TOKEN_A = `dmb_${'A'.repeat(43)}`
const TOKEN_B = `dmb_${'B'.repeat(43)}`

function account(overrides: Partial<SavedAccount> = {}): SavedAccount {
  return {
    profileId: makeProfileId(GLOBAL, NODE_A),
    label: buildAccountLabel('Global Store US', GLOBAL),
    enterpriseName: 'Global Store US',
    cloudUrl: GLOBAL,
    cloudPort: '',
    pilotStoreSlug: 'global-us',
    nodeId: NODE_A,
    nodeToken: TOKEN_A,
    selectedStoreId: '11111111-1111-4111-8111-111111111111',
    updatedAt: 100,
    ...overrides
  }
}

describe('multi-account profile model', () => {
  test('profile ids and readable labels include the normalized origin host and port', () => {
    assert.equal(normalizeCloudOrigin(GLOBAL).origin, GLOBAL)
    assert.equal(normalizeCloudOrigin(GLOBAL, '443').origin, GLOBAL)
    assert.equal(normalizeCloudOrigin(LOCAL).origin, LOCAL)
    assert.equal(normalizeCloudOrigin(LOCAL).port, '8080')
    assert.equal(makeProfileId(GLOBAL, NODE_A), `${GLOBAL}::${NODE_A}`)
    assert.equal(buildAccountLabel('Global Store US', GLOBAL), 'Global Store US (damai.fckvip.cn)')
    assert.equal(buildAccountLabel('Local Edge Studio', LOCAL), 'Local Edge Studio (127.0.0.1:8080)')
    assert.equal(buildAccountLabel('', GLOBAL), '云端空间 (damai.fckvip.cn)')
    assert.equal(cloudWsUrl(GLOBAL), 'wss://damai.fckvip.cn/api/bridge/ws')
    assert.equal(cloudWsUrl(LOCAL), 'ws://127.0.0.1:8080/api/bridge/ws')
  })

  test('status snapshots are masked and never include nodeToken', () => {
    const first = account()
    const second = account({
      profileId: makeProfileId(LOCAL, NODE_B),
      label: buildAccountLabel('Local Edge Studio', LOCAL),
      enterpriseName: 'Local Edge Studio',
      cloudUrl: LOCAL,
      cloudPort: '8080',
      nodeId: NODE_B,
      nodeToken: TOKEN_B,
      selectedStoreId: '',
      updatedAt: 200
    })
    const masked = publicAccounts([first, second])
    assert.deepEqual(Object.keys(masked[0] ?? {}), [
      'profileId',
      'label',
      'enterpriseName',
      'cloudUrl',
      'cloudPort',
      'pilotStoreSlug',
      'selectedStoreId',
      'nodeId'
    ])
    assert.equal('nodeToken' in (masked[0] ?? {}), false)
    assert.equal(JSON.stringify(masked).includes(TOKEN_A), false)
    assert.equal(JSON.stringify(masked).includes(TOKEN_B), false)
    assert.equal(JSON.stringify(masked).includes('dmb_'), false)
  })

  test('accounts upsert by unique profile id, append new origins, and pick the most recent remaining', () => {
    const first = account()
    const second = account({
      profileId: makeProfileId(LOCAL, NODE_B),
      label: buildAccountLabel('Local Edge Studio', LOCAL),
      enterpriseName: 'Local Edge Studio',
      cloudUrl: LOCAL,
      cloudPort: '8080',
      nodeId: NODE_B,
      nodeToken: TOKEN_B,
      updatedAt: 200
    })
    let list = upsertAccount([], first)
    list = upsertAccount(list, second)
    assert.equal(list.length, 2)
    list = upsertAccount(list, { ...first, enterpriseName: 'Global Store US', updatedAt: 300 })
    assert.equal(list.length, 2)
    assert.equal(list.filter((item) => item.profileId === first.profileId).length, 1)
    assert.equal(mostRecentAccount(list)?.profileId, first.profileId)
    assert.equal(mostRecentAccount(list, first.profileId)?.profileId, second.profileId)
    assert.equal(mostRecentAccount([], undefined), undefined)
  })

  test('corrupt saved account and session JSON are ignored safely', () => {
    assert.deepEqual(parseSavedAccounts(null), [])
    assert.deepEqual(parseSavedAccounts('not json'), [])
    assert.deepEqual(parseSavedAccounts('{"profileId":"x"}'), [])
    const valid = account()
    const parsed = parseSavedAccounts(
      JSON.stringify([
        valid,
        { ...valid, profileId: 'wrong', nodeToken: TOKEN_B },
        { ...valid, nodeId: NODE_B, profileId: makeProfileId(GLOBAL, NODE_B), updatedAt: 400 }
      ])
    )
    assert.equal(parsed.length, 2)
    assert.equal(parsed[0]?.profileId, valid.profileId)
    assert.equal(parsed[1]?.selectedStoreId, valid.selectedStoreId)
    assert.deepEqual(parseProfileSessions('bad'), {})
    assert.deepEqual(parseProfileSessions('[]'), {})
  })

  test('derived sessions keep tenant identity, allowed stores, and active cloud ws origin', () => {
    const saved = account({ selectedStoreId: '22222222-2222-4222-8222-222222222222' })
    const identity = deriveSessionIdentity(saved, {
      nodeId: NODE_A,
      tenantId: '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab',
      tenantName: 'Global Store US',
      allowedStores: [
        { storeId: '11111111-1111-4111-8111-111111111111', name: 'Global Store US' },
        { storeId: '22222222-2222-4222-8222-222222222222', name: 'Global Store KSA' }
      ],
      selectedStoreId: '11111111-1111-4111-8111-111111111111',
      wsUrl: 'wss://old.example.test/api/bridge/ws',
      protocolVersion: 1
    })
    assert.equal(identity.nodeId, NODE_A)
    assert.equal(identity.tenantId, '9f1c2d3e-4a5b-4c6d-8e7f-0123456789ab')
    assert.equal(identity.allowedStores.length, 2)
    assert.equal(identity.selectedStoreId, '22222222-2222-4222-8222-222222222222')
    assert.equal(identity.wsUrl, 'wss://damai.fckvip.cn/api/bridge/ws')
    const local = deriveSessionIdentity(
      account({ profileId: makeProfileId(LOCAL, NODE_B), cloudUrl: LOCAL, cloudPort: '8080', nodeId: NODE_B })
    )
    assert.equal(local.tenantId, '')
    assert.equal(local.wsUrl, 'ws://127.0.0.1:8080/api/bridge/ws')
  })
})
