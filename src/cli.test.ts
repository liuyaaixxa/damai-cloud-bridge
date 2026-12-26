import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { assertArgvSafe, buildCliArgv } from './cli.ts'

describe('CLI whitelist', () => {
  test('allows listed commands', () => {
    assert.deepEqual(buildCliArgv('bot.list'), ['bot', 'list', '--json'])
    assert.deepEqual(buildCliArgv('orch.check'), ['orchestration', 'check', '--json'])
  })

  test('rejects unknown commands, worktree ps, and injection', () => {
    assert.throws(() => buildCliArgv('worktree.ps'))
    assert.throws(() => buildCliArgv('rm'))
    assert.throws(() =>
      buildCliArgv('orch.send', { to: '店员;id', subject: 'hello', bodyFile: 'note.txt' })
    )
    assert.throws(() =>
      buildCliArgv('orch.send', { to: '店员A', subject: 'hello$(id)', bodyFile: 'note.txt' })
    )
    assert.throws(() =>
      buildCliArgv('orch.send', { to: '店员A', subject: 'hello', bodyFile: '../etc/passwd' })
    )
    assert.throws(() => assertArgvSafe(['bot', 'list', '--json', ';', 'id']))
  })
})
