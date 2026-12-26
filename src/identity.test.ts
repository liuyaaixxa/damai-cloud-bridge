import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  PLUGIN_HOMEPAGE,
  PLUGIN_ID,
  PLUGIN_KEY,
  PLUGIN_PUBLISHER,
  PLUGIN_REPOSITORY,
  PLUGIN_VERSION,
  installedPluginId
} from './plugin-identity.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SKIPPED = new Set(['.git', '.orca', 'node_modules', 'dist', 'out', 'coverage'])

function walk(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIPPED.has(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, acc)
    else acc.push(path)
  }
  return acc
}

function isText(path: string): boolean {
  return /\.(?:ts|tsx|mts|js|jsx|mjs|html|json|md|txt|yml|yaml)$/i.test(path) || /(?:^|\/)(?:LICENSE|\.gitignore)$/.test(path)
}

describe('plugin identity', () => {
  test('official publisher and id match the manifest and constants', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'orca-plugin.json'), 'utf8'))
    assert.equal(PLUGIN_PUBLISHER, 'super-damai')
    assert.equal(PLUGIN_ID, 'damai-cloud-bridge')
    assert.equal(PLUGIN_KEY, 'super-damai.damai-cloud-bridge')
    assert.equal(installedPluginId(), PLUGIN_KEY)
    assert.equal(PLUGIN_VERSION, '0.3.0')
    assert.equal(PLUGIN_HOMEPAGE, 'https://damai.fckvip.cn')
    assert.equal(PLUGIN_REPOSITORY, 'https://github.com/liuyaaixxa/damai-cloud-bridge')
    assert.equal(manifest.publisher, PLUGIN_PUBLISHER)
    assert.equal(manifest.id, PLUGIN_ID)
    assert.equal(manifest.version, PLUGIN_VERSION)
    assert.equal(manifest.homepage, PLUGIN_HOMEPAGE)
    assert.equal(manifest.repository, PLUGIN_REPOSITORY)
  })

  test('published panel and worker carry the official identity', () => {
    const panel = readFileSync(join(root, 'src', 'panel.html'), 'utf8')
    const worker = readFileSync(join(root, 'src', 'worker.ts'), 'utf8')
    assert.equal(panel.includes(PLUGIN_ID), true)
    assert.equal(worker.includes('DEFAULT_CLOUD_URL'), true)
    const legacy = ['orca', 'cloud', 'bridge'].join('-')
    for (const file of walk(root)) {
      if (!isText(file) || file.endsWith('.test.ts')) continue
      const text = readFileSync(file, 'utf8')
      assert.equal(text.includes(legacy), false, `${file} carries the legacy development id`)
    }
  })
})
