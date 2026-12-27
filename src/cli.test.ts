import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { hasShellMeta, sanitizeArgvToken, sanitizeCliSubject } from './argv-safety.ts'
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
    assert.throws(() =>
      buildCliArgv('team.handoff', {
        to: '大麦 CEO',
        subject: '[超级达麦云桥] 未净化主题',
        bodyFile: '/tmp/damai-cloud-bridge-abc/handoff-body.md'
      })
    )
    assert.throws(() => assertArgvSafe(['bot', 'list', '--json', ';', 'id']))
  })

  test('assertArgvSafe rejects every shell metacharacter and control character', () => {
    const forbidden = [
      ';',
      '&',
      '|',
      '$',
      '`',
      '<',
      '>',
      '(',
      ')',
      '*',
      '?',
      '[',
      ']',
      '{',
      '}',
      "'",
      '"',
      '\\',
      '!',
      '#',
      '~',
      '\r',
      '\n',
      '\0'
    ]
    for (const char of forbidden) {
      assert.throws(
        () => assertArgvSafe(['bot', `bad${char}token`]),
        /argv contains shell metacharacters/,
        `expected ${JSON.stringify(char)} to be rejected`
      )
      assert.throws(
        () => assertArgvSafe([`--subject=bad${char}token`]),
        /argv contains shell metacharacters/,
        `expected flag-shaped token with ${JSON.stringify(char)} to be rejected`
      )
    }
    assert.doesNotThrow(() => assertArgvSafe(['bot', 'list', '--environment', 'local', '--json']))
  })

  test('unified sanitizers convert brackets and strip all meta for human text', () => {
    const hostile = `(US) $498.94 [VIP] 'test' & "demo"`
    const subject = sanitizeCliSubject(hostile)
    assert.equal(hasShellMeta(subject), false)
    assert.equal(subject, '（US） 498.94 【VIP】 test demo')
    assert.equal(sanitizeArgvToken('(US) [VIP] {ok}').includes('('), false)
    assert.equal(sanitizeArgvToken('(US) [VIP] {ok}'), '（US） 【VIP】 ｛ok｝')
    assert.equal(hasShellMeta(sanitizeCliSubject("-leading $(id) `x` <tag>")), false)
    assert.equal(sanitizeCliSubject('   ', { fallback: '安全主题' }), '安全主题')
    assert.equal(sanitizeCliSubject('\r\n\0', { fallback: '安全主题' }), '安全主题')
  })

  test('team.handoff builds the clean --chat new handoff argv accepted by real assertArgvSafe', () => {
    const bodyFile = '/tmp/damai-cloud-bridge-abc/handoff-body.md'
    const argv = buildCliArgv('team.handoff', {
      to: '大麦 CEO',
      subject: sanitizeCliSubject('【超级达麦云桥】同步创建本店 AI 专岗团队（待建 13 席）'),
      bodyFile
    })
    assert.deepEqual(argv, [
      'orchestration',
      'send',
      '--to',
      'bot:大麦 CEO',
      '--chat',
      'new',
      '--type',
      'handoff',
      '--subject',
      '【超级达麦云桥】同步创建本店 AI 专岗团队（待建 13 席）',
      '--body-file',
      bodyFile,
      '--environment',
      'local',
      '--json'
    ])
    assert.doesNotThrow(() => assertArgvSafe(argv))
    for (const part of argv) assert.equal(hasShellMeta(part), false)
    const uuidArgv = buildCliArgv('team.handoff', {
      to: '198e6640-cba3-4dab-9c32-1d982d229d36',
      subject: sanitizeCliSubject('(US) [VIP]'),
      bodyFile
    })
    assert.equal(uuidArgv[uuidArgv.indexOf('--to') + 1], 'bot:198e6640-cba3-4dab-9c32-1d982d229d36')
    assert.doesNotThrow(() => assertArgvSafe(uuidArgv))
    assert.throws(() => buildCliArgv('team.handoff', {
      from: 'orca_session_id:198e6640-cba3-4dab-9c32-1d982d229d36',
      to: '大麦 CEO',
      subject: sanitizeCliSubject('r7 rejects session sender'),
      bodyFile
    }))
    const fromArgv = buildCliArgv('team.handoff', {
      from: 'term_ephemeral1',
      to: '大麦 CEO',
      subject: sanitizeCliSubject('r7 terminal sender'),
      bodyFile
    })
    assert.equal(fromArgv[fromArgv.indexOf('--from') + 1], 'term_ephemeral1')
    assert.doesNotThrow(() => assertArgvSafe(fromArgv))
    assert.deepEqual(buildCliArgv('agent.listLocal'), ['agent', 'list', '--environment', 'local', '--json'])
    assert.deepEqual(buildCliArgv('worktree.listLocal'), ['worktree', 'list', '--environment', 'local', '--json'])
    assert.deepEqual(buildCliArgv('terminal.listLocal'), ['terminal', 'list', '--environment', 'local', '--json'])
    const createdArgv = buildCliArgv('terminal.createSender', { worktree: 'folder:70bb8726-1234-4234-8234-123456789abc' })
    assert.deepEqual(createdArgv, [
      'terminal', 'create', '--worktree', 'folder:70bb8726-1234-4234-8234-123456789abc',
      '--title', 'damai-team-sync-sender', '--environment', 'local', '--json'
    ])
    assert.equal(createdArgv.includes('--command'), false)
    assert.equal(createdArgv.includes('--shell'), false)
    assert.equal(createdArgv.includes('--focus'), false)
    assert.doesNotThrow(() => assertArgvSafe(createdArgv))
    assert.throws(() => buildCliArgv('terminal.createSender', { worktree: '-bad' }))
    assert.throws(() => buildCliArgv('terminal.createSender', { worktree: 'folder:ok;rm -rf /' }))
    assert.throws(() => buildCliArgv('terminal.createSender', { worktree: '' }))
    assert.deepEqual(buildCliArgv('terminal.closeSenderTab', { terminal: 'term_ephemeral1' }), [
      'terminal', 'close', '--terminal', 'term_ephemeral1', '--tab', '--environment', 'local', '--json'
    ])
    assert.deepEqual(buildCliArgv('terminal.closeSender', { terminal: 'term_ephemeral1' }), [
      'terminal', 'close', '--terminal', 'term_ephemeral1', '--environment', 'local', '--json'
    ])
    assert.throws(() => buildCliArgv('terminal.closeSenderTab', { terminal: 'orca_session_id:198e6640-cba3-4dab-9c32-1d982d229d36' }))
  })
})
