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
  const request = async (name: string, input: unknown) => {
    requests.push({ name, input })
    const responder = responses[name]
    if (responder) return responder(input)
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

  test('conflict panel exposes keep_local with zero upload and preserves cloud backup option', async () => {
    const conflict = {
      name: '大麦 CEO',
      slug: 'ceo',
      localSha256: 'a'.repeat(64),
      cloudSha256: 'b'.repeat(64),
      localBytes: 99,
      cloudBytes: 120
    }
    const status = baseStatus(missingTeam)
    status.soulConflicts = [conflict]
    status.hydration = {
      enabledSeats: 13,
      localMatched: 13,
      synced: 0,
      conflicts: 1,
      missing: 0,
      keptLocal: 0,
      mountedSkills: 21,
      failedSkills: 0,
      actions: [{ name: '大麦 CEO', slug: 'ceo', kind: 'conflict', localSha256: conflict.localSha256, cloudSha256: conflict.cloudSha256 }],
      conflictsList: [conflict],
      skillHashes: [],
      notice: '检测到 1 席冲突'
    }
    const keptStatus = baseStatus(missingTeam)
    keptStatus.hydration = {
      ...status.hydration,
      synced: 0,
      conflicts: 0,
      keptLocal: 1,
      actions: [{ name: '大麦 CEO', slug: 'ceo', kind: 'kept_local', localSha256: conflict.localSha256, cloudSha256: conflict.cloudSha256 }],
      conflictsList: [],
      notice: '已保留本地 SOUL.md 修改暂不上云：大麦 CEO'
    }
    const { elements, requests } = await runPanel(status, {
      'team.resolveSoulConflict': () => keptStatus
    })
    assert.equal(elements.get('soul-conflict-wrap')!.classList.contains('hidden'), false)
    const buttons = elements.get('soul-conflict-actions')!.children
    assert.equal(buttons.length, 3)
    assert.equal(buttons[0]!.textContent, '保留本地修改（暂不上云）')
    assert.match(buttons[1]!.textContent || '', /采用云端版/)
    assert.match(buttons[2]!.textContent || '', /反推本地上云/)
    await buttons[0]!.listeners.click?.()
    assert.deepEqual(JSON.parse(JSON.stringify(requests.find((item) => item.name === 'team.resolveSoulConflict')?.input)), { name: '大麦 CEO', choice: 'keep_local' })
    assert.equal(requests.some((item) => item.name === 'team.pushLocalChanges'), false)
    assert.equal(elements.get('hydration-notice')!.textContent, '已保留本地版本，未上传云端')
    assert.doesNotMatch(elements.get('reverse-sync-notice')!.textContent, /已同步至当前店铺空间/)
    assert.equal(JSON.stringify(keptStatus).includes('localPush'), false)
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
    assert.ok(ready.requests.some((item) => item.name === 'team.hydrateSouls'))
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
})
