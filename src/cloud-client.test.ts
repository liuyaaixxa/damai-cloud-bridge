import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { bootstrapStore, devicePoll, deviceStart, postBridge, postBridgeV2, setCloudTransportForTest } from './cloud-client.ts'
import { fixtureBootstrapRes, fixtureRegisterPending, fixtureRegisterRegistered, SYNTHETIC } from './fixtures.ts'
import { parseBootstrapRes, parseRegisterPending, parseRegisterPoll } from './schema.ts'

const cloudClientSource = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'cloud-client.ts'), 'utf8')

describe('cloud register client', () => {
  test('fixture transport stays labeled as fixture and parses RegisterRes', async () => {
    setCloudTransportForTest({
      async postRegister(_origin, body) {
        if (body.mode === 'device_start') return fixtureRegisterPending('https://cloud.example.test')
        return fixtureRegisterRegistered('https://cloud.example.test', 'us')
      },
      async postBootstrap(_origin, storeId) {
        return {
          body: fixtureBootstrapRes(storeId, 'https://cloud.example.test'),
          reviewTargetHeader: null,
          idempotentReplay: false
        }
      }
    })
    const pending = parseRegisterPending(
      await deviceStart('https://cloud.example.test', {
        nodeName: '超级达麦云桥接',
        orcaVersion: '1.4.274',
        hostApiVersion: '1.10',
        pluginVersion: '0.1.0',
        capabilities: ['agent-read']
      })
    )
    assert.equal(pending.verificationUrl, 'https://cloud.example.test/pair')
    const registered = parseRegisterPoll(await devicePoll('https://cloud.example.test', pending.deviceCode))
    assert.equal(registered.status, 'registered')
    const bootHttp = await bootstrapStore('https://cloud.example.test', SYNTHETIC.storeUsId, {
      nodeId: SYNTHETIC.nodeId,
      nodeToken: SYNTHETIC.nodeToken
    })
    const boot = parseBootstrapRes(bootHttp.body, SYNTHETIC.storeUsId)
    assert.equal(boot.storeId, SYNTHETIC.storeUsId)
    assert.equal(boot.bots.length, 1)
    setCloudTransportForTest(null)
  })

  test('v1 paths stay on protocol 1 and v2 recovery uses protocol 2', async () => {
    const seen: { path: string; version?: string }[] = []
    setCloudTransportForTest({
      async postRegister() {
        return fixtureRegisterPending('https://cloud.example.test')
      },
      async postBridge(_origin, path, _body, auth) {
        seen.push({ path, version: '1' })
        assert.equal(path.startsWith('/api/bridge/v2/'), false)
        assert.equal(auth.claimEpoch, 1)
        return { ok: true }
      },
      async postBridgeV2(_origin, path, body, auth) {
        seen.push({ path, version: '2' })
        assert.equal(path, '/api/bridge/v2/tasks/44444444-4444-4444-8444-444444444444/approval-recovery')
        assert.deepEqual(body, {
          claimEpoch: 1,
          approvalId: '550e8400-e29b-41d4-a716-446655440000'
        })
        assert.equal(auth.claimEpoch, 1)
        return { ok: true }
      }
    })
    await postBridge(
      'https://cloud.example.test',
      '/api/bridge/tasks/claim',
      { mode: 'queue' },
      { nodeId: '123e4567-e89b-42d3-a456-426614174000', token: 'dmb_' + 'A'.repeat(43), claimEpoch: 1 }
    )
    await postBridgeV2(
      'https://cloud.example.test',
      '/api/bridge/v2/tasks/44444444-4444-4444-8444-444444444444/approval-recovery',
      { claimEpoch: 1, approvalId: '550e8400-e29b-41d4-a716-446655440000' },
      { nodeId: '123e4567-e89b-42d3-a456-426614174000', token: 'dmb_' + 'A'.repeat(43), claimEpoch: 1 }
    )
    assert.deepEqual(
      seen.map((item) => item.version),
      ['1', '2']
    )
    setCloudTransportForTest(null)
  })

  test('live bootstrap asks for a fresh review-target header and does not cache', () => {
    assert.equal(cloudClientSource.includes("cache: 'no-store'"), true)
    assert.equal(cloudClientSource.includes('REVIEW_TARGET_REQUEST_HEADER'), true)
    assert.equal(cloudClientSource.includes('REVIEW_TARGET_RESPONSE_HEADER'), true)
    assert.equal(cloudClientSource.includes('idempotency-key'), true)
    assert.equal(cloudClientSource.includes('randomUUID()'), true)
    assert.equal(cloudClientSource.includes('IDEMPOTENT_REPLAY_RESPONSE_HEADER'), true)
    assert.equal(cloudClientSource.includes('isIdempotentReplayHeader'), true)
  })

  test('only Idempotent-Replay true is treated as a replay', async () => {
    const { isIdempotentReplayHeader } = await import('./cloud-client.ts')
    assert.equal(isIdempotentReplayHeader(null), false)
    assert.equal(isIdempotentReplayHeader(''), false)
    assert.equal(isIdempotentReplayHeader('false'), false)
    assert.equal(isIdempotentReplayHeader('true'), true)
    assert.equal(isIdempotentReplayHeader('TRUE'), true)
  })
})

test('live postBridge preserves structured 409 bot_quota_exceeded code and server message', async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response(JSON.stringify({ error: { code: 'bot_quota_exceeded', message: '当前套餐已购 Bots 席位配额已满，请先停用其他席位或升级席位配额。' } }), {
      status: 409,
      headers: { 'content-type': 'application/json' }
    })) as typeof fetch
  try {
    await assert.rejects(
      () => postBridge(
        'https://cloud.example.test',
        '/api/bridge/team/push',
        { storeId: SYNTHETIC.storeUsId, bots: [], customSkills: [] },
        { nodeId: SYNTHETIC.nodeId, token: SYNTHETIC.nodeToken }
      ),
      (error: any) => {
        assert.equal(error.code, 'bot_quota_exceeded')
        assert.equal(error.status, 409)
        assert.match(error.message, /当前套餐已购 Bots 席位配额已满/)
        assert.equal(error.message.includes('请求被拒绝'), false)
        return true
      }
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})
