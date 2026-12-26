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
  const request = async (name: string, input: unknown) => {
    requests.push({ name, input })
    const responder = responses[name]
    if (responder) return responder(input)
    return status
  }
  const document = {
    getElementById: getElement,
    createElement: () => makeElement(''),
    execCommand: () => false
  }
  const orca = {
    plugin: {
      on() {},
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
  return { elements, requests, getElement, request, clipboard }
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
})
