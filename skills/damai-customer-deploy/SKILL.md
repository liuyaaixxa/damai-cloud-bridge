---
name: damai-customer-deploy
description: "End-to-end customer deployment SOP for Super Damai Agent-Native Bots Service and 超级达麦云桥接 plugin v0.4.1. Use when installing on macOS/Windows, connecting public SaaS https://damai.fckvip.cn, private HTTPS or loopback clouds, generating the 8-character pairing code, approving nodes at /pilot/nodes, binding multiple computers, dynamic store scope auto-sync, three-insurance auto-claim, local 大麦 CEO coordination, headless launchd daemon, multi-account switching, v0.1.0 migration, or deploying Docker Compose + Nginx + PostgreSQL 17 + SMTP."
---

# 超级达麦 · 客户方部署与云桥接配对交付标准手册（SaaS 边缘节点 + 企业私有化）

## 0. 零信任安全边界与前置门禁（必守）

1. **本地店铺凭据零上云**：客户的紫鸟浏览器、TikTok Shop 登录态 Cookie、美区/多站点静态住宅代理 IP 必须 100% 驻留在客户自己的办公电脑上，严禁以任何形式上传云端数据库、日志或仓库。
2. **纯出站加密连接**：客户电脑无需公网 IP、无需配置内网穿透；《超级达麦云桥接》仅向受信任 HTTPS 云端（默认公网 SaaS：`https://damai.fckvip.cn`）发起出站 HTTPS 与 `wss://<域名>/api/bridge/ws` 加密长连接。
3. **显式确认与零密钥落盘**：在客户电脑执行插件安装（`--approve`）、卸载重置或写入私有化 `.env` 前，先向用户说明将执行的动作并获确认；任何 `SESSION_SECRET`、邮箱授权码/应用专用密码、服务器口令仅走安全环境变量或系统钥匙串（`orca.secrets`），严禁写入聊天日志或代码仓库。

---

## 1. 模式一：SaaS 标准客户部署（客户电脑接入 `https://damai.fckvip.cn`，5 步 3 分钟）

适用于使用公网 SaaS 平台（`¥500/Bot/月 + ¥500/台电脑/月`）的标准客户，支持 **1 个店铺空间同时绑定多台办公电脑**。

### Step 1：前置环境检查
在客户电脑终端（macOS `Terminal` / Windows `PowerShell` / Orca 内置终端）确认 Orca 版本 `≥ 1.4.274`：
```bash
orca --version
orca plugin list
```
- v0.3.1 起支持**动态同步新增授权店铺**（无需重新配对）、**三保险上线自动补领**与**本地「大麦 CEO」统筹协调**；面板「一键同步创建 Bots 团队」会在本机真实盘点席位后投递官方 `orca bot create --offer` 卡片或给出空白机引导文件，并在点击 Create bot 后自动把云端只读 `SKILL.md` 校验落盘挂载到本机席位；**同一台电脑可记住多个云端账号空间并一键切换，无需卸载插件**：右侧栏「当前账号空间」下拉框选中另一已保存账号即可秒级重连，全程无需重输 8 位配对码；点击「+ 添加新账号」可直接填写新的目标云端地址（公网 SaaS、私有化 HTTPS 或本机回环），不会覆盖既有账号凭证；点击「移除当前账号」可在面板内联确认条中仅移除当前账号（详见第 2 节排障表）。
- 从 v0.1.0 升级到 v0.2.0 时，Worker 会自动把旧版单账号 `nodeId` + `nodeToken` 与本机当前云端设置无损迁移为 `savedAccounts[0]`，原在线账号零丢失、免重配，无需卸载或重新扫码。
- 仅当本机残留旧版（`< 0.2.0`）或异常状态时，才使用卸载兜底清理，然后重新安装：
  ```bash
  orca plugin uninstall super-damai.damai-cloud-bridge
  ```

### Step 2：客户在公网网页注册开通店铺空间
1. 浏览器打开 **[https://damai.fckvip.cn/register](https://damai.fckvip.cn/register)**（已有账号则打开 `/login`）；
2. 输入企业邮箱 → 点击 **「获取验证码」** → 填入邮箱收到的 **6 位数字验证码**、设置登录密码并选择站点（如 `TikTok Shop · 美国站 (US)`）→ 点击 **「创建账号并开启空间」**；
3. 自动跳转进入 `/pilot` 工作台（系统自动为该新店铺幂等初始化 **13 席标准 `Agent-Native Bots`** 与合规风控策略）。

### Step 3：安装《超级达麦云桥接》插件
**首选：公开仓直接安装（推荐）**

1. 先运行安装命令，不带 `--approve`，读取终端打印的插件安全指纹与 4 项最小权限清单（`secrets:own`、`settings:own`、`notifications:show`、`agent:read`）：
   ```bash
   orca plugin install liuyaaixxa/damai-cloud-bridge
   ```
2. 向客户确认指纹、版本与 4 项权限后，复制终端输出的完整 `--approve ap1-...` 命令再执行安装：
   ```bash
   orca plugin install liuyaaixxa/damai-cloud-bridge --approve <终端打印的ap1指纹>
   ```
   *(说明：`ap1-...` 指纹由插件标识、版本、文件内容与权限共同计算。请不要在仓库文档或脚本中硬编码固定指纹，始终以终端实时打印的值为准。)*

**备选：本地目录离线安装**

将公开仓发布包解压至客户电脑固定目录（勿放临时回收目录，例如 macOS：`~/damai-cloud-bridge`，Windows：`C:\damai-cloud-bridge`）：

1. 核对目录下 `orca-plugin.json` 顶层包含正式发布标识：
   ```json
   {
     "manifestVersion": 2,
     "publisher": "super-damai",
     "id": "damai-cloud-bridge"
   }
   ```
2. 同样两步核验指纹与权限：
   ```bash
   orca plugin install ~/damai-cloud-bridge
   orca plugin install ~/damai-cloud-bridge --approve <终端打印的ap1指纹>
   ```

### Step 4：确认默认云端并生成「8 位一次性配对码」
1. **目标云端地址可在登录卡片内直接填写，公网 SaaS 客户无需进入 Settings**：v0.3.1 在 `#login-card` 内提供可编辑的 **「目标云端地址」** 输入框，默认预填正式公网地址 `https://damai.fckvip.cn`，也可点 **「填入默认公网」** 一键恢复。
   - **私有化部署**客户直接在「目标云端地址」填入专属 `https://` 域名即可，无需进入 Orca Settings。
   - **本机回环调试**可直接填入 `http://127.0.0.1:<端口>` 或 `http://localhost:<端口>`（例如 `127.0.0.1:8080`）；非回环地址必须使用 HTTPS。
   - 已保存账号的运行时连接严格使用该账号自己的 `cloudUrl`；全局 `cloudUrl` 设置仅作首次登录与兜底默认值。留空或非法值会在生成配对码前被拒绝。
2. 打开 Orca 右侧边栏的麦穗图标 **「超级达麦云桥接」**（或执行 `orca plugin open super-damai.damai-cloud-bridge --panel sidebar`），顶栏持续展示 **「当前云端：<当前生效 cloudUrl>」**。
3. 点击金色按钮 **「登录企业账号」**（添加新账号时为「生成配对码并登录」）：插件向目标 `cloudUrl` 请求配对码，面板在 `#login-card` 中立即以大号等宽高对比度卡片展示 **8 位一次性配对码**（大写字母+数字，如 `DMHV3B2B`），并提供一键 **「复制配对码」** 按钮（带「已复制」状态反馈）。
4. 无论浏览器配对页是否成功打开、被取消或延后确认，8 位配对码卡片都会持续保留，直到云端核准成功、配对超时失效或用户点击取消；可直接点「复制配对码」后手动前往云端工作台。

### Step 4.5（v0.3.1 可选）：部署无头常驻守护（launchd）

若边缘主机需在无人值守时保持 45s 心跳、上线自动补领队列任务并由本地「大麦 CEO」统筹执行，可将单文件 `public-bridge-heartbeat.mjs` 部署为常驻 `launchd` 守护，读取权限为 `0600` 的 `~/.damai-public-node.json`（由 `sync-public-cloud.mjs --register` 生成）：

```bash
node scripts/public-bridge-heartbeat.mjs --config ~/.damai-public-node.json
```

守护脚本仅使用 Node 标准库与全局 `fetch`，零外部依赖；仅以白名单 `execFile` 唤醒本地 `bot:大麦 CEO`，不执行任何 shell 拼接，任务信封以 `<UNTRUSTED_CLOUD_TASK>` 隔离并在 `finally` 物理删除临时 `0600` 文件。

### Step 5：云端网页输码核准绑定 + 同步团队（支持多电脑接入）
1. 在客户已登录的浏览器工作台左侧菜单点击 **「执行节点」**（`https://damai.fckvip.cn/pilot/nodes`）；
2. 在「绑定新边缘电脑节点」输入框粘贴刚才复制的 **8 位一次性配对码** → 点击 **「查询」** → 确认节点名称与勾选授权店铺 → 点击 **「核准绑定」**；
3. 回到客户电脑 Orca 右侧栏（约 5 秒内自动轮询刷新为 **「已登录 <店铺空间名>」**，并自动切换到会话卡片），点击黑色按钮 **「连接并同步团队」**：
   - 核验状态显示：**`员工与岗位：13 位已就绪`**、**`已连接`**；
   - 云端网页顶栏与 `/pilot/nodes` 同步显示 **`本店专属执行节点 · 在线`**。
4. **多台电脑连接同一店铺空间**：
   - 若客户有第 2 台、第 3 台电脑（如白班运营电脑 + 24h 紫鸟巡店主机 + 实拍素材电脑），在每台新电脑重复 Step 3–5 独立生成各自的 8 位配对码，在同一个 `/pilot/nodes` 页面全部核准授权给该店铺即可；
   - 云端任务队列通过 `PostgreSQL FOR UPDATE SKIP LOCKED` + Lease 租约锁保证同一条任务并发仅 1 台在线电脑领单执行，零重复撞单。

### 多账号空间记忆与一键切换（v0.3.1）

1. **多账号持久化**：插件在 `orca.secrets` 中加密维护 `savedAccounts` 数组与 `activeProfileId`，每个账号记录 `profileId`、`label`、`enterpriseName`、`cloudUrl`、`cloudPort`、`pilotStoreSlug`、`nodeId`、`nodeToken`、`selectedStoreId`、`updatedAt`。下发给面板的状态快照只含脱敏账号列表（`profileId`、`label`、`enterpriseName`、`cloudUrl`、`cloudPort`、`pilotStoreSlug`、`selectedStoreId`、`nodeId`），**节点令牌永不下发到前端 DOM、日志或界面**。
2. **一键秒切**：`#session-card` 顶部提供 **「当前账号空间」** 下拉框与账号标签。选中另一已保存账号（`account.switch`）时，插件自动安全断开旧 WebSocket、停止旧定时器，加载目标账号的 `cloudUrl` + `nodeId` + `nodeToken`（含已保存的 `selectedStoreId`）并立即重连上线、刷新团队与店铺状态，全程无需重输 8 位配对码。公网 SaaS、私有化云端与本机回环多环境可同时并存。
3. **添加新账号不覆盖旧凭证**：点击 **「+ 添加新账号」**（`account.beginAdd`）进入添加卡片，已有凭证不删除。填写目标云端地址并核准后，插件按唯一 `profileId = ${normalizedOrigin}::${nodeId}` 追加保存 `savedAccounts`（同源同节点幂等更新），自动切换 `activeProfileId` 至新账号并建连同步。添加态与配对等待态均提供 **「返回已有账号」**（`account.cancelAdd`）随时取消新配对并秒回原账号。
4. **移除当前账号**：点击 **「移除当前账号」**（`account.remove`）出现面板内联二次确认条「确认移除当前账号配对凭证？（其他已保存账号不受影响）」（严禁系统 `window.confirm` / `alert`）。确认后仅移除当前账号：仍有其余账号时自动切至剩余最近账号并重连；`savedAccounts` 已空时彻底清空底层旧单账号密钥并回到未登录卡片。
5. **0.1.0 → 0.2.0 无损迁移**：升级后首次启动若 `savedAccounts` 尚未创建但 `orca.secrets` 已存在旧版单账号 `nodeId` + `nodeToken`，自动读取当前 `cloudUrl` / `cloudPort` / `pilotStoreSlug` 迁移为 `savedAccounts[0]` 并设置 `activeProfileId`；首次连接拉取空间/店铺信息后补全 `enterpriseName` 与可读标签（如 `Global Store US (damai.fckvip.cn)`、`Local Edge Studio (127.0.0.1:8080)`）。原在线账号零丢失、免重配。
6. **多电脑场景**：每台办公电脑仍各自持有独立节点凭证；同一台电脑上的多个账号空间互不覆盖，切换账号只影响本机当前活动连接，不影响其他电脑或云端任务租约。

---

## 2. 客户现场高频排障速查（Troubleshooting）

| 现场现象 | 根因定位 | 标准处置动作 |
| :--- | :--- | :--- |
| 需要切换账号 / 空间，或面板一直显示旧空间、没有「登录企业账号」按钮 | 本机 `orca.secrets` 仍保存着旧环境配对凭证，面板自动进入已登录状态 | **多账号一键秒切（v0.3.1）**：直接在 `#session-card` 顶部 **「当前账号空间」** 下拉框或账号标签选中已保存的另一个账号，插件自动断开旧连接并重连，无需重输 8 位码。需要接入全新空间时点 **「+ 添加新账号」**，在「目标云端地址」填入公网 / 私有化 HTTPS / 本机回环地址并生成新配对码；新空间核准后自动追加保存，**不会覆盖旧账号凭证**。仅旧版（`< 0.2.0`）或异常残留时才用 `orca plugin uninstall super-damai.damai-cloud-bridge` 作兜底 |
| 想移除某个旧账号，或担心移除时误删其他空间 | 需要只清理当前激活账号而不影响其他已保存账号 | 点击 **「移除当前账号」**，在面板内联二次确认条中点击 **「确认移除」**（不使用系统弹窗，沙箱内可操作）。确认后仅移除当前账号；仍有其余账号时自动切至剩余最近账号并重连；全部移除后彻底清空本机旧密钥并回到未登录卡片。配对等待态可点「取消配对」，添加态可点「返回已有账号」 |
| 从 v0.1.0 升级后担心要重新配对，或看不到多账号下拉框 | v0.1.0 仅有单账号 `nodeId` + `nodeToken` 与 `sessionIdentity` | v0.2.0 启动初始化会自动迁移为 `savedAccounts[0]` 并设 `activeProfileId`，首次连接后补全企业/空间名与可读标签（`<空间名> (<host[:port]>)`），原在线账号零丢失、免重配。若旧版本残留导致异常，才按上一行方式卸载兜底 |
| 浏览器未自动打开或提示已取消，没看到 8 位配对码 | 用户取消了浏览器跳转或系统暂缓打开外部链接 | v0.3.1 面板会先展示配对码再非阻塞尝试打开浏览器，取消跳转不影响配对码卡片保留；点击 **「复制配对码」**，手动打开 `https://damai.fckvip.cn/pilot/nodes` 粘贴核准即可。若配对码已过期，点击「取消配对」（添加态点「返回已有账号」）后重新生成 |
| 网页点登录或提交配对显示 `403 forbidden` | 使用了长时间未刷新的旧浏览器标签页（CSRF 令牌单次/过期失效）或直接在地址栏访问了 POST 接口 | 关闭旧标签页，重新打开 `/login` 或 `/pilot/nodes` 刷新页面获取新令牌后再点击提交 |
| 点击「连接并同步团队」提示未连接 | 当前账号的目标云端地址不是 HTTPS，或本机回环地址填写有误 | 已有保存账号时连接目标严格使用该账号自己的 `cloudUrl`：点击「+ 添加新账号」或在首次登录卡片核对 **「目标云端地址」**；公网 SaaS 可用「填入默认公网」恢复默认 `https://damai.fckvip.cn`；私有化客户核对自有 `https://` 域名与证书；本机调试仅允许 `127.0.0.1` / `localhost` 回环 HTTP（可带端口，如 `127.0.0.1:8080`）。全局 `cloudUrl` 设置仅作首次登录兜底，不会串台覆盖已保存账号 |
| 国内 163/QQ 邮箱能收验证码，Gmail 等海外邮箱收不到 | 单通道自建域名缺 `SPF/DKIM/DMARC` 触发 Gmail `550-5.7.26` 拒收 | 云端启用双通道智能路由（海外通道走海外企业邮、Resend 或 SES），或在发信域名 DNS 补齐 `SPF` + `DKIM` + `_dmarc` 三条 `TXT` 记录 |
| 配对码已核准但面板长时间仍停留在等待态 | 本机网络中断、云端页面未点击最终「核准绑定」，或配对码已过期 | 检查网络后确认云端已显示绑定成功；若已过期，点击「取消配对」（添加态点「返回已有账号」）后重新生成；必要时重启 Orca 后刷新面板，已有保存账号会自动恢复 |

---

## 3. 模式二：企业私有化云端部署 SOP（面向购买私有化底座的大客户）

当大客户要求将云端控制面独立部署在其自有云服务器（Ubuntu 22.04/24.04 x86_64 或 ARM64，建议 `≥ 2C 4G`，容器栈常驻配额可锁在 `≤ 1C / 2GiB`）时按以下 4 步交付：

1. **获取脱敏发布镜像或固定版本源码**：
   - 联系达麦交付方获取私有化 Web / API 镜像地址与固定版本标签（数据库使用 `pgvector/pgvector:pg17`，或客户托管的 PostgreSQL 17，需开启 `vector` 与 `pg_trgm` 扩展）。
2. **配置 `0600` 生产环境变量文件**：
   - 必填安全基线：`NODE_ENV=production`、`PILOT_MODE=false`、`PILOT_REAL_MODE=false`、`SEED_DEMO=false`、`WEB_SIMULATED_IDENTITY=0`、`AUTH_ECHO_CODE=false`、`IM_SIMULATION=false`；
   - 域名与会话：`CLOUD_URL=https://<客户正式域名>`、`ALLOWED_HOSTS=<客户正式域名>`、`SESSION_SECRET=<≥32字节高强度随机串>`；
   - 双通道邮件验证码：配置主通道 `SMTP_HOST/PORT/SECURE/USER/PASS/FROM`（国内企业邮）+ 海外通道 `SMTP_OVERSEAS_HOST/PORT/SECURE/USER/PASS/FROM`（保障海外常见邮箱域名秒达）。
3. **配置 Nginx HTTPS 反向代理（4 项必核）**：
   - 全路径统一反代宿主机回环 Web 入口（端口按客户环境配置，严禁将内部 API 或 Postgres 端口直接暴露到公网网卡）；
   - `/api/bridge/ws` 必须透传 `Upgrade $http_upgrade` 与 `Connection "upgrade"`；
   - 透传 `Host $host` 与 `X-Forwarded-Proto https`（保障 `Secure` CSRF Cookie 正常签发）；
   - 开启 `proxy_buffering off` 与 `Range` 头透传（保障官网宣传视频 `HTTP 206` 流式秒播）。
4. **启动、清演示库与四项冒烟验收**：
   - 启动并执行迁移后，运行 `cleanup-demo` 清退默认演示租户；
   - 逐项核验：① `GET /readyz` = `200`；② 未登录 `GET /` = `200`（直出官网且 `0` 租户 API 调用）；③ `/register` 邮箱收码建店成功；④ 客户办公电脑按「模式一」配对，`/pilot/nodes` 显示节点在线。


## V5.0 云端 Bot 技能市场与四步双向同步（v0.4.1）
- 授权平台账号在右侧栏可见金色「发布至云端 Bot 技能市场」，普通客户完全隐藏；面板提供本机 13 席对客战队、完整 SOUL.md 字节、9 套只读技能与脱敏门禁预览，以及新版发布结果。
- 新设备连接店铺空间后自动拉取启用席位快照并原子灌注完整 `SOUL.md` 与 `skills/<slug>/SKILL.md`；建席后 2s 守望轮询器自动补齐，绝不写入 Orca 内核维护的 `bot.json` / `AGENTS.md` / `CLAUDE.md` / `MEMORY.md`。
- 本地新增专岗、调优 SOUL.md 或自研只读 SKILL.md 后，可在「本机新增与调优待同步上云」卡片一键脱敏同步回当前店铺空间，同店多机通过 `store.team.updated` 广播自动对齐；本地手工冲突先备份 `.SOUL.local.bak` 再由主理人二选一。
