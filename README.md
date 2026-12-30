# dsh-supervisor-lite（主管）

为 DeepSeek Harness（DSH）提供默认空闲的模型主管：拆分目标、复用带用途标签的工作会话、汇总回报并维护交接卡与长期笔记。

当前版本 **0.1.3** · 作者 Clover-bee · 许可证 [MIT](LICENSE) · [项目仓库](https://github.com/Clover-bee/dsh-supervisor-lite) · [npm 包](https://www.npmjs.com/package/dsh-supervisor-lite) · [详细文档](docs/DETAIL.md)

## 它是什么

dsh-supervisor-lite 是 DSH 的一个插件。安装后，DSH 会多出一个叫「主管」的会话。主管**默认空闲**，只在你给它发消息、工作会话通过插件发来回报、你明确要求并到点的定时任务投递消息，或你开启「主动提醒」并收到待办交接卡提醒时行动。

你告诉主管目标后，它先查看已有工作区、会话和交接卡，再复用或新建工作会话，把任务说明发过去。工作会话仍是普通 DSH 会话，你可以点进去看过程、插话或接手。写操作默认要你在确认卡片上确认；目标、范围、验收和关键授权仍由你给出。

## 核心功能

- **主管与多工作会话**：复用或新建带用途标签的工作会话，并查看状态与回报。
- **标签、交接卡与台账**：主标签、主题和用途；交接卡记摘要、待办与核实时间；笔记按偏好、决策、事实、事件、流程、风险等类型保存，可归档、合并、筛选。
- **回报与通知**：工作会话可回报，原文进有界收件箱；回报、主管消息、审批请求、重启唤醒支持 DSH 通知卡片，前三类默认关/开/开。
- **权限审批**：受管工作会话的权限审批可转给主管逐次决定；会话头部可切换跟随/主管/用户。
- **任务级覆盖**：新建工作会话省略预设时使用当前 profile 配置的 `workerPreset`（包内 fallback 为 `ptc`；部署可覆盖为 `standard`）；`ptc` 是代码/程序化任务模式，直接工具为 `run_code`，可在其中通过 SDK 调用 `supervisor_report`。也可按任务显式选择 `ptc`、`standard`（传统直接工具模式）或 `minimal`；可指定模型和 `read-only` / `workspace-write` 权限；已有空闲工作会话可切换模型或权限，不能切换预设；不改 DSH 全局默认模型。内置 `cordis` 预设已被 DSH 0.4.1-alpha.1 移除。
- **排队消息管理**：`supervisor_queue` 可查看、撤回、编辑、提升或恢复主管自己发出的待处理消息；只管理当前主管的项，查看不唤醒会话。
- **定时任务**：`supervisor_schedule` 复用 DSH 官方 `ctx.schedule` 服务，让主管按相对延迟、指定时间（ISO/本地时区）、固定间隔或每日时刻创建、查看、修改、暂停、恢复和取消自己的持久化任务；写操作（create/update/cancel）默认弹出确认卡，`confirm:false` 只用于明确授权或例行操作，list/view 只读且不受确认卡影响。重复任务必须有界：`count` 1…1000（省略默认 100）或未来的 `until` 二选一，`every_seconds` 必须是 ≥60 的 60 倍数，`daily` 只接受 `HH:mm`/`HH:mm:ss`；重复规则转成官方带 COUNT/UNTIL 的 RRULE。任务须由本插件创建并在 profile state 中记录归属 ID 与 timingKey，才可被查看、管理、计入 20 个上限或获得重启门禁豁免。到点后 DSH 以 `schedule` 来源消息唤醒主管；任务持久化由 DSH 提供（Host 运行时默认 `$DSH_HOME/storages/schedule.json`，也可为配置的 SQLite 后端），不是插件自建的计时器。主管 preset 通过官方 `@deepseek-ai/dsh-time-context` 挂载 `timeZone: Asia/Shanghai` 的时间上下文（默认 10 分钟刷新，作为持久用户快照，不向 system 历史每秒追加），帮助模型计算“明天/每天”的日期与时区。详见 [docs/DETAIL.md](docs/DETAIL.md)。
- **精简的工具输出**：写交接卡或笔记后只回执 ID、字段长度和状态，不重复正文；写工具动作字段的长度超限错误会包含字段、上限、实际长度、超出量和至少应移除数量，只有信息完整且数值一致时才省略整段字段指南；`supervisor_catalog` 的固定样板文字更短。0.1.3 以压缩写法补齐关键运行时契约；**A-only 工具定义相对 0.1.2 为 split +739 JSON 字符 / +733 字节（3.79% / 3.73%）、legacy +483/+481（4.65% / 4.60%），均在 5% 目标内**。单列 A 的其它开销：政策提示 +210 split / +183 legacy 字符、worker `supervisor_report.message` 描述 +47 字符（149→196）；并入后宽口径 A 文本增量约 split 996（5.11%）、legacy 713（6.87%），超过 5%，不能只报工具定义口径。新增 `supervisor_schedule` 工具定义另计 **3,009 字符/字节**；时间上下文为官方 10 分钟快照，真实冒烟每条读数含 framing 299 字符、18 次请求始终 1 条、单步新增 0（不属于工具定义 JSON）。合计与测量口径见 DETAIL 与 CHANGELOG。
- **可选重启协调**：默认关闭；开启后可准备重启交接，默认仍需你退出 DSH 一次。另有默认关闭的实验性受控强杀。
- **设置、记忆与诊断**：设置页调整人格、模型、审批、权限、通知与重启等；记忆管理支持筛选、编辑、归档、删除与 Markdown/JSON 导出。

默认 18 个模型可见工具，开启重启协调后 20 个；非默认 legacy 兼容模式为 4 个（开启后 6 个）。完整清单、工具契约与实现细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## 系统要求与安装

- **当前已实测/支持范围**：Windows + DSH Desktop 0.4.1-alpha.1；其它平台尚未测试。`engines.dsh` 为 `^0.4.1-alpha.1`，范围外的 DSH 版本不兼容并被拒绝；旧 DSH 0.4.0-rc.1 请使用 0.1.0。
- 运行时使用 DSH 自带环境；`@deepseek-ai/schemastery` 由 DSH 宿主提供（`peerDependencies` 声明 `~3.21.1-alpha.1`），无需手动安装。
- **PowerShell 7** 只在启用「允许主管安排重启」或「允许空闲后自动结束并重开 DSH」时需要；其余功能不依赖。

安装：

1. 打开 DSH 的 **插件 → 添加插件**，输入 npm 包名 `dsh-supervisor-lite`（需要固定版本时写 `dsh-supervisor-lite@0.1.3`）并安装。也可以从 [npm 包页](https://www.npmjs.com/package/dsh-supervisor-lite) 查看包信息。
2. 若在插件市场的搜索中暂未显示本插件，可直接用上面的 npm 包名安装，或改用下面的本地安装包、Git 地址；市场是否显示取决于收录情况。
3. **本地安装包**：使用 `dsh-supervisor-lite-0.1.3.tgz` 的绝对路径。可从 npm 获取，或在仓库根目录执行 `pnpm pack` 生成（需要 pnpm）。如页面提供 SHA-256，请在安装前校验。
4. **Git 地址**：仓库根目录就是包根目录（`package.json` 内声明 `dsh.bundle.patch`），可直接用公开仓库地址安装。
5. 按界面提示安装并启用；完成后如果有 **立即启用**，选择它。
6. 按管理器结果生效：提示 `restart-required` 时，从系统托盘或应用菜单**完全退出** DSH 再打开（只关窗口可能只是最小化到托盘）；显示 `applied` 时，按提示刷新页面继续。

升级按 DSH 插件页提示卸载旧版后重装，不承诺自动更新。不要手动修改 profile 的 `node_modules`。`test/` 只保留在源码仓库中，不随 npm 包发布；开发测试请在安装依赖后的源码检出中运行。

## 最短上手

1. 安装生效后，首次加载会在工作区根目录（默认 `~/dsh-workspace`）下创建「主管」工作区和置顶的 **主管** 会话，不启动模型回合。空白主管会话不在会话树中：点左侧固定导航里的 **主管**（圆环图标）打开；开聊后它也会出现在「主管」工作区下。
2. 打开主管设置：DSH 左侧栏底部的 **设置** → 左侧栏 **主管设置**；或走旧入口 **插件 → dsh-supervisor-lite → 主管设置**。两处是同一套界面和同一份配置；缺少 `settings.section` 槽位的构建会隐藏新入口，旧入口仍可用。
3. 直接对主管说出目标，例如：「帮我把这周的调研、实现和验证分给几个会话；先复用已有会话，缺少的再新建；完成后汇总结论和未决问题。」
4. 主管会先查已有会话，复用或新建；写操作默认显示确认卡片。工作会话回报后，主管会整理交接卡与笔记；工作会话可随时点进去查看或接手。

## 常用配置与操作

「主管设置」里最常用的选项（默认值）：

- **主管模型 / 工作模型**：继承 DSH 默认；显式选择会同步为当前 profile 默认模型。
- **工作会话权限**：继承 DSH 默认，仅对新建受管工作会话生效；可选只读、工作区写入、自动审查（需 DSH 提供 `auto`）、完全访问（危险）。
- **主管审批**：开启。真正转呈还需受管工作会话、可动手主管、路由开启（或会话指定主管），以及能产生审批的权限（如 `workspace-write`）；无需先开自动审查。
- **主管模式**：可动手（`full`）；只读顾问（`readonly`）只能查询（含 `supervisor_queue list`、`supervisor_schedule list/view`），不能派活、写记忆、改队列、修改定时任务或审批。
- **回报通知卡 / 消息通知卡 / 审批通知卡**：默认关闭 / 开启 / 开启；三类通知失败会回退普通消息。
- **允许主管安排重启**：关闭；等待窗口默认 15 分钟（5–60）；「允许空闲后自动结束并重开 DSH」是第二个默认关闭的实验开关。

`workspaceRoot`/`workerPreset` 不是设置页项（包内 fallback 为 `~/dsh-workspace`、`ptc`；`workerPreset` 可设为 `ptc`/`standard`/`minimal`，实际默认跟随 profile 配置，若 profile 已有显式配置则以 profile 为准，当前 live 等部署可覆盖为 `standard`），在 profile 配置中修改，生效取决于 profile 重载；完整设置表、自动审查、任务覆盖与队列细节见 [docs/DETAIL.md](docs/DETAIL.md)。

常用操作：

- **按任务覆盖**：新建工作会话省略 `preset` 时使用配置的 `workerPreset`（包内 fallback `ptc`，部署可覆盖为 `standard`；程序化模式直接工具为 `run_code`，可在其中通过 SDK 调用 `supervisor_report`），也可显式指定 `preset=ptc`、`standard`（传统直接工具模式）或 `minimal`；可同时指定模型和 `read-only` / `workspace-write` 权限；已有空闲工作会话仅可覆盖模型或权限，不能切换预设；运行中拒绝，覆盖不改全局默认。
- **排队消息**：给运行中工作会话连续发 `queue` 消息前，先用 `supervisor_queue` 查看；过时项可 `edit`/`remove`，紧急才 `steer`，空闲有 pending 时用 `resume`。只处理当前主管自己的项，其它来源只计数，查看不唤醒会话。
- **到点任务**：明确让主管在某时或某个周期提醒/继续一项工作即可；它通过 `supervisor_schedule` 创建，主管会拿到官方 time-context 的时间/星期快照（默认 `Asia/Shanghai`，10 分钟刷新），也可用 `after_seconds` 指定相对延迟或显式传偏移/`time_zone`。创建/修改/取消默认需要确认卡；重复任务必须给 `count`（默认 100，上限 1000）或未来的 `until`，间隔秒数须为 60 倍数，每日时刻不接受小数秒。到点消息会作为新的主管回合输入，但不会赋予以往没有的权限，也不替代审批或用户确认。修改、暂停或取消前先用 `list`/`view` 查 ID；成功回执只显示调度字段，`view` 才显示任务说明正文。
- **可选重启**：默认 wait-only 需要你退出 DSH 一次；受控强杀是独立的实验开关，只在主管请求成功、回合结束、全机稳定空闲约 5 秒后可能发生，非优雅且开始后不可取消。详见 DETAIL。

## 权限与安全边界

- **写操作默认确认**：每次写操作单独确认，一次一个动作；`supervisor_schedule` 的 create/update/cancel 同样默认确认卡，只有明确授权/例行操作才可传 `confirm:false`，list/view 只读不接受 confirm；确认后退回修改或卡片不可用都不产生服务调用或状态改动。跨调用没有事务，后续失败不会回滚已成功的操作。归档空白会话、清理缺失名册等动作始终要求确认。
- **只读不等于没有副作用**：工作会话的 `read-only` 只保证 **DSH 沙箱覆盖的文件系统和 Shell 操作**拒绝写入；MCP、CUA、插件工具等未沙箱工具仍可能产生外部副作用。强隔离还需限制工具范围和外部服务权限。
- **Windows 文件沙箱是部分覆盖**：只读 worker 的写入受 DSH 权限/沙箱拦截；在隔离实测的已测目标路径上，`tools.write`、`pwsh` 与 `run_code` 内 Node `fs.writeFile` 均被拒绝。但 DSH 在当前 Windows 构建会提示文件沙箱执行为部分覆盖，不能据此宣称完整操作系统级文件隔离；审批策略与权限预设仍是边界。
- **预设不是只读或隔离边界**：DSH 0.4.1-alpha.1 起，`ptc` 与 `standard` 内置包含 CUA；`minimal` 默认隐藏且不再默认包含 CUA，但仍是可执行工具（如持久 shell）的非只读预设，受同一 DSH 权限与审批链路约束。不能依赖预设名获得只读或完整降权；`read-only` 工作会话的写审批仍会被硬拒。
- **只读审批硬拒**：`read-only` 工作会话的审批请求会在路由、建票据、通知和人工卡之前被直接拒绝；主管审批工具也不能把它改为允许。改回 `workspace-write` 并读回生效后恢复。
- **只读顾问模式**：拒绝写操作、队列修改、定时任务修改和审批决定，只保留查询能力（定时任务仅 `list`/`view`）。
- **定时任务边界**：只管理 **本插件创建并记录归属、且目标为当前主管会话** 的任务；其它会话/UI 创建的任务（即使目标恰好是当前主管）不显示、不修改、不占 20 个名额，也不会获得重启门禁豁免。插件对本插件归属任务上限 20 个（含已结束，`cancel` 才释放名额），相同 `title+prompt+timing` 的活跃归属任务会复用而不重复创建，`create` 调用在主进程内串行执行；归属记录与官方任务分两个存储保存，极窄崩溃窗口可能留下未归属但会被官方投递的任务。任务说明会进入主管上下文和 DSH 调度存储，**不是加密存储**；模型提示不要写入凭据，但插件未对正文做凭据过滤。到点消息只是累计了用户先前明确要求的调度输入，不是新的授权；不提升权限、不绕过只读或审批。**Host 关闭会丢弃仍在目标会话 Inbox 中尚未处理的 pending scheduled messages，重启后不重发**；官方 at-least-once 只描述 Inbox 写入与回执/下一次发生分开提交导致的可能重复或未处理，不等于跨关闭保留 Inbox。
- **重启风险**：默认关闭，不是零点击；受控强杀需单独显式开启，非优雅、可能丢失未落盘内容、开始后不可取消、失败不循环重试；仅 Windows + PowerShell 7。重启 watchdog starter 只为只读 `-InfoOnly` 身份探测沿祖先链查找：进入连续的 DSH 祖先链后跳过正常 Host 的 `runner.js`/`--expose-internals`/`--type=` 等排除项，返回该链中第一个可用 main 并立即停止；链内没有可用 main 或遇到非 DSH 父进程就拒绝，不再跨边界查找外层 DSH。实际启动 watchdog 的路径始终显式传 `-MainPid/-ExePath`；脚本哈希由单测校验。详见 DETAIL。

## 数据与隐私

插件数据按 DSH profile 隔离，位于 `$DSH_HOME/dsh-supervisor-lite/profiles/<profile>/`；保存名册、笔记、收件箱、账本、诊断与重启文件等，均为普通 JSON/JSONL，**不是加密存储**。`state.json` 还包含本插件创建任务的归属记录 `scheduleTasks`（ID、主管 ID、创建时间及可选 timingKey，不含任务正文）。定时任务本体由 DSH 官方调度服务保存：默认 JSON 后端位于 `$DSH_HOME/storages/schedule.json`（使用 SQLite 存储后端时为相应 SQLite 存储），其中包含任务标题、说明正文、目标会话、时间规则和最近投递回执；本插件不在自己的 profile 目录另存一份任务副本。

插件诊断只记事件、错误码、阶段、计数和短标识，不写消息、报告、笔记正文、提示词或凭据；队列正文也不写入诊断或投递账本。watchdog 日志目录 `%LOCALAPPDATA%\DSH-PluginAutoRestart` 可能包含本地路径、PID，以及每次直接拉起尝试（含成功）的 stdout/stderr（可能含 `?token=` 认证令牌），分享前必须脱敏。插件不含遥测、不上传作者服务器；模型调用经 DSH 到你配置的模型服务。完整文件、备份与清理见 DETAIL。

## 已知限制

- 只实测 Windows + DSH Desktop 0.4.1-alpha.1；其它平台未测试，`engines.dsh` 范围外的 DSH 版本不兼容并被拒绝。
- 只管理自己名册的受管工作会话；不接外部事件源，也不支持工作会话互发。
- 队列只处理当前主管自己的待处理项，不支持重排/合并/清空；正常退出清空 pending，强杀残留恢复需 `resume` 或新消息唤醒，不保证跨重启保留。
- 定时任务依赖 DSH Host 运行且提供 `ctx.schedule` 服务；Host 不在时不会到点投递。Host 重启后，已承诺的下次发生中逾期的任务会在启动时投递，一次性任务也会补投，重复任务只投递最近一次错过的发生；单次/每日/固定间隔按官方规则计算。**但 Host 关闭会丢弃仍在目标会话 Inbox 中、尚未处理的 pending scheduled messages，且重启后不会重发**。官方投递是 at-least-once：仅指 Inbox 写入与任务回执/下一次发生分开提交，崩溃或释放可能重复或留下未处理消息；失败会保留任务并告警、无无限重试循环，之后的管理修改、唤醒或重启可重试。删除任务不撤回已进入会话收件箱或正在执行的消息，也不保证能中止已开始的模型回合；回执只证明进入收件箱，不证明任务执行成功。归属记录保存失败时插件会尝试删除刚创建任务，但两套存储之间存在极窄崩溃窗口。默认时区固定 `Asia/Shanghai`，其它时区必须显式传 `time_zone` 或偏移；任务绑定当前主管会话 ID，若主管会话被重建为另一个 ID，旧任务仍可能留在 Host 中且新主管不再显示/管理它。插件只暴露相对延迟、指定时间、固定间隔和每日四种高层规则，不直接接受任意 cron/RRULE；重复任务由插件转成带 COUNT/UNTIL 的官方 RRULE（分钟粒度、必须有界），每日拒绝小数秒，固定间隔须为 60 倍数。时间/星期来自官方 `dsh-time-context` 的持久用户快照（10 分钟刷新），不是动态 system 节。写操作默认确认卡；真实 UI 点击未自动实测。
- 任务级预设显式开放 `ptc`、`standard`、`minimal`；省略时取配置的 `workerPreset`（包内 fallback 为 `ptc`，当前 live 等部署可覆盖为 `standard`）。DSH 0.4.1-alpha.1 已移除内置 `cordis`，本插件不再接受对新工作会话指定 `cordis`；`standard` 在该 DSH 中归为 legacy，`minimal` 默认隐藏。任务级权限只开放 `read-only`/`workspace-write`；已有工作会话不能切换预设。
- 自动授权审查是 DSH 独立实验功能，须用户主动启用并在当前会话选择；DSH 0.4.1-alpha.1 起按模型回复整体审查，拒绝为最终结果、失败时才询问用户；与审批转呈的实机组合尚未验收。
- 记忆管理只有 Markdown/JSON 导出、无导入；界面为中文；`workspaceRoot`/`workerPreset` 不在设置页，生效取决于 profile 重载。

## 文档、贡献与许可

- 详细技术说明、完整设置表、队列规则、安装/升级细节、测试与构建：见 [docs/DETAIL.md](docs/DETAIL.md)。
- 项目仓库：[Clover-bee/dsh-supervisor-lite](https://github.com/Clover-bee/dsh-supervisor-lite)。欢迎提交 issue 和 PR；请勿粘贴凭据、完整会话原文、未脱敏的收件箱或 watchdog 日志。
- 许可证：[MIT](LICENSE)，作者 Clover-bee；开发与测试命令见 DETAIL。

## English Introduction

dsh-supervisor-lite adds an idle-by-default supervisor to DeepSeek Harness (DSH) that turns goals into briefs for tagged worker sessions, collects reports, and keeps handoff cards and notes. Install it from DSH under **Plugins → Add plugin** using the npm package name `dsh-supervisor-lite`; if the plugin market does not list it yet, use that package name or a local tarball. New worker sessions use the configured `workerPreset` when `preset` is omitted (the package fallback is `ptc`, while a profile such as the current live deployment may set `standard`); `standard` (legacy direct tools) and `minimal` remain selectable per task. In DSH 0.4.1-alpha.1 the built-in `cordis` preset is removed, `minimal` no longer includes CUA by default, and Auto review judges each model response as a whole with denials final; approval routing only handles approvals that actually reach DSH's approval path. It also supports per-task model/permission overrides, management of its own pending worker messages, approval routing with a read-only hard stop, durable supervisor scheduled tasks through the official Host `ctx.schedule` service (only plugin-created tasks recorded in profile state are visible/manageable; writes default to a confirmation card while `confirm:false` is only for explicitly authorized or routine calls; repeating rules require a COUNT of 1–1000 or a future UNTIL bound and are encoded as official RRULEs; official `dsh-time-context` supplies a persistent user snapshot every 10 minutes in Asia/Shanghai; real timer wake-up; delivery is at-least-once for separately committed Inbox writes and receipts, but pending scheduled messages still in the Inbox are dropped on Host shutdown and are not resent), and optional restart coordination. Restart coordination is off by default; its experimental controlled force-kill mode is non-graceful and may lose unsaved data. Its watchdog starter's read-only InfoOnly probe skips excluded DSH Host/runner children only inside one contiguous DSH ancestor chain, returns the first eligible main in that chain, and never crosses a non-DSH boundary to an outer DSH instance; actual watchdog spawns always pass an explicit main PID/exe path. Read-only covers only DSH-sandboxed filesystem and shell writes; unsandboxed MCP, CUA, and plugin tools may still have external side effects. Version 0.1.3 tightens field-level runtime contracts within a 5% A-only **tool-definition** budget (split +3.79% chars / +3.73% bytes, legacy +4.65% / +4.60%), and adds the schedule tool (3,009 chars). Other A text overhead is separate: policy +210 split / +183 legacy chars and the worker report description +47 chars (149→196), bringing broad A text growth to about 5.11% split and 6.87% legacy; exact measurements are documented in DETAIL/CHANGELOG. The official time-context reading was 299 chars including framing, stayed at one reading across 18 calls within the refresh window, and added zero chars per step; the old 154-char dynamic clock system section was removed. Tested on Windows with DSH Desktop 0.4.1-alpha.1; other platforms and DSH versions outside `engines.dsh` are unsupported. MIT © 2026 Clover-bee.
