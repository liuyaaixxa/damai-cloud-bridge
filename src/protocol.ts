// Panel <-> worker contract. Cloud wire types follow the shared bridge protocol.
export {}

export type SidebarStore = {
  storeId: string
  name: string
}

export type SidebarAccount = {
  profileId: string
  label: string
  enterpriseName: string
  cloudUrl: string
  cloudPort: string
  pilotStoreSlug: string
  selectedStoreId: string
  nodeId: string
}

export type SidebarStatus = {
  loggedIn: boolean
  pairingPending: boolean
  /** The 8-character pairing code while a pairing is pending; empty otherwise. */
  pairingCode: string
  /** The cloud origin currently in effect (active saved account, pairing target, or Settings). */
  cloudUrl: string
  /** Default public SaaS origin, offered as the prefilled target cloud URL. */
  defaultCloudUrl: string
  /** Masked saved accounts; never includes node tokens. */
  savedAccounts: SidebarAccount[]
  activeProfileId: string
  activeProfileLabel: string
  addingAccount: boolean
  pairingCloudUrl: string
  enterpriseName: string
  storeLabel: string
  stores: SidebarStore[]
  selectedStoreId: string
  connected: boolean
  reconnecting: boolean
  lastSyncLabel: string
  staffReady: string
  skillsReady: string
  knowledgeReady: string
  pendingApprovalId: string
  reviewEnabled: boolean
  secretsReady: boolean
  message: string
  cloudBotCount?: number
  localBotCount?: number
  localMatchedCount?: number
  missingCount?: number
  expectedSkillMountCount?: number
  mountedSkillCount?: number
  pendingSkillCount?: number
  teamInspection?: unknown
  missingBots?: { slug: string; name: string; purpose: string; roleGroup: string; skillSlugs: string[]; watches?: string; does?: string; reports?: string }[]
  missingSeats?: string[]
  activeStore?: {
    storeId: string
    name: string
    platform: string
    region: string
    currency: string
    timezone: string
  } | null
  soulReuse?: {
    matched: number
    enabledTotal: number
    localSoulPreserved: boolean
    sameSource: boolean
    diffCount: number
    diffNames: string[]
    summary: string
    diffSummary: string
  }
  soulReuseSummary?: string
  soulDiffSummary?: string
  soulDiffs?: unknown
  agentOptions?: { id: string; label: string; available: boolean }[]
  selectedAgent?: string
  zeroBotGuide?: {
    mode: 'zero_bot_guide'
    firstSeat: { name: string; purpose: string }
    copyPrompt: string
    filePath: string
    message: string
  } | null
  teamReadySummary?: string
  copyPrompt?: string
  focused?: boolean
  chatId?: string
  ceoSeatReady?: boolean
  mode?: string
  bootstrapBot?: string
  delivered?: boolean
  commandLines?: string[]
  commandLineCount?: number
  teamSync?: unknown
  teamMount?: unknown
  team?: {
    cloudBotCount: number
    enabledTotal?: number
    localBotCount: number
    localMatchedCount: number
    missingCount: number
    missingSeats?: string[]
    expectedSkillMountCount: number
    mountedSkillCount: number
    pendingSkillCount?: number
    matchedBots: { slug: string; name: string; purpose: string; roleGroup: string; skillSlugs: string[] }[]
    missingBots: { slug: string; name: string; purpose: string; roleGroup: string; skillSlugs: string[]; watches?: string; does?: string; reports?: string }[]
    agentOptions: { id: string; label: string; available: boolean }[]
    selectedAgent: string
    zeroBotGuide: SidebarStatus['zeroBotGuide']
    copyPrompt?: string
    notice: string
    allBotsMatched: boolean
    allReady: boolean
    ceoSeatReady: boolean
    staffLabel: string
    skillsLabel: string
    readySummary: string
  }
  canPublishOfficialMarket?: boolean
  marketInspect?: unknown
  marketPublish?: unknown
  localPush?: unknown
  localChanges?: unknown
  hydration?: unknown
  soulConflicts?: unknown
  cloudTeam?: {
    storeId: string
    storeName: string
    storeSlug: string
    packSlug: string
    packVersion: string
    packName: string
    seatCount: number
    allStoreBotNames: string[]
    generatedAt: string
  } | null
}

export type JumpTarget = {
  url: string
}

export type CopyBootstrapPromptResult = {
  ok: boolean
  copied: boolean
  missingCount: number
  promptText: string
  message: string
}

export type CopyTextResult = {
  ok: boolean
  copied: boolean
  message: string
}

declare module 'orca' {
  interface PluginRequests {
    'sidebar.status': { output: SidebarStatus }
    'login.start': { input: { cloudUrl?: string; addAccount?: boolean }; output: JumpTarget & { userCode: string; openExternal: boolean } }
    'login.poll': { output: SidebarStatus }
    'auth.reset': { output: SidebarStatus }
    'account.switch': { input: { profileId: string }; output: SidebarStatus }
    'account.beginAdd': { output: SidebarStatus }
    'account.cancelAdd': { output: SidebarStatus }
    'account.remove': { output: SidebarStatus }
    'review.open': { input: { approvalId: string }; output: JumpTarget }
    'sync.connect': { input: { storeId?: string }; output: SidebarStatus }
    'sync.disconnect': { output: SidebarStatus }
    'store.select': { input: { storeId: string }; output: SidebarStatus }
    'team.inspect': { input?: Record<string, never>; output: SidebarStatus }
    'team.copyBootstrapPrompt': { input?: { selectedAgent?: string; agent?: string }; output: CopyBootstrapPromptResult }
    'team.syncBots': { input: { selectedAgent: string }; output: SidebarStatus }
    'ui.copyText': { input: { text: string }; output: CopyTextResult }
    'team.mountSkills': { input?: Record<string, never>; output: SidebarStatus }
    'team.stopWatch': { input?: Record<string, never>; output: SidebarStatus }
    'market.inspectLocal': { input?: Record<string, never>; output: SidebarStatus }
    'market.publishFromLocal': { input?: { version?: string }; output: SidebarStatus }
    'team.inspectLocalChanges': { input?: Record<string, never>; output: SidebarStatus }
    'team.pushLocalChanges': { input?: { storeId?: string; selectedBotNames?: string[]; selectedSkillSlugs?: string[] }; output: SidebarStatus }
    'team.hydrateSouls': { input?: { manualRecheck?: boolean; resetDismissed?: boolean }; output: SidebarStatus }
    'team.resolveSoulConflict': {
      input: {
        name?: string
        botName?: string
        orcaBotName?: string
        scope?: 'all' | 'single' | 'selected' | 'subset' | 'batch'
        botNames?: string[]
        choice: 'use_cloud' | 'push_local' | 'keep_local'
        confirmed?: boolean
        resolution?: 'use_cloud' | 'backup_and_use_cloud' | 'push_local' | 'keep_local' | 'keepLocal' | 'preserve_local'
      }
      output: SidebarStatus
    }
    'team.resolveSoulConflicts': {
      input: {
        name?: string
        botName?: string
        orcaBotName?: string
        scope?: 'all' | 'single' | 'selected' | 'subset' | 'batch'
        botNames?: string[]
        choice: 'use_cloud' | 'push_local' | 'keep_local'
        confirmed?: boolean
        resolution?: 'use_cloud' | 'backup_and_use_cloud' | 'push_local' | 'keep_local' | 'keepLocal' | 'preserve_local'
      }
      output: SidebarStatus
    }
  }
  interface PluginPanelEvents {
    'sidebar.changed': SidebarStatus
  }
}
