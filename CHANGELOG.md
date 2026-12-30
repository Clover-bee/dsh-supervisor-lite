# Changelog

本文件记录 dsh-supervisor-lite 的对外版本变更。当前对外版本为 0.1.3；0.1.0 为面向 DSH 0.4.0-rc.1 的初版，0.1.1 适配 DSH 0.4.1-alpha.1，0.1.2 精简工具输出。

## 0.1.3 — 2026-12-30

补全主管工具的关键运行时契约与规则；新增主管定时任务 `supervisor_schedule`，直接复用 DSH 官方 `ctx.schedule` 的持久化调度与真实计时投递；使用官方 `dsh-time-context` 提供粗粒度时间读数；写操作默认确认，重复任务必须有界；修复重启 watchdog starter 的最近祖先选择。不改变权限、审批、只读、队列或数据保留策略；profile `state.json` 增加可选的 `scheduleTasks` 归属记录（含可选 timingKey）。

### 变更

- **工具说明/规则补全（A）**：用紧凑说明补齐 JSON Schema 不能表达的运行时契约：`supervisor_catalog` 的空串/null 过滤语义、长度与排序限制（重点 `reportId` 空串拒绝/null 当省略、`notesQuery` 空串允许但 null 拒绝、`notesSort` 空串拒绝、`includeUntagged` 只有字面 false 关闭）；写工具的必填/条件互斥、长度、省略/空/清除/重置差异；`update_handoff` 的 clear:false 被忽略、`update_note` 的字符串/数组/重置语义；`supervisor_queue` 的动作专属必填；`supervisor_decide_approval` 的 500 字符截断；worker `supervisor_report` 的非空/20000 上限。说明不再为每个字段重复 schema 已表达的 Required/Optional 词，只写必要规则；`supervisor_act` 仍是 union schema，条件规则由说明和运行时校验承担。**schema 事实更正**：并非所有结构字段都与 0.1.2 相同；split 的 `supervisor_consolidate_notes.status` enum 从三值收紧为 `['active']`，其余工具的 type/required/enum/数值范围未变（legacy `supervisor_act` 并集 enum 仍为三值，运行时只接受 active）。`preset` 说明更正为 `default workerPreset (package ptc)`：省略时取配置的 workerPreset，包内 fallback 为 ptc，部署可覆盖为 standard。
- **字段指南/校验修正**：`update_handoff` 的指南标签从“handoff or clear:true (exactly one)”改为“handoff or clear:true”（实际允许 handoff + clear:false，只有 clear:true 才与 handoff 互斥）；`update_note` 指南以字段是否出现判断“至少一个可变字段”，允许空/null/[] 的清除或重置 patch 不再被误报缺字段；`tagSource` 旧策略中不存在的 `owner-confirmed/title-guessed/pending confirmation` 改为运行时真实接受的 `confirmed/guessed/pending`（schema canonical enum 仍为本人确认/标题猜测/待确认）。
- **新增 `supervisor_schedule`（split 与 legacy 均注册）**：`action=create|list|view|update|cancel`，`title` 1–120、`prompt` 1–2000；恰好给一个时间字段：`after_seconds`（整数秒 ≥1）、`at`（带 Z/偏移或配合 `time_zone` 的 ISO 本地时间，未来时刻）、`every_seconds`（整数秒 ≥60 且为 60 的倍数）或 `daily`（只允许 `HH:mm`/`HH:mm:ss`，拒绝小数秒）；`time_zone` 默认固定 `Asia/Shanghai`，只与 daily 或无偏移 at 同用。`update` 需要 `id` 加至少一个 `title`/`prompt`/规则/`active`，规则整条替换；`cancel` 也可删除已结束任务；`view` 才回显 prompt，`create/update` 回执不回显。时间回执带官方 UTC `scheduledAt` 与 `Intl` 生成的带偏移 `scheduledAtLocal`，并显示最近成功投递时间。
- **确认卡与有界重复（B 的核心语义）**：`create/update/cancel` 默认要求确认，复用主管写工具的 `userQuestions.ask` 合同（question id `supervisor-confirm`、header `主管请确认`、`确认执行`/`退回修改`）；`confirm:false` 只用于明确授权/例行操作；`list/view` 只读且不接受 confirm。卡片不可用或用户退回均不调用官方写服务、不改任务/归属；确认后重新核对权限、归属与 state，`update/cancel` 用确认前 `updatedAt` 作乐观并发保护。重复任务必须二选一给有界终止：`count` 1…1000（省略默认 **100**）或未来的 `until`，互斥；`count` 上限对齐官方 RRULE 的 1000；`until` 不能早于首次发生；一次性规则拒绝 count/until。重复任务转换为官方 `kind:'rrule'`：every 生成 `FREQ=MINUTELY;INTERVAL=<秒/60>`，daily 生成带 `TZID` 的 `FREQ=DAILY`，并带 COUNT/UNTIL；只支持这些高层规则，不支持 cron/每周。官方 RRULE 最小粒度分钟。`update` 替换时间时更新归属记录的 timingKey；未带新 count/until 的重复规则仍会被拒绝。
- **官方时间上下文（B）**：删除自建 `supervisor:time` 动态 system 节，改用 `cordis.patch.yml` 在主管 preset 挂载官方 `@deepseek-ai/dsh-time-context`（`timeZone: Asia/Shanghai`，默认 10 分钟刷新）。官方在 pre-step 以带 source 的持久用户快照注入，不再每步追加时间 system 历史；“明天 9 点/每天 9 点”仍有当前日期/星期依据。真实 18 次模型请求中每次历史只有 1 条读数（含 framing 299 字符），systemChars 恒为 16,112，动态时间 system 消息 0；首步新增 299 字符，随后同一 10 分钟窗口内每步新增 0；下个窗口可能再追加一条约 299 字符读数直到压缩。
- **归属、限额、并发与去重**：插件创建的每个真实任务在 `state.json#scheduleTasks` 记录 `{id, supervisorId, createdAt, timingKey?}`，跨重启保留；`list/view/update/cancel`、20 个上限、活跃去重和重启豁免都同时要求“归属记录存在 + supervisorId 等于当前主管 + 官方 target 仍指向当前 canonical 主管”。其它会话/UI/官方工具创建的任务（包括目标恰好为当前主管但未由本插件记录的任务）不显示、不修改、不占名额、不获重启豁免。最多 20 个本插件归属任务（含 paused/ended，`cancel` 释放并移除归属）；`create` 检查、去重、官方调用和归属落盘在插件进程内串行，相同 title+prompt+timing 的 active 归属任务复用并返回 `deduplicated`；timingKey 覆盖重复任务的 count/until/time_zone，更新规则时替换。官方 `create` 成功但归属落盘失败时会尝试删除新任务并报告未确认；两个持久化系统之间存在极窄崩溃窗口。`update`/`cancel` 使用确认后再次读取的 `updatedAt` 作为 `expectedUpdatedAt`，并发修订冲突与 not_found 映射为明确不回滚、不冒充成功的错误。上限/去重仍只覆盖本插件创建路径，官方 Host-wide 服务不提供每会话配额。
- **官方调度语义与安全边界**：直接调用 Host 的 `ctx.schedule`；默认持久化在 `$DSH_HOME/storages/schedule.json`（unit v3；SQLite 后端则为相应存储），插件不另建计时器/存储。Host 必须运行；任务跨重启保留，启动后到期任务投递、重复任务只投递最近一次错过发生，**但 Host 关闭会丢弃仍在目标会话 Inbox 中尚未处理的 pending scheduled messages 且重启不重发**。官方 at-least-once 仅指收件箱写入与任务回执/下次发生分开提交导致的可能重复或未处理，不承诺跨关闭保留 Inbox。失败保留任务并告警、无无限重试；删除不撤回已入队/执行中消息，回执不代表执行成功。到点消息以 source.kind=`schedule` 进入主管会话并可在空闲时开启新回合，但不是新授权、不提升权限；`readonly` 只允许 list/view，create/update/cancel 仅 full 模式且需明确要求；不绕过审批/只读规则。主动提醒与定时任务互不冒充；重启门禁仅对本插件记录的“目标本主管、active、计划严格未来且未执行”任务放行，其它 active/到期/执行中/他处/未归属同目标/未知状态/无效任务仍阻塞。
- **受控重启的最近祖先修复（含复审回归修复）**：watchdog starter 的 `Get-AncestorDshMain` 只在只读 `-InfoOnly` 身份探测中沿祖先链查找（实际 watchdog 启动始终显式传 `-MainPid/-ExePath`）。进入连续的 DSH 祖先链后跳过 `--type=`、`--expose-internals`、`runner.js`、`--inspect=` 等排除项，返回链中第一个可用 `DeepSeek Harness.exe` main 并立即停止；链内没有可用 main 或遇到非 DSH 父进程就返回 `$null`，不再跨边界寻找外层 DSH。最初的修复把排除项直接 `return $null`，误堵了正常 Host 的只读身份探测（正常链自带 runner/`--expose-internals`）；复审后用上述连续链规则修复并同步 SHA256。复测：正常父链 `-InfoOnly -Json` 与真实 `resolveHostIdentityDefault()` 均退出 0、返回 live mainPid 22,968；提取 starter 实际函数配模拟 CIM 父链 6/6 通过（正常链/封装层/嵌套可用临时 Host 返回自身/嵌套 excluded Host 返回 null 不返回外层 live main/仅 excluded Host 返回 null/`--type=renderer`+Host 链），证据在 `bench/restart-ancestor-fix-0.1.3d-20261230/`。隔离真实集成（最初修复之前的 starter、目标为临时 CLI Host）验证了允许分支：真实 `supervisor_request_restart` 成功、idle-force 写 go，watchdog 只终止临时 Host PID，随后因 `old_processes_lingering` 放弃 relaunch；未归属同目标+其它会话 active 任务、以及重复任务到点 executing 时调用重启，均真实返回 `schedule-active`、无 handoff/watchdog。**事故披露**：一次在 live DSH 工具进程内嵌套启动临时 Host 的测试暴露旧 starter 会越过临时 Host 选中更外层 live DSH，导致外层 live DSH 被其 watchdog 结束并随后重开恢复；事故脱敏证据在 `bench/restart-integration-0.1.3c-nested-ancestor-incident-20261230/`，其中 `POST-FIX-0.1.3d.md` 记录本次回归修复。修复后没有启动嵌套 Host，也未再实际触发 force/relaunch；不得声称最终脚本已实测完整 allow→force→成功 relaunch+wake 或一定会成功拉起。
- **版本、测试与文档**：版本保持 `0.1.3`；工具数 split 18（启用重启 20）、legacy 4（启用后 6）。schedule 单测 14 项（fake 官方服务、持久化重载、确认卡的确认/退回/不可用、默认 count=100、count/until 互斥与上界、every 60 倍数、daily 拒绝小数、timingKey 更新与去重、归属/并发/只读/缺服务等）；0.1.3 工具说明契约/catalog 空值回归；重启门禁补归属的 pending one-shot/active recurring 放行、due/executing/其它会话/未归属同目标/未知状态/无效时间阻断；starter 最近祖先/哈希静态回归；preset 测试改为官方 time-context 与 A-only ≤5% 护栏。公开套件 12 组、**368 项**（默认 split 254、legacy 额外 114）全绿；README、技术说明、版本断言同步更新。未打包/安装/提交/推送/发布。

### 实测、schema 增量与局限

- **静态定义增量（精确，A-only 与 B 分开）**：用独立隔离 `preset.apply()` 捕获 `{name,description,parameters}`（不含 output schema）。0.1.2 基线：split 17 工具 **19,507 JSON 字符 / 19,643 UTF-8 字节**、legacy 3 工具 **10,387 / 10,447**。仅比较 0.1.2 已有工具的 A-only 最终结果：split 17 工具 **20,246 / 20,376**，**+739 字符 / +733 字节（3.79% / 3.73%）**；legacy 3 工具 **10,870 / 10,928**，**+483 / +481（4.65% / 4.60%）**，工具定义均 ≤5%。B 新增 `supervisor_schedule` 单工具定义 **3,009 字符/字节**；最终含新工具总计 split 18 工具 **23,255 / 23,385**（总 +3,748 / +3,742），legacy 4 工具 **13,879 / 13,937**（总 +3,492 / +3,490）。**A 的其它开销单列**：政策提示相对 0.1.2 增加 **+210 split / +183 legacy 字符**（当前 11,275 / 19,958），worker `supervisor_report.message` 描述 **149→196（+47）**；若并入宽口径 A 文本，A 增量约 split **996 字符（5.11%）**、legacy **713（6.87%）**，超过 5%，不能只报工具定义。测试护栏最终 split 23,400、legacy 13,950；A-only 工具定义仍断言 ≤5%。字符数/4 不是 tokenizer，不宣称具体模型 token 账单值。
- **隔离真实冒烟（2026-12-30）**：临时 `DSH_HOME` + 临时自定义 profile + staging 插件副本 + 本地假 Messages 端点（无真实密钥）启动官方 DSH Web Host；通过本机已认证 `/api/session/prompt` 向真实主管会话发送合成请求，所有写调用使用 `confirm:false`。**最终源码（0.1.3c）**：18 次请求跨多步/多回合，均在 10 分钟内，历史 time-context 读数每次恰好 1 条（299 字符），systemChars 恒为 16,112，动态时间 system 消息 0；真实 `after_seconds=6` 任务被官方计时并唤醒主管（ended）；真实 create/list/view/update/cancel 通过并正确落盘/移除归属；真实 `every_seconds=60,count=3` 任务被官方接受为 `kind:'rrule'`，落盘 `DTSTART:20261230T140800Z`/`FREQ=MINUTELY;INTERVAL=1;COUNT=3`，归属 timingKey 为 `repeat:every:60:count:3`。**历史 0.1.3b 轮**：曾真正停止并重启临时 Host，官方补投逾期一次性任务和一个错过的重复发生期（下一次推进，deliveryHistoryCount=1），重启后三笔归属保留；本轮未用最终源码复跑该停机补投，也未构造多周期合并。证据：`bench/time-context-and-rrule-0.1.3c-evidence.json`、`bench/schedule-smoke-0.1.3c-driver-result-20261230.json`、`bench/schedule-smoke-0.1.3c-rrule-create-20261230.json`、`bench/schedule-smoke-0.1.3b-*`。未打包、未安装 live、未提交/推送/发布；仅临时自建 Host，临时进程与目录已清理。
- **限制**：默认时区固定 `Asia/Shanghai`，其它时区须显式给 `time_zone`；时间读数来自官方 time-context 用户快照（10 分钟刷新），非动态 system 节。高层只支持 after/at/every/daily（重复任务以带 COUNT/UNTIL 的官方 RRULE 表达；不支持 cron、每周或秒级重复；every 必须为 60 倍数，daily 拒绝小数秒）。写操作默认确认卡；真实 UI 点击未自动实测。prompt 明文持久化且插件不做凭据过滤；20 上限/去重/归属过滤只在本插件创建路径成立，官方 Host-wide 服务仍允许其它任务；归属记录与官方任务分两个持久化系统保存，存在窄崩溃窗口，外部同目标任务不可见但仍阻塞重启。官方 at-least-once 仅指提交分离导致的可能重复/未处理，**Host 关闭会丢弃仍留在 Inbox 的 pending scheduled messages 且不重发**；Host 不运行时不投递，官方告警不进入工具回执；主管会话 ID 被重建后旧任务可能不在新主管可见范围；未做端到端真实模型 token/错误率复测。受控重启的最终脚本未重新实跑 force/relaunch+wake；一次嵌套测试曾导致外层 live DSH 被结束并重开恢复，事故与修复已记录。

## 0.1.2 — 2026-12-30

减少主管工具的冗余输出和报错回执，让长度错误可直接修正；不改变权限、审批、只读、重启、状态结构或数据保留策略。最终版本相对 0.1.1 不增加工具 schema 与描述的每请求固定开销。

### 变更

- 写回执去重：`update_handoff` 成功回执不再回显摘要和待办全文，改为会话 ID、字段字符数、标签来源与核实状态；`add_note` / `update_note` 不再回显笔记正文，改为 ID、类型、范围、状态、正文字符数与标签；完整内容仍保存在状态中，用 `supervisor_catalog` 或设置页记忆面板读取。
- 长度错误补全与精简：`supervisor_act`/单动作写工具的动作字段长度错误现在都包含字段、上限、实际长度、超出量和至少应移除数量（字符或 UTF-8 字节），覆盖 `update_handoff` 的 summary/pending、`add_note`/`update_note`/`consolidate_notes` 正文与 source/tags/session_id/refs、`create_session` 的 title/message/newWorkspace/preset/model、`create_workspace`、`update_tag` 的 purpose/topics/fits/excludes、`send_message` message、`rename_session` title 等；`supervisor_queue` 的 itemId/编辑正文和 `supervisor_catalog` 的 noteTag/reportId 也使用相同数值格式。字段校验只有在错误文本自身同时包含这些信息且数值一致（超出量 = 实际 − 上限、至少移除量 ≥ 超出量）时，才省略完整字段指南；结构/缺字段、空值错误及信息不完整的错误仍保留完整字段指南。语义/状态错误不变。
- schema 固定上下文：最终未新增 `minLength` / `maxLength` 或额外上限描述；用 `preset.apply()` 捕获静态定义（name/description/parameters）测量，split 17 工具为 19,507 JSON 字符、legacy 3 工具为 10,387，均与 0.1.1 相同（delta 0，JSON 字节也相同）。早期实现评估过添加限制提示，但防错收益未证实且会增加每请求固定上下文，最终未纳入。
- catalog 样板精简：隐藏空会话提示、记忆提醒、收件箱提示、惯例/偏好/台账/报告说明与分页提示改用短句；健康摘要格式、会话 ID/状态、交接/笔记/报告正文与操作提示保持不变。
- 测试：新增/扩展针对写回执不回显正文、自包含长度错误判定、全部动作字段长度边界、catalog/queue 参数数值文案的回归；公开套件 12 组、352 项全绿（默认 split 239 项，legacy 额外 113 项）。

### 实测与局限

- 真实基线（2026-12-28 00:00 至 2026-12-29 23:59 +08；扫描 37 个会话，其中 7 个含 `supervisor_*` 调用；排除验证与实现会话）：919 次 `supervisor_*` 调用，124 次错误（13.49%；长度超限 87、空必需字段 28、审批/权限 3、字段/结构 3、其他 2、重启状态 1）；输出合计 904,224 字符，按字符数/4 粗估 226,056 tokens（仅粗略估算）。`supervisor_report` 37 次，p50 4.2 秒/p95 6.8 秒，其中 36 次走通知投递路径，包含 DSH 投递等待，并非纯本地耗时。
- 同夹具 A/B 微基准（0.1.1 快照对比 0.1.2；临时 `DSH_HOME`；30 次采样、3 次预热；仅本地 handler+renderer，不含 DSH transport、模型、确认卡等待和通知 I/O）：`update_handoff` 成功回执 971→283 字符（-70.9%），`add_note` 802→202（-74.8%）；两例长度超限错误 504→214（-57.5%）、479→201（-58.0%）；5 组 catalog 输出减少 1.1%~7.3%；11 个夹具合计 64,216→60,879 字符（-5.2%）。空消息和结构错误仍需完整字段指南，保持 405、438 字符。catalog 降幅依夹具内容变化明显：本夹具为 1.1%~7.3%，独立固定夹具仅 0.32%~1.73%，不能外推。字符数/4 的 token 折算只是粗略规模估算，不是模型 tokenizer 或账单数据。
- 边界矩阵（独立合成 14 例，临时 `DSH_HOME`；仅本地 handler+renderer；0.1.1→0.1.2 固定版本字符数）：`update_handoff` summary 504→214，`add_note` 479→201，`update_note` 525→204，`create_session` title 595→202、message 599→208、newWorkspace 572→213，`create_workspace` 362→215，`update_tag` purpose 439→204，`send_message` message 423→206；所有长度错误均含 received/over/remove 且不再附字段指南，空消息 405 与结构错误 438 保留完整指南。成功写入均持久化，11 条失败路径的 state 未变，14/14 符合预期。
- 性能、错误率与整体收益：本地 p50 无一致方向（复测差异约 -9.4%~+6.6%，标准差与部分差异同量级），未观察到有意义的加速，也没有为速度改动持久化或通知路径。真实模型流量的错误率、端到端 token 和时延均未做对照复测；本版不宣称错误率下降、端到端 token 净省或速度提升。上述数据只证明局部字符数、回执字段和行为变化；schema 每请求固定上下文相对 0.1.1 的 delta 为 0，但整体净收益仍没有端到端证据。

## 0.1.1 — 2026-12-29

适配 DeepSeek Harness Desktop 0.4.1-alpha.1，并同步新版 DSH 的会话模式与自动审查语义。

### 变更

- 版本声明：`engines.dsh` 从精确 `0.4.0-rc.1` 调整为 `^0.4.1-alpha.1`；`@deepseek-ai/schemastery` 的 peer 依赖对齐为 `~3.21.1-alpha.1`，开发依赖为精确 `3.21.1-alpha.1`；插件版本升至 `0.1.1`。
- 预设默认值与白名单：新建工作会话默认 preset 从 `standard` 改为 `ptc`（DSH 0.4.1 起新建插件任务的默认，直接工具为 `run_code`，可在其中通过 SDK 调用 `supervisor_report`）；允许值调整为 `ptc`（默认）、`standard`（传统直接工具，DSH 归为 legacy）、`minimal`（默认隐藏）。DSH 0.4.1-alpha.1 已移除内置 Creator（`cordis`）预设，本插件不再接受向新会话指定 `cordis`；旧 `cordis` 会话仍由 DSH 按 `standard` 续跑。
- 安全说明：DSH 0.4.1-alpha.1 起 `minimal` 不再默认包含 CUA（`ptc`/`standard` 仍内置加载 `tool-cua`）；`minimal` 仍保留受权限约束的 shell/文件工具，不是只读预设。权限与审批边界不变，任务级权限仍只开放 `read-only`/`workspace-write`。
- 自动审查语义：DSH 0.4.1-alpha.1 按模型回复整体审查，审查器拒绝即最终失败（`AUTO_REVIEW_DENIED`/`AUTO_REVIEW_STOPPED`），审查失败才询问用户；审批转呈只接管实际进入 DSH `approval/request` 的审批，与自动权限模式的实机组合仍未重新验收。提示词与文档已同步，避免继续描述旧的逐调用转审批语义。
- 测试与文档：更新预设白名单、默认值、版本/Schemastery 断言和 mock 注册表；README、技术说明与 locale 的 DSH 实测版本更新为 0.4.1-alpha.1。

### 兼容性

- 已实测范围为 Windows + DSH Desktop 0.4.1-alpha.1；`engines.dsh` 为 `^0.4.1-alpha.1`，范围外的 DSH 版本会被拒绝；DSH 0.4.0-rc.1 请使用 0.1.0。
- PowerShell 7 仅在启用重启协调或受控强杀时需要；重启功能只支持 Windows，且插件不搜索 PATH、不附加 `-ExecutionPolicy Bypass`。
- 许可证：MIT，作者：Clover-bee。

## 0.1.0 — 2026-12-29

首个公开版本。为 DeepSeek Harness（DSH）提供一个默认空闲、可定制的 LLM 主管，并保持所有写操作显式确认、敏感动作默认关闭。

### 新增

- **主管与会话管理**：首次加载时创建「主管」工作区与主管会话；主管负责理解目标、拆分任务、复用或新建工作会话、汇总回报。默认只在用户消息、工作会话回报或主动提醒时行动。
- **多工作会话协作**：支持查看工作区与受管工作会话名册；可以为新建工作会话打用途标签，维护交接卡（摘要、待办、标签来源、核实时间），并在会话行尾和会话头部显示用途标签。
- **结构化长期台账**：支持分类、范围、状态、标签、会话引用和关系记录；支持增删改、归档/恢复、合并旧笔记和检索。默认有数量上限，归档不释放名额，永久删除才释放。
- **回报与收件箱**：工作会话可以向主管发送回报；成功送达的回报原文进入有界本地收件箱，并按工作会话与调用标识去重。
- **模型可见工具**：默认 17 个（`supervisor_catalog`、14 个单动作工具、`supervisor_queue`、`supervisor_decide_approval`）；开启重启协调后为 19 个。非默认的 legacy 三工具兼容模式仍保留。
- **排队消息管理（`supervisor_queue`）**：主管可以查看并管理自己发给工作会话、尚未被处理的排队消息，动作包括 `list`（默认，显示排队/插队状态、下一回合位置和摘要，可看全文）、`remove`、`steer`、`edit`、`resume`。只显示和处理能确认属于当前主管的项，其它来源只计数；读取不唤醒会话，队列不可读时返回 `queue-unavailable`；已被领取或已撤回返回 `not-pending`；只读顾问模式只能 `list`。队列操作只使用 DSH 公开的 `updateQueue` / `resumeQueue`，不支持重排、合并或清空；不把消息正文写入诊断或投递账本。`supervisor_send_message` 回执显示排队/插队状态、主管待处理总数与排队位置；`supervisor_catalog` 对返回页中仍有主管待处理消息的活动会话追加 `pending=N`。队列由 DSH 持久化，但正常退出会清空 pending，不承诺跨重启保留。
- **通知卡**：工作会话回报、主管发给工作会话的消息、审批请求，以及重启成功后的唤醒通知，都可以通过 DSH 原生通知卡片显示。其中「回报通知卡」默认关闭，「消息通知卡」与「审批通知卡」默认开启；这三类通知失败时会自动回退到普通消息通道。重启唤醒通知没有单独开关，只在重启协调成功后尝试发送；通知创建或相关 API 不可用时尝试 `sessionController.prompt(queue)` 普通消息队列，投递报错时有限次尝试（默认最多 3 次），仍失败则把交接标记为 `failed` 并跳过。
- **审批路由**：支持把受管工作会话的权限审批转给主管，由主管按当前授权逐次决定允许或拒绝；支持全局开关和每个受管工作会话的「跟随 / 主管 / 用户」三态切换。只读顾问模式会把审批交回用户。
- **任务级预设、模型与权限覆盖**：创建新工作会话时可按任务选择 `standard`（默认，完整标准工具）、`minimal`、`cordis` 或 `ptc` 预设；`ptc` 面向程序化/代码执行类任务，直接工具为 `run_code`，可在其中通过 SDK 调用 `supervisor_report`。可指定模型/推理档位与 `read-only` / `workspace-write` 权限；向已有空闲工作会话发消息时可选模型与权限。`minimal`/`cordis` 不是降权或只读预设，仍继承 Host 可见工具（包括 CUA、MCP 等）并受同一 DSH 权限/审批链路约束；只读 worker 的写审批仍被硬拒。覆盖只作用于该会话，不修改 DSH 全局默认模型；失败时如实回执并尽力回滚或归档空会话。
- **只读审批硬拒**：处于 `read-only` 权限的工作会话，其权限审批在进入路由前直接拒绝，不会创建审批票据、通知主管或弹出人工审批卡；主管审批工具也不能将其改为允许，改回 `workspace-write` 并读回成功后恢复。
- **可选重启协调**：默认关闭。开启后，主管可以请求一次重启交接、检查全机稳定空闲、启动随包外部 watchdog，并在重启后收到一次性唤醒；默认 wait-only，仍需用户自行退出 DSH 一次。支持取消与等待窗口。
- **受控强杀（实验性，默认关闭）**：需要同时开启重启协调。只有在主管请求成功、主管回合结束、全机持续稳定空闲并完成同步落盘后，才由外部 watchdog 最终核验并结束经核验的本实例 DSH 进程树，再沿用重开与唤醒流程。取消只在进程结束开始前有效。
- **设置页**：设置页提供人格、主管模型/工作模型、主管审批、工作会话权限、主管模式、提前压缩阈值（DSH 估算 tokens）、交接卡提醒、主动提醒、回报通知卡、消息通知卡、审批通知卡，以及允许主管安排重启、等待窗口（分钟）、允许空闲后自动结束并重开 DSH 等选项；保存到当前 DSH profile 的插件配置。`workspaceRoot` 与 `workerPreset` 属于 profile 配置字段，不在设置页。
- **设置侧栏直达入口**：DSH 设置左侧栏新增「主管设置」入口，位于「归档会话」之后、「侧边卡片」之前；它与原有的「插件 → dsh-supervisor-lite → 主管设置」入口打开同一套配置界面、读写同一份配置。旧入口始终保留；缺少该槽位的 DSH 构建会自动隐藏新入口。
- **记忆管理面板**：设置页内可筛选、分页查看笔记与回报收件箱元信息，编辑/归档/删除笔记，并本地导出 Markdown 与 JSON。
- **运行诊断**：新增有界、可轮转的本地诊断记录与设置页摘要视图；只记录事件、错误码、阶段、计数和短标识，不记录消息、报告、笔记正文、提示词或凭据。
- **稳定性与数据保护**：状态与收件箱支持 `.bak` 恢复；状态锁支持心跳、过期回收与 Windows 文件错误重试；投递账本带去重与轮转；新建会话或消息投递失败时给出明确的半成功回执；主管重建后旧工作会话会被隔离，需要显式重新登记。

### 兼容性

- 当前已实测/支持范围：Windows + DSH Desktop 0.4.0-rc.1；其它平台未测试。
- `engines.dsh` 精确匹配 `0.4.0-rc.1`，其它 DSH 版本不兼容并被拒绝。
- 0.1.0 通过 npm 分发，可在 DSH 插件管理器中使用包名 `dsh-supervisor-lite` 安装；若插件市场暂未显示，也可从本地 tarball、本地目录或项目 Git 仓库安装。
- PowerShell 7 仅在启用重启协调或受控强杀时需要；重启功能只支持 Windows，且插件不搜索 PATH、不附加 `-ExecutionPolicy Bypass`。
- 许可证：MIT，作者：Clover-bee。
