import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { findForbiddenLeaks } from './privacy-guard.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const SKIPPED_DIRS = new Set(['.git', '.orca', 'node_modules', 'dist', 'out', 'coverage'])
const TEXT_RE = /\.(?:ts|tsx|mts|js|jsx|mjs|html|json|md|txt|yml|yaml|gitignore)$/i
const ASSEMBLE_CALL_RE = /\bassemble\s*\(/
const UNICODE_NAME_ESCAPE_RE = /\\u(?:[4-9a-fA-F][0-9a-fA-F]{3})/

function walk(dir: string, acc: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIPPED_DIRS.has(name)) continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) walk(path, acc)
    else acc.push(path)
  }
  return acc
}

function isTextFile(path: string): boolean {
  const base = path.split('/').pop() ?? ''
  return TEXT_RE.test(path) || base === 'LICENSE' || base === '.gitignore'
}

describe('public release sanitization', () => {
  test('every file name and text file is free of internal identifiers, paths, emails and real secrets', () => {
    const failures: string[] = []
    let scanned = 0
    for (const file of walk(root)) {
      const rel = relative(root, file).split('\\').join('/')
      const nameLeaks = findForbiddenLeaks(rel)
      if (nameLeaks.length > 0) failures.push(`${rel}: ${nameLeaks.join(', ')}`)
      if (!isTextFile(file)) continue
      scanned += 1
      const text = readFileSync(file, 'utf8')
      const leaks = findForbiddenLeaks(text)
      if (leaks.length > 0) failures.push(`${rel}: ${leaks.join(', ')}`)
      if (ASSEMBLE_CALL_RE.test(text)) failures.push(`${rel}: assemble-call`)
      if (UNICODE_NAME_ESCAPE_RE.test(text)) failures.push(`${rel}: unicode-name-escape`)
    }
    assert.equal(scanned, 76, 'expected the full 76-file public plugin tree')
    assert.deepEqual(failures, [])
  })

  test('public packaging files exist with MIT license and release metadata', () => {
    for (const name of [
      'orca-plugin.json',
      'tsconfig.json',
      'LICENSE',
      'README.md',
      '.gitignore',
      'src/worker.ts',
      'src/panel.html',
      'skills/damai-customer-deploy/SKILL.md'
    ]) {
      assert.equal(existsSync(join(root, name)), true, name)
    }
    const license = readFileSync(join(root, 'LICENSE'), 'utf8')
    assert.match(license, /MIT License/)
    assert.match(license, /Copyright \(c\) 2026 Super Damai/)
    assert.match(license, /THE SOFTWARE IS PROVIDED "AS IS"/)
    const manifest = JSON.parse(readFileSync(join(root, 'orca-plugin.json'), 'utf8'))
    assert.equal(manifest.license, 'MIT')
    assert.equal(manifest.publisher, 'super-damai')
    assert.equal(manifest.id, 'damai-cloud-bridge')
  })

  test('generic privacy guard flags synthetic structural samples and allows the official public repository path', () => {
    const sampleHostPath = '/' + 'Users' + '/' + 'example' + '/project'
    const sampleHomePath = '/' + 'home' + '/' + 'example' + '/project'
    const sampleWindowsPath = 'C:' + '\\' + 'Users' + '\\' + 'example' + '\\project'
    const sampleIp = '198' + '.51' + '.100' + '.20'
    const sampleEmail = 'alice' + '@' + 'example.org'
    const samplePrivateKey = '-----BEGIN ' + 'RSA ' + 'PRIVATE KEY-----'
    const sampleSessionSecret = 'SESSION' + '_SECRET=' + 's'.repeat(32)
    const sampleGhpToken = 'ghp' + '_' + 'a'.repeat(36)
    const sampleGhoToken = 'gho' + '_' + 'b'.repeat(36)
    const sampleSkKey = 'sk-' + 'c'.repeat(24)
    const sampleNodeToken = 'dmb' + '_' + 'A'.repeat(43)
    const sampleKbToken = 'dmk' + '_' + 'B'.repeat(43)
    const sampleDeviceCode = 'dmd' + '_' + 'C'.repeat(43)
    const extraTerm = 'acme-confidential-codename'
    const publicRepoUrl = 'https://github.com/liuyaaixxa/damai-cloud-bridge'
    const publicRepoPath = publicRepoUrl.replace('https://github.com/', '')

    assert.equal(findForbiddenLeaks(sampleHostPath).includes('host-path'), true)
    assert.equal(findForbiddenLeaks(sampleHomePath).includes('host-path'), true)
    assert.equal(findForbiddenLeaks(sampleWindowsPath).includes('host-path'), true)
    assert.equal(findForbiddenLeaks(`host ${sampleIp}`).includes('ip-address'), true)
    assert.equal(findForbiddenLeaks(`mail ${sampleEmail}`).includes('email-address'), true)
    for (const sample of [
      samplePrivateKey,
      sampleSessionSecret,
      sampleGhpToken,
      sampleGhoToken,
      sampleSkKey,
      sampleNodeToken,
      sampleKbToken,
      sampleDeviceCode
    ]) {
      assert.equal(findForbiddenLeaks(sample).includes('credential'), true)
    }
    assert.equal(findForbiddenLeaks(`plan ${extraTerm} ready`, [extraTerm]).includes('deny-term'), true)
    assert.deepEqual(findForbiddenLeaks(`plan ${extraTerm} ready`), [])
    assert.deepEqual(findForbiddenLeaks(`plan ${extraTerm}s ready`, [extraTerm]), [])

    const previousTerms = process.env.PRIVACY_DENY_TERMS
    try {
      process.env.PRIVACY_DENY_TERMS = `unused-sample, ${extraTerm}`
      assert.equal(findForbiddenLeaks(`plan ${extraTerm} ready`).includes('deny-term'), true)
    } finally {
      if (previousTerms === undefined) delete process.env.PRIVACY_DENY_TERMS
      else process.env.PRIVACY_DENY_TERMS = previousTerms
    }

    assert.deepEqual(findForbiddenLeaks('https://damai.fckvip.cn 127.0.0.1 0.0.0.0'), [])
    assert.deepEqual(findForbiddenLeaks(publicRepoPath), [])
    assert.deepEqual(findForbiddenLeaks(publicRepoUrl), [])
    assert.deepEqual(
      findForbiddenLeaks(`orca plugin install ${publicRepoPath}@v0.4.2 --approve <fingerprint>`),
      []
    )
    assert.deepEqual(findForbiddenLeaks(publicRepoUrl, [publicRepoPath]), [])
  })
})
