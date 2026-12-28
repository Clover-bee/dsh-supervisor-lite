# dsh-supervisor-lite（主管）

为 DeepSeek Harness（DSH）提供默认空闲的模型主管：拆分目标、复用带用途标签的工作会话、汇总回报并维护交接卡与长期笔记。

当前版本 **0.1.0** · 作者 Clover-bee · 许可证 [MIT](LICENSE) · [项目仓库](https://github.com/Clover-bee/dsh-supervisor-lite) · [npm 包](https://www.npmjs.com/package/dsh-supervisor-lite) · [详细文档](docs/DETAIL.md)

## 它是什么

dsh-supervisor-lite 是 DSH 的一个插件。安装后，DSH 会多出一个叫「主管」的会话。主管**默认空闲**，只在你给它发消息、工作会话通过插件发来回报，或你开启「主动提醒」并收到待办交接卡提醒时行动。

你告诉主管目标后，它先查看已有工作区、会话和交接卡，再复用或新建工作会话，把任务说明发过去。工作会话仍是普通 DSH 会话，你可以点进去看过程、插话或接手。写操作默认要你在确认卡片上确认；目标、范围、验收和关键授权仍由你给出。

## 核心功能

- **主管与多工作会话**：复用或新建带用途标签的工作会话，并查看状态与回报。
- **标签、交接卡与台账**：主标签、主题和用途；交接卡记摘要、待办与核实时间；笔记按偏好、决策、事实、事件、流程、风险等类型保存，可归档、合并、筛选。
- **回报与通知**：工作会话可回报，原文进有界收件箱；回报、主管消息、审批请求、重启唤醒支持 DSH 通知卡片，前三类默认关/开/开。
- **权限审批**：受管工作会话的权限审批可转给主管逐次决定；会话头部可切换跟随/主管/用户。
- **任务级覆盖**：新建工作会话可按任务选择 `standard`（默认，完整标准工具）、`minimal`、`cordis` 或 `ptc` 预设；`ptc` 面向程序化/代码执行类任务，直接工具为 `run_code`，可在其中通过 SDK 调用 `supervisor_report`。可指定模型和 `read-only` / `workspace-write` 权限；已有空闲工作会话可切换模型或权限，不能切换预设；不改 DSH 全局默认模型。
- **排队消息管理**：`supervisor_queue` 可查看、撤回、编辑、提升或恢复主管自己发出的待处理消息；只管理当前主管的项，查看不唤醒会话。
- **可选重启协调**：默认关闭；开启后可准备重启交接，默认仍需你退出 DSH 一次。另有默认关闭的实验性受控强杀。
- **设置、记忆与诊断**：设置页调整人格、模型、审批、权限、通知与重启等；记忆管理支持筛选、编辑、归档、删除与 Markdown/JSON 导出。

默认 17 个模型可见工具，开启重启协调后 19 个。完整清单、工具契约与实现细节见 [docs/DETAIL.md](docs/DETAIL.md)。

## 系统要求与安装

- **当前已实测/支持范围**：Windows + DSH Desktop 0.4.0-rc.1；其它平台尚未测试。`engines.dsh` 精确匹配 `0.4.0-rc.1`，其它 DSH 版本不兼容并被拒绝。
- 运行时使用 DSH 自带环境；`@deepseek-ai/schemastery` 由 DSH 宿主提供（`peerDependencies` 声明 `~3.21.0`），无需手动安装。
- **PowerShell 7** 只在启用「允许主管安排重启」或「允许空闲后自动结束并重开 DSH」时需要；其余功能不依赖。

安装：

1. 打开 DSH 的 **插件 → 添加插件**，输入 npm 包名 `dsh-supervisor-lite`（需要固定版本时写 `dsh-supervisor-lite@0.1.0`）并安装。也可以从 [npm 包页](https://www.npmjs.com/package/dsh-supervisor-lite) 查看包信息。
2. 若在插件市场的搜索中暂未显示本插件，可直接用上面的 npm 包名安装，或改用下面的本地安装包、Git 地址；市场是否显示取决于收录情况。
3. **本地安装包**：使用 `dsh-supervisor-lite-0.1.0.tgz` 的绝对路径。可从 npm 获取，或在仓库根目录执行 `pnpm pack` 生成（需要 pnpm）。如页面提供 SHA-256，请在安装前校验。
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
- **主管模式**：可动手（`full`）；只读顾问（`readonly`）只能查询（含 `supervisor_queue list`），不能派活、写记忆、改队列或审批。
- **回报通知卡 / 消息通知卡 / 审批通知卡**：默认关闭 / 开启 / 开启；三类通知失败会回退普通消息。
- **允许主管安排重启**：关闭；等待窗口默认 15 分钟（5–60）；「允许空闲后自动结束并重开 DSH」是第二个默认关闭的实验开关。

`workspaceRoot`/`workerPreset` 不是设置页项（默认 `~/dsh-workspace`、`standard`；`workerPreset` 可设为 `standard`/`minimal`/`cordis`/`ptc`），在 profile 配置中修改，生效取决于 profile 重载；完整设置表、自动审查、任务覆盖与队列细节见 [docs/DETAIL.md](docs/DETAIL.md)。

常用操作：

- **按任务覆盖**：新建工作会话可指定 `preset=standard`（默认，完整标准工具）、`minimal`、`cordis` 或 `ptc`（程序化/代码执行任务；直接工具为 `run_code`，可在其中通过 SDK 调用 `supervisor_report`）；可同时指定模型和 `read-only` / `workspace-write` 权限；已有空闲工作会话仅可覆盖模型或权限，不能切换预设；运行中拒绝，覆盖不改全局默认。
- **排队消息**：给运行中工作会话连续发 `queue` 消息前，先用 `supervisor_queue` 查看；过时项可 `edit`/`remove`，紧急才 `steer`，空闲有 pending 时用 `resume`。只处理当前主管自己的项，其它来源只计数，查看不唤醒会话。
- **可选重启**：默认 wait-only 需要你退出 DSH 一次；受控强杀是独立的实验开关，只在主管请求成功、回合结束、全机稳定空闲约 5 秒后可能发生，非优雅且开始后不可取消。详见 DETAIL。

## 权限与安全边界

- **写操作默认确认**：每次写操作单独确认，一次一个动作；跨调用没有事务，后续失败不会回滚已成功的操作。归档空白会话、清理缺失名册等动作始终要求确认。
- **只读不等于没有副作用**：工作会话的 `read-only` 只保证 **DSH 沙箱覆盖的文件系统和 Shell 操作**拒绝写入；MCP、CUA、插件工具等未沙箱工具仍可能产生外部副作用。强隔离还需限制工具范围和外部服务权限。
- **Windows 文件沙箱是部分覆盖**：只读 worker 的写入受 DSH 权限/沙箱拦截；在隔离实测的已测目标路径上，`tools.write`、`pwsh` 与 `run_code` 内 Node `fs.writeFile` 均被拒绝。但 DSH 在当前 Windows 构建会提示文件沙箱执行为部分覆盖，不能据此宣称完整操作系统级文件隔离；审批策略与权限预设仍是边界。
- **minimal/cordis 不是降权或只读预设**：两者仍继承 Host 可见工具（包括 CUA、MCP 等）并受同一 DSH 权限与审批链路约束；`read-only` 工作会话的写审批仍会被硬拒，不能依赖预设名获得额外隔离。
- **只读审批硬拒**：`read-only` 工作会话的审批请求会在路由、建票据、通知和人工卡之前被直接拒绝；主管审批工具也不能把它改为允许。改回 `workspace-write` 并读回生效后恢复。
- **只读顾问模式**：拒绝写操作、队列修改和审批决定，只保留查询能力。
- **重启风险**：默认关闭，不是零点击；受控强杀需单独显式开启，非优雅、可能丢失未落盘内容、开始后不可取消、失败不循环重试；仅 Windows + PowerShell 7。详见 DETAIL。

## 数据与隐私

插件数据按 DSH profile 隔离，位于 `$DSH_HOME/dsh-supervisor-lite/profiles/<profile>/`；保存名册、笔记、收件箱、账本、诊断与重启文件等，均为普通 JSON/JSONL，**不是加密存储**。

插件诊断只记事件、错误码、阶段、计数和短标识，不写消息、报告、笔记正文、提示词或凭据；队列正文也不写入诊断或投递账本。watchdog 日志目录 `%LOCALAPPDATA%\DSH-PluginAutoRestart` 可能包含本地路径、PID，以及每次直接拉起尝试（含成功）的 stdout/stderr（可能含 `?token=` 认证令牌），分享前必须脱敏。插件不含遥测、不上传作者服务器；模型调用经 DSH 到你配置的模型服务。完整文件、备份与清理见 DETAIL。

## 已知限制

- 只实测 Windows + DSH Desktop 0.4.0-rc.1；其它平台未测试，其它 DSH 版本不兼容并被拒绝。
- 只管理自己名册的受管工作会话；不接外部事件源，也不支持工作会话互发。
- 队列只处理当前主管自己的待处理项，不支持重排/合并/清空；正常退出清空 pending，强杀残留恢复需 `resume` 或新消息唤醒，不保证跨重启保留。
- 任务级预设开放 `standard`（默认）、`minimal`、`cordis`、`ptc`。`minimal`/`cordis` 不是降权或只读预设，仍继承 Host 可见工具并受同一权限/审批链路约束；任务级权限只开放 `read-only`/`workspace-write`；已有工作会话不能切换预设。
- 自动授权审查是 DSH 独立实验功能，须用户主动启用并在当前会话选择；与审批转呈的实机组合尚未验收。
- 记忆管理只有 Markdown/JSON 导出、无导入；界面为中文；`workspaceRoot`/`workerPreset` 不在设置页，生效取决于 profile 重载。

## 文档、贡献与许可

- 详细技术说明、完整设置表、队列规则、安装/升级细节、测试与构建：见 [docs/DETAIL.md](docs/DETAIL.md)。
- 项目仓库：[Clover-bee/dsh-supervisor-lite](https://github.com/Clover-bee/dsh-supervisor-lite)。欢迎提交 issue 和 PR；请勿粘贴凭据、完整会话原文、未脱敏的收件箱或 watchdog 日志。
- 许可证：[MIT](LICENSE)，作者 Clover-bee；开发与测试命令见 DETAIL。

## English Introduction

dsh-supervisor-lite adds an idle-by-default supervisor to DeepSeek Harness (DSH) that turns goals into briefs for tagged worker sessions, collects reports, and keeps handoff cards and notes. Install it from DSH under **Plugins → Add plugin** using the npm package name `dsh-supervisor-lite`; if the plugin market does not list it yet, use that package name or a local tarball. It also supports per-task model/permission overrides, management of its own pending worker messages, approval routing with a read-only hard stop, and optional restart coordination. Restart coordination is off by default; its experimental controlled force-kill mode is non-graceful and may lose unsaved data. Read-only covers only DSH-sandboxed filesystem and shell writes; unsandboxed MCP, CUA, and plugin tools may still have external side effects. Tested on Windows with DSH Desktop 0.4.0-rc.1 (other platforms untested, other DSH versions rejected); MIT © 2026 Clover-bee.
