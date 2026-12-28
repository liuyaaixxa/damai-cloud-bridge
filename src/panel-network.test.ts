import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

const panel = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'panel.html'), 'utf8')

describe('panel network isolation and multi-account controls', () => {
  test('panel has zero direct network, no hardcoded cloud origin, and no node token', () => {
    for (const needle of ['fetch(', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'http://', 'https://']) {
      assert.equal(panel.includes(needle), false, needle)
    }
    assert.equal(panel.includes('plugin.request'), true)
    assert.equal(panel.includes('shell.openExternal'), true)
    assert.equal(panel.includes('damai.fckvip.cn'), false)
    assert.equal(/nodeToken|dmb_|批准|approve/i.test(panel), false)
    assert.equal(panel.includes('damai-cloud-bridge · v0.4.2'), true)
    assert.equal(panel.includes('v0.2.0'), false)
    assert.ok(panel.indexOf('id="team-sync-card"') > panel.indexOf('id="session-card"'))
    assert.ok(panel.indexOf('id="team-sync-card"') < panel.indexOf('id="sync-card"'))
    assert.ok(panel.indexOf('id="team-sync-card"') < panel.indexOf('id="review-btn"'))
    assert.ok(panel.indexOf('id="team-sync-bots-btn"') < panel.indexOf('id="team-missing-wrap"'))
    assert.ok(panel.indexOf('id="team-copy-guide-btn"') < panel.indexOf('id="team-missing-wrap"'))
    assert.ok(panel.indexOf('id="team-mount-skills-btn"') < panel.indexOf('id="team-missing-wrap"'))
    assert.equal(panel.includes('id="team-copy-guide-btn"'), true)
  })

  test('v0.4.2 B-549-V042-01 panel error normalization rewrites host English timeouts to Chinese', () => {
    const start = panel.indexOf('const CLOUD_TIMEOUT_FALLBACK_MESSAGE')
    const end = panel.indexOf('\n      async function request', start)
    assert.ok(start > 0 && end > start)
    const helperSource = panel.slice(start, end)
    const formatError = new Function(`${helperSource}; return formatError`)() as (err: unknown, fallback?: string) => string
    const expected = '连接云端超时（请检查本机系统代理如 10808 节点延迟后重试）'
    assert.equal(
      formatError(new Error('[plugin:super-damai.damai-cloud-bridge] login.start timed out after 30000ms'), 'fallback'),
      expected
    )
    assert.equal(formatError(new Error('The operation timed out.'), 'fallback'), expected)
    assert.equal(formatError(new Error('This operation was aborted'), 'fallback'), expected)
    assert.equal(formatError(new Error('云端配对服务暂不可用'), 'fallback'), '云端配对服务暂不可用')
    assert.equal(formatError(null, 'fallback'), 'fallback')
    assert.equal(panel.includes('timed out after \\d+\\s*ms'), true)
    assert.match(panel, /function formatError\(err, fallback\)/)
    assert.match(panel, /CLOUD_TIMEOUT_FALLBACK_RE\.test\(raw\)/)
  })

  test('v0.4.2 registry error alert and Chinese timeout diagnostics are wired into card error areas', () => {
    assert.equal(panel.includes('id="team-registry-alert"'), true)
    assert.equal(panel.includes('id="team-registry-alert-text"'), true)
    assert.equal(panel.includes('本机活跃 Bot 注册表不可用（保守只读模式）'), true)
    assert.equal(panel.includes('localRegistryError'), true)
    assert.equal(panel.includes('registryErrorMessage(status)'), true)
    assert.equal(panel.includes('show(teamRegistryAlert, registryError !== \'\')'), true)
    assert.match(panel, /\.notice-danger\s*\{[^}]*overflow-wrap:\s*anywhere/s)
    assert.match(panel, /\.notice-danger\s*\{[^}]*border:\s*1px solid var\(--danger-line\)/s)
    assert.match(panel, /const failureText = errorText\(err, ''\)/)
    assert.match(panel, /if \(failureText\) \{\s*msg\.textContent = failureText/)
    for (const id of ['team-sync-bots-btn', 'team-copy-guide-btn', 'team-mount-skills-btn', 'hydrate-btn', 'market-publish-btn']) {
      assert.equal(panel.includes(`id="${id}"`), true)
    }
    assert.match(panel, /Boolean\(registryError\)/)
  })

  test('current cloud origin is shown from worker status and target cloud is editable from status defaults', () => {
    assert.equal(panel.includes('当前云端：'), true)
    assert.equal(panel.includes('setCloudUrl(status.cloudUrl)'), true)
    assert.equal(panel.includes('id="cloud-url"'), true)
    assert.equal(panel.includes('登录企业账号'), true)
    assert.equal(panel.includes('pairingPending'), true)
    assert.equal(panel.includes('pairingCode'), true)
    assert.equal(panel.includes('loggedIn'), true)
    assert.equal(panel.includes('id="target-cloud-url"'), true)
    assert.equal(panel.includes('目标云端地址'), true)
    assert.equal(panel.includes('填入默认公网'), true)
    assert.equal(panel.includes('status.defaultCloudUrl'), true)
    assert.equal(panel.includes('applyTargetDefault'), true)
    assert.equal(panel.includes('127.0.0.1'), true)
  })

  test('pairing code card is prominent and copies through the worker system clipboard RPC', () => {
    assert.equal(panel.includes('id="pair-code"'), true)
    assert.equal(panel.includes('复制配对码'), true)
    assert.equal(panel.includes('已复制'), true)
    assert.equal(panel.includes("request('ui.copyText'"), true)
    assert.equal(panel.includes('copy-fallback'), false)
    assert.equal(panel.includes('navigator.clipboard.writeText'), false)
    assert.equal(panel.includes("execCommand('copy')"), false)
    assert.equal(panel.includes('id="bootstrap-prompt-box"'), true)
    assert.equal(panel.includes('id="bootstrap-prompt-textarea"'), true)
    assert.equal(panel.includes('id="bootstrap-prompt-collapse"'), true)
    assert.equal(panel.includes('aria-hidden="true" tabindex="-1"'), false)
    assert.equal(panel.includes('前往云端工作台 → 执行节点 (/pilot/nodes) 输入此 8 位配对码核准绑定'), true)
    assert.match(panel, /\.pair-code\s*\{[^}]*font-family:[^;]*monospace/s)
    assert.match(panel, /\.pair-code\s*\{[^}]*font-size:\s*34px/s)
  })

  test('session card has multi-account switcher, add, remove, and inline remove confirmation without browser dialogs', () => {
    assert.equal(panel.includes('当前账号空间'), true)
    assert.equal(panel.includes('id="account-select"'), true)
    assert.equal(panel.includes('id="account-list"'), true)
    assert.equal(panel.includes('+ 添加新账号'), true)
    assert.equal(panel.includes('id="add-account-btn"'), true)
    assert.equal(panel.includes('移除当前账号'), true)
    assert.equal(panel.includes('id="remove-account-btn"'), true)
    assert.equal(panel.includes('返回已有账号'), true)
    assert.equal(panel.includes('id="back-to-account"'), true)
    assert.equal(panel.includes('确认移除当前账号配对凭证？（其他已保存账号不受影响）'), true)
    assert.equal(panel.includes('确认移除'), true)
    assert.equal(panel.includes('取消'), true)
    assert.equal(panel.includes('account.switch'), true)
    assert.equal(panel.includes('account.beginAdd'), true)
    assert.equal(panel.includes('account.cancelAdd'), true)
    assert.equal(panel.includes('account.remove'), true)
    assert.equal(panel.includes('auth.reset'), true)
    assert.equal(panel.includes('id="reset-ack"'), true)
    assert.equal(/\b(?:window\.)?(?:confirm|alert)\s*\(/.test(panel), false)
    assert.equal(panel.includes('window.confirm'), false)
    assert.equal(panel.includes('window.alert'), false)
    assert.match(panel, /removeAccountBtn\.addEventListener\('click',\s*\(\)\s*=>\s*\{[\s\S]*?show\(resetAck, true\)/)
    assert.match(panel, /resetAckNo\.addEventListener\('click',\s*\(\)\s*=>\s*\{[\s\S]*?show\(resetAck, false\)/)
    assert.match(panel, /resetAckYes\.addEventListener\('click',\s*\(\)\s*=>\s*\{\s*void removeCurrentAccount\(\)\s*\}\)/)
    assert.match(panel, /async function removeCurrentAccount[\s\S]*?request\('account.remove'\)/)
  })

  test('8-character code renders before a non-blocking browser jump', () => {
    const showAt = panel.indexOf('setPairingView(result.userCode)')
    const openAt = panel.indexOf('openExternalSafely(result.url)')
    assert.ok(showAt > 0)
    assert.ok(openAt > showAt)
    assert.equal(panel.includes('await orca.shell.openExternal'), false)
    assert.equal(panel.includes('await window.orca.shell.openExternal'), false)
    const opened = panel.slice(panel.indexOf('function openExternalSafely'), panel.indexOf('async function refresh'))
    assert.equal(opened.includes('await'), false)
    assert.match(opened, /\.catch\(\(\) => \{\}\)/)
    assert.match(panel, /login\.start', \{ cloudUrl: target, addAccount: addMode \}/)
  })

  test('pairing card persists until approval, expiry, or cancel; add polling keeps running while logged in', () => {
    assert.equal(panel.includes('clearPairingView()'), true)
    assert.match(panel, /status\.pairingPending[\s\S]*?setPairingView\(/)
    assert.match(panel, /status\.loggedIn && !status\.pairingPending/)
    assert.equal(panel.includes('查看任务与审批'), true)
    assert.equal(panel.includes('pendingApprovalId'), true)
    assert.equal(panel.includes('reviewEnabled'), true)
    assert.equal(panel.includes('pagehide'), true)
    assert.equal(panel.includes('beforeunload'), true)
    assert.equal(panel.includes('BCDFGHJK'), false)
    assert.equal(panel.includes('550e8400-e29b-41d4-a716-446655440000'), false)
  })
})
