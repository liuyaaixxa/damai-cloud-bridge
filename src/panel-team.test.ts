import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

const panel = readFileSync(join(dirname(fileURLToPath(import.meta.url)), 'panel.html'), 'utf8')
const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(panel)
const script = scriptMatch ? scriptMatch[1]! : ''

type StubElement = {
  id: string
  textContent: string
  innerHTML: string
  value: string
  disabled: boolean
  className: string
  type: string
  checked: boolean
  tagName: string
  children: StubElement[]
  listeners: Record<string, (...args: unknown[]) => unknown>
  classList: {
    classes: Set<string>
    toggle(name: string, on: boolean): void
    add(name: string): void
    remove(name: string): void
    contains(name: string): boolean
  }
  appendChild(child: StubElement): void
  addEventListener(type: string, listener: (...args: unknown[]) => unknown): void
  focus(): void
  select(): void
}

function makeElement(id: string): StubElement {
  const classes = new Set<string>()
  const element: StubElement = {
    id,
    textContent: '',
    innerHTML: '',
    value: '',
    disabled: false,
    className: '',
    type: '',
    checked: false,
    tagName: '',
    children: [],
    listeners: {},
    classList: {
      classes,
      toggle(name: string, on: boolean) {
        if (on) classes.add(name)
        else classes.delete(name)
      },
      add(name: string) {
        classes.add(name)
      },
      remove(name: string) {
        classes.delete(name)
      },
      contains(name: string) {
        return classes.has(name)
      }
    },
    appendChild(child: StubElement) {
      this.children.push(child)
    },
    addEventListener(type: string, listener: (...args: unknown[]) => unknown) {
      this.listeners[type] = listener
    },
    focus() {},
    select() {}
  }
  let inner = ''
  Object.defineProperty(element, 'innerHTML', {
    get() {
      return inner
    },
    set(next: string) {
      inner = next
      element.children = []
    }
  })
  return element
}

function baseStatus(teamState: Record<string, unknown>): Record<string, unknown> {
  return {
    loggedIn: true,
    pairingPending: false,
    pairingCode: '',
    cloudUrl: 'https://cloud.example.test',
    defaultCloudUrl: 'https://cloud.example.test',
    savedAccounts: [],
    activeProfileId: '',
    activeProfileLabel: '',
    addingAccount: false,
    pairingCloudUrl: '',
    enterpriseName: '示例企业',
    storeLabel: '示例店铺',
    stores: [{ storeId: '11111111-1111-4111-8111-111111111111', name: '示例店铺' }],
    selectedStoreId: '11111111-1111-4111-8111-111111111111',
    connected: true,
    reconnecting: false,
    lastSyncLabel: '10:00 完成同步',
    staffReady: '',
    skillsReady: '',
    knowledgeReady: '已授权',
    pendingApprovalId: '',
    reviewEnabled: false,
    secretsReady: true,
    message: '',
    team: teamState
  }
}

async function runPanel(status: Record<string, unknown>, responses: Record<string, (input: unknown) => Record<string, unknown>> = {}) {
  const elements = new Map<string, StubElement>()
  const requests: { name: string; input: unknown }[] = []
  const clipboard: string[] = []
  const getElement = (id: string): StubElement => {
    if (!elements.has(id)) elements.set(id, makeElement(id))
    return elements.get(id)!
  }
  const quote = (value: unknown) => "'" + String(value ?? '').replace(/'/g, "'\\''") + "'"
  const missingBots = status.team && Array.isArray((status.team as { missingBots?: unknown[] }).missingBots)
    ? ((status.team as { missingBots: Record<string, unknown>[] }).missingBots)
    : []
  const missingCount = status.team && typeof (status.team as { missingCount?: unknown }).missingCount === 'number'
    ? Number((status.team as { missingCount: number }).missingCount)
    : missingBots.length
  const defaultCopyBootstrap = (input: unknown) => {
    if (missingCount <= 0) {
      return { ok: true, copied: false, missingCount: 0, promptText: '', message: '本机已存在全部同名席位，无需重复建席' }
    }
    const agent = input && typeof input === 'object' && typeof (input as { selectedAgent?: unknown }).selectedAgent === 'string'
      ? String((input as { selectedAgent: string }).selectedAgent)
      : 'antigravity'
    const lines = missingBots
      .filter((bot) => bot && typeof bot.name === 'string')
      .map((bot) => {
        const purpose = typeof bot.purpose === 'string' && bot.purpose ? bot.purpose : '负责本岗位只读工作'
        let line = 'orca bot create --environment local --offer --name ' + quote(bot.name) +
          ' --agent ' + quote(agent) + ' --purpose ' + quote(purpose)
        if (typeof bot.watches === 'string' && bot.watches) line += ' --watches ' + quote(bot.watches)
        if (typeof bot.does === 'string' && bot.does) line += ' --does ' + quote(bot.does)
        if (typeof bot.reports === 'string' && bot.reports) line += ' --reports ' + quote(bot.reports)
        return line
      })
    const promptText = [
      '请在本机 Orca 的任意 Bot 对话框粘贴并发送以下主人指令（由 Owner 本人直接下达；Orca 会逐条弹出官方 Create bot 卡片，点击确认即可创建，不要改动业务仓库）：',
      '',
      ...lines
    ].join('\n')
    clipboard.push(promptText)
    return {
      ok: true,
      copied: true,
      missingCount,
      promptText,
      message: '已复制 ' + String(missingCount) + ' 席建席指令到系统剪贴板，请直接粘贴到本机任意 Bot 对话框'
    }
  }
  const request = async (name: string, input: unknown) => {
    requests.push({ name, input })
    const responder = responses[name]
    if (responder) return responder(input)
    if (name === 'team.copyBootstrapPrompt') return defaultCopyBootstrap(input)
    if (name === 'ui.copyText') {
      const text = input && typeof input === 'object' ? String((input as { text?: unknown }).text ?? '') : ''
      clipboard.push(text)
      return { ok: true, copied: true, message: '已复制到系统剪贴板' }
    }
    return status
  }
  const document = {
    getElementById: getElement,
    createElement: (tag: string) => {
      const created = makeElement('')
      created.tagName = String(tag).toUpperCase()
      return created
    },
    execCommand: () => false
  }
  const handlers: Record<string, (...args: unknown[]) => unknown> = {}
  const orca = {
    plugin: {
      on(name: string, handler: (...args: unknown[]) => unknown) {
        handlers[name] = handler
      },
      request
    },
    shell: {
      openExternal() {}
    }
  }
  const sandbox = {
    document,
    window: { addEventListener() {} },
    navigator: {
      clipboard: {
        writeText: async (text: string) => {
          clipboard.push(text)
        }
      }
    },
    orca,
    setTimeout,
    clearTimeout,
    console
  }
  vm.runInNewContext(script, sandbox)
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
  const emit = (name: string, payload: unknown) => handlers[name]?.(payload)
  return { elements, requests, getElement, request, clipboard, emit }
}

const missingTeam = {
  cloudBotCount: 13,
  localBotCount: 1,
  localMatchedCount: 0,
  missingCount: 13,
  expectedSkillMountCount: 13,
  mountedSkillCount: 0,
  matchedBots: [],
  missingBots: [
    { slug: 'ceo', name: '大麦 CEO', purpose: '汇总经营风险', roleGroup: '统筹', skillSlugs: ['skill-01'] },
    { slug: 'product', name: '大麦-选品商品', purpose: '筛选商品', roleGroup: '运营', skillSlugs: ['skill-02'] }
  ],
  agentOptions: [
    { id: 'antigravity', label: 'Antigravity', available: true },
    { id: 'claude', label: 'Claude Code', available: true },
    { id: 'opencode', label: 'OpenCode', available: false },
    { id: 'codex', label: 'Codex', available: false }
  ],
  selectedAgent: 'antigravity',
  zeroBotGuide: null,
  notice: '',
  allBotsMatched: false,
  allReady: false,
  staffLabel: '本机已就位 0 / 13 席 · 待同步 13 席',
  skillsLabel: '已挂载 0 / 13 项（待补挂）',
  readySummary: ''
}

describe('panel team sync card', () => {
  test('missing seats render amber honest counts, engine select and sync/mount request buttons', async () => {
    const status = baseStatus(missingTeam)
    status.staffReady = missingTeam.staffLabel
    status.skillsReady = missingTeam.skillsLabel
    const syncResponse = baseStatus({
      ...missingTeam,
      notice: '已向本机「大麦 CEO」新会话投递 12 张原生建席卡片，请在 Orca 会话中点击 Create bot 确认后点下方「完成技能挂载刷新」'
    })
    const mountedResponse = baseStatus({
      ...missingTeam,
      localMatchedCount: 13,
      missingCount: 0,
      missingBots: [],
      allBotsMatched: true,
      mountedSkillCount: 13,
      allReady: true,
      staffLabel: '13 / 13 位本机已就绪',
      skillsLabel: '13 / 13 项技能已落盘挂载',
      readySummary: '13 / 13 位本机已就绪 · 13 / 13 项技能已落盘挂载'
    })
    const { elements, requests, clipboard } = await runPanel(status, {
      'team.syncBots': () => syncResponse,
      'team.mountSkills': () => mountedResponse
    })
    const card = elements.get('team-sync-card')!
    assert.equal(card.classList.contains('hidden'), false)
    assert.equal(elements.get('team-missing-title')?.textContent, '待同步至本机：13 席 AI 专岗')
    assert.equal(elements.get('team-missing-summary')?.textContent, '本机已就位 0 / 13 席 · 待同步 13 席')
    assert.equal(elements.get('staff')?.textContent, missingTeam.staffLabel)
    assert.equal(elements.get('skills')?.textContent, missingTeam.skillsLabel)
    assert.equal(elements.get('team-missing-list')?.children.length, 2)
    assert.equal(elements.get('team-missing-list')?.children[0]?.textContent, '大麦 CEO · 汇总经营风险')
    const engine = elements.get('agent-engine')!
    assert.equal(engine.children.length, 4)
    assert.equal(engine.value, 'antigravity')
    engine.value = 'claude'
    const copyBtn = elements.get('team-copy-guide-btn')!
    assert.equal(copyBtn.classList.contains('hidden'), false)
    assert.equal(copyBtn.textContent, '一键复制本机建席指令')
    await copyBtn.listeners.click?.()
    await new Promise((resolve) => setImmediate(resolve))
    const copied = clipboard[0] ?? ''
    assert.match(copied, /orca bot create --environment local --offer --name '大麦 CEO' --agent 'claude' --purpose '汇总经营风险'/)
    assert.match(copied, /orca bot create --environment local --offer --name '大麦-选品商品' --agent 'claude' --purpose '筛选商品'/)
    assert.equal(
      (requests.find((item) => item.name === 'team.copyBootstrapPrompt')?.input as { selectedAgent?: string })?.selectedAgent,
      'claude'
    )
    const promptBox = elements.get('bootstrap-prompt-box')!
    const promptArea = elements.get('bootstrap-prompt-textarea')!
    const copyNotice = elements.get('team-sync-notice')!
    assert.equal(promptBox.classList.contains('hidden'), false)
    assert.equal(promptArea.value, copied)
    assert.match(promptArea.value, /^请在本机 Orca/)
    assert.equal(copyNotice.textContent, '已复制 13 席建席指令到系统剪贴板，请直接粘贴到本机任意 Bot 对话框')
    assert.equal(copyNotice.classList.contains('notice-green'), true)
    assert.equal(copyNotice.classList.contains('is-error'), false)
    assert.equal(elements.get('team-copy-feedback')?.textContent, '已复制本机建席指令')
    elements.get('bootstrap-prompt-collapse')!.listeners.click?.()
    assert.equal(promptBox.classList.contains('hidden'), true)
    assert.equal(promptArea.value, '')
    const syncBtn = elements.get('team-sync-bots-btn')!
    assert.equal(syncBtn.classList.contains('hidden'), false)
    await syncBtn.listeners.click?.()
    assert.equal((requests.find((item) => item.name === 'team.syncBots')?.input as { selectedAgent?: string })?.selectedAgent, 'claude')
    const mountBtn = elements.get('team-mount-skills-btn')!
    assert.equal(mountBtn.classList.contains('hidden'), false)
    await mountBtn.listeners.click?.()
    assert.equal(Object.keys((requests.find((item) => item.name === 'team.mountSkills')?.input ?? {}) as object).length, 0)
    assert.equal(elements.get('team-ready-state')?.classList.contains('hidden'), false)
    assert.equal(elements.get('team-ready-text')?.textContent, '13 / 13 位本机已就绪 · 13 / 13 项技能已落盘挂载')
  })

  test('all seats matched but skills pending highlight mount refresh and green ready terminal state', async () => {
    const pendingTeam = {
      ...missingTeam,
      localMatchedCount: 13,
      missingCount: 0,
      missingBots: [],
      allBotsMatched: true,
      staffLabel: '13 / 13 位本机已就位',
      skillsLabel: '已挂载 0 / 13 项（待补挂）'
    }
    const pendingStatus = baseStatus(pendingTeam)
    pendingStatus.staffReady = pendingTeam.staffLabel
    pendingStatus.skillsReady = pendingTeam.skillsLabel
    const pendingPanel = await runPanel(pendingStatus)
    assert.equal(pendingPanel.elements.get('team-copy-guide-btn')?.classList.contains('hidden'), true)
    assert.equal(pendingPanel.elements.get('team-copy-guide-btn')?.disabled, true)
    assert.equal(pendingPanel.elements.get('team-sync-bots-btn')?.classList.contains('hidden'), true)
    assert.equal(pendingPanel.elements.get('bootstrap-prompt-box')?.classList.contains('hidden'), true)
    assert.equal(pendingPanel.elements.get('staff')?.textContent, '13 / 13 位本机已就位')
    assert.equal(pendingPanel.elements.get('skills')?.textContent, '已挂载 0 / 13 项（待补挂）')
    assert.equal(pendingPanel.elements.get('team-skills-pending')?.classList.contains('hidden'), false)
    assert.equal(pendingPanel.elements.get('team-skills-pending-text')?.textContent, '已挂载 0 / 13 项（待补挂）')
    assert.equal(pendingPanel.elements.get('team-mount-skills-btn')?.classList.contains('hidden'), false)
    assert.equal(pendingPanel.elements.get('team-ready-state')?.classList.contains('hidden'), true)

    const readyTeam = {
      ...pendingTeam,
      mountedSkillCount: 13,
      allReady: true,
      staffLabel: '13 / 13 位本机已就绪',
      skillsLabel: '13 / 13 项技能已落盘挂载',
      readySummary: '13 / 13 位本机已就绪 · 13 / 13 项技能已落盘挂载'
    }
    const readyStatus = baseStatus(readyTeam)
    readyStatus.staffReady = readyTeam.staffLabel
    readyStatus.skillsReady = readyTeam.skillsLabel
    const readyPanel = await runPanel(readyStatus)
    assert.equal(readyPanel.elements.get('team-ready-state')?.classList.contains('hidden'), false)
    assert.equal(readyPanel.elements.get('team-ready-text')?.textContent, '13 / 13 位本机已就绪 · 13 / 13 项技能已落盘挂载')
    assert.equal(readyPanel.elements.get('staff')?.textContent, '13 / 13 位本机已就绪')
    assert.equal(readyPanel.elements.get('skills')?.textContent, '13 / 13 项技能已落盘挂载')
    assert.equal(readyPanel.elements.get('team-mount-skills-btn')?.classList.contains('hidden'), true)
  })

  test('zero-bot fallback shows copy guide button and prompt without browser dialogs', async () => {
    const zeroGuide = {
      mode: 'zero_bot_guide',
      firstSeat: { name: '大麦 CEO', purpose: '汇总经营风险' },
      copyPrompt: "orca bot create --environment local --offer --name '大麦 CEO' --agent 'antigravity' --purpose '汇总经营风险'",
      filePath: '/tmp/bootstrap-team-demo.md',
      message: '检测到本机尚无引导 Bot：请先在 Orca 左侧点 + 创建任意首个助手（或 大麦 CEO），再点『一键同步创建 Bots 团队』即可批量弹出剩余专岗卡片；亦支持一键复制引导指令'
    }
    const zeroTeam = {
      ...missingTeam,
      localBotCount: 0,
      zeroBotGuide: zeroGuide,
      notice: zeroGuide.message
    }
    const status = baseStatus(zeroTeam)
    status.zeroBotGuide = zeroGuide
    status.message = zeroGuide.message
    status.staffReady = zeroTeam.staffLabel
    status.skillsReady = zeroTeam.skillsLabel
    const { elements, requests } = await runPanel(status, {
      'team.syncBots': () => ({ ...baseStatus({ ...zeroTeam, zeroBotGuide: zeroGuide }), mode: 'zero_bot_guide', zeroBotGuide: zeroGuide })
    })
    assert.equal(elements.get('team-zero-guide')?.classList.contains('hidden'), false)
    assert.match(elements.get('team-zero-text')?.textContent ?? '', /一键复制引导指令/)
    assert.equal(elements.get('team-copy-guide-btn')?.classList.contains('hidden'), false)
    assert.equal(elements.get('team-copy-guide-btn')?.textContent, '一键复制本机建席指令')
    assert.equal(panel.includes('window.confirm'), false)
    assert.equal(panel.includes('window.alert'), false)
    const syncBtn = elements.get('team-sync-bots-btn')!
    await syncBtn.listeners.click?.()
    assert.equal(requests.filter((item) => item.name === 'team.syncBots').length, 1)
    assert.equal(elements.get('team-zero-guide')?.classList.contains('hidden'), false)
  })

  test('narrow sidebar layout gives engine select and sync/mount buttons full rows without nowrap overflow', () => {
    const mediaAt = panel.indexOf('@media (max-width: 460px)')
    assert.ok(mediaAt > 0)
    const narrowCss = panel.slice(mediaAt, panel.indexOf('</style>', mediaAt))
    assert.match(narrowCss, /\.team-control-row\s*\{[^}]*align-items:\s*stretch/s)
    assert.match(narrowCss, /\.team-control-row select\s*\{[^}]*flex:\s*1 1 100%[^}]*width:\s*100%/s)
    assert.match(narrowCss, /\.team-control-row button\s*\{[^}]*flex:\s*1 1 100%[^}]*width:\s*100%/s)
    assert.match(panel, /\.team-control-row\s*\{[^}]*flex-wrap:\s*wrap/s)
    assert.match(panel, /\.team-control-row > \*\s*\{[^}]*min-width:\s*0[^}]*max-width:\s*100%[^}]*box-sizing:\s*border-box/s)
    assert.match(panel, /\.team-control-row select\s*\{[^}]*min-width:\s*0/s)
    assert.match(panel, /\.team-control-row button\s*\{[^}]*white-space:\s*normal[^}]*overflow-wrap:\s*anywhere/s)
    assert.doesNotMatch(panel, /\.team-control-row button\s*\{[^}]*white-space:\s*nowrap/s)
    assert.match(panel, /#team-sync-notice\.is-error\s*\{[^}]*border-left:\s*3px solid var\(--danger\)[^}]*color:\s*var\(--danger\)/s)
  })

  test('team sync and mount failures clear stale copy feedback and show highlighted in-card error', async () => {
    const status = baseStatus(missingTeam)
    status.staffReady = missingTeam.staffLabel
    status.skillsReady = missingTeam.skillsLabel
    const panelRun = await runPanel(status, {
      'team.syncBots': () => {
        throw new Error('本机 Orca 未响应，请确认本机桥接在线后重试')
      },
      'team.mountSkills': () => {
        throw new Error('技能挂载刷新失败：本机目录不可写，请检查权限后重试')
      }
    })
    const cardAt = panel.indexOf('id="team-sync-card"')
    const mountBtnAt = panel.indexOf('id="team-mount-skills-btn"')
    const noticeAt = panel.indexOf('id="team-sync-notice"')
    const missingAt = panel.indexOf('id="team-missing-wrap"')
    const syncCardAt = panel.indexOf('id="sync-card"')
    assert.ok(noticeAt > cardAt && noticeAt > mountBtnAt)
    assert.ok(noticeAt < missingAt && noticeAt < syncCardAt)
    assert.match(panel.slice(noticeAt - 80, noticeAt + 80), /id="team-sync-notice"[^>]*role="status"[^>]*aria-live="polite"/)
    assert.equal(panelRun.elements.get('team-sync-card')?.classList.contains('hidden'), false)

    const copyBtn = panelRun.elements.get('team-copy-guide-btn')!
    const copyFeedback = panelRun.elements.get('team-copy-feedback')!
    const notice = panelRun.elements.get('team-sync-notice')!
    const globalMsg = panelRun.elements.get('msg')!

    await copyBtn.listeners.click?.()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(copyFeedback.textContent, '已复制本机建席指令')
    await panelRun.elements.get('team-sync-bots-btn')!.listeners.click?.()
    assert.equal(copyFeedback.textContent, '')
    assert.equal(notice.textContent, '本机 Orca 未响应，请确认本机桥接在线后重试')
    assert.equal(notice.classList.contains('is-error'), true)
    assert.equal(globalMsg.textContent, '本机 Orca 未响应，请确认本机桥接在线后重试')
    assert.equal(
      (panelRun.requests.find((item) => item.name === 'team.syncBots')?.input as { selectedAgent?: string })?.selectedAgent,
      'antigravity'
    )

    await copyBtn.listeners.click?.()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(copyFeedback.textContent, '已复制本机建席指令')
    await panelRun.elements.get('team-mount-skills-btn')!.listeners.click?.()
    assert.equal(copyFeedback.textContent, '')
    assert.equal(notice.textContent, '技能挂载刷新失败：本机目录不可写，请检查权限后重试')
    assert.equal(notice.classList.contains('is-error'), true)
    assert.equal(globalMsg.textContent, '技能挂载刷新失败：本机目录不可写，请检查权限后重试')
    assert.equal(panelRun.requests.filter((item) => item.name === 'team.mountSkills').length, 1)
  })

  test('bootstrap prompt box auto-expands, auto-selects, and clears on store switch or when seats become ready', async () => {
    const status = baseStatus(missingTeam)
    status.staffReady = missingTeam.staffLabel
    status.skillsReady = missingTeam.skillsLabel
    status.activeStore = { storeId: '11111111-1111-4111-8111-111111111111', name: '示例店铺', platform: 'tiktok_us', region: 'US' }
    const panelRun = await runPanel(status)
    const copyBtn = panelRun.elements.get('team-copy-guide-btn')!
    await copyBtn.listeners.click?.()
    await new Promise((resolve) => setImmediate(resolve))
    const box = panelRun.elements.get('bootstrap-prompt-box')!
    const area = panelRun.elements.get('bootstrap-prompt-textarea')!
    const notice = panelRun.elements.get('team-sync-notice')!
    assert.equal(box.classList.contains('hidden'), false)
    assert.equal(area.value, panelRun.clipboard[0])
    assert.equal(notice.textContent, '已复制 13 席建席指令到系统剪贴板，请直接粘贴到本机任意 Bot 对话框')
    assert.equal(notice.classList.contains('notice-green'), true)
    // Store switch clears and collapses the visible prompt box.
    panelRun.emit('sidebar.changed', {
      ...status,
      selectedStoreId: '22222222-2222-4222-8222-222222222222',
      activeStore: { storeId: '22222222-2222-4222-8222-222222222222', name: '第二店铺', platform: 'noon_ksa', region: 'SA' }
    })
    assert.equal(box.classList.contains('hidden'), true)
    assert.equal(area.value, '')
    // Re-open, then all seats become ready: box collapses and both creation buttons hide.
    panelRun.emit('sidebar.changed', status)
    await copyBtn.listeners.click?.()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(box.classList.contains('hidden'), false)
    const readyTeam = {
      ...missingTeam,
      localMatchedCount: 13,
      missingCount: 0,
      missingSeats: [],
      missingBots: [],
      allBotsMatched: true,
      allReady: true,
      mountedSkillCount: 13,
      staffLabel: '13 / 13 位本机已就绪',
      skillsLabel: '13 / 13 项技能已落盘挂载',
      readySummary: '13 / 13 位本机已就绪 · 13 / 13 项技能已落盘挂载'
    }
    panelRun.emit('sidebar.changed', { ...status, team: readyTeam })
    assert.equal(box.classList.contains('hidden'), true)
    assert.equal(area.value, '')
    assert.equal(copyBtn.classList.contains('hidden'), true)
    assert.equal(copyBtn.disabled, true)
    assert.equal(panelRun.elements.get('team-sync-bots-btn')?.classList.contains('hidden'), true)
  })

  test('reverse sync exposes visible candidate checkboxes, SOUL diff preview and sends only checked selection', async () => {
    const localChanges = {
      storeName: '示例店铺',
      localBotCount: 2,
      candidates: [
        {
          kind: 'soul_update',
          name: '大麦 CEO',
          slug: 'ceo',
          sameAsCloudSeat: true,
          soulBytes: 321,
          soulSha256: 'a'.repeat(64),
          cloudSha256: 'b'.repeat(64),
          skills: [{ slug: 'skill-a', bytes: 20, sha256: 'c'.repeat(64), status: 'modified', official: false }],
          selected: true
        },
        {
          kind: 'new_bot',
          name: '新成员',
          slug: 'custom-1',
          sameAsCloudSeat: false,
          soulBytes: 111,
          soulSha256: 'd'.repeat(64),
          cloudSha256: '',
          skills: [{ slug: 'skill-b', bytes: 10, sha256: 'e'.repeat(64), status: 'new', official: false }],
          selected: true
        }
      ],
      selectedBotNames: ['大麦 CEO', '新成员'],
      selectedSkillSlugs: ['skill-a', 'skill-b'],
      selectedCount: 4,
      counts: { newBots: 1, soulUpdates: 1, newSkills: 1, modifiedSkills: 1 },
      privacy: { clean: true, hits: [], label: '已通过隐私与密钥自检' },
      skipped: []
    }
    const status = baseStatus(missingTeam)
    status.localChanges = localChanges
    const { elements, requests } = await runPanel(status)
    const changesWrap = elements.get('local-changes-wrap')!
    assert.equal(changesWrap.classList.contains('hidden'), false)
    const candidateList = elements.get('local-changes-list')!
    assert.equal(candidateList.children.length, 2)
    const candidateInputs = candidateList.children.map((item) => item.children[0]!.children[0]!)
    assert.ok(candidateInputs.every((input) => input.type === 'checkbox' && input.checked === true))
    assert.match(candidateList.children[0]!.children[0]!.children[1]!.textContent, /大麦 CEO/)
    const diffWrap = elements.get('local-diff-wrap')!
    assert.equal(diffWrap.classList.contains('hidden'), true)
    await elements.get('local-diff-toggle')!.listeners.click?.()
    assert.equal(diffWrap.classList.contains('hidden'), false)
    const diffList = elements.get('local-diff-list')!
    assert.equal(diffList.children.length, 2)
    assert.match(diffList.children[0]!.children[0]!.textContent, /321 字节/)
    assert.match(diffList.children[0]!.children[0]!.textContent, /a{64}/)
    assert.match(diffList.children[0]!.children[1]!.textContent, /b{64}/)
    assert.match(diffList.children[1]!.children[1]!.textContent, /新增成员/)

    const firstSkillInput = candidateList.children[0]!.children[1]!.children[0]!.children[0]!.children[0]!
    firstSkillInput.checked = false
    firstSkillInput.listeners.change?.()
    candidateInputs[0]!.checked = false
    candidateInputs[0]!.listeners.change?.()
    const pushBtn = elements.get('push-local-btn')!
    assert.equal(pushBtn.disabled, false)
    await pushBtn.listeners.click?.()
    const pushed = requests.find((item) => item.name === 'team.pushLocalChanges')
    assert.deepEqual(JSON.parse(JSON.stringify(pushed?.input)), { selectedBotNames: ['新成员'], selectedSkillSlugs: ['skill-b'] })

    candidateInputs[1]!.checked = false
    candidateInputs[1]!.listeners.change?.()
    assert.equal(pushBtn.disabled, true)
    assert.match(elements.get('local-selection-summary')!.textContent, /已勾选 0 席 · 0 套 Skill/)
  })

  test('v0.4.2 default calm reuse card keeps local SOUL, opens inline overwrite confirm only on click, and requires confirmed:true', async () => {
    const diff = {
      name: '大麦 CEO',
      slug: 'ceo',
      localSha256: 'a'.repeat(64),
      cloudSha256: 'b'.repeat(64),
      localBytes: 99,
      cloudBytes: 120
    }
    const status = baseStatus({
      ...missingTeam,
      localMatchedCount: 13,
      missingCount: 0,
      missingBots: [],
      missingSeats: [],
      allBotsMatched: true,
      mountedSkillCount: 46,
      expectedSkillMountCount: 46,
      pendingSkillCount: 0,
      allReady: true
    })
    status.cloudTeam = { storeName: '示例店铺' }
    status.soulReuse = {
      matched: 13,
      enabledTotal: 13,
      localSoulPreserved: true,
      sameSource: false,
      diffCount: 1,
      diffNames: ['大麦 CEO'],
      summary: '已复用本机同名团队 13/13 席（本地 SOUL 已保留）',
      diffSummary: '差异席位（1 席本地 SOUL 与本店模板不同，已保留本地）：大麦 CEO'
    }
    status.soulReuseSummary = '已复用本机同名团队 13/13 席（本地 SOUL 已保留）'
    status.soulDiffSummary = '差异席位（1 席本地 SOUL 与本店模板不同，已保留本地）：大麦 CEO'
    status.soulDiffs = [diff]
    status.soulConflicts = []
    const resolved = baseStatus({
      ...missingTeam,
      localMatchedCount: 13,
      missingCount: 0,
      missingBots: [],
      missingSeats: [],
      allBotsMatched: true,
      mountedSkillCount: 46,
      expectedSkillMountCount: 46,
      pendingSkillCount: 0,
      allReady: true
    })
    resolved.cloudTeam = { storeName: '示例店铺' }
    resolved.soulReuse = {
      matched: 13,
      enabledTotal: 13,
      localSoulPreserved: true,
      sameSource: true,
      diffCount: 0,
      diffNames: [],
      summary: '已复用本机同名团队 13/13 席（本地 SOUL 已保留） · 与当前店铺 100% 同源',
      diffSummary: ''
    }
    resolved.soulReuseSummary = resolved.soulReuse.summary
    resolved.soulDiffSummary = ''
    resolved.soulDiffs = []
    resolved.hydration = {
      enabledSeats: 13,
      localMatched: 13,
      synced: 0,
      conflicts: 0,
      diffs: 0,
      missing: 0,
      keptLocal: 0,
      actions: [{ name: '大麦 CEO', slug: 'ceo', kind: 'unchanged', localSha256: 'b'.repeat(64), cloudSha256: 'b'.repeat(64) }],
      conflictsList: [],
      diffsList: [],
      skillHashes: [],
      notice: '本机 SOUL.md 与云端最新哈希一致'
    }
    const { elements, requests } = await runPanel(status, {
      'team.resolveSoulConflict': () => resolved
    })
    const card = elements.get('soul-reuse-panel')!
    assert.equal(card.classList.contains('hidden'), false)
    assert.equal(card.classList.contains('notice-amber'), false)
    assert.equal(elements.get('soul-reuse-summary')!.textContent, '已复用本机同名团队 13/13 席（本地 SOUL 已保留）')
    assert.equal(elements.get('soul-diff-summary')!.textContent, '差异席位（1 席本地 SOUL 与本店模板不同，已保留本地）：大麦 CEO')
    const actions = elements.get('soul-conflict-actions')!
    assert.equal(actions.children.length, 2)
    assert.equal(actions.children[0]!.textContent, '从当前店铺覆盖更新本机 SOUL')
    assert.equal(actions.children[1]!.textContent, '将本机差异配置反推至当前店铺')
    const confirmBox = elements.get('soul-overwrite-confirm-box')!
    assert.equal(confirmBox.classList.contains('hidden'), true)

    // First click only expands inline confirmation; zero overwrite RPC and zero write.
    await actions.children[0]!.listeners.click?.()
    assert.equal(requests.filter((item) => item.name === 'team.resolveSoulConflict').length, 0)
    assert.equal(confirmBox.classList.contains('hidden'), false)
    assert.equal(
      elements.get('soul-overwrite-confirm-text')!.textContent,
      '确认用当前店铺「示例店铺」配置覆盖本机 全部差异席位（1 席） 的 SOUL.md？覆盖前将自动备份原文件至 .SOUL.local.bak。'
    )
    assert.equal(elements.get('soul-overwrite-confirm-yes')!.textContent, '确认覆盖本机 SOUL（先备份 .bak）')
    assert.equal(elements.get('soul-overwrite-confirm-no')!.textContent, '取消')
    // Cancel hides the confirm box without any request.
    await elements.get('soul-overwrite-confirm-no')!.listeners.click?.()
    assert.equal(confirmBox.classList.contains('hidden'), true)
    assert.equal(requests.filter((item) => item.name === 'team.resolveSoulConflict').length, 0)

    // Re-open and confirm sends confirmed:true; response closes the diff summary cleanly.
    await actions.children[0]!.listeners.click?.()
    await elements.get('soul-overwrite-confirm-yes')!.listeners.click?.()
    const calls = requests.filter((item) => item.name === 'team.resolveSoulConflict')
    assert.equal(calls.length, 1)
    assert.deepEqual(JSON.parse(JSON.stringify(calls[0]!.input)), {
      scope: 'all',
      choice: 'use_cloud',
      confirmed: true
    })
    assert.equal(elements.get('hydration-notice')!.textContent, '已备份至 .SOUL.local.bak 并采用云端版本')
    assert.equal(elements.get('soul-reuse-summary')!.textContent, '已复用本机同名团队 13/13 席（本地 SOUL 已保留） · 与当前店铺 100% 同源')
    assert.equal(elements.get('soul-conflict-actions')!.children.length, 0)
    assert.equal(panel.includes('window.confirm'), false)
    assert.equal(panel.includes('window.alert'), false)
    assert.equal(panel.includes('window.prompt'), false)
  })

  test('store sync card shows full 1:1 injection alignment and hash details only when ready', async () => {
    const readyTeam = {
      ...missingTeam,
      localMatchedCount: 13,
      missingCount: 0,
      missingBots: [],
      allBotsMatched: true,
      mountedSkillCount: 21,
      expectedSkillMountCount: 21,
      allReady: true,
      staffLabel: '13 / 13 位本机已就绪',
      skillsLabel: '21 / 21 项技能已落盘挂载',
      readySummary: '13 / 13 位本机已就绪 · 21 / 21 项技能已落盘挂载',
      matchedBots: [{ slug: 'ceo', name: '大麦 CEO', purpose: '统筹', roleGroup: '统筹', skillSlugs: ['skill-a'] }]
    }
    const status = baseStatus(readyTeam)
    status.cloudTeam = {
      storeId: '11111111-1111-4111-8111-111111111111',
      storeName: '示例店铺',
      storeSlug: 'demo',
      packSlug: 'tts-us-13-standard',
      packVersion: '1.0.0',
      packName: '13 席标准包',
      seatCount: 13,
      allStoreBotNames: ['大麦 CEO'],
      generatedAt: '2026-12-27T00:00:00.000Z'
    }
    status.hydration = {
      enabledSeats: 13,
      localMatched: 13,
      synced: 13,
      conflicts: 0,
      missing: 0,
      keptLocal: 0,
      mountedSkills: 21,
      failedSkills: 0,
      actions: Array.from({ length: 13 }, (_, index) => {
        const sha = (index === 0 ? 'a' : String((index % 9) + 1)).repeat(64)
        return {
          name: index === 0 ? '大麦 CEO' : '席位' + String(index + 1),
          slug: index === 0 ? 'ceo' : 'seat-' + String(index + 1),
          kind: 'unchanged',
          localSha256: sha,
          cloudSha256: sha
        }
      }),
      conflictsList: [],
      skillHashes: [{ slug: 'skill-a', sha256: 'c'.repeat(64), seatCount: 7 }],
      notice: '本机 SOUL.md 与云端最新哈希一致'
    }
    const ready = await runPanel(status)
    assert.equal(ready.elements.get('store-ready-state')!.classList.contains('hidden'), false)
    assert.equal(ready.elements.get('store-ready-title')!.textContent, '灵魂与技能已完成 1:1 全量灌注（100% 同源）')
    assert.match(ready.elements.get('align-enabled-seats')!.textContent, /13 席/)
    assert.match(ready.elements.get('align-local-seats')!.textContent, /13\/13 席已建/)
    assert.match(ready.elements.get('align-soul-hashes')!.textContent, /13\/13 席 · 100% 同源/)
    assert.match(ready.elements.get('align-skill-hashes')!.textContent, /21 份技能文件已落盘/)
    const details = ready.elements.get('store-hash-details')!
    assert.equal(details.children.length, 14)
    assert.match(details.children[0]!.textContent, /SOUL 大麦 CEO · 云端 aaaaaaaaaaaa/)
    assert.match(details.children[0]!.textContent, /写后校验一致/)
    assert.match(details.children[13]!.textContent, /SKILL skill-a · cccccccccccc/)
    await ready.elements.get('hydrate-btn')!.listeners.click?.()
    const hydrateRequest = ready.requests.find((item) => item.name === 'team.hydrateSouls')
    assert.ok(hydrateRequest)
    assert.deepEqual(JSON.parse(JSON.stringify(hydrateRequest?.input)), { manualRecheck: true })
    assert.equal((panel.match(/重新校验云端最新 SOUL 与技能哈希/g) || []).length, 1)
    assert.equal(panel.includes('revalidate-hashes-btn'), false)

    const pendingStatus = baseStatus({ ...missingTeam, mountedSkillCount: 10, expectedSkillMountCount: 13 })
    pendingStatus.hydration = {
      enabledSeats: 13,
      localMatched: 12,
      synced: 0,
      conflicts: 0,
      missing: 1,
      keptLocal: 0,
      mountedSkills: 10,
      failedSkills: 0,
      actions: [{ name: '大麦-选品', slug: 'product', kind: 'missing', cloudSha256: 'b'.repeat(64) }],
      conflictsList: [],
      skillHashes: [],
      notice: ''
    }
    const pending = await runPanel(pendingStatus)
    assert.equal(pending.elements.get('store-ready-state')!.classList.contains('hidden'), true)
    assert.match(pending.elements.get('align-soul-hashes')!.textContent, /待对齐/)
    assert.match(pending.elements.get('align-skill-hashes')!.textContent, /10\/13 份技能文件已落盘/)
  })

  test('store alignment never fabricates green 100% proof without complete verified post-write hydration', async () => {
    const readyTeam = {
      ...missingTeam,
      localMatchedCount: 13,
      missingCount: 0,
      missingBots: [],
      allBotsMatched: true,
      mountedSkillCount: 21,
      expectedSkillMountCount: 21,
      allReady: true,
      staffLabel: '13 / 13 位本机已就绪',
      skillsLabel: '21 / 21 项技能已落盘挂载',
      readySummary: '13 / 13 位本机已就绪 · 21 / 21 项技能已落盘挂载',
      matchedBots: [{ slug: 'ceo', name: '大麦 CEO', purpose: '统筹', roleGroup: '统筹', skillSlugs: ['skill-a'] }]
    }
    const noHydration = baseStatus(readyTeam)
    const missingProof = await runPanel(noHydration)
    assert.equal(missingProof.elements.get('store-ready-state')!.classList.contains('hidden'), true)
    assert.equal(missingProof.elements.get('align-soul-hashes')!.textContent, '待校验')
    assert.equal(missingProof.elements.get('align-skill-hashes')!.textContent, '待校验')
    assert.equal(missingProof.elements.get('store-hash-details')!.children.length, 0)

    const mismatchedStatus = baseStatus(readyTeam)
    mismatchedStatus.hydration = {
      enabledSeats: 13,
      localMatched: 13,
      synced: 0,
      conflicts: 0,
      missing: 0,
      keptLocal: 0,
      mountedSkills: 21,
      failedSkills: 0,
      actions: Array.from({ length: 13 }, (_, index) => ({
        name: index === 0 ? '大麦 CEO' : '席位' + String(index + 1),
        slug: index === 0 ? 'ceo' : 'seat-' + String(index + 1),
        kind: index === 0 ? 'updated' : 'unchanged',
        localSha256: index === 0 ? 'a'.repeat(64) : 'b'.repeat(64),
        previousLocalSha256: index === 0 ? 'c'.repeat(64) : undefined,
        cloudSha256: 'b'.repeat(64)
      })),
      conflictsList: [],
      skillHashes: [{ slug: 'skill-a', sha256: 'c'.repeat(64), seatCount: 7 }],
      notice: ''
    }
    const mismatched = await runPanel(mismatchedStatus)
    assert.equal(mismatched.elements.get('store-ready-state')!.classList.contains('hidden'), true)
    assert.match(mismatched.elements.get('align-soul-hashes')!.textContent, /12\/13 席 · 待对齐/)
    assert.equal(mismatched.elements.get('store-hash-details')!.children.length, 0)

    const keptStatus = baseStatus(readyTeam)
    keptStatus.hydration = {
      ...mismatchedStatus.hydration,
      conflicts: 0,
      keptLocal: 1,
      actions: [
        ...Array.from({ length: 12 }, (_, index) => ({
          name: '席位' + String(index + 1),
          slug: 'seat-' + String(index + 1),
          kind: 'unchanged',
          localSha256: 'b'.repeat(64),
          cloudSha256: 'b'.repeat(64)
        })),
        { name: '大麦 CEO', slug: 'ceo', kind: 'kept_local', localSha256: 'a'.repeat(64), cloudSha256: 'b'.repeat(64) }
      ]
    }
    const kept = await runPanel(keptStatus)
    assert.equal(kept.elements.get('store-ready-state')!.classList.contains('hidden'), true)
    assert.match(kept.elements.get('align-soul-hashes')!.textContent, /12\/13 席 · 待对齐/)
  })

  test('market publish card is ordered directly below cloud-bar and above team/store sync cards, hidden unless platform publisher', async () => {
    const cloudAt = panel.indexOf('id="cloud-bar"')
    const marketAt = panel.indexOf('id="market-publish-card"')
    const loginAt = panel.indexOf('id="login-card"')
    const sessionAt = panel.indexOf('id="session-card"')
    const teamAt = panel.indexOf('id="team-sync-card"')
    const storeAt = panel.indexOf('id="store-sync-card"')
    assert.ok(cloudAt > 0 && marketAt > cloudAt && marketAt < loginAt && marketAt < sessionAt && marketAt < teamAt && teamAt < storeAt)
    const allowed = baseStatus(missingTeam)
    allowed.canPublishOfficialMarket = true
    const visibleRun = await runPanel(allowed)
    assert.equal(visibleRun.elements.get('market-publish-card')!.classList.contains('hidden'), false)
    const ordinary = baseStatus(missingTeam)
    ordinary.canPublishOfficialMarket = false
    const hiddenRun = await runPanel(ordinary)
    assert.equal(hiddenRun.elements.get('market-publish-card')!.classList.contains('hidden'), true)
  })

  test('skill alignment uses team.mountedSkillCount only: 51/52 stays amber and zero-rewrite 47/47 turns green', async () => {
    const baseReadyTeam = {
      ...missingTeam,
      localMatchedCount: 13,
      missingCount: 0,
      missingBots: [],
      allBotsMatched: true,
      mountedSkillCount: 51,
      expectedSkillMountCount: 52,
      allReady: false,
      staffLabel: '13 / 13 位本机已就绪',
      skillsLabel: '已挂载 51 / 52 项（待补挂）',
      readySummary: '13 / 13 位本机已就绪 · 已挂载 51 / 52 项（待补挂）'
    }
    const verifiedActions = Array.from({ length: 13 }, (_, index) => ({
      name: index === 0 ? '大麦 CEO' : '席位' + String(index + 1),
      slug: index === 0 ? 'ceo' : 'seat-' + String(index + 1),
      kind: 'unchanged',
      localSha256: 'a'.repeat(64),
      cloudSha256: 'a'.repeat(64)
    }))
    const pendingStatus = baseStatus(baseReadyTeam)
    pendingStatus.hydration = {
      enabledSeats: 13,
      localMatched: 13,
      synced: 52,
      conflicts: 0,
      missing: 0,
      keptLocal: 0,
      mountedSkillFiles: 52,
      mountedSkills: 52,
      failedSkills: 0,
      actions: verifiedActions,
      conflictsList: [],
      skillHashes: [{ slug: 'skill-a', sha256: 'c'.repeat(64), seatCount: 7 }],
      notice: ''
    }
    const pending = await runPanel(pendingStatus)
    assert.equal(pending.elements.get('store-ready-state')!.classList.contains('hidden'), true)
    assert.match(pending.elements.get('align-soul-hashes')!.textContent, /13\/13 席 · 席位摘要一致/)
    assert.doesNotMatch(pending.elements.get('align-soul-hashes')!.textContent, /100% 同源/)
    assert.match(pending.elements.get('align-skill-hashes')!.textContent, /51\/52 份技能文件已落盘（待补挂）/)
    assert.equal(pending.elements.get('store-hash-details')!.children.length, 0)

    const rewriteZeroTeam = {
      ...missingTeam,
      localMatchedCount: 13,
      missingCount: 0,
      missingBots: [],
      allBotsMatched: true,
      mountedSkillCount: 47,
      expectedSkillMountCount: 47,
      allReady: true,
      staffLabel: '13 / 13 位本机已就绪',
      skillsLabel: '47 / 47 项技能已落盘挂载',
      readySummary: '13 / 13 位本机已就绪 · 47 / 47 项技能已落盘挂载'
    }
    const zeroRewriteStatus = baseStatus(rewriteZeroTeam)
    zeroRewriteStatus.hydration = {
      enabledSeats: 13,
      localMatched: 13,
      synced: 0,
      conflicts: 0,
      missing: 0,
      keptLocal: 0,
      mountedSkillFiles: 0,
      mountedSkills: 0,
      failedSkills: 0,
      actions: verifiedActions,
      conflictsList: [],
      skillHashes: [{ slug: 'skill-a', sha256: 'c'.repeat(64), seatCount: 7 }],
      notice: '本机 SOUL.md 与云端最新哈希一致'
    }
    const zeroRewrite = await runPanel(zeroRewriteStatus)
    assert.equal(zeroRewrite.elements.get('store-ready-state')!.classList.contains('hidden'), false)
    assert.match(zeroRewrite.elements.get('align-skill-hashes')!.textContent, /47 份技能文件已落盘/)
    assert.match(zeroRewrite.elements.get('align-soul-hashes')!.textContent, /13\/13 席 · 100% 同源/)
  })

  test('reverse sync shows the structured bot_quota_exceeded server message instead of a generic rejection', async () => {
    const status = baseStatus(missingTeam)
    status.localChanges = {
      storeName: '示例店铺',
      localBotCount: 1,
      candidates: [{
        kind: 'new_bot', name: '新成员', slug: 'custom-1', sameAsCloudSeat: false,
        soulBytes: 111, soulSha256: 'd'.repeat(64), cloudSha256: '', skills: [], selected: true
      }],
      selectedBotNames: ['新成员'], selectedSkillSlugs: [], selectedCount: 1,
      counts: { newBots: 1, soulUpdates: 0, newSkills: 0, modifiedSkills: 0 },
      privacy: { clean: true, hits: [], label: '已通过' }, skipped: []
    }
    const quotaError = Object.assign(
      new Error('当前套餐已购 Bots 席位配额已满，请先停用其他席位或升级席位配额。'),
      { code: 'bot_quota_exceeded' }
    )
    const { elements } = await runPanel(status, {
      'team.pushLocalChanges': () => { throw quotaError }
    })
    await elements.get('push-local-btn')!.listeners.click?.()
    assert.equal(
      elements.get('reverse-sync-notice')!.textContent,
      '当前套餐已购 Bots 席位配额已满，请先停用其他席位或升级席位配额。'
    )
    assert.doesNotMatch(elements.get('reverse-sync-notice')!.textContent, /请求被拒绝/)
  })

  test('v0.4.2 13-seat calm reuse panel keeps exactly one global 2-button group with calm diff summary and single-seat switching', async () => {
    const names = [
      '大麦 CEO',
      '大麦-选品商品',
      '大麦-流量内容',
      '大麦-达人BD与竞品',
      '大麦-内容编剧',
      '大麦-视觉生成',
      '大麦-后期质检',
      '大麦-广告投流',
      '大麦-客服口碑',
      '大麦-客户经理',
      '大秘 CEO助理',
      '大麦-HR',
      '大麦-战略参谋部'
    ]
    const diffs = names.map((name, index) => ({
      name,
      slug: 'seat-' + String(index + 1),
      localSha256: String((index % 9) + 1).repeat(64),
      cloudSha256: 'f'.repeat(64),
      localBytes: 100 + index,
      cloudBytes: 200 + index
    }))
    const team = {
      ...missingTeam,
      localMatchedCount: 13,
      missingCount: 0,
      missingBots: [],
      missingSeats: [],
      allBotsMatched: true,
      mountedSkillCount: 25,
      expectedSkillMountCount: 46,
      pendingSkillCount: 21,
      allReady: false,
      staffLabel: '13 / 13 位本机已就位',
      skillsLabel: '已挂载 25 / 46 项（待补挂）'
    }
    const status = baseStatus(team)
    status.cloudTeam = { storeName: '示例店铺' }
    status.soulReuse = {
      matched: 13,
      enabledTotal: 13,
      localSoulPreserved: true,
      sameSource: false,
      diffCount: 13,
      diffNames: names,
      summary: '已复用本机同名团队 13/13 席（本地 SOUL 已保留）',
      diffSummary: '差异席位（13 席本地 SOUL 与本店模板不同，已保留本地）：大麦 CEO、大麦-选品商品、大麦-流量内容 等 13 席'
    }
    status.soulReuseSummary = status.soulReuse.summary
    status.soulDiffSummary = status.soulReuse.diffSummary
    status.soulDiffs = diffs
    status.soulConflicts = []
    status.hydration = {
      enabledSeats: 13,
      localMatched: 13,
      synced: 0,
      conflicts: 0,
      diffs: 13,
      missing: 0,
      keptLocal: 13,
      mountedSkills: 25,
      failedSkills: 0,
      pendingSkillCount: 21,
      actions: diffs.map((diff) => ({
        name: diff.name,
        slug: diff.slug,
        kind: 'kept_local',
        localSha256: diff.localSha256,
        cloudSha256: diff.cloudSha256
      })),
      conflictsList: [],
      diffsList: diffs,
      skillHashes: [],
      notice: '已复用本机同名团队 13/13 席（本地 SOUL 已保留）'
    }
    const { elements, requests } = await runPanel(status)
    assert.equal(elements.get('soul-reuse-panel')!.classList.contains('hidden'), false)
    assert.equal(elements.get('soul-reuse-summary')!.textContent, '已复用本机同名团队 13/13 席（本地 SOUL 已保留）')
    assert.equal(
      elements.get('soul-diff-summary')!.textContent,
      '差异席位（13 席本地 SOUL 与本店模板不同，已保留本地）：大麦 CEO、大麦-选品商品、大麦-流量内容 等 13 席'
    )
    const actions = elements.get('soul-conflict-actions')!
    assert.equal(actions.children.length, 2)
    assert.equal(actions.children[0]!.textContent, '从当前店铺覆盖更新本机 SOUL')
    assert.equal(actions.children[1]!.textContent, '将本机差异配置反推至当前店铺')
    assert.equal(elements.get('conflict-detail-summary')!.textContent, '查看全部 13 席差异明细 / 切换单席操作（可选）')
    const detailList = elements.get('conflict-detail-list')!
    assert.equal(detailList.children.length, 13)
    for (let index = 0; index < names.length; index += 1) {
      assert.match(detailList.children[index]!.textContent, new RegExp(names[index]!))
      assert.match(detailList.children[index]!.textContent, /本地 [a-f0-9]{12}… \/ 云端 ffffffffffff…/)
    }
    const select = elements.get('conflict-target-select')!
    assert.equal(select.children.length, 14)
    assert.equal(select.children[0]!.value, '__ALL__')
    assert.equal(select.children[0]!.textContent, '全部差异席位（13 席 · 批量）')
    assert.equal(select.children[1]!.value, '大麦 CEO')
    assert.equal(select.children[1]!.textContent, '切换单席：大麦 CEO')
    assert.equal(select.value, '__ALL__')
    const pendingBtn = elements.get('complete-pending-skills-btn')!
    assert.equal(pendingBtn.classList.contains('hidden'), false)
    assert.equal(pendingBtn.textContent, '一键补齐待挂只读技能（21 份）')

    // Single-seat selection reuses the same single group and swaps only the overwrite label.
    select.value = '大麦-流量内容'
    select.listeners.change?.()
    assert.equal(actions.children.length, 2)
    assert.equal(actions.children[0]!.textContent, '从当前店铺覆盖此席 SOUL')
    assert.equal(actions.children[1]!.textContent, '将本机差异配置反推至当前店铺')

    // Inline confirm carries the single-seat target.
    await actions.children[0]!.listeners.click?.()
    assert.equal(
      elements.get('soul-overwrite-confirm-text')!.textContent,
      '确认用当前店铺「示例店铺」配置覆盖本机 大麦-流量内容 的 SOUL.md？覆盖前将自动备份原文件至 .SOUL.local.bak。'
    )
    await elements.get('soul-overwrite-confirm-no')!.listeners.click?.()

    // Collapsing details resets to __ALL__ and standard batch labels.
    const drawer = elements.get('conflict-detail-drawer')!
    drawer.open = false
    drawer.listeners.toggle?.()
    assert.equal(select.value, '__ALL__')
    assert.equal(actions.children.length, 2)
    assert.equal(actions.children[0]!.textContent, '从当前店铺覆盖更新本机 SOUL')
    assert.equal(actions.children[1]!.textContent, '将本机差异配置反推至当前店铺')

    // Single-seat push uses scope=single plus the selected seat.
    select.value = '大麦-流量内容'
    select.listeners.change?.()
    await actions.children[1]!.listeners.click?.()
    const singlePush = requests.find((item) => item.name === 'team.resolveSoulConflict')
    assert.deepEqual(JSON.parse(JSON.stringify(singlePush?.input)), {
      scope: 'single',
      name: '大麦-流量内容',
      choice: 'push_local'
    })
    assert.equal(select.value, '__ALL__')
    assert.equal(actions.children.length, 2)

    await pendingBtn.listeners.click?.()
    assert.equal(requests.some((item) => item.name === 'team.mountSkills'), true)

    // Entire panel DOM has exactly one shared action group; never per-seat button loops.
    assert.equal((panel.match(/id="soul-conflict-actions"/g) ?? []).length, 1)
    assert.equal((panel.match(/id="soul-overwrite-confirm-box"/g) ?? []).length, 1)
    assert.equal(panel.includes('notice-amber hidden" id="soul-conflict-wrap"'), false)
  })

  test('v0.4.2 calm reuse names fall back to readable names and zero-diff state renders zero action buttons', async () => {
    const fallbackStatus = baseStatus(missingTeam)
    fallbackStatus.soulDiffs = [
      { name: '', orcaBotName: '', slug: 'nameless-seat', localSha256: 'a'.repeat(64), cloudSha256: 'b'.repeat(64) },
      { name: '   ', localSha256: 'c'.repeat(64), cloudSha256: 'd'.repeat(64) }
    ]
    fallbackStatus.soulReuse = {
      matched: 13,
      enabledTotal: 13,
      localSoulPreserved: true,
      sameSource: false,
      diffCount: 2,
      diffNames: [],
      summary: '已复用本机同名团队 13/13 席（本地 SOUL 已保留）',
      diffSummary: ''
    }
    const fallback = await runPanel(fallbackStatus)
    assert.equal(fallback.elements.get('soul-reuse-panel')!.classList.contains('hidden'), false)
    assert.equal(
      fallback.elements.get('soul-diff-summary')!.textContent,
      '差异席位（2 席本地 SOUL 与本店模板不同，已保留本地）：nameless-seat、席位 2'
    )
    assert.equal(fallback.elements.get('soul-conflict-actions')!.children.length, 2)

    const zeroStatus = baseStatus({
      ...missingTeam,
      localMatchedCount: 13,
      missingCount: 0,
      missingBots: [],
      missingSeats: [],
      allBotsMatched: true,
      mountedSkillCount: 46,
      expectedSkillMountCount: 46,
      pendingSkillCount: 0,
      allReady: true
    })
    zeroStatus.soulReuse = {
      matched: 13,
      enabledTotal: 13,
      localSoulPreserved: true,
      sameSource: true,
      diffCount: 0,
      diffNames: [],
      summary: '已复用本机同名团队 13/13 席（本地 SOUL 已保留） · 与当前店铺 100% 同源',
      diffSummary: ''
    }
    zeroStatus.soulReuseSummary = zeroStatus.soulReuse.summary
    zeroStatus.soulDiffs = []
    zeroStatus.soulConflicts = []
    const zero = await runPanel(zeroStatus)
    assert.equal(zero.elements.get('soul-reuse-panel')!.classList.contains('hidden'), false)
    assert.equal(
      zero.elements.get('soul-reuse-summary')!.textContent,
      '已复用本机同名团队 13/13 席（本地 SOUL 已保留） · 与当前店铺 100% 同源'
    )
    assert.equal(zero.elements.get('soul-conflict-actions')!.children.length, 0)
    assert.equal(zero.elements.get('complete-pending-skills-btn')!.classList.contains('hidden'), true)
    assert.equal(zero.elements.get('team-sync-bots-btn')!.classList.contains('hidden'), true)
  })
  test('connected session shows the active store context line for dynamic routing', async () => {
    const status = baseStatus(missingTeam)
    status.connected = true
    status.activeStore = {
      storeId: '11111111-1111-4111-8111-111111111111',
      name: 'Global Store US',
      platform: 'tiktok_us',
      region: 'US',
      currency: 'USD',
      timezone: 'America/Los_Angeles'
    }
    const connected = await runPanel(status)
    const line = connected.elements.get('active-store-context')!
    assert.equal(line.classList.contains('hidden'), false)
    assert.equal(line.textContent, '当前接单店铺：Global Store US（US）')

    const offline = baseStatus(missingTeam)
    offline.connected = false
    delete offline.activeStore
    const disconnected = await runPanel(offline)
    assert.equal(disconnected.elements.get('active-store-context')!.classList.contains('hidden'), false)
    assert.equal(disconnected.elements.get('active-store-context')!.textContent, '当前接单店铺：暂无')
  })
})
