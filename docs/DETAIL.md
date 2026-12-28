# Supervisor（dsh-supervisor-lite）技术说明

本文件描述 0.1.0 的实现、配置与安全边界。当前已实测/支持范围为 **Windows + DeepSeek Harness Desktop 0.4.0-rc.1**（`engines.dsh` 固定为 `0.4.0-rc.1`）；其它平台未测试，其它 DSH 版本由插件管理器判为不兼容而拒绝安装/加载。

## 组成

- `index.js`：DSH Host 半边。初始化主管工作区与主管会话，注册 `supervisor_report`、设置路由、审批转呈、模型/权限目录、上下文阈值 guard、主动提醒与重启协调运行时。读取 profile 级 state，不提供任意路径写接口。
- `preset.js`：主管预设半边。注册主管工具、legacy 批量工具与审批决策工具；split 模式默认注册 17 个模型可见工具，legacy 模式注册 3 个；可选重启工具仅在 `restartCoordinator` 开启时动态注册，开启后 split 为 19 个。
- `client.js`：浏览器半边。提供侧边栏/会话头的用途标签投影、会话审批切换、设置页面与记忆管理面板。设置表单同时注册在 `plugins.bundle.config`（旧入口）和 `settings.section`（设置侧栏「主管设置」，id `dsh-supervisor-lite`，order 55）；两处复用同一个 `PersonaConfigCard` 与同一 `configForms` 表单。`ctx.slots.inject` 在缺少该槽位的精简 Web 构建中不会注册，旧入口仍可用。
- `cordis.patch.yml`：声明主管预设、原生工具允许名单、隔离压缩组和默认的 `workerPreset: standard`。不包含机器相关路径、模型或凭据。
- `lib/core.js`：计划校验、确认卡、执行、会话目录、台账、记忆/交接操作、待处理消息队列控制与结果渲染。
- `lib/split-tools.js` / `lib/toolset.js`：split 模式单动作工具定义与工具集选择。
- `lib/queue-control.js`：`supervisor_queue` 的参数校验、主管归属筛选、DSH 队列调用、等待项 ID 变化后的唯一迁移匹配与结果渲染。
- `lib/action-guide.js` / `lib/validation-errors.js`：字段/结构错误指南与错误分型。
- `lib/session-overrides.js` / `lib/session-settings-schema.js`：按任务 preset/model/permission 的预检、应用、读回与回滚。
- `lib/permissions.js`、`lib/approval.js`、`lib/session-approval.js`、`lib/approval-notification.js`：权限预设、审批转呈、会话审批覆盖与审批通知卡。
- `lib/model-config.js`、`lib/model-apply.js`、`lib/model-catalog.js`：全局模型配置、启动/复用 worker 时的模型应用与只读模型目录。
- `lib/store.js`：profile 级 state 读写、原子替换、`.bak` 恢复和跨进程 `state.lock`。
- `lib/note-schema.js`、`lib/report-inbox.js`、`lib/report-delivery.js`、`lib/message-delivery.js`、`lib/handoff-reminder.js`、`lib/proactive-reminder.js`、`lib/diagnostics.js`：结构化记忆、报告收件箱、通知卡投递、提醒与脱敏诊断。`message-deliveries.json` 可记录 `messageId`/`rpcId`/`status` 以关联排队项，不保存消息正文。
- `lib/restart-*.js` 与 `scripts/restart/`：默认关闭的重启协调与受控重开脚本。

## 平台与依赖前置

- 当前已实测/支持范围是 Windows + DSH Desktop 0.4.0-rc.1；其它平台尚未测试。`engines.dsh` 精确为 `0.4.0-rc.1`，其它 DSH 版本不兼容，由插件管理器拒绝安装/加载。
- 正常使用不依赖 PowerShell。只有 `restartCoordinator` 与 `restartForceAfterIdle` 需要 PowerShell 7（`pwsh.exe`），且仅 Windows 支持；非 Windows 会报告 `unsupported-platform`。
- 插件只按绝对路径查找 `pwsh.exe`：标准安装位置，或环境变量 `DSH_SUPERVISOR_RESTART_PWSH` 指向的绝对路径（不查 `PATH`）。调用不带 `-ExecutionPolicy Bypass`，因此有效的 PowerShell 执行策略须允许本地脚本；未发现管理员权限或 UAC 要求。完整查找路径见「PowerShell 7 与 watchdog」。
- 从源码运行测试或打包需要 Node.js + pnpm；开发验证使用 DSH 0.4.0-rc.1 自带的 Node 运行时。`package.json` 未声明 `engines.node`，也不承诺未测试的 Node 版本。
- `@deepseek-ai/schemastery` 是 DSH 宿主提供的共享包：`peerDependencies` 为 `~3.21.0`，与 DSH 0.4.0-rc.1 携带的 `3.21.0` 对齐；`devDependencies` 使用精确 `3.21.0`。以 tarball 安装到 profile 层时，带 peer/dev 声明的插件行按 profile 查找并回退到 DSH 自带包（DSH `dsh-app-boot` 的 profile-resolution 规则）。
- 当前界面以中文为主；`locale/en.json` 只提供英文包元数据，不是完整英文界面。

## 安装、升级与生效

- DSH Desktop 0.4.0-rc.1 的「添加插件」对话框支持包名（可带版本）、Git 地址、tarball 和本地绝对路径。推荐直接输入 npm 包名 `dsh-supervisor-lite`（需要固定版本时写 `dsh-supervisor-lite@0.1.0`）安装。
- 若在插件市场的搜索中暂未显示本插件，可直接用 npm 包名安装，或使用本地 `.tgz` / Git 地址；市场是否显示取决于收录情况。
- 本地安装包：使用 `dsh-supervisor-lite-0.1.0.tgz` 的绝对路径。可从 npm 获取，或在仓库根目录执行 `pnpm pack` 生成（需要 pnpm）。如页面提供 SHA-256，安装前应校验；Releases 若提供预构建的 `.tgz` 也可下载后使用。
- Git 地址：仓库根目录就是包根目录（根目录 `package.json` 中声明 `dsh.bundle.patch`），没有子目录；公开仓库可直接安装。
- 安装完成后，如果界面提供「立即启用」，选择它启用插件。不要把文件手动复制到 profile 的 `node_modules`；启停、更新和卸载都走 DSH 的插件管理入口。
- 按管理器结果显示生效方式：提示需要重启（`restart-required`）时，从系统托盘或应用菜单**完全退出** DSH 再重新打开——只关闭窗口可能只是最小化到托盘；显示已生效（`applied`）时，按界面提示刷新页面继续。DSH 支持 HMR 的 profile 可立即生效；没有 HMR 的已运行组合需要等重启。以管理器返回的 `application` 为准。
- 升级：按 DSH 插件页的提示卸载旧版后重新安装；本版不承诺自动更新。升级前建议按「数据文件、日志与隐私」备份本地数据。
- 卸载/停用前，如果开启过重启协调，请先在主管设置页取消待执行的重启，并确认 watchdog 已退出（或等待窗口到期）；不要在 watchdog 仍等待时只删除交接文件。

## 模型可见工具

默认 split 模式：

- `supervisor_catalog`：只读名册、工作区、会话、标签、交接、台账和健康摘要。
- 14 个单动作写工具：`supervisor_create_workspace`、`supervisor_create_session`、`supervisor_send_message`、`supervisor_update_tag`、`supervisor_cancel_session`、`supervisor_rename_session`、`supervisor_archive_blank_session`、`supervisor_purge_missing_session`、`supervisor_update_handoff`、`supervisor_add_note`、`supervisor_update_note`、`supervisor_consolidate_notes`、`supervisor_archive_note`、`supervisor_delete_note`。
- `supervisor_queue`：查看或管理目标会话中**仅属于当前主管**的待处理消息；动作包含 `list`（默认）、`remove`、`steer`、`edit`、`resume`。
- `supervisor_decide_approval`：主管对工作会话的转呈审批做 allow-once / deny 决策。

`DSH_SUPERVISOR_TOOLSET=legacy` 时仅注册 `supervisor_catalog`、`supervisor_act`（批量动作）与 `supervisor_decide_approval`，为非默认兼容模式。重启功能开启时动态增加 `supervisor_request_restart` 与 `supervisor_cancel_restart`；默认关闭时不出现。默认 17 个工具，启用重启协调后 19 个。

工具参数由运行时代码严格校验，DSH 不会自动执行 schema 入参校验。字段/结构错误返回结构化回执与最小示例；语义/状态错误保留直接原因。

## 主管消息队列

- **可见范围**：`list` 只显示能确认来自当前主管的待处理消息（`source.kind === 'supervisor-message'`，或投递账本的 `messageId`/`rpcId` 命中且会话、主管匹配）。其它待处理项只统计数量，不显示 ID/正文，也不能管理。`list` 给出 `itemId`、queued/steering 状态、完整 next-turn 队列的 1-based 位置、账本时间、字符数、160 字符摘要；`full=true` 返回全文。
- **只读与不唤醒**：live Agent 直接读取 `agent.inbox.nextTurn`/`nextStep`；冷会话只尝试读取 `sessionController.projections()` 的 `values.inbox`，不可读时返回 `queue-unavailable`。查看列表不调用 `resolveAgent`、不创建或唤醒 Agent。
- **操作边界**：只读顾问模式只允许 `list`；其它动作返回 `readonly`，不调用 DSH 变更接口，也不改队列。`remove`/`edit` 只接受当前主管自己的待处理项；`steer` 还要求 live Agent 处于 `running` 且该项仍在 queued，否则返回 `steer-unavailable` 并保持原状；`resume` 对无待处理项返回 `no-pending`，对 live running 返回 `already-running`，不会重复唤醒。所有操作经 DSH `sessionController.updateQueue` / `resumeQueue`；已不在队列（`session/queue-item-not-found`）映射为 `not-pending`，不重试、不重复删除。错误只返回清洗后的 DSH 错误码，不回显 DSH 原始 message。
- **编辑与归属**：`edit` 仅接受非空字符串，保存为标准 `[Supervisor message]` 前缀加纯文本 body 的 text block；不会重复叠加已有前缀。操作后若等待项 ID 改变，只有能唯一匹配到“新的本主管所属项，且 source/content 符合预期”的迁移才更新账本；有歧义时报告未知状态。账本只更新关联字段和 `queued`/`steering`/`removed`/`not-pending` 状态，不写正文。
- **回执与 catalog**：`send_message` 在入队后，如队列可读且本次消息仍在队列或还有其他主管 pending，返回 `queue.state`（`queued`/`steering`/`not-pending`/`unknown`）；queued 项含位置，同时给出主管待处理总数。队列不可读时为 `unknown`；空闲直送且没有其他主管 pending 时省略 `queue` 字段与 `Queue:` 行。`supervisor_catalog` 只对当前返回页的 live Agent 读取 inbox，有主管待处理项时追加 `| pending=N`；不读冷会话 projection、不唤醒会话，缺少可选 `agents` 服务时安静降级。
- **安全影响**：本功能只通过 DSH 公开队列 API 管理等待中的主管消息，不修改其它来源的队列项，不改变 DSH 队列语义，也不把消息正文写入投递账本或诊断。
- **持久化边界**：队列由 DSH 持久化，但正常退出会清空 pending；强杀残留恢复后可能需要 `resume` 或新消息唤醒，不能承诺跨重启保留。

## 会话与任务

- 主管是 canonical supervisor session；工作会话是 `state.sessions` 中的 `kind: worker` 记录，归属于一个 `supervisorId`。
- 工作会话带结构化用途标签（主标签、主题、用途、适合/不适合）。主管可复用名称/标签匹配的会话，或新建会话。
- 主管被重建时，旧 worker 会带 `isolatedFromSupervisorId` 标记；它们不能向新主管报告或转呈审批，直到主管通过带 `tag` 的 `send_message` 显式重新归属。
- `create_session` 的确认后执行顺序：预检 → 创建 → 解析 live Agent → 应用权限/模型 → 读回 → 写标题与名册 → 发送首条任务。
- 新建设置失败会归档空会话、不发首条消息、不写名册；`saveState` 或首条消息失败保留可接管的半成功回执，明确标出 `rosterRecorded` 与 `messageSent`。
- 写操作默认逐次确认；没有批量写工具和跨调用事务，已成功的调用不会因后续失败回滚。`archive_blank_session` 与 `purge_missing_session` 始终要求单独确认；后者只清理经实时核对仍为 missing 的名册元数据，并在锁内先写独立 state 备份。

## 按任务预设 / 模型 / 权限

- `preset`（仅 `create_session`）：可选，trim 后非空且不超过 48 字符；服务端静态白名单为 `standard`（默认，完整标准工具）、`minimal`、`cordis`、`ptc`；`chat`、`supervisor`、未知或自定义预设一律拒绝。`ptc` 面向程序化/代码执行类任务，直接模型工具为 `run_code`，可在其中通过 SDK 调用 `supervisor_report` 回报主管（该往返已在隔离 DSH 0.4.0-rc.1 运行时验证）。创建前仍用 live `agentPresets.list()` / `resolve()` 校验已登记、可解析且非 broken；始终显式传 `agentPreset`，避免省略时落到 DSH 默认 preset。不对已有 worker 调 `agentPresets.select`，`send_message` 也不接受或更换 preset。
- **minimal/cordis 不是降权或只读预设**：它们与 `standard` 一样继承 Host 可见工具（包括 CUA、MCP 等）并受同一 DSH 权限与审批链路约束；选择预设不会带来额外的沙箱或审批隔离，`read-only` worker 的写审批仍按「只读硬门禁」拒绝。
- `model`（create/send）：可选对象，只接受 `provider`、`model`、`reasoningEffort` 三字段；非空、长度上限分别为 128/128/64，拒绝额外或空字段。预检 `modelController.catalog()`（provider、模型、失败组、efforts）并 `await llm.resolveCallConfig`；应用通过 `agent.model.select`（只影响该会话），读回 `agent.model.current()` 与请求一致才算成功。**不调用 `sessionController.selectModel`，不改全局默认模型。**
- `permission`（create/send）：可选，仅 `read-only` 或 `workspace-write`；`auto`、`danger-full-access`、`inherit` 不能作为显式覆盖，省略时沿用旧 `workerPermission` 行为。预检 live `permissionPresets.catalog()` 与 `setPreset`/`current`；应用后必须读回匹配。
- 已有 worker 的显式覆盖仅允许 managed、非 supervisor/foreign/isolated、live idle 且无活动回合。运行中直接拒绝，不排队、不改设置。
- 应用顺序为 permission → model。第二项失败时尽力将第一项回滚到旧值；失败不发消息，回执给出实际值与回滚结果。
- worker 记录可选保存 `presetRequested/presetApplied`、`modelRequested/modelApplied/modelKey`、`permissionRequested/permissionApplied/permissionActual`、`pinnedReadOnly` 等字段。显式 model 记录带 `modelRequested`，后续不带 model 的发送不被旧全局 `workerModel` 覆盖。

## 权限与审批

- `workerPermission` 是新建受管 worker 的默认权限，缺省继承 DSH 默认；`workerAutoReview` 是旧兼容字段，仅在 `workerPermission` 未设置时映射为 `auto`；`reportNotification`、`messageNotification`、`approvalNotification`、`restartCoordinator` 等均为可选行为。默认值以「设置与默认值」为准；设置卡只展示并编辑即时（`.volatile()`）字段，`workspaceRoot` 与 `workerPreset` 是普通配置字段，需在 profile 配置中修改（默认分别为 `~/dsh-workspace`、`standard`；`workerPreset` 的允许值见下表）。
- 审批转呈**不需要**先开启 DSH 自动审查实验功能。插件在 Host 侧优先监听 `approval/request`；只要工作会话产生了进入这条路径的审批请求，插件就可以接管。
- 要真正把审批转给主管，需要同时满足：工作会话是当前主管名下、非外来/已隔离的受管 worker；主管模式为可动手（`full`）；「主管审批」开启（默认开启）或本会话审批覆盖为「主管」；该 worker 当前有效的 DSH 权限确实会产生需要确认的审批（例如 `workspace-write`）。默认的「继承 DSH 默认」和 `read-only` 不一定会产生可转呈的审批；`danger-full-access` 一般不会产生审批。需要逐次由主管审批时，可使用会产生审批且不会被只读硬拒的 `workspace-write`。
- 每个受管工作会话头部可以切换「本会话审批：跟随 / 主管 / 用户」，对应状态 `inherit` / `supervisor` / `native`；「跟随」使用全局「主管审批」设置。
- 主管只能针对**这一次调用**给出允许或拒绝；会话头部控件、全局开关、权限与主管模式共同决定是否转呈。`supervisorAuthority=readonly` 时主管只能查看名册和队列（`supervisor_queue` 的 `list`），不能派活、写记忆、修改队列或决定审批；工作会话审批交回用户确认。该模式只能在设置中切换。
- 受管 worker 的 `approval/request` 先由插件接管；主管默认通过通知卡或普通消息得知审批请求，并用 `supervisor_decide_approval` 单次决定。失败有重试与用户确认兜底。
- **只读硬门禁**：`approval/request` 监听器在读取路由开关、建 ticket、通知主管或询问用户之前，检查该 worker 的 live permission 是否为 `read-only`，或状态记录 `pinnedReadOnly` / 旧字段 `permissionRequested === 'read-only'`。命中直接返回 `rejected`；即使审批路由关闭或会话覆盖为 native 也一样。`handleApprovalDecision` 在 allow 前再次同步检查；命中时把 ticket 解析为 `rejected`，返回 `decision: 'deny'`、`requestedDecision: 'allow'`、`blockedByReadOnly: true`。诊断只记录 `approval.read_only_rejected` 与短标识，不写 reason、参数正文或凭据。
- 成功把 pinned read-only 切换为 `workspace-write` 并读回后，移除 pinned 标记；反向切换立即生效。

### 只读边界

`read-only` 只保证 DSH 沙箱覆盖的文件系统/Shell 拒写。MCP、CUA、第三方插件工具等未沙箱覆盖的工具仍可能产生外部副作用；本插件不宣称对所有工具面的绝对只读。需要强隔离时，应另行限制这些工具的可用性与外部权限。

只读 worker 的写入受 DSH 权限/沙箱拦截：在隔离实测的已测目标路径上，`tools.write`、`pwsh` 与 `run_code` 内 Node `fs.writeFile` 均被拒绝。但 DSH 在当前 Windows 构建会提示文件沙箱执行为部分覆盖，本插件不宣称完整操作系统级文件隔离；审批策略与权限预设仍是边界。

### 自动授权审查（实验，可选）

- 「自动授权审查」是 DSH 随附的实验功能（`@deepseek-ai/dsh-experimental-auto-review`，patch id `auto-review`），默认关闭，不会因为安装本插件而生效。
- 若要让 DSH 自动审查部分低风险调用：先在 DSH 插件页启用或安装「自动授权审查」，在「插件 → 自动授权审查 → 设置」配置审查模型；再在**当前会话**的权限选择器选择「自动审查（EXP）」，或使用 `/permission auto`。只有完成这两步，自动审查才会在该会话生效。
- 自动审查只作用于当前会话，不能设为 General 或未来会话默认；它会消耗额外 token；审查模型拒绝的调用会进入审批。
- 本插件设置页「工作会话权限」中的「自动审查」选项，只在 DSH 权限目录提供 `auto`（实验层已启用）时显示；未启用时不显示。如果配置里残留 `auto` 而当前 DSH 不提供，会告警并退回 DSH 默认权限。
- 审批转呈本身不依赖「自动授权审查」；本版尚未验收两者的实机组合，不要把「已支持审批转呈」理解为「已验证自动审查」。

## 记忆、通知与诊断

- `notes` 按偏好、决策、事实、事件、流程、风险、其他类型保存，支持范围、状态、标签、来源、引用、替代关系与删除；没有单独的「约束」类型，约束通常记在事实、决策或风险中。`consolidate_notes` 原子合并并把旧记录标为 superseded。归档仍计入条数上限，删除才释放；删除为不可逆操作。设置页记忆管理支持筛选、编辑、归档/恢复、删除（二次确认）与 Markdown/JSON 导出；**只提供导出，没有导入**，本地 profile 备份/恢复是另一项。
- 状态、收件箱、投递账本、诊断和重启文件都在 DSH profile 目录内；完整清单、备份与清理见「数据文件、日志与隐私」。
- 通知卡路径包括四类：工作会话回报、主管→工作会话消息、审批请求、重启唤醒。`reportNotification` 默认关闭；`messageNotification` 默认开启；`approvalNotification` 默认开启；重启唤醒没有单独开关，只在重启协调成功且证据匹配时尝试发送。通知卡片标题和外观由 DSH 决定，插件不修改 DSH 本体。
- 通知与回退：工作回报、主管消息和审批请求这三类通知失败时自动回退到普通消息通道，不因通知失败丢掉消息或审批；它们都有去重/幂等保护。重启唤醒：通知创建或相关 API 不可用时尝试通过 `sessionController.prompt(queue)` 走普通消息队列；如果 `agent.followup(message)` 调用本身抛错，不会直接改走普通消息，而是最多尝试 3 次（`wakeMaxAttempts`，默认 3）；仍失败则把交接标记为 `failed` 并跳过，不循环、不声称送达。证据不匹配、主管忙碌或无法确认主管空闲时也会跳过。
- 「主动提醒」是另一条系统提醒通道，用于提醒主管有待补交接卡。它需要同时开启交接卡提醒，只在主管空闲且存在待补交接卡时按频率上限发送；提醒不是用户授权，不会自动派工，也不构成新的用户指令。
- 诊断文件只保存事件、阶段、错误码、短标识和计数（上限 256 KiB / 2000 条，保留一份 `.bak`），不保存消息、笔记、提示词或凭据。设置卡可按需读取有界摘要。

## 重启协调（默认关闭）

- `restartCoordinator` 默认关闭；开启后，主管可在全机稳定空闲时准备一次重启交接，并通过 `supervisor_request_restart` 请求（确认卡）；`supervisor_cancel_restart` 可取消。关闭设置会立即撤销待执行交接并写取消标记。
- 全机稳定空闲门禁：任一其它 agent/session 在运行、排队、等待输入/审批，存在未完成 job/schedule、活跃团队任务、插件操作或状态锁等，都会拒绝准备重启，不写交接、不启动 watchdog。
- 默认模式是 wait-only：外部 watchdog 只等待用户从托盘或应用菜单完全退出 DSH 一次，然后重新打开 DSH；重启后只有 watchdog 证据匹配、目标仍是当前规范主管且主管空闲时，才会尝试投递一条一次性 queue 唤醒通知。用户手动重开、取消、超时、失败或同 boot/HMR 不唤醒；等待窗口 `restartWindowMinutes` 默认 15 分钟（5–60），到期失效。
- 取消：主管可在等待期间取消；watchdog 在等待循环和拉起前检查取消标记。发送/拉起失败有固定状态与诊断，不会把重启说成已完成。
- 受控强杀（`restartForceAfterIdle`，默认关闭）：仅在 `restartCoordinator` 同时开启时有效。主管成功请求且完成本轮回复、主管和所有会话持续稳定空闲约 5 秒、通过门禁并完成必要的 state/收件箱/账本同步与 live session flush 后，才可能写一次性 go；任何新活动、取消、过期、设置变化、watchdog 不可用或身份/进程树不确定都会中止强杀。
- 外部 watchdog 在结束进程前会再次核验 go、取消/abort、Host 与进程树身份；只结束经核验的当前 DSH 实例树，不按进程名批量结束，也不触碰树外进程。**受控强杀是非优雅退出，可能丢失尚未落盘的尾部内容**；取消只在真正开始结束进程（`termination_started`）之前有效，开始后取消无效；失败不循环重试、不保证拉起，需手动打开 DSH。
- 重启功能仅支持 Windows（非 Windows 返回 `unsupported-platform`）；默认的 wait-only 不是零点击，仍需要用户退出 DSH 一次；不包含 UIA、托盘自动点击或退出对话框自动确认。
- 缺少 PowerShell 7 时，插件和其它功能仍可用；重启请求执行失败并报告 `powershell7-unavailable`，不会启动 watchdog。

### PowerShell 7 与 watchdog

- 只有「允许主管安排重启」或「允许空闲后自动结束并重开 DSH」需要 PowerShell 7；普通主管、通知、审批、记忆、诊断不需要。
- 固定绝对路径查找 `pwsh.exe`：环境变量 `DSH_SUPERVISOR_RESTART_PWSH`（必须指向 `pwsh.exe` 的绝对路径），`ProgramFiles` / `ProgramW6432` 环境变量对应目录下的 `PowerShell\7\pwsh.exe`，`C:\Program Files\PowerShell\7\pwsh.exe`，以及 `%LOCALAPPDATA%\Programs\PowerShell\7\pwsh.exe`。**不搜索 PATH**；PowerShell 7 装在其他位置时需设置环境变量后重新启动 DSH。
- 调用参数包含 `-NoLogo -NoProfile -NonInteractive -File`，**不附加 `-ExecutionPolicy Bypass`**；当前有效执行策略必须允许运行本地脚本，否则重启失败。未发现需要管理员权限或 UAC 提权的情况。
- 一个登录会话共享一个 `Local\DSH-PluginAutoRestart-Watchdog` 互斥量与一个日志目录，因此只支持单桌面、单实例；多个 profile 或实例并发使用不属支持范围。
- watchdog 日志目录默认为 `%LOCALAPPDATA%\DSH-PluginAutoRestart`，包含 `watchdog.jsonl`、`state.json` 和 `diagnostics/`。每次直接拉起 DSH 的尝试（包括成功的尝试）都会把 stdout/stderr 重定向到 `diagnostics/` 下的文件；这些日志/诊断可能包含本地路径、进程 ID，以及带 `?token=` 的本地 URL 认证令牌等敏感信息，分享前必须脱敏。

## 设置与默认值

设置保存在当前 DSH profile 的插件配置中；插件不读取也不保存任何 API key。设置页只渲染即时（`.volatile()`）字段，保存后通常在下一次请求或检查时生效。`workspaceRoot` 与 `workerPreset` 是普通 profile 配置字段，不在设置页；它们在 profile 的插件配置（例如 `cordis.patch.yml` 覆盖层）中修改，生效时机取决于 DSH 的 profile 重载，首版未单独实测。

| 设置页标签（Config 字段） | 默认值 | 说明 |
|---|---|---|
| 主管模型 / 工作模型（`supervisorModel` / `workerModel`） | 继承 DSH 默认 | 留空即继承；显式选择会同步成为当前 DSH profile 的默认模型，切回继承不会自动还原。 |
| 工作会话权限（`workerPermission`） | 继承 DSH 默认 | 只对新建的受管工作会话应用，不自动修改已有会话；选项通常为继承 DSH 默认、只读、工作区写入、自动审查（仅 DSH 权限目录提供 `auto` 时显示）、完全访问（危险）。完全访问会关闭沙箱限制并免除审批，需要用户明确选择。 |
| 主管审批（`supervisorApprovalRouting`） | 开启 | 审批转呈的路由开关；真的转给主管还取决于工作会话权限、主管模式等条件，见「权限与审批」。关闭后由 DSH 原生审批处理。 |
| 主管模式（`supervisorAuthority`） | 可动手（`full`） | 可切换为只读顾问（`readonly`）；只读顾问只能查询，所有写操作、队列修改和审批决定都会被拒绝；工作会话审批改由用户确认。 |
| 提前压缩阈值（DSH 估算 tokens）（`supervisorContextLimit`） | `300000` | 以 DSH `chars/4` 估算 token 为单位的软阈值，不是硬上限或计费口径；范围 50,000–2,000,000，`0` 只关闭提前阈值，不关闭 DSH 内置压缩；模型窗口较小时自动降低。 |
| 交接卡提醒（`handoffReminder`） | 开启 | 主管查询会话时提醒「有回报尚未写入交接卡」的会话；只读提示，不会自动写。 |
| 主动提醒（`proactiveReminder`） | 关闭 | 需要同时开启交接卡提醒；只在主管空闲且存在待补交接卡时按频率上限发送系统提醒；不是用户授权，不自动派工。 |
| 回报通知卡（`reportNotification`） | 关闭 | 关闭时回报作为普通消息进入主管会话；开启后尝试显示为通知卡片，失败回退普通消息。 |
| 消息通知卡（`messageNotification`） | 开启 | 主管发给工作会话的消息优先显示为通知卡片；失败回退普通消息，并保持 queued / 插入当前步骤语义。 |
| 审批通知卡（`approvalNotification`） | 开启 | 转给主管的权限审批优先显示为通知卡片；失败回退普通消息，完整保留审批内容与长参数。 |
| 允许主管安排重启（`restartCoordinator`） | 关闭 | 开启后主管才能使用重启请求与取消工具；关闭会撤销待执行的交接。 |
| 等待窗口（分钟）（`restartWindowMinutes`） | `15` | 范围 5–60 分钟；到期后安排失效，watchdog 不会拉起新实例。 |
| 允许空闲后自动结束并重开 DSH（`restartForceAfterIdle`） | 关闭 | 受控强杀开关；仅在「允许主管安排重启」同时开启时有效；实验性、非优雅退出，详见「重启协调」。 |
| 表达人格（`personaPreset` 等） | 活泼预设、均衡简洁度、默认表情 | 可编辑内置预设、新增预设、调整简洁度与表情、添加自定义表达指令；只影响表达，不改变工具、权限、审批或记忆规则。 |

不在设置页显示的 Config 字段：

| Config 字段 | 默认值 | 说明 |
|---|---|---|
| `workspaceRoot` | `~/dsh-workspace` | 工作区根目录；不是即时设置项，设置页不渲染；在 profile 的插件配置中修改。 |
| `workerPreset` | `standard` | 新建工作会话的默认 DSH preset；允许 `standard`（默认）/`minimal`/`cordis`/`ptc`；不是即时设置项，在 profile 的插件配置中修改。 |

## 数据文件、日志与隐私

插件数据按 DSH profile 隔离，默认位于 `$DSH_HOME/dsh-supervisor-lite/profiles/<profile>/`（`DSH_HOME` 未设置时通常为用户主目录下的 `.dsh`）。本地文件是普通 JSON/JSONL 文本，**不是加密存储**；能读取该目录的人可以看到其中的标题、标签、交接卡、笔记和回报内容。

| 文件或目录 | 内容 |
|---|---|
| `state.json`、`state.json.bak` | 受管名册、用途标签、交接卡、长期笔记、审批覆盖、会话级设置记录等。 |
| `inbox.json`、`inbox.json.bak` | 有界回报收件箱。 |
| `report-deliveries.json`、`message-deliveries.json`（各带 `.bak`） | 回报与主管消息的有界去重账本；主管消息账本还记录队列关联标识和状态，不保存消息正文。 |
| `diagnostics.jsonl`（带 `.bak`） | 有界本地运行诊断（256 KiB / 2000 条），只包含事件、错误码、阶段、计数和短标识等有限信息。 |
| `restart-handoff.json`、`restart-handoff.last.json` 等 | 仅在启用重启协调后出现，保存待执行/最近一次重启交接与取消标记。 |
| `restart-force-<runId>.go`、`restart-force-<runId>.abort` | 仅在启用受控强杀后出现，是 Host 与 watchdog 之间的一次性协调文件，过期或中止后会被清理。 |
| `state.json.pre-purge-missing-*.json` | 在用户要求清理已缺失会话的名册元数据时，插件生成的独立 state 备份。 |
| `%LOCALAPPDATA%\DSH-PluginAutoRestart` | 启用重启协调后的 watchdog 目录，包含 `watchdog.jsonl`、`state.json` 与 `diagnostics/`；其中的日志/诊断可能包含敏感信息，见下文。 |

- 主 `state.json` 损坏时，插件先保留损坏副本并尝试从 `.bak` 恢复；两份都损坏时才回退到空状态，不应把 `.bak` 当成唯一备份。
- 笔记上限 200 条，归档仍计入上限，永久删除才释放；回报收件箱上限 100 条 / 512 KiB，单条报告最多保留 8000 字符，超限淘汰旧记录；两个投递账本各最多 500 条，带 `.bak` 轮转/回退。插件不会自动整理或清理长期历史。
- 插件诊断日志不写入消息、报告或笔记正文，也不写入提示词、调用参数或凭据；它只记录事件名、错误码、阶段、计数、短标识和必要的数字字段。队列正文不写入诊断或投递账本；消息账本只记录 `messageId`、`rpcId`、状态等标识与关联信息。
- watchdog 的日志与诊断可能包含本地路径、进程 ID，以及每次直接拉起 DSH 尝试（包括成功尝试）写入的 stdout/stderr；这些输出可能包含带 `?token=` 的本地 URL 认证令牌等敏感信息。分享诊断或提问前必须先脱敏，不要直接公开 watchdog 日志、完整 profile 或收件箱内容。
- 插件不包含遥测，也不向作者服务器上传数据；浏览器端设置页和标签页只请求 DSH 同源本地接口。模型调用经用户配置的 DSH 发往模型提供方，适用对应服务条款。
- 升级、卸载或迁移 profile 前，建议备份上述 state/inbox 及 `.bak`、两个投递账本、诊断、重启交接与强制模式协调文件；注意这些文件可能包含敏感内容。彻底移除插件数据时，先停用插件、取消待执行重启并确认 watchdog 已退出，再在备份后删除对应的 profile 数据目录和 watchdog 日志目录。

## 测试与构建

开发与测试：

```sh
pnpm install
npm test
```

- 公开测试套件共 12 组、346 项（其中默认 split 236 项，legacy 额外 110 项），覆盖核心状态与校验、split/legacy 工具、主管消息队列的归属/撤回/插队/编辑/恢复、模型与权限、消息与报告投递、审批通知、重启协调、受控重开，以及按任务覆盖与只读审批门禁。测试在进程内使用临时 `DSH_HOME` 与 mock 服务，不修改真实 profile。
- 从源码运行测试或构建需要 Node.js + pnpm；本版已实际使用的打包命令是 `pnpm pack`，`npm pack` 未验证，不应当作等价替代。`@deepseek-ai/schemastery` 在运行时由 DSH 提供（`peerDependencies` 声明 `~3.21.0`），测试/开发时通过 `devDependencies` 使用精确 `3.21.0`。
- `ptc` 的 `run_code` → `supervisor_report` 往返与只读 worker 的写入拒绝已在隔离 DSH 0.4.0-rc.1 运行时验证；隔离测试未使用外部模型提供方凭据。
- npm 发布包只包含 `package.json` 的 `files` 列出的运行时与文档，不包含 `test/`；`npm test` 用于源码仓库的开发验证，从 npm 安装后不应运行或依赖该脚本。
- 源码运行测试时使用 DSH 0.4.0-rc.1 自带的 Node 运行时；`package.json` 未声明 `engines.node`，不承诺未测试的 Node 版本。

## 限制

- 当前只在 Windows + DSH Desktop 0.4.0-rc.1 上实测；其它平台未测试，其它 DSH 版本不兼容并被拒绝。
- 只管理主管自己名册中的受管工作会话；不接外部事件源或定时任务，不支持工作会话之间互发消息。
- 不提供 Windows 服务、UIA、托盘自动点击或退出对话框自动确认；受控强杀是非优雅退出，可能丢失未落盘内容。
- 不保证跨 DSH 版本 API 兼容；升级 DSH 后应重新运行测试。
- 模型、工具与审批行为仍受 DSH 本身的权限、沙箱与账号配置约束。
- DSH 在当前 Windows 构建提示文件沙箱执行为部分覆盖；只读 worker 的已测写入路径被拒，但不构成完整操作系统级文件隔离保证。
- 队列只处理当前主管自己的待处理项，不支持重排、合并或清空；正常退出会清空 pending，强杀残留恢复后可能需要 `resume` 或新消息唤醒，不保证跨重启保留。
- 任务级预设开放 `standard`（默认）、`minimal`、`cordis`、`ptc`。`minimal`/`cordis` 不是降权或只读预设，仍继承 Host 可见工具并受同一权限/审批链路约束；任务级权限只开放 `read-only` 和 `workspace-write`；已有工作会话不能切换预设。
- 自动授权审查是 DSH 的独立实验功能，与审批转呈的实机组合尚未验收；必须由用户主动启用并在当前会话选择后才生效。
- 记忆管理只有 Markdown/JSON 导出、没有导入；界面当前为中文；`workspaceRoot`/`workerPreset` 不在设置页，生效取决于 profile 重载。

MIT License · Copyright (c) 2026 Clover-bee
