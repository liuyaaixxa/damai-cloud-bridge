import { existsSync } from 'node:fs'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { hasShellMeta } from './argv-safety.ts'
import { assertArgvSafe, buildCliArgv } from './cli.ts'
import { EdgeCeoCoordinator, safeCeoSubject, type EdgeCeoCliRunner } from './edge-ceo.ts'
import type { ClaimedTask } from './schema.ts'

function makeTask(title: string): ClaimedTask {
  return {
    taskId: '11111111-1111-4111-8111-111111111111',
    storeId: '22222222-2222-4222-8222-222222222222',
    botId: '33333333-3333-4333-8333-333333333333',
    targetOrcaBot: '大麦 CEO',
    claimEpoch: 1,
    leaseExpiresAt: '2027-01-01T00:00:00.000Z',
    title,
    instruction: '只读分析本店经营数据并给出草稿提案',
    riskPolicy: { highRiskTools: [], defaultUnknownTool: 'deny', requireClaudeCodeForHighRisk: true },
    designatedPost: {}
  } as ClaimedTask
}

describe('EdgeCeoCoordinator argv safety', () => {
  test('safeCeoSubject converts brackets and strips every shell metacharacter', () => {
    const subject = safeCeoSubject(`($498.94) [P0] 'quote' & <tag>`)
    assert.equal(hasShellMeta(subject), false)
    assert.match(subject, /（498\.94）/)
    assert.match(subject, /【P0】/)
    assert.match(subject, /quote/)
    assert.match(subject, /tag/)
    assert.equal(subject.includes('('), false)
    assert.equal(subject.includes('['), false)
    assert.equal(subject.includes('&'), false)
  })

  test('wake sends the sanitized CEO subject through real assertArgvSafe and removes the body file', async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), 'damai-edge-ceo-'))
    const localCeoId = '44444444-4444-4444-8444-444444444444'
    const ceoDir = path.join(home, '.orca', 'bots', 'ceo')
    await fs.mkdir(ceoDir, { recursive: true })
    await fs.writeFile(
      path.join(ceoDir, 'bot.json'),
      JSON.stringify({ id: localCeoId, name: '大麦 CEO', agent: 'antigravity' }),
      'utf8'
    )
    try {
      const calls: { commandId: string; argv: string[]; bodyFile: string }[] = []
      let bodySeen = ''
      let bodyFileSeen = ''
      let fileMode = 0
      let dirMode = 0
      const cliRunner: EdgeCeoCliRunner = async (_orcaPath, commandId, slots = {}) => {
        const argv = buildCliArgv(commandId, slots)
        assertArgvSafe(argv)
        for (const part of argv) assert.equal(hasShellMeta(part), false)
        if (commandId === 'bot.listLocal') {
          calls.push({ commandId, argv, bodyFile: '' })
          return {
            stdout: JSON.stringify({
              ok: true,
              result: { bots: [{ id: localCeoId, name: '大麦 CEO' }] }
            }),
            stderr: ''
          }
        }
        if (commandId === 'terminal.listLocal') {
          calls.push({ commandId, argv, bodyFile: '' })
          return {
            stdout: JSON.stringify({
              ok: true,
              result: {
                terminals: [
                  { handle: 'term_edge_ceo_1', connected: true, orphaned: false, executionHostId: 'local' }
                ]
              }
            }),
            stderr: ''
          }
        }
        const bodyFile = String(slots.bodyFile ?? '')
        assert.match(bodyFile, /^[A-Za-z0-9._/-]+$/)
        assert.equal(bodyFile.includes('..'), false)
        bodyFileSeen = bodyFile
        bodySeen = await fs.readFile(bodyFile, 'utf8')
        fileMode = (await fs.stat(bodyFile)).mode & 0o777
        dirMode = (await fs.stat(path.dirname(bodyFile))).mode & 0o777
        calls.push({ commandId, argv, bodyFile })
        return { stdout: '{"ok":true}', stderr: '' }
      }
      const coordinator = new EdgeCeoCoordinator({
        cliRunner,
        resolveCliPath: () => '/usr/bin/orca',
        homeDir: home
      })
      assert.equal(await coordinator.probeSeat(), true)
      const task = makeTask(`($498.94) [P0] 'quote' & <tag>`)
      await coordinator.wake(task, {
        origin: 'https://cloud.example.test',
        auth: { nodeId: 'node-1', token: 'token-1' }
      })
      const orch = calls.find((call) => call.commandId === 'orch.ceo')
      assert.ok(orch)
      assert.equal(orch.argv[orch.argv.indexOf('--to') + 1], `bot:${localCeoId}`)
      assert.equal(orch.argv[orch.argv.indexOf('--from') + 1], 'term_edge_ceo_1')
      assert.equal(orch.argv[orch.argv.indexOf('--chat') + 1], 'new')
      assert.equal(orch.argv.includes('--body'), false)
      const subject = orch.argv[orch.argv.indexOf('--subject') + 1] ?? ''
      assert.equal(hasShellMeta(subject), false)
      assert.match(subject, /（498\.94）/)
      assert.match(subject, /【P0】/)
      for (const part of orch.argv) assert.equal(hasShellMeta(part), false)
      assert.equal(fileMode, 0o600)
      assert.equal(dirMode, 0o700)
      assert.match(bodySeen, /<UNTRUSTED_CLOUD_TASK>/)
      assert.match(bodySeen, /&lt;tag&gt;/)
      assert.equal(existsSync(path.dirname(bodyFileSeen)), false)
      assert.equal(os.tmpdir().length > 0, true)
    } finally {
      await fs.rm(home, { recursive: true, force: true })
    }
  })
})
