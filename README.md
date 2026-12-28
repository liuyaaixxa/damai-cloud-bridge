# 超级达麦云桥接（damai-cloud-bridge）

Orca 桌面客户端的侧栏插件（v0.4.2）。纯客户端运行，默认直连公网云端 **https://damai.fckvip.cn**，安装后无需进入 Settings 填写地址即可开始企业账号配对与团队同步；同一台电脑可记住多个云端账号空间并一键秒切。

- 仓库：https://github.com/liuyaaixxa/damai-cloud-bridge
- 主页：https://damai.fckvip.cn
- 许可：MIT

## 功能特性

- **v0.4.2 两项紧急根治（云桥 v0.4.2）**：
  - **P0 幽灵 Bot 目录零误判**：全插件收敛到唯一本机存活 Bot 真值源（`orca bot list --environment local --json` 或官方文本兜底去除远端配对条目后的活跃注册表 ∩ `~/.orca/bots/*/bot.json` 精确 `id` 交集）；Orca 界面删除 Bot 后残留的磁盘幽灵目录被 100% 静默忽略，席位盘点、SOUL 哈希/复用、SKILL 挂载、冲突检测、反向同步、市场发布、CEO 任务路由与发信临时终端均只命中真实存活目录；同名多目录碰撞按活跃 UUID 精确锁定存活目录；`orca bot list` 异常失败进入 `localRegistryError` 保守只读告警态并硬拒绝全部写盘/投递/发布动作，`rc===0` 合法空列表则正常引导建席。
  - **P1 全局代理慢网容错**：所有云端 HTTPS 请求默认超时提升至 `20_000ms`，只读与幂等请求（GET、`login.start`/`login.poll`、团队配置拉取、心跳）超时自动退避 `800ms` 重试 `1` 次，最终超时统一归一化为中文诊断 `连接云端超时（请检查本机系统代理如 10808 节点延迟后重试）`，彻底取代裸英文超时文案。
- **五大核心产品铁律与命令行安全加固**：
  - **同名 Bot 绝不重复新增**：先以本机活跃 Bot 注册表交集 `~/.orca/bots/*/bot.json` 的精确 `id`（并去首尾空格对齐名称）确认存活席位；本机已存在同名席位时 `team.syncBots` 硬拦截返回 `commandLines=[]`（零终端唤起、零提案卡），仅当当前激活店铺启用了本机完全不存在的新席位且用户主动点击「补建缺失席位」时才仅对缺失席位发起创建。
  - **切号/切店默认静默复用本机同名团队**：连接、重连、`account.switch`、`store.select` 默认 100% 保留本地非空 `SOUL.md`（绝不由旧哈希静默覆盖），面板以平静清爽卡展示 `已复用本机同名团队 X/Y 席（本地 SOUL 已保留）` 与 1 行差异摘要；仅新席位本地 SOUL 缺失/空白桩时自动写入云端版本；保留本地期间仍自动补齐缺失的官方只读 `SKILL.md`（旧哈希先备份 `.SKILL.local.bak`）。
  - **全局唯一 1 组次级按钮与内联二次确认**：可选折叠明细 `查看全部 N 席差异明细 / 切换单席操作（可选）`，复用同一组最多 2 个按钮（`从当前店铺覆盖更新本机 SOUL` / `将本机差异配置反推至当前店铺`）；覆盖操作必须先展开 `#soul-overwrite-confirm-box` 并在确认按钮传 `confirmed: true`，后端双重校验，未确认 RPC 一律以 `confirmation_required` 拒绝且零写盘；确认后先原子备份 `.SOUL.local.bak`、写后 sha256 校验并补齐只读技能。
  - **权限分界与本地 Bot 安全红线**：仅平台授权账号可见金色官方市场发布卡，普通客户物理隐藏且后端 403 `market_publish_forbidden` 零落库；停用/裁剪席位只代表当前不启用/不派发，云桥任何情况下绝不物理删除或移动本机 `~/.orca/bots/*`。
  - **Dynamic Store Task Routing**：切换账号/店铺瞬间递增连接代数、断开旧店 WSS 并清空旧店待派发缓存；跨店 WSS 任务帧与拉取待办一律按当前激活 `storeId` 硬围栏丢弃，仅派发当前店铺任务；下发给 `bot:大麦 CEO` 的 `--subject` 与 `--body-file` 顶部强制注入当前接单店铺名称/store_id/平台站点三元上下文，面板连接态同步展示 `当前接单店铺：名称（region）`。
  - **统一 argv 元字符净化**：`--subject` 等人类可读文本先将半角括号转为全角并剥离一切 shell 元字符与控制字符；`--to` / `--bot` 目标引用对含空格或特殊字符的 Bot 名自动回退到纯 UUID；`--body-file` 临时路径仅含 `[A-Za-z0-9._/-]`（目录 0700、文件 0600、`finally` 必清理），正文绝不通过 `--body` 进入 argv。
  - **一键同步云端 Bots 团队**：面板实时核对本机 Orca `bot list` 与 `~/.orca/bots/*/bot.json` 真实席位，诚实显示「本机已就位 X / 13 席」；选择本机可用引擎后经 `--chat new` 全新会话向本机引导 Bot 投递官方 `orca bot create --offer` 建席卡片并自动聚焦新会话（空白机提供 0700/0600 引导文件与一键复制指令，无死胡同）。
  - **只读 SKILL.md 自动校验落盘**：逐项通过 slug/只读、256KiB、SHA-256、YAML frontmatter、`lstat`+`realpath` 边界与同目录原子写盘六道门禁，挂载到 `~/.orca/bots/<botDir>/skills/<slug>/SKILL.md`；绝不改写 `bot.json`、`SOUL.md` 等宿主受管文件。
  - **动态感知新增授权店铺**：心跳与快照响应携带最新 `allowedStores`，新增店铺自动增量 bootstrap 并即时刷新右侧栏 `<select id="store">`，无需重新配对；店铺范围变更即时生效。
  - **上线三保险自动补领（Auto-claim on Connect）**：① 启动/新配对/切账号首拉 `bootstrap_autoclaim`；② WS `sync.snapshot` 探测到 `queuedHint > 0` 触发 `reconnect_autoclaim`；③ 45s 心跳 `queuedTaskCount > 0` 兜底 `heartbeat_autoclaim`；全离线锁队任务上线后自动排空，零漏单、零人工重发。
  - **统一本地「大麦 CEO」统筹协调器**：白名单 `execFile` 唤醒本地 `bot:大麦 CEO`（前置 `orca bot list --environment local --json` 席位探测，未就绪不吞单），`0700` 目录 + `0600 --body-file`（`finally` 物理删除）+ `<UNTRUSTED_CLOUD_TASK>` 防提示词注入隔离信封，1 秒内回传 `ceo_coordinating`，以确定性 `Idempotency-Key` 幂等上传可信 Markdown 产物并回传审批请求或 `complete`。
  - **全租户店铺通用**：移除单店硬编码限制，任意 SaaS / 私有化店铺空间均可自动派单与协调执行。

- **多账号空间记忆与一键切换**：`orca.secrets` 加密保存多个账号空间（`savedAccounts` + `activeProfileId`）——公网 SaaS、私有化 HTTPS 云端与本机回环多环境可同时并存。面板顶部「当前账号空间」下拉框与账号标签一键切换，自动断开旧连接、停止旧定时器并加载目标账号的云端地址、节点凭证与店铺状态，秒级重连上线，全程无需重输 8 位配对码。
- **添加新账号绝不覆盖旧凭证**：登录卡片可直接编辑「目标云端地址」（默认预填 `https://damai.fckvip.cn`，可一键填入默认公网，也可手填私有化 `https://` 域名或本机回环 `http://127.0.0.1:<端口>` / `http://localhost:<端口>`，无需进入 Settings）。新空间核准后按 `${normalizedOrigin}::${nodeId}` 追加保存，同源同节点幂等更新，其他已保存账号原样保留。
- **安全隔离**：下发给面板的状态快照只包含脱敏账号列表（`profileId`、`label`、`enterpriseName`、`cloudUrl`、`cloudPort`、`pilotStoreSlug`、`selectedStoreId`、`nodeId`），节点令牌永不下发到前端 DOM、日志或界面。
- **0.1.0 → 0.2.0 无损自动迁移**：Worker 启动时若尚未创建 `savedAccounts`，会自动把旧版单账号 `nodeId` + `nodeToken` 及当前 `cloudUrl` / `cloudPort` / `pilotStoreSlug` 迁移为 `savedAccounts[0]`，原在线账号零丢失、免重配。
- **移除当前账号**：已登录态点击「移除当前账号」出现面板内联二次确认条（不使用系统弹窗）；确认后仅移除当前账号，仍有其他账号则自动切至最近账号并重连，全部移除后彻底清空本机配对密钥并回到未登录卡片。
- **当前云端常驻展示**：未登录、配对等待、已登录与多账号切换状态都会显示当前生效云端地址；存在已保存账号时连接目标严格使用当前账号的云端地址，不会被全局默认设置串台覆盖。
- **8 位一次性配对码**：点击「登录企业账号」后，面板以内联大号等宽高对比度卡片持续展示 8 位配对码，并提供一键「复制配对码」（优先系统剪贴板，沙箱内自动降级）。
- **明确指引**：卡片内直接提示「前往云端工作台 → 执行节点 (/pilot/nodes) 输入此 8 位配对码核准绑定」。
- **空间与团队同步**：展示当前空间、已授权店铺、员工与岗位、技能版本、知识库授权与连接状态，并支持云端审阅入口。
- **最小权限**：仅申请 4 项必要权限，不申请工作区、终端、历史或自动化权限。

## 安装

推荐从公开仓库直接安装：

```bash
orca plugin install liuyaaixxa/damai-cloud-bridge
```

首次执行会列出插件指纹、权限与授权说明。确认后再带终端打印的指纹安装：

```bash
orca plugin install liuyaaixxa/damai-cloud-bridge --approve <终端打印的ap1指纹>
```

离线环境可将本仓库下载或解压到本地目录后安装：

```bash
orca plugin install ~/damai-cloud-bridge
orca plugin install ~/damai-cloud-bridge --approve <终端打印的ap1指纹>
```

安装目标插件标识为 `super-damai.damai-cloud-bridge`。

## 使用流程

1. 在 Orca 右侧边栏打开「超级达麦云桥接」面板，顶栏始终显示 **当前云端**。
2. 首次使用：在「目标云端地址」中确认默认 `https://damai.fckvip.cn`（或改填私有化 `https://` 域名 / 本机回环 `http://127.0.0.1:<端口>`），点击 **「登录企业账号」**。面板立即显示 8 位一次性配对码并尝试打开云端配对页；即使浏览器打开被取消或暂缓，配对码卡片仍会保留。
3. 点击 **「复制配对码」**，前往已登录的云端工作台 → 执行节点（`/pilot/nodes`），输入 8 位配对码并核准绑定。
4. 面板自动轮询（约 5 秒）切换为已登录状态，选择店铺并点击 **「连接并同步团队」**。
5. 需要切换空间时，在 **「当前账号空间」** 下拉框或账号标签中选中另一个已保存账号即可一键秒切，无需重输 8 位码。
6. 需要登录新空间时，点击 **「+ 添加新账号」**，填写新的目标云端地址并生成配对码；既有账号与凭证不会被覆盖。添加态或配对等待态可随时点击 **「返回已有账号」** 取消。
7. 需要移除当前账号时，点击 **「移除当前账号」**，在内联二次确认条中点击「确认移除」；仍有其他账号时自动切至最近账号并重连，全部移除后回到未登录卡片。
8. 从 v0.1.0 升级无需重新配对：启动后原单账号凭证会自动迁移为 `savedAccounts[0]`。

## 配置

首次登录默认使用公网云端地址 `https://damai.fckvip.cn`；登录卡片内的「目标云端地址」可逐个账号填写并记住：

- 公网 SaaS：保持默认 `https://damai.fckvip.cn`。
- 私有化部署：在「目标云端地址」填入自有 `https://` 域名。
- 本机回环调试：可使用 `http://127.0.0.1` 或 `http://localhost`（可带端口），非回环地址必须使用 HTTPS。
- 已保存账号的运行时连接、心跳、团队同步与任务拉取严格使用该账号自己的 `cloudUrl`；全局 `cloudUrl` 仅作为首次登录与兜底默认值，不会覆盖已保存账号。
- 留空或无效地址会在生成配对码前被拒绝；设置页 `cloudUrl` 留空时自动回落至默认公网地址。

## 权限清单

`orca-plugin.json` 仅声明以下 4 项最小权限：

| 权限 | 用途 |
| :--- | :--- |
| `secrets:own` | 在本插件加密 secrets 文件中保存多个账号凭证、活动账号与持久化会话，不写入界面或日志 |
| `settings:own` | 读取插件自身的 `cloudUrl` 设置与可选云端端口/空间标识 |
| `notifications:show` | 展示带插件名称的桌面通知 |
| `agent:read` | 接收 Agent 状态变化事件以恢复连接 |

插件声明 `trusted-worker` 执行模式，仅向受信任云端发起出站 HTTPS 与加密 WebSocket 连接，不上传本机浏览器登录态、Cookie 或代理信息。

## 目录结构

```text
.
├── orca-plugin.json              # 插件清单
├── tsconfig.json
├── LICENSE
├── README.md
├── skills/
│   └── damai-customer-deploy/
│       └── SKILL.md              # 客户部署与配对交付手册
└── src/
    ├── worker.ts                 # 可信 Worker 入口
    ├── panel.html                # 右侧栏面板
    ├── profiles.ts               # 多账号模型、脱敏与迁移辅助
    ├── edge-ceo.ts               # 本地「大麦 CEO」统筹协调器（白名单 execFile + 隔离信封 + 幂等回传）
    ├── idempotency.ts            # 确定性 Idempotency-Key（UUID）
    ├── *.ts / *.test.ts          # 协议客户端、安全校验与离线单测
```

## 本地校验

```bash
orca plugin validate .
orca plugin inspect .
orca plugin test .
orca plugin check .
```

## 许可

MIT License · Copyright (c) 2026 Super Damai


## V5.0 双向 SOUL.md / Skills 同步（v0.4.2）
- 平台授权账号可在侧栏面板「发布至云端 Bot 技能市场」从本机只读采集 13 席对客战队与 9 套只读 SKILL.md，自动变量化与四零脱敏后发布市场套装新版本；普通客户完全隐藏该入口。
- 连接店铺空间后，`GET /api/bridge/team` 返回启用席位与完整 `effectiveSoulMarkdown` / `soulSha256` / 只读技能；`team.hydrateSouls` 与 2s 守望轮询器在建席后自动原子灌注完整 SOUL.md 与 `<dir>/skills/<slug>/SKILL.md`（绝不触碰 `bot.json`、`AGENTS.md`、`CLAUDE.md`、`MEMORY.md`）。
- 本地已存在的非空 SOUL.md 在连接、重连、切号、切店时默认静默保留；面板以平静清爽卡展示复用席数、1 行差异摘要与全局唯一 1 组次级操作按钮（`从当前店铺覆盖更新本机 SOUL` 经内联二次确认后先备份 `.SOUL.local.bak` 再覆盖 / `将本机差异配置反推至当前店铺` 经隐私自检后排除内部研发岗反向同步），并随时可点击 `重新校验云端最新 SOUL 与技能哈希` 刷新差异与补齐只读技能。
- 反向同步 `team.inspectLocalChanges` / `team.pushLocalChanges` 硬过滤内部研发岗，默认跳过未纳入团队的引导席，上传前隐私与密钥自检 `PASS · 0 凭据泄漏`，并通过六道只读门禁后写入店铺私有 `store_bots` / `store_custom_skills` 并广播 `store.team.updated`。
