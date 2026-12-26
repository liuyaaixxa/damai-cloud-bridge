import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(join(root, 'orca-plugin.json'), 'utf8'))

describe('manifest', () => {
  test('public plugin identity and v0.3.0 metadata', () => {
    assert.equal(manifest.manifestVersion, 2)
    assert.equal(manifest.publisher, 'super-damai')
    assert.equal(manifest.id, 'damai-cloud-bridge')
    assert.equal(manifest.name, '超级达麦云桥接')
    assert.equal(manifest.version, '0.3.0')
    assert.equal(manifest.license, 'MIT')
    assert.equal(manifest.homepage, 'https://damai.fckvip.cn')
    assert.equal(manifest.repository, 'https://github.com/liuyaaixxa/damai-cloud-bridge')
    assert.equal(manifest.execution, 'trusted-worker')
    assert.equal(manifest.pluginApi, 1)
    assert.equal(manifest.main, 'src/worker.ts')
    assert.equal(manifest.engines.orca, '>=1.4.274')
    assert.equal(manifest.contributes.panels[0].ui, 'html')
    assert.equal(manifest.contributes.panels[0].entry, 'src/panel.html')
  })

  test('capabilities stay minimal four without expansion', () => {
    const kinds = manifest.capabilities.map((item: { kind: string }) => item.kind)
    assert.deepEqual(kinds, ['secrets:own', 'settings:own', 'notifications:show', 'agent:read'])
    const forbidden = [
      'storage:own',
      'agent:launch',
      'history:read',
      'workspace:create',
      'terminal:send',
      'terminal:read',
      'workspace:read',
      'workspace:write',
      'appearance:write',
      'automation:read',
      'automation:write'
    ]
    for (const kind of forbidden) assert.equal(kinds.includes(kind), false, kind)
  })

  test('cloudUrl defaults to the public SaaS origin and internal pilot settings stay out', () => {
    const keys = manifest.contributes.settings.map((item: { key: string }) => item.key)
    assert.deepEqual(keys, ['cloudUrl'])
    const cloudUrl = manifest.contributes.settings[0]
    assert.equal(cloudUrl.key, 'cloudUrl')
    assert.equal(cloudUrl.type, 'string')
    assert.equal(cloudUrl.default, 'https://damai.fckvip.cn')
    assert.equal(cloudUrl.placeholder, 'https://damai.fckvip.cn')
    for (const key of ['pilotStoreSlug', 'allowedMirrorDirs', 'pilotReceiptHandle', 'pilotWakeEnabled', 'receiveHandle', 'autoApproveReadOnly']) {
      assert.equal(keys.includes(key), false, key)
    }
  })

  test('events, hooks, and status bar item stay scoped', () => {
    assert.deepEqual(manifest.contributes.events, [{ on: 'agent.status.changed' }])
    assert.deepEqual(manifest.contributes.hooks, [{ event: 'agent.tool.before', onError: 'deny' }])
    assert.equal(manifest.contributes.statusBarItems[0].id, 'bridge-status')
    assert.equal(manifest.contributes.statusBarItems[0].text, '云桥接')
  })
})
