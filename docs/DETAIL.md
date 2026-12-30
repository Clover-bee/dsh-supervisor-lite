# Supervisor（dsh-supervisor-lite）技术说明

本文件描述 0.1.3 的实现、配置与安全边界。当前已实测/支持范围为 **Windows + DeepSeek Harness Desktop 0.4.1-alpha.1**（`engines.dsh` 为 `^0.4.1-alpha.1`）；其它平台未测试，范围外的 DSH 版本由插件管理器判为不兼容而拒绝安装/加载；DSH 0.4.0-rc.1 对应 0.1.0。

## 组成

- `index.js`：DSH Host 半边。初始化主管工作区与主管会话，注册 `supervisor_report`、设置路由、审批转呈、模型/权限目录、上下文阈值 guard、主动提醒与重启协调运行时。读取 profile 级 state，不提供任意路径写接口。
- `preset.js`：主管预设半边。注册主管工具、legacy 批量工具、审批决策工具与定时任务工具；split 模式默认注册 18 个模型可见工具，legacy 模式注册 4 个；可选重启工具仅在 `restartCoordinator` 开启时动态注册，开启后 split 为 20 个、legacy 为 6 个。
- `client.js`：浏览器半边。提供侧边栏/会话头的用途标签投影、会话审批切换、设置页面与记忆管理面板。设置表单同时注册在 `plugins.bundle.config`（旧入口）和 `settings.section`（设置侧栏「主管设置」，id `dsh-supervisor-lite`，order 55）；两处复用同一个 `PersonaConfigCard` 与同一 `configForms` 表单。`ctx.slots.inject` 在缺少该槽位的精简 Web 构建中不会注册，旧入口仍可用。
- `cordis.patch.yml`：声明主管预设、原生工具允许名单、隔离压缩组、默认的 `workerPreset: ptc`，并为主管预设在 preset scope 挂载官方 `@deepseek-ai/dsh-time-context`（`timeZone: Asia/Shanghai`，默认 10 分钟刷新）。不包含机器相关路径、模型或凭据。
- `lib/core.js`：计划校验、确认卡、执行、会话目录、台账、记忆/交接操作、待处理消息队列控制与结果渲染。
- `lib/split-tools.js` / `lib/toolset.js`：split 模式单动作工具定义与工具集选择。
- `lib/queue-control.js`：`supervisor_queue` 的参数校验、主管归属筛选、DSH 队列调用、等待项 ID 变化后的唯一迁移匹配与结果渲染。
- `lib/schedule-tool.js`：`supervisor_schedule` 的参数校验、写操作确认卡、本插件创建任务的归属记录/过滤、最多 20 个归属任务、活跃任务去重与创建串行化、重复任务的官方 RRULE count/until 有界编码；持久化、计时、错过策略和实际投递全部委托给 DSH 官方 `ctx.schedule` 服务，不在插件内另建计时器或任务存储。主管时间上下文由 preset 挂载的官方 `dsh-time-context` 提供，本插件不再添加动态 system 节。
- `lib/action-guide.js` / `lib/validation-errors.js`：字段/结构错误指南与错误分型。
- `lib/session-overrides.js` / `lib/session-settings-schema.js`：按任务 preset/model/permission 的预检、应用、读回与回滚。
- `lib/permissions.js`、`lib/approval.js`、`lib/session-approval.js`、`lib/approval-notification.js`：权限预设、审批转呈、会话审批覆盖与审批通知卡。
- `lib/model-config.js`、`lib/model-apply.js`、`lib/model-catalog.js`：全局模型配置、启动/复用 worker 时的模型应用与只读模型目录。
- `lib/store.js`：profile 级 state 读写、原子替换、`.bak` 恢复和跨进程 `state.lock`。
- `lib/note-schema.js`、`lib/report-inbox.js`、`lib/report-delivery.js`、`lib/message-delivery.js`、`lib/handoff-reminder.js`、`lib/proactive-reminder.js`、`lib/diagnostics.js`：结构化记忆、报告收件箱、通知卡投递、提醒与脱敏诊断。`message-deliveries.json` 可记录 `messageId`/`rpcId`/`status` 以关联排队项，不保存消息正文。
- `lib/restart-*.js` 与 `scripts/restart/`：默认关闭的重启协调与受控重开脚本。

## 平台与依赖前置

- 当前已实测/支持范围是 Windows + DSH Desktop 0.4.1-alpha.1；其它平台尚未测试。`engines.dsh` 为 `^0.4.1-alpha.1`，范围外的 DSH 版本不兼容，由插件管理器拒绝安装/加载；DSH 0.4.0-rc.1 对应 0.1.0。
- 正常使用不依赖 PowerShell。只有 `restartCoordinator` 与 `restartForceAfterIdle` 需要 PowerShell 7（`pwsh.exe`），且仅 Windows 支持；非 Windows 会报告 `unsupported-platform`。
- 插件只按绝对路径查找 `pwsh.exe`：标准安装位置，或环境变量 `DSH_SUPERVISOR_RESTART_PWSH` 指向的绝对路径（不查 `PATH`）。调用不带 `-ExecutionPolicy Bypass`，因此有效的 PowerShell 执行策略须允许本地脚本；未发现管理员权限或 UAC 要求。完整查找路径见「PowerShell 7 与 watchdog」。
- 从源码运行测试或打包需要 Node.js + pnpm；开发验证使用 DSH 0.4.1-alpha.1 自带的 Node 运行时。`package.json` 未声明 `engines.node`，也不承诺未测试的 Node 版本。
- `@deepseek-ai/schemastery` 是 DSH 宿主提供的共享包：`peerDependencies` 为 `~3.21.1-alpha.1`，与 DSH 0.4.1-alpha.1 携带的 `3.21.1-alpha.1` 对齐；`devDependencies` 使用精确 `3.21.1-alpha.1`。以 tarball 安装到 profile 层时，带 peer/dev 声明的插件行按 profile 查找并回退到 DSH 自带包（DSH `dsh-app-boot` 的 profile-resolution 规则）。
- 当前界面以中文为主；`locale/en.json` 只提供英文包元数据，不是完整英文界面。

## 安装、升级与生效

- DSH Desktop 的「添加插件」对话框支持包名（可带版本）、Git 地址、tarball 和本地绝对路径。推荐直接输入 npm 包名 `dsh-supervisor-lite`（需要固定版本时写 `dsh-supervisor-lite@0.1.3`）安装。
- 若在插件市场的搜索中暂未显示本插件，可直接用 npm 包名安装，或使用本地 `.tgz` / Git 地址；市场是否显示取决于收录情况。
- 本地安装包：使用 `dsh-supervisor-lite-0.1.3.tgz` 的绝对路径。可从 npm 获取，或在仓库根目录执行 `pnpm pack` 生成（需要 pnpm）。如页面提供 SHA-256，安装前应校验；Releases 若提供预构建的 `.tgz` 也可下载后使用。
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
- `supervisor_schedule`：通过 DSH 官方 `ctx.schedule` 创建、列表、查看、修改、暂停、恢复或取消**当前主管自己的**持久化定时任务；支持相对延迟、绝对/本地时间、固定间隔和每日时刻。
- `supervisor_decide_approval`：主管对工作会话的转呈审批做 allow-once / deny 决策。

`DSH_SUPERVISOR_TOOLSET=legacy` 时仅注册 `supervisor_catalog`、`supervisor_act`（批量动作）、`supervisor_decide_approval` 与 `supervisor_schedule`，为非默认兼容模式。重启功能开启时动态增加 `supervisor_request_restart` 与 `supervisor_cancel_restart`；默认关闭时不出现。默认 18 个工具，启用重启协调后 20 个（legacy 默认 4 个、启用后 6 个）。

工具参数由运行时代码严格校验；不依赖 DSH 自动执行 schema 入参校验。结构/缺字段错误返回字段指南与最小示例；空值错误和语义/状态错误保留各自原有说明。写工具动作字段的长度超限错误只有在文本自身同时包含字段、上限（字符或 UTF-8 字节）、实际长度、超出量和至少应移除数量，且数值一致（超出量 = 实际 − 上限、至少移除量 ≥ 超出量）时，才省略完整字段指南；否则继续附带完整字段指南。`update_handoff` 的 `summary` 上限 500 字符、`pending` 上限 800 字符，笔记正文上限 2000 字符；`create_session` 与 `send_message` 的文本必须非空。0.1.3 起，每个工具字段的说明补齐 Optional/Required、省略/默认、空串/null/空白、长度、枚举与动作条件（如 `create_session` 的 workspace/newWorkspace 二选一、`update_handoff` 的 handoff/clear、`supervisor_schedule` 的时间规则）；运行时仍是最终权威，schema 只表达类型、必填对象字段和部分枚举/数值范围，不能表达的条件与别名规则写在说明和运行时校验中。

### 工具输出与校验（0.1.2）

- 写回执不再回显正文：`update_handoff` 返回会话 ID、摘要/待办的字符数、标签来源与核实状态；`add_note` / `update_note` 返回笔记 ID、类型、范围、状态、正文字符数与标签。写入的完整内容仍保存在状态中，可用 `supervisor_catalog` 或设置页记忆面板读取。
- 长度错误：`supervisor_act`/单动作写工具的动作字段长度错误带字段、上限、实际长度、超出量和至少应移除数量（字符或 UTF-8 字节），覆盖 `update_handoff` summary/pending、笔记正文与 source/tags/session_id/refs、`create_session` title/message/newWorkspace/preset/model、`create_workspace`、`update_tag` purpose/topics/fits/excludes、`send_message` message、`rename_session` title 等；`supervisor_queue` 的 itemId/编辑正文和 `supervisor_catalog` 的 noteTag/reportId 也使用相同数值格式。仅当文案自身包含这些信息且数值一致时才省略完整字段指南；结构/缺字段、空值错误和未满足条件的错误保留完整指南。
- `supervisor_catalog` 精简固定样板：隐藏空会话提示、记忆提醒、收件箱提示、惯例/偏好/台账/报告说明与分页提示改用短句，健康摘要格式不变；会话 ID、状态、交接/笔记/报告正文与操作提示仍保留。
- schema 固定上下文：最终未新增 `minLength` / `maxLength` 或额外上限描述。用 `preset.apply()` 捕获静态定义（name/description/parameters）测量，split 17 工具为 19,507 JSON 字符、legacy 3 工具为 10,387，均与 0.1.1 相同（delta 0，JSON 字节也相同）；每请求固定开销不增。早期实现评估过添加限制提示，但防错收益未证实且会增加固定上下文，最终撤回。
- 审批、只读硬门禁、重启协调与消息投递语义未变；state 的 `scheduleTasks` 兼容新增可选 `timingKey`，其余状态结构保持兼容。工具数量和 DSH 传入的参数结构未变（`supervisor_schedule` 新增可选 `confirm`），而工具说明、schema 的 `consolidate_notes.status` 枚举收紧及提示上下文的变化已在下方单列。

### 工具契约与 schema 测量（0.1.3）

- 0.1.3 补齐必要运行时语义：`supervisor_catalog` 的空串/null 过滤语义、长度与排序限制；写工具的必填/条件互斥、长度、省略/空/清除/重置差异；`supervisor_update_handoff` 的 partial patch 与 clear；笔记的 `kind/scope/status` 空值重置与数组限制；`supervisor_queue` 的动作专属必填；`supervisor_decide_approval` 的裁剪；以及 `supervisor_act` 并集字段的动作适用性。JSON Schema 已表达的 type/required 不再重复写成整句，说明只保留 schema 不能表达或容易误解的规则；`supervisor_act` 的 item 仍是 13 个动作字段并集，运行时按动作白名单拒绝不适用字段并提供字段指南与最小示例。**结构字段差异只有一处**：split 的 `supervisor_consolidate_notes.status` enum 从 0.1.2 的三值（active/superseded/archived）收紧为 `['active']`；其它工具的 type/required/enum/数值范围与 0.1.2 相同（legacy `supervisor_act` 并集的 status enum 仍为三值，由运行时只接受 active）。先前“schema 结构字段完全不变”的表述不准确，现予更正。
- **A-only 工具定义增量（固定 `preset.apply()` 捕获 `{name,description,parameters}`，不含 output schema）**：0.1.2 基线 split 17 工具 **19,507 JSON 字符 / 19,643 UTF-8 字节**、legacy 3 工具 **10,387 / 10,447**。0.1.3 的既有工具重算为 split **20,246 / 20,376**（A-only **+739 字符 / +733 字节，+3.79% / +3.73%**）、legacy **10,870 / 10,928**（**+483 / +481，+4.65% / +4.60%**），均控制在 5% 目标内。`preset` 字段说明已改为 `default workerPreset (package ptc)`：实际默认跟随配置的 `workerPreset`，包内 fallback 为 `ptc`，profile（含当前 live）可配置为 `standard`，不能写成固定默认 ptc。
- **A 的其它可见文本开销（单列，不属于 `preset.apply` 工具定义口径）**：政策提示相对 0.1.2 增加 **+210 split / +183 legacy 字符**（当前 split 11,275、legacy 19,958），来源是 `supervisor_schedule` 工具行与到点消息触发说明、Auto review/审批语义修正、旧 tagSource 字面量改真实别名；确认卡、时区与有界重复的详细规则放在工具说明中，不是本轮政策提示新增内容。worker 侧 `supervisor_report.message` 描述 **149→196 字符（+47）**。若把这些也并入“宽口径 A 文本”，则 A 总增量为 split **996 字符**（工具 739+政策 210+worker 47，约 5.11% 的 19,507）、legacy **713 字符**（483+183+47，约 6.87% 的 10,387）；这两个宽口径比例高于 5%，不能只报工具定义而隐去。政策与 worker report 不属于 preset.apply 的 18/4 工具定义，故 B/A-only 表分别统计。
- **B 新增工具/上下文增量（单独列，不混入 A-only）**：新工具 `supervisor_schedule` 定义 **3,009 字符 / 3,009 字节**（含 count/until 有界重复、confirm 与对应说明）；0.1.3 含新工具总计 split 18 工具 **23,255 / 23,385**、legacy 4 工具 **13,879 / 13,937**，相对各自 0.1.2 基线总增量 **+3,748 / +3,742** 与 **+3,492 / +3,490**。**时间上下文改用官方 `dsh-time-context`**（10 分钟默认刷新，注入带 source 的持久用户快照，而非每秒变化的 system 节）：真实隔离 Host 中连续 18 次模型请求（跨多步/多回合，均在 10 分钟内）每次历史中始终只有 **1 条**时间读数，单条含 framing **299 字符**；首步新增一次 299 字符，后续步骤在该区间内新增 **0**；18 次请求的 `systemChars` 恒为 16,112，动态 time system 消息数为 0。超过 10 分钟后的下一次 eligible step 会再追加一条约 299 字符的读数并保留到压缩；它以 chars/4 粗估约 75 tokens/条，不是真实 tokenizer。该读数不属于工具定义 JSON，是 B 的提示上下文开销。旧动态 `supervisor:time` 节（154 字符且每个秒变步骤追加约 223 字符 system 历史）已删除。
- 政策提示与 worker report 的当前长度见上；0.1.3 测试对 tool JSON 的总护栏为 split 23,400、legacy 13,950，并按 0.1.2 既有工具总量额外断言 A-only ≤5%。这些预算只作为增长护栏，不代表实测 token；JSON 字符数/4 只是粗略估算，本次未测真实模型 tokenizer 或账单 token。
- 新增回归覆盖：`supervisor_catalog.reportId` 空串/空白拒绝、null 当无单报告、`notesQuery` 空串允许但 null 拒绝、`notesSort` 空串拒绝、`includeUntagged` 只有字面 false 关闭；`consolidate_notes` split schema 的 status 只允许 active；工具/字段说明非空且 required 引用的属性存在；schedule 说明包含归属、Host 必须运行、错过策略、权限限制、断电/崩溃重复投递、确认卡和有界重复；主管 preset 不再注册动态 time 系统节，并静态验证 `cordis.patch.yml` 挂载官方 time-context + Asia/Shanghai。

## 主管消息队列

- **可见范围**：`list` 只显示能确认来自当前主管的待处理消息（`source.kind === 'supervisor-message'`，或投递账本的 `messageId`/`rpcId` 命中且会话、主管匹配）。其它待处理项只统计数量，不显示 ID/正文，也不能管理。`list` 给出 `itemId`、queued/steering 状态、完整 next-turn 队列的 1-based 位置、账本时间、字符数、160 字符摘要；`full=true` 返回全文。
- **只读与不唤醒**：live Agent 直接读取 `agent.inbox.nextTurn`/`nextStep`；冷会话只尝试读取 `sessionController.projections()` 的 `values.inbox`，不可读时返回 `queue-unavailable`。查看列表不调用 `resolveAgent`、不创建或唤醒 Agent。
- **操作边界**：只读顾问模式只允许 `list`；其它动作返回 `readonly`，不调用 DSH 变更接口，也不改队列。`remove`/`edit` 只接受当前主管自己的待处理项；`steer` 还要求 live Agent 处于 `running` 且该项仍在 queued，否则返回 `steer-unavailable` 并保持原状；`resume` 对无待处理项返回 `no-pending`，对 live running 返回 `already-running`，不会重复唤醒。所有操作经 DSH `sessionController.updateQueue` / `resumeQueue`；已不在队列（`session/queue-item-not-found`）映射为 `not-pending`，不重试、不重复删除。错误只返回清洗后的 DSH 错误码，不回显 DSH 原始 message。
- **编辑与归属**：`edit` 仅接受非空字符串，保存为标准 `[Supervisor message]` 前缀加纯文本 body 的 text block；不会重复叠加已有前缀。操作后若等待项 ID 改变，只有能唯一匹配到“新的本主管所属项，且 source/content 符合预期”的迁移才更新账本；有歧义时报告未知状态。账本只更新关联字段和 `queued`/`steering`/`removed`/`not-pending` 状态，不写正文。
- **回执与 catalog**：`send_message` 在入队后，如队列可读且本次消息仍在队列或还有其他主管 pending，返回 `queue.state`（`queued`/`steering`/`not-pending`/`unknown`）；queued 项含位置，同时给出主管待处理总数。队列不可读时为 `unknown`；空闲直送且没有其他主管 pending 时省略 `queue` 字段与 `Queue:` 行。`supervisor_catalog` 只对当前返回页的 live Agent 读取 inbox，有主管待处理项时追加 `| pending=N`；不读冷会话 projection、不唤醒会话，缺少可选 `agents` 服务时安静降级。
- **安全影响**：本功能只通过 DSH 公开队列 API 管理等待中的主管消息，不修改其它来源的队列项，不改变 DSH 队列语义，也不把消息正文写入投递账本或诊断。
- **持久化边界**：队列由 DSH 持久化，但正常退出会清空 pending；强杀残留恢复后可能需要 `resume` 或新消息唤醒，不能承诺跨重启保留。

## 定时任务（supervisor_schedule，0.1.3）

- **官方能力复用**：DSH 0.4.1-alpha.1 的 Web/SDK bundle 挂载 Host 级 `@deepseek-ai/dsh-schedule` 服务；官方 `dsh-tool-schedule` 的四个 RRULE 工具面向 Host 全部任务且未挂到主管 preset。本插件不引入官方四工具，不新建本地计时器、任务文件或重复调度器，而是由 `lib/schedule-tool.js` 通过 `ctx.get('schedule')`（兼容 `ctx.schedule`）直接调用官方服务的 `create` / `list` / `view` / `edit`。目标 Host 不提供该服务时，`supervisor_schedule` 明确报不可用，不静默降级。Host 必须运行才能到点投递；任务由官方服务持久化并跨重启保留。
- **存储位置与归属**：官方 Schedule 使用 storage-domain 后端，默认 JSON 为 `$DSH_HOME/storages/schedule.json`（unit `schedule` v3；SQLite 后端时为对应存储），任务记录包含标题、prompt 原文、目标会话、时间规则、状态、修订时间及投递历史/回执。插件自身的 `$DSH_HOME/dsh-supervisor-lite/profiles/<profile>/state.json` 不保存任务本体，但在 `scheduleTasks` 中保存由本插件创建任务的 `{id, supervisorId, createdAt, timingKey?}` 归属记录；`timingKey` 记录规范化时间规则（含重复任务的 count/until 或 time_zone），用于去重及更新时间后的规则替换。该记录随 profile state 跨重启保留。`supervisor_schedule` 创建时固定 `target={kind:'session',sessionId:<当前主管会话>}`，`actorSessionId` 使用主管会话 ID；`list`/`view`/`update`/`cancel` 只接受 **同时** 在归属记录中、`supervisorId` 为当前主管且官方 target 仍指向当前 canonical 主管的任务。其它会话、UI/官方工具创建、甚至目标恰好也是当前主管但不由本插件记录的 Host 任务都不显示、不修改、不计入 20 个上限，也不会获得重启门禁豁免。`cancel` 成功后移除归属记录；取消/外部删除留下的过期 ID 不会让其它任务可见。插件版本升级不会迁移或删除旧任务；若主管会话被重建为新的 ID，旧归属记录与旧任务不再匹配新主管。
- **动作、字段与确认卡**：`action` 必填，运行时先 trim 并转小写，接受 `create|list|view|update|cancel`。未知字段、非对象入参、动作不适用的字段一律拒绝。`list` 无必填字段，按官方分页读取并过滤后最多显示当前主管的前 20 个任务（含 active/paused/ended；`cancel` 删除后才释放名额）。`view` 必填 `id`（trim 后 1–200 字符），仅返回本主管任务并回显 `prompt`；`create/update` 回执不回显 prompt，`list` 行列出 ID、标题、状态、规则、下次/计划时间和最近成功投递时间。`cancel` 必填 `id`，可删除已结束任务，但不会撤回已经进入会话收件箱或正在执行的消息。**写操作（create/update/cancel）默认弹确认卡**，与主管写工具使用同一 `userQuestions.ask` 合同：question id `supervisor-confirm`、header `主管请确认`、选项 `确认执行`/`退回修改`，操作参数在卡片中展示。只有调用方明确收到授权或执行例行操作时才可传 `confirm:false` 跳过卡片；`list/view` 是只读动作，不接受也不使用 `confirm`。卡片 unavailable 时返回 `confirmation-unavailable`，用户退回时返回 `needs_revision` 并附反馈；两者都不调用官方写服务、不改 task/state。确认通过后才重新读取 state、权限和归属，并以确认前读取的 `current.updatedAt` 作为 `expectedUpdatedAt`；若确认期间任务被并发修改，返回冲突而不覆盖。`create` 在确认后进入串行队列并再次做上限/去重/归属检查。真实 UI 卡片的鼠标点击未在自动冒烟中执行；确认流程由单测、确认卡合同/渲染断言和 `confirm:false` 冒烟覆盖。
- **创建与有界重复**：必填 `title`（trim 后 1–120 字符）和 `prompt`（trim 后 1–2000 字符），并恰好给一个时间字段：`after_seconds`（整数秒，≥1，一次性相对延迟）、`at`（`YYYY-MM-DDTHH:mm[:ss[.SSS]]`，带 `Z`/`±HH:MM` 或以 `time_zone` 解释本地时间，必须是未来）、`every_seconds`（整数秒，**≥60 且为 60 的倍数**，固定间隔重复）或 `daily`（**只允许 `HH:mm` 或 `HH:mm:ss`**，在 `time_zone` 中每日重复；不接受小数秒）。`time_zone` 可选、IANA 时区名、最长 100 字符；只允许与 `daily` 或不带偏移的 `at` 同用，默认固定为 `Asia/Shanghai`（不从 Host/浏览器时区推断）；与 `after_seconds`/`every_seconds`/带偏移的 `at` 同传会被拒绝。重复时间必须给出有界终止条件，二选一且互斥：`count` 为 1…1000 的发生次数（省略时默认 100），或 `until` 为 ISO 时间（`Z`/偏移；`daily` 也可用带 `time_zone` 的本地未来时刻）；`until` 不得早于首次发生。每次重复任务都被转成官方 `kind:'rrule'` timing：`every_seconds` 生成 `FREQ=MINUTELY;INTERVAL=<秒/60>`，`daily` 生成带 `DTSTART;TZID=<zone>` 的 `FREQ=DAILY`，并带 `COUNT` 或 `UNTIL`；官方 RRULE 的最小粒度为分钟，因此秒级小数/非 60 倍数不被接受。`count`/`until` 只可用于重复时间，用于一次性的 `after_seconds`/`at` 会被拒绝；`count` 上限与官方 RRULE 的 1000 上限对齐，不能创建无界重复。创建前再次读取归属任务做上限与去重检查；官方 `create` 成功后立即在 state 锁内写入含 `timingKey` 的归属记录，若写入失败会尝试删除刚创建的官方任务并报告未确认（进程恰在官方创建成功与归属落盘之间崩溃仍可能留下本插件不认识的 Host 任务；这是跨两个持久化系统的窄窗口，不能声称严格原子）。`prompt` 由官方服务原样持久化，插件没有凭据正则过滤，工具说明只做“不要写入凭据”的引导。
- **更新**：`id` 加至少一个 `title`/`prompt`/时间字段/`active`；`active:false` 暂停、`active:true` 恢复，省略保留。任何时间字段一旦给出就替换原规则（不是合并），且同样遵守创建时的互斥、有界重复与 `time_zone` 规则；替换重复时间时新规则也必须带 `count` 或 `until`，并同步替换归属记录中的 `timingKey`；仅给 `time_zone` 而不给时间字段会被拒绝。`title`/`prompt` 出现时必须非空且在各自上限内。`cancel` 和 `update` 都先 `view` 读取当前 `updatedAt`，确认后把它作为官方 `edit` 的 `expectedUpdatedAt`；另一处先修改导致修订不匹配时，服务返回 `schedule_conflict`，插件报告“changed concurrently, not updated/cancelled”，不覆盖。`schedule_not_found` 映射为归属范围内的找不到，未确认成功时不声称已修改/取消。`confirm:false` 只跳过确认卡，不跳过归属/并发/权限校验。
- **去重与并发**：本插件记录且目标为本主管的同一主管任务中，标题、prompt 和时间规则均相同的 **active** 任务会被复用，`create` 返回原任务并标记 `deduplicated`，渲染为“already exists; no duplicate created”；时间规则通过归属记录和运行时重新计算的 `timingKey` 比较：一次性 `at` 按绝对时刻，`after/every` 按规范化秒数及重复的 count/until/time_zone，`daily` 按规范化本地时刻、时区及 count/until；paused/ended 任务不复用，可重新创建。`create` 的检查、去重、官方调用和归属记账在插件进程内通过 Promise 队列串行，因此同一进程内并发创建不会突破 20 个上限或产生重复活跃任务。该保护只覆盖本插件的创建路径；官方 Schedule 本身是 Host-wide 管理 API，UI、官方工具或其它进程仍可能绕过此上限/去重创建任务（这些未归属任务也不占本插件名额），官方服务不提供每会话配额。
- **错过、重试与投递语义**：官方服务到期把任务说明作为 source.kind=`schedule` 的用户角色消息送入目标会话；主管会话空闲时会开启新的主管回合，忙碌时进入 next-turn 队列，目标会话复用时会占用执行槽直到 Agent 空闲。持久化保存已承诺的下次发生：Host 停机期间错过的到期任务在下次启动后投递，重复任务只投递最近一次错过的发生；一次性任务错过后也会在启动时投递；极端停机/时钟情况以官方 `scheduledAt` 计算为准。**但 Host 关闭会丢弃仍在目标会话 Inbox 中、尚未处理的 pending scheduled messages，且重启后不会重发**；不能把“已保存下次 scheduledAt”与“已进入 Inbox 的消息”混为一谈。官方的 **at-least-once** 仅指 Inbox 写入、投递回执/任务下次发生等分开的提交在崩溃、失败或正常释放 Agent 时可能重复或留下未处理消息，不代表 Host 跨关闭保留 Inbox；删除停止后续投递但不撤回已有消息，也不保证中止正在运行的模型回合。官方失败（恢复、创建、入队或写入）会保留任务并由 Host 记录警告，没有无限重试循环；后续管理修改、唤醒或重启可重试。插件的 `list/view` 能看到任务是否仍在、状态和最后一次成功投递时间，但不会读取或伪造 Host 日志；失败告警不等同于工具回执，投递回执也不代表模型执行成功。
- **权限与授权**：只有当前 canonical 主管可调用；`readonly` 顾问模式只允许 `list`/`view`，`create/update/cancel` 拒绝且不调用服务。定时任务不会提升任何权限：到点消息只是此前用户明确要求的延迟输入，不是新的用户授权；主管仍然只能使用固定的主管工具，工作会话权限、审批转呈、只读硬拒、确认卡和重启规则都不变。`prompt` 和任务记录属于可包含敏感内容的持久化数据，工具、诊断和安全说明禁止把凭据写入其中，但唯一强制的是字段长度/空值/动作校验。
- **与主动提醒、重启的关系**：主动提醒是插件自己的交接卡补写提示，独立于定时任务；到点投递不要求开启主动提醒，两者也不会互相冒充（定时消息有 `[SCHEDULE REMINDER]`/`source.kind=schedule`，主动提醒是 `[Automated reminder: supervisor memory check]`）。重启门禁仅把“**本插件归属记录中存在**、目标为本主管、状态 active、计划在未来且当前未执行”的定时任务视为可跨重启保留的待触发安排；其它 active 安排、未归属但目标为本主管的任务、已到期/正在执行（`executionActive`）/针对其它会话/未知状态/无效 `scheduledAt` 的任务仍按繁忙拒绝。官方持久化任务跨重启保留，重启后到期的任务由官方服务重新投递；重启唤醒消息与定时唤醒是两条独立路径，分别投递。若到了重启窗口任务到点，idle-force 的安全门仍会中止并保持 DSH 打开，这是可接受的保守行为。

### 定时任务的真实冒烟（2026-12-30）

- 使用隔离的临时 `DSH_HOME`、临时自定义 profile（复制 staging 源码并以本地路径加入该临时 profile，不写 live profile、不打包/安装到现网）启动官方 DSH Web Host；配置临时 `workspaceRoot`，用本地假 Messages 端点代替外部模型，未使用真实密钥。通过 DSH 本机已认证的 `/api/session/prompt` 向真实主管会话发送合成请求，假模型按消息历史给出 `supervisor_schedule` 工具调用。所有冒烟调用 `supervisor_schedule` 时都显式传 `confirm:false`；真实 UI 确认卡没有被自动点击。
- **最终源码冒烟（0.1.3c）**：18 次真实模型请求全部在 10 分钟刷新窗口内，每次历史中恰好 1 条官方 time-context 读数（含 framing 299 字符），`systemChars` 恒为 16,112，动态时间 system 消息 0；首步首次读数为 299 字符，之后每一步新增 0。真实的 `create/list/view/update/cancel`（`confirm:false`）通过：`after_seconds=6` 的 `Smoke due` 被官方服务真实计时、投递并以 `source.kind=schedule` 唤醒主管，状态变为 ended；更新 `Smoke cancel` 标题成功，取消后 `list` 不再含长任务但仍保留已经结束的短任务，`state.json#scheduleTasks` 实际记录了已创建短任务的归属并移除了被取消长任务的归属。另创建了 `every_seconds=60,count=3` 的真实重复任务：官方服务返回 `kind:'rrule'`，落盘 timing 为 `DTSTART:20261230T140800Z\nRRULE:FREQ=MINUTELY;INTERVAL=1;COUNT=3`，归属记录含 `timingKey:'repeat:every:60:count:3'`。本轮没有在最终源码上重做 Host 停机补投或完整受控强杀（见下文的限制）。
- **0.1.3b 的错过补投证据（早于本轮 time-context/confirm/bounded 改动，仅作历史官方行为验证）**：另一次临时 Host 冒烟创建了一次性 `Smoke missed`（`after_seconds=8`）和固定间隔 `Smoke recurring`（`every_seconds=60`），然后在到期前真正停止临时 Host，等待到期后重启同一临时 profile。官方服务补投了逾期的单次任务和一个错过的重复发生期，重复任务推进下一次并保留 `deliveryHistoryCount=1`，主管回合收到了 `[SCHEDULE REMINDER]`/`[SCHEDULE REMINDER BATCH]`；`state.json#scheduleTasks` 的归属记录保留。本轮后续把重复编码改为带 count/until 的官方 RRULE，没有用最终源码重跑该停机补投脚本；该历史结果不包含 Host 关闭时丢弃仍在 Inbox 的 pending scheduled messages 的场景，该限制来自官方语义，见上。
- 这些冒烟证明本地官方 DSH Schedule 的真实计时/持久化/错过补投（历史 b 轮）、官方 time-context 不随每一步增长、RRULE 有界重复创建和插件归属落盘；假模型没有执行真实推理，不代表外部模型服务、真实用户消息或完整审批/权限组合的端到端测试。重启只针对临时自建 Host/profile，未修改 live profile、未打包、未安装到现网、未提交/推送/发布。测试进程、临时 profile、临时插件副本和临时数据在运行后清理。证据为 `bench/time-context-and-rrule-0.1.3c-evidence.json`、`bench/schedule-smoke-0.1.3c-driver-result-20261230.json`、`bench/schedule-smoke-0.1.3c-rrule-create-20261230.json` 及 `bench/schedule-smoke-0.1.3b-*`。

## 会话与任务

- 主管是 canonical supervisor session；工作会话是 `state.sessions` 中的 `kind: worker` 记录，归属于一个 `supervisorId`。
- 工作会话带结构化用途标签（主标签、主题、用途、适合/不适合）。主管可复用名称/标签匹配的会话，或新建会话。
- 主管被重建时，旧 worker 会带 `isolatedFromSupervisorId` 标记；它们不能向新主管报告或转呈审批，直到主管通过带 `tag` 的 `send_message` 显式重新归属。
- `create_session` 的确认后执行顺序：预检 → 创建 → 解析 live Agent → 应用权限/模型 → 读回 → 写标题与名册 → 发送首条任务。
- 新建设置失败会归档空会话、不发首条消息、不写名册；`saveState` 或首条消息失败保留可接管的半成功回执，明确标出 `rosterRecorded` 与 `messageSent`。
- 写操作默认逐次确认；没有批量写工具和跨调用事务，已成功的调用不会因后续失败回滚。`archive_blank_session` 与 `purge_missing_session` 始终要求单独确认；后者只清理经实时核对仍为 missing 的名册元数据，并在锁内先写独立 state 备份。

## 按任务预设 / 模型 / 权限

- `preset`（仅 `create_session`）：可选，trim 后非空且不超过 48 字符；服务端静态白名单为 `ptc`（程序化/`run_code`，可经 SDK 调用 `supervisor_report`）、`standard`（传统直接工具模式）与 `minimal`。`chat`、`supervisor`、`cordis`、未知或自定义预设一律拒绝。DSH 0.4.1-alpha.1 已移除内置 Creator（`cordis`），把 `standard` 归为 legacy、`minimal` 默认隐藏；旧 `cordis` 会话仍由 DSH 按 `standard` 续跑，但本插件不再允许向新会话指定 `cordis`。创建前仍用 live `agentPresets.list()` / `resolve()` 校验已登记、可解析且非 broken；始终显式传 `agentPreset`，避免省略时落到 DSH 当前默认 preset。`standard`/`minimal` 即使未在界面显示，仍可按 ID 显式选择。不对已有 worker 调 `agentPresets.select`，`send_message` 也不接受或更换 preset。**省略 `preset` 时取当前 profile 生效的 `workerPreset`；包内 fallback 为 `ptc`，profile（包括当前 live 部署）可以覆盖为 `standard`，因此不能声称省略时固定为 ptc。**
- **预设名称不是只读或隔离边界**：在 DSH 0.4.1-alpha.1 中，`ptc` 与 `standard` 内置加载 `tool-cua`（CUA）；`minimal` 默认隐藏且不再默认包含 CUA，但仍保留受权限约束的 shell/文件工具（不是只读预设）。三者都受同一 DSH 权限与审批链路约束；选择预设不会带来额外的只读或沙箱隔离，`read-only` worker 的写审批仍按「只读硬门禁」拒绝。自定义预设若需 CUA，必须按 DSH 要求自行加载 `tool-cua`；本插件不允许自定义 preset。
- `model`（create/send）：可选对象，只接受 `provider`、`model`、`reasoningEffort` 三字段；非空、长度上限分别为 128/128/64，拒绝额外或空字段。预检 `modelController.catalog()`（provider、模型、失败组、efforts）并 `await llm.resolveCallConfig`；应用通过 `agent.model.select`（只影响该会话），读回 `agent.model.current()` 与请求一致才算成功。**不调用 `sessionController.selectModel`，不改全局默认模型。**
- `permission`（create/send）：可选，仅 `read-only` 或 `workspace-write`；`auto`、`danger-full-access`、`inherit` 不能作为显式覆盖，省略时沿用旧 `workerPermission` 行为。预检 live `permissionPresets.catalog()` 与 `setPreset`/`current`；应用后必须读回匹配。
- 已有 worker 的显式覆盖仅允许 managed、非 supervisor/foreign/isolated、live idle 且无活动回合。运行中直接拒绝，不排队、不改设置。
- 应用顺序为 permission → model。第二项失败时尽力将第一项回滚到旧值；失败不发消息，回执给出实际值与回滚结果。
- worker 记录可选保存 `presetRequested/presetApplied`、`modelRequested/modelApplied/modelKey`、`permissionRequested/permissionApplied/permissionActual`、`pinnedReadOnly` 等字段。显式 model 记录带 `modelRequested`，后续不带 model 的发送不被旧全局 `workerModel` 覆盖。

## 权限与审批

- `workerPermission` 是新建受管 worker 的默认权限，缺省继承 DSH 默认；`workerAutoReview` 是旧兼容字段，仅在 `workerPermission` 未设置时映射为 `auto`；`reportNotification`、`messageNotification`、`approvalNotification`、`restartCoordinator` 等均为可选行为。默认值以「设置与默认值」为准；设置卡只展示并编辑即时（`.volatile()`）字段，`workspaceRoot` 与 `workerPreset` 是普通配置字段，需在 profile 配置中修改（包内 fallback 分别为 `~/dsh-workspace`、`ptc`；实际 `workerPreset` 取该 profile 的配置值，部署可覆盖为 `standard`；允许值见下表）。
- 审批转呈**不需要**先开启 DSH 自动审查实验功能。插件在 Host 侧优先监听 `approval/request`；只要工作会话产生了进入这条路径的审批请求，插件就可以接管。
- 要真正把审批转给主管，需要同时满足：工作会话是当前主管名下、非外来/已隔离的受管 worker；主管模式为可动手（`full`）；「主管审批」开启（默认开启）或本会话审批覆盖为「主管」；该 worker 当前有效的 DSH 权限确实会产生需要确认的审批（例如 `workspace-write`）。默认的「继承 DSH 默认」和 `read-only` 不一定会产生可转呈的审批；`danger-full-access` 一般不会产生审批。需要逐次由主管审批时，可使用会产生审批且不会被只读硬拒的 `workspace-write`。
- 每个受管工作会话头部可以切换「本会话审批：跟随 / 主管 / 用户」，对应状态 `inherit` / `supervisor` / `native`；「跟随」使用全局「主管审批」设置。
- 主管只能针对**这一次调用**给出允许或拒绝；会话头部控件、全局开关、权限与主管模式共同决定是否转呈。`supervisorAuthority=readonly` 时主管只能查看名册、队列（`supervisor_queue` 的 `list`）和定时任务（`supervisor_schedule` 的 `list`/`view`），不能派活、写记忆、修改队列/定时任务或决定审批；工作会话审批交回用户确认。该模式只能在设置中切换。
- 受管 worker 的 `approval/request` 先由插件接管；主管默认通过通知卡或普通消息得知审批请求，并用 `supervisor_decide_approval` 单次决定。失败有重试与用户确认兜底。
- **只读硬门禁**：`approval/request` 监听器在读取路由开关、建 ticket、通知主管或询问用户之前，检查该 worker 的 live permission 是否为 `read-only`，或状态记录 `pinnedReadOnly` / 旧字段 `permissionRequested === 'read-only'`。命中直接返回 `rejected`；即使审批路由关闭或会话覆盖为 native 也一样。`handleApprovalDecision` 在 allow 前再次同步检查；命中时把 ticket 解析为 `rejected`，返回 `decision: 'deny'`、`requestedDecision: 'allow'`、`blockedByReadOnly: true`。诊断只记录 `approval.read_only_rejected` 与短标识，不写 reason、参数正文或凭据。
- 成功把 pinned read-only 切换为 `workspace-write` 并读回后，移除 pinned 标记；反向切换立即生效。

### 只读边界

`read-only` 只保证 DSH 沙箱覆盖的文件系统/Shell 拒写。MCP、CUA、第三方插件工具等未沙箱覆盖的工具仍可能产生外部副作用；本插件不宣称对所有工具面的绝对只读。需要强隔离时，应另行限制这些工具的可用性与外部权限。

只读 worker 的写入受 DSH 权限/沙箱拦截：在隔离实测的已测目标路径上，`tools.write`、`pwsh` 与 `run_code` 内 Node `fs.writeFile` 均被拒绝。但 DSH 在当前 Windows 构建会提示文件沙箱执行为部分覆盖，本插件不宣称完整操作系统级文件隔离；审批策略与权限预设仍是边界。

### 自动授权审查（实验，可选）

- 「自动授权审查」是 DSH 随附的实验功能（`@deepseek-ai/dsh-experimental-auto-review`，patch id `auto-review`），默认关闭，不会因为安装本插件而生效。
- 若要让 DSH 自动审查部分低风险调用：先在 DSH 插件页启用或安装「自动授权审查」，在「插件 → 自动授权审查 → 设置」配置审查模型；再在**当前会话**的权限选择器选择「自动审查（EXP）」，或使用 `/permission auto`。只有完成这两步，自动审查才会在该会话生效。
- DSH 0.4.1-alpha.1 起，自动权限模式合并审查一次模型回复中的调用（`run_code` 连同其程序作为一个调用）；默认只审查非安全调用（`safeCalls: false` 时审查每次回复）。审查器拒绝任一调用时，该回复中的调用都不运行：被拒调用以 `AUTO_REVIEW_DENIED` 失败，同批被放行调用以 `AUTO_REVIEW_STOPPED` 失败；拒绝是最终结果，不会进入本插件的审批转呈。审查失败时，有人值守的会话会就整次回复询问用户一次，用户拒绝为 `AUTO_REVIEW_USER_REJECTED`；自动权限模式插件未加载时，仍选择它的会话得到 `AUTO_PRESET_UNAVAILABLE`。自动权限模式只作用于当前会话，不能设为 General 或未来会话默认，并会消耗额外 token；运行中移除该插件时，活跃 Auto 会话会切换到 workspace-write（若已打开的持久终端使其无法收紧，则切到 full access）。
- 本插件设置页「工作会话权限」中的「自动审查」选项，只在 DSH 权限目录提供 `auto`（实验层已启用）时显示；未启用时不显示。如果配置里残留 `auto` 而当前 DSH 不提供，会告警并退回 DSH 默认权限。
- 审批转呈本身不依赖自动权限模式；它只接管实际进入 DSH `approval/request` 路径的审批，自动权限模式在回复级拒绝的调用不会成为主管审批票据。DSH 0.4.1-alpha.1 下两者的实机组合尚未重新验收，不要把「已支持审批转呈」理解为「已验证自动审查」。

## 记忆、通知与诊断

- `notes` 按偏好、决策、事实、事件、流程、风险、其他类型保存，支持范围、状态、标签、来源、引用、替代关系与删除；没有单独的「约束」类型，约束通常记在事实、决策或风险中。`consolidate_notes` 原子合并并把旧记录标为 superseded。归档仍计入条数上限，删除才释放；删除为不可逆操作。设置页记忆管理支持筛选、编辑、归档/恢复、删除（二次确认）与 Markdown/JSON 导出；**只提供导出，没有导入**，本地 profile 备份/恢复是另一项。
- 状态、收件箱、投递账本、诊断和重启文件都在 DSH profile 目录内；完整清单、备份与清理见「数据文件、日志与隐私」。
- 通知卡路径包括四类：工作会话回报、主管→工作会话消息、审批请求、重启唤醒。`reportNotification` 默认关闭；`messageNotification` 默认开启；`approvalNotification` 默认开启；重启唤醒没有单独开关，只在重启协调成功且证据匹配时尝试发送。通知卡片标题和外观由 DSH 决定，插件不修改 DSH 本体。
- 通知与回退：工作回报、主管消息和审批请求这三类通知失败时自动回退到普通消息通道，不因通知失败丢掉消息或审批；它们都有去重/幂等保护。重启唤醒：通知创建或相关 API 不可用时尝试通过 `sessionController.prompt(queue)` 走普通消息队列；如果 `agent.followup(message)` 调用本身抛错，不会直接改走普通消息，而是最多尝试 3 次（`wakeMaxAttempts`，默认 3）；仍失败则把交接标记为 `failed` 并跳过，不循环、不声称送达。证据不匹配、主管忙碌或无法确认主管空闲时也会跳过。
- 「主动提醒」是另一条系统提醒通道，用于提醒主管有待补交接卡。它需要同时开启交接卡提醒，只在主管空闲且存在待补交接卡时按频率上限发送；提醒不是用户授权，不会自动派工，也不构成新的用户指令。
- 诊断文件只保存事件、阶段、错误码、短标识和计数（上限 256 KiB / 2000 条，保留一份 `.bak`），不保存消息、笔记、提示词或凭据。设置卡可按需读取有界摘要。

## 重启协调（默认关闭）

- `restartCoordinator` 默认关闭；开启后，主管可在全机稳定空闲时准备一次重启交接，并通过 `supervisor_request_restart` 请求（确认卡）；`supervisor_cancel_restart` 可取消。关闭设置会立即撤销待执行交接并写取消标记。
- 全机稳定空闲门禁：任一其它 agent/session 在运行、排队、等待输入/审批，存在未完成 job、其它 active schedule、已到期或正在执行的 schedule，存在活跃团队任务、插件操作或状态锁等，都会拒绝准备重启，不写交接、不启动 watchdog。0.1.3 起，仅“本插件归属记录中存在、目标为本主管、状态 active、计划在未来且当前未执行”的定时任务不再单独阻塞重启；未归属的同目标任务、其它会话任务、已到期/正在执行/未知状态/无效时间的任务仍阻塞，避免把即将到点或他处的任务带入重启窗口。
- 默认模式是 wait-only：外部 watchdog 只等待用户从托盘或应用菜单完全退出 DSH 一次，然后重新打开 DSH；重启后只有 watchdog 证据匹配、目标仍是当前规范主管且主管空闲时，才会尝试投递一条一次性 queue 唤醒通知。用户手动重开、取消、超时、失败或同 boot/HMR 不唤醒；等待窗口 `restartWindowMinutes` 默认 15 分钟（5–60），到期失效。
- 取消：主管可在等待期间取消；watchdog 在等待循环和拉起前检查取消标记。发送/拉起失败有固定状态与诊断，不会把重启说成已完成。
- 受控强杀（`restartForceAfterIdle`，默认关闭）：仅在 `restartCoordinator` 同时开启时有效。主管成功请求且完成本轮回复、主管和所有会话持续稳定空闲约 5 秒、通过门禁并完成必要的 state/收件箱/账本同步与 live session flush 后，才可能写一次性 go；任何新活动、取消、过期、设置变化、watchdog 不可用或身份/进程树不确定都会中止强杀。
- 外部 watchdog 在结束进程前会再次核验 go、取消/abort、Host 与进程树身份；只结束经核验的当前 DSH 实例树，不按进程名批量结束，也不触碰树外进程。**受控强杀是非优雅退出，可能丢失尚未落盘的尾部内容**；取消只在真正开始结束进程（`termination_started`）之前有效，开始后取消无效；失败不循环重试、不保证拉起，需手动打开 DSH。
- **最近祖先安全边界（0.1.3，复审修订）**：`resolveHostIdentityDefault()` 只用 `-InfoOnly -Json` 做只读身份探测；实际启动 watchdog 的所有路径都由 `starterArgs()` 显式传 `-MainPid/-ExePath`，不依赖祖先发现。starter 的 `Get-AncestorDshMain` 从未进入 DSH 链时可跨过普通封装进程；一旦遇到第一个 DSH 祖先就进入连续链，链内的排除项（`--type=`、`--expose-internals`、`runner.js`、`--inspect=`，包括正常 Host 自己的 runner/Host 子进程）会被跳过；链中遇到第一个可用 `DeepSeek Harness.exe` main **立即返回**，不覆盖成更外层 main。若连续链中只有排除项，或在进入 DSH 链后遇到非 DSH 父进程，则返回 `$null` 并停止，**绝不跨出该链继续找外层 DSH**。因此正常父链 `pwsh → runner.js → Host(--expose-internals) → Electron main` 能发现正确 main；嵌套的直接临时 Host 返回临时 main；嵌套的 excluded Host 返回 `null`，不会选到外层 live main。双脚本 SHA256 已同步更新，受控重开单测更新为“连续链/第一个可用 main/非 DSH 边界停止、不得保留 candidate”的静态断言。
- **隔离验证结果与限制（0.1.3c/0.1.3d）**：在临时 `DSH_HOME`、临时 profile/插件副本、临时假模型下，用直接 CLI Host 验证了允许分支：当隔离 Host 被识别为该进程时，真实 `supervisor_request_restart` 成功准备 handoff，idle-force 写出 go，watchdog 的 `force_signal_received → termination_started → termination_completed` 只终止了该临时 Host（PID 3308），随后 relaunch 因本机仍有其它 DSH 进程而记录 `old_processes_lingering` 并安全放弃，没有拉起重复实例。另两组真实阻断：预置未归属同目标 + 其它会话的未来 active 任务、以及真实重复任务到点在 scheduled turn 中调用重启，均返回 `schedule-active`，不写 handoff、不启动 watchdog、Host 保持运行。**事故披露**：上述允许分支是在最初祖先修复之前跑的（当时目标恰好是临时 Host）；一次从 live 工具进程内嵌套启动隔离 Host 的测试暴露了 starter 会越过隔离 Host 选中更外层 live DSH 的 bug，导致该次测试期间外层 live DSH 被其 watchdog 结束并重开后恢复；事故证据（已脱敏）保存在 `bench/restart-integration-0.1.3c-nested-ancestor-incident-20261230/`，其中 `POST-FIX-0.1.3d.md` 记录本次复审修复。**复审回归修复后的验证（2026-12-30）**：只读 `-InfoOnly -Json` 正常父链探针退出 0、返回 mainPid 22,968；真实 `RestartCoordinator.resolveHostIdentityDefault()` 只读调用退出 0、同样返回 mainPid 22,968（临时 `DSH_HOME`、不启动 watchdog）；用 starter 实际函数加模拟 `Win32_Process` 链测试 6/6 通过：正常链返回 main、带封装层的正常链返回 main、嵌套可用临时 Host 返回临时 main（5001）不返回外层 live main（5005）、嵌套 excluded Host 返回 null、仅 excluded Host 返回 null、`--type=renderer`+Host 链返回 main。证据为 `bench/restart-ancestor-fix-0.1.3d-20261230/`。**未测限制**：没有实际启动嵌套 Host、没有触发 force kill；由于本机仍有 live DSH 进程，最终脚本的完整 allow→force→成功 relaunch+wake 仍未重测，等待窗口到点且未执行的单独分支也只由单测覆盖，不能声称“修复后完整 allow→force→relaunch 已实测”或“仅临时 Host 时会成功拉起”。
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
| `workerPreset` | `ptc` | 新建工作会话在未显式传 `preset` 时使用的 DSH preset；允许 `ptc`（程序化/代码执行）/`standard`（legacy 直接工具）/`minimal`；不是即时设置项，在 profile 的插件配置中修改。包内 fallback 为 `ptc`，已存在的 profile 覆盖优先（当前 live 等部署可为 `standard`）。 |

## 数据文件、日志与隐私

插件数据按 DSH profile 隔离，默认位于 `$DSH_HOME/dsh-supervisor-lite/profiles/<profile>/`（`DSH_HOME` 未设置时通常为用户主目录下的 `.dsh`）。本地文件是普通 JSON/JSONL 文本，**不是加密存储**；能读取该目录的人可以看到其中的标题、标签、交接卡、笔记和回报内容。定时任务本体由 DSH 官方服务保存，默认在 `$DSH_HOME/storages/schedule.json`（SQLite 存储后端时为相应 SQLite 存储），其中包含任务标题、prompt 原文、目标会话、规则和投递回执，同样不是加密存储。

| 文件或目录 | 内容 |
|---|---|
| `state.json`、`state.json.bak` | 受管名册、用途标签、交接卡、长期笔记、审批覆盖、会话级设置记录，以及本插件创建的定时任务归属记录 `scheduleTasks`（`id`、`supervisorId`、`createdAt`，不含 prompt 正文）。 |
| `inbox.json`、`inbox.json.bak` | 有界回报收件箱。 |
| `report-deliveries.json`、`message-deliveries.json`（各带 `.bak`） | 回报与主管消息的有界去重账本；主管消息账本还记录队列关联标识和状态，不保存消息正文。 |
| `diagnostics.jsonl`（带 `.bak`） | 有界本地运行诊断（256 KiB / 2000 条），只包含事件、错误码、阶段、计数和短标识等有限信息。 |
| `$DSH_HOME/storages/schedule.json` 或对应 SQLite 存储 | DSH 官方 Schedule 的持久化任务、目标会话、时间规则、状态、修订时间、投递历史/回执；包含任务标题与 `prompt` 原文。由官方服务写入，插件不另存副本。 |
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

- 公开测试套件共 12 组、**368 项**（其中默认 split 254 项，legacy 额外 114 项），覆盖核心状态与校验、split/legacy 工具、主管消息队列的归属/撤回/插队/编辑/恢复、官方 schedule 服务适配（时间规则、确认卡、有界重复与默认 count、插件归属记录过滤/外部同目标任务不可见、只读限制、修订冲突、活跃任务去重与并发创建串行/20 个上限、取消移除归属、持久化重载、split/legacy 注册）、模型与权限、消息与报告投递、审批通知、重启协调（含插件归属的 pending one-shot/active recurring 未来任务放行，及已到期/执行中/其它会话/未归属同目标/未知状态/无效时间的门禁分支）、受控重开（含最近祖先防越级静态断言与脚本哈希）、按任务覆盖与只读审批门禁，以及写回执不回显正文、自包含长度错误判定、全部动作字段长度边界、catalog/queue 参数数值文案、0.1.3 A-only ≤5% 增量护栏和工具说明审计。单元测试在进程内使用临时 `DSH_HOME` 与 fake/mock 服务，不修改真实 profile。
- 0.1.3 的定时任务单元测试使用进程内假 `ctx.schedule`（**14 项**，含文件持久化重载与时间控制、确认卡的确认/退回/不可用、默认 `count=100`、count/until 互斥与上界、every 秒必须为 60 倍数、daily 拒绝小数秒、更新时替换 timingKey、重复去重），验证的是插件归属/参数/确认/记账适配层；真实计时/官方 RRULE 创建与官方 time-context 由前文最终源码冒烟验证，Host 停机补投来自较早的 0.1.3b 冒烟，完整受控强杀/relaunch 的结果与限制见重启章节。
- 0.1.2 用同一合成夹具做本地 A/B 微基准（临时 `DSH_HOME`；30 次采样、3 次预热；仅本地 handler+renderer，不含 DSH transport、模型、确认卡等待和通知 I/O）：`update_handoff` 成功回执 971→283 字符（-70.9%），`add_note` 802→202（-74.8%）；两例长度超限错误 504→214、479→201 字符；5 组 catalog 输出减少 1.1%~7.3%；11 个夹具合计 64,216→60,879 字符（-5.2%）。catalog 降幅依夹具内容变化明显（独立固定夹具仅 0.32%~1.73%），不能外推；本地 p50 时延在波动范围内，未观察到有意义的加速；DSH 通知投递与确认等待不由这些路径控制。字符数/4 的 token 折算只是粗略估算，不是模型 tokenizer。
- 独立边界矩阵（合成 14 例；临时 `DSH_HOME`；仅本地 handler+renderer）：0.1.1→0.1.2 固定版本的 `update_handoff` summary 504→214、`add_note` 479→201、`update_note` 525→204、`create_session` title 595→202、message 599→208、newWorkspace 572→213、`create_workspace` 362→215、`update_tag` purpose 439→204、`send_message` message 423→206 字符；全部长度错误均含 received/over/remove 且省略字段指南，空消息 405 与结构错误 438 保留指南；成功写入持久化，11 条失败路径 state 未变，14/14 符合预期。
- 从源码运行测试或构建需要 Node.js + pnpm；0.1.3 本轮按要求未执行 `pnpm pack`/`npm pack`、未生成 tarball、未安装到 live profile，也未提交/推送/发布；0.1.2 曾实际使用 `pnpm pack`，`npm pack` 未验证，不应当作等价替代。`@deepseek-ai/schemastery` 在运行时由 DSH 提供（`peerDependencies` 声明 `~3.21.1-alpha.1`），测试/开发时通过 `devDependencies` 使用精确 `3.21.1-alpha.1`。
- `ptc` 的 `run_code` → `supervisor_report` 往返与只读 worker 的写入拒绝此前已在隔离 DSH 0.4.0-rc.1 运行时验证；0.4.1-alpha.1 的适配以加载、依赖解析和回归测试为范围，未重复完整的实机模型往返。0.1.3 的定时任务真实冒烟使用临时 `DSH_HOME`、临时 profile、staging 插件副本和本地假 Messages 端点：最终源码覆盖真实计时、真实服务动作、18 次请求的官方 time-context 读数不增长、带 `count` 的重复任务官方 RRULE 接受与归属落盘；Host 真停机后重启补投（一次性逾期 + 一个重复发生期）是较早 0.1.3b 轮的历史证据，未在最终源码复跑。受控重启在隔离临时 Host 上跑了允许/idle-force 与阻断分支，但修复后的完整 force→relaunch 未重测且 relaunch 曾因 `old_processes_lingering` 中止；嵌套测试曾触发外层 live DSH 被结束并恢复，详见重启章节。使用本地假模型，不使用外部模型提供方凭据，不代表真实模型推理或完整权限组合验收。
- npm 发布包只包含 `package.json` 的 `files` 列出的运行时与文档，不包含 `test/`；`npm test` 用于源码仓库的开发验证，从 npm 安装后不应运行或依赖该脚本。
- 源码运行测试时使用 DSH 0.4.1-alpha.1 自带的 Node 运行时；`package.json` 未声明 `engines.node`，不承诺未测试的 Node 版本。

## 限制

- 当前只在 Windows + DSH Desktop 0.4.1-alpha.1 上实测；其它平台未测试，`engines.dsh` 范围外的 DSH 版本不兼容并被拒绝。
- 只管理主管自己名册中的受管工作会话；不接外部事件源；定时任务通过 DSH 官方 `ctx.schedule` 转发，不内置独立计时器/任务存储，仅支持本插件暴露的相对延迟、指定时间、固定间隔、每日四种高层时间规则；重复任务由官方 RRULE 承载（最小粒度分钟，不支持秒级/小数秒、cron 或每周规则）；不支持工作会话之间互发消息。
- 不提供 Windows 服务、UIA、托盘自动点击或退出对话框自动确认；受控强杀是非优雅退出，可能丢失未落盘内容。
- 不保证跨 DSH 版本 API 兼容；升级 DSH 后应重新运行测试。
- 模型、工具与审批行为仍受 DSH 本身的权限、沙箱与账号配置约束。
- DSH 在当前 Windows 构建提示文件沙箱执行为部分覆盖；只读 worker 的已测写入路径被拒，但不构成完整操作系统级文件隔离保证。
- 队列只处理当前主管自己的待处理项，不支持重排、合并或清空；正常退出会清空 pending，强杀残留恢复后可能需要 `resume` 或新消息唤醒，不保证跨重启保留。
- 定时任务依赖 DSH Host 运行和 `ctx.schedule` 服务；默认时间区固定 `Asia/Shanghai`（不从 Host/浏览器推断），其它时区必须显式传 `time_zone`；时间读数由官方 `@deepseek-ai/dsh-time-context` 的持久用户快照提供（默认 10 分钟刷新），不是动态 system 节。`scheduleTasks` 归属记录是管理/上限/去重/重启豁免的唯一依据：未由本插件记录的外部同目标任务不可见、不占名额，并且其 active 状态仍阻塞重启。归属记录与官方任务分两个持久化系统保存，存在极窄崩溃窗口可能留下未归属但会被官方继续投递的任务；归属落盘失败时插件会尝试删除官方任务。20 个上限/活跃去重/创建串行只覆盖本插件创建路径，官方 Host-wide 服务本身仍允许 UI/官方工具/其它路径创建任务；重复任务必须带 `count`（1…1000，缺省 100）或未来的 `until`，二者互斥，`every_seconds` 必须为 ≥60 的 60 倍数，`daily` 不接受小数秒；更新规则时同样重验并替换归属记录的 timingKey。写操作默认确认，`confirm:false` 仅用于已授权/例行操作，只读 list/view 不受确认卡影响；真实 UI 点击未自动实测。**Host 关闭会丢弃仍在目标会话 Inbox 中、尚未处理的 pending scheduled messages，重启后不重发**；官方 at-least-once 仅指 Inbox 写入与回执/下次发生分开提交造成的重复或未处理，不承诺跨关闭保留 Inbox。失败保留任务并告警、无无限重试；删除不撤回已入队或执行中的消息；任务说明以明文持久化且插件不做凭据过滤。主管会话 ID 被重建后旧任务可能失去新主管的可见性。
- 任务级预设显式开放 `ptc`、`standard`、`minimal`；省略时取配置的 `workerPreset`（包内 fallback `ptc`，当前 live 等部署可配置为 `standard`），不是硬编码默认 ptc。DSH 0.4.1-alpha.1 已移除内置 `cordis`，本插件不再接受对新工作会话指定 `cordis`。`minimal` 不是只读预设，且该 DSH 版本起不再默认包含 CUA；任务级权限只开放 `read-only` 和 `workspace-write`；已有工作会话不能切换预设。
- 自动授权审查是 DSH 的独立实验功能，DSH 0.4.1-alpha.1 起按模型回复整体审查、拒绝为最终结果；与审批转呈的实机组合尚未验收；必须由用户主动启用并在当前会话选择后才生效。
- 0.1.2 的工具输出优化以合成微基准、边界矩阵和公开回归验证；真实模型流量的错误率和端到端 token/延迟变化未复测，不能宣称错误率下降、端到端 token 净省或速度提升。字符数/4 的 token 折算仅为粗估，不是模型 tokenizer；catalog 降幅依夹具变化。本版相对 0.1.1 不增加工具 schema 固定上下文，但整体净收益仍未获端到端证明。
- 0.1.3 的 A-only **工具定义**增量已控制在 5% 内（split +739 JSON 字符/+733 UTF-8 字节，+3.79%/+3.73%；legacy +483/+481，+4.65%/+4.60%），B 新增 `supervisor_schedule` 为 3,009 字符/字节；但 A 的政策提示另增 +210/+183 字符、worker report 描述另增 +47 字符，宽口径 A 文本为 split +996（约 5.11%）、legacy +713（约 6.87%），已超过 5%，不能只按工具定义口径宣称全部 A 开销 ≤5%。时间上下文为官方 time-context：真实 18 次请求均保持 1 条读数（299 字符），10 分钟内每步新增 0。未做真实模型 tokenizer 测量或端到端 token/错误率对照；未在最终源码重跑 Host 停机补投，没有在已验证的单个重复发生期之外逐一实测多周期错过合并；真实 UI 确认卡未点击，修复后完整 force/go/relaunch 也未重测。
- 记忆管理只有 Markdown/JSON 导出、没有导入；界面当前为中文；`workspaceRoot`/`workerPreset` 不在设置页，生效取决于 profile 重载。

MIT License · Copyright (c) 2026 Clover-bee
