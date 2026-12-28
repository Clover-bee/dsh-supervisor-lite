/**
 * Host config schema for dsh-supervisor-lite (DSH Settings / ConfigEditor).
 *
 * Portable package defaults live here. Deployment-specific values (workspace
 * root and provider/model choices) belong in the profile's cordis.patch.yml
 * override for `supervisor-host`, not in the package patch.
 */
import z from '@deepseek-ai/schemastery'
import { DEFAULT_WORKSPACE_ROOT, DEFAULT_WORKER_PRESET } from './store.js'
import { BUILTIN_PRESETS, PERSONA_VERBOSITY, PERSONA_EMOJI, PERSONA_LIMITS } from './persona-defaults.js'
import { SUPERVISOR_AUTHORITIES, WORKER_PERMISSION_MODES } from './permissions.js'
import {
  DEFAULT_SUPERVISOR_CONTEXT_LIMIT,
  MAX_SUPERVISOR_CONTEXT_LIMIT,
  MIN_SUPERVISOR_CONTEXT_LIMIT,
} from './context-limit.js'
import { DEFAULT_HANDOFF_REMINDER } from './handoff-reminder.js'
import { DEFAULT_PROACTIVE_REMINDER } from './proactive-reminder.js'
import { DEFAULT_REPORT_NOTIFICATION } from './report-delivery.js'
import { DEFAULT_MESSAGE_NOTIFICATION } from './message-delivery.js'
import { DEFAULT_APPROVAL_NOTIFICATION } from './approval-notification.js'
import {
  DEFAULT_RESTART_COORDINATOR,
  DEFAULT_RESTART_WINDOW_MINUTES,
  MAX_RESTART_WINDOW_MINUTES,
  MIN_RESTART_WINDOW_MINUTES,
} from './restart-runtime.js'

const SINGLE_LINE = /^[^\u0000-\u001f\u007f]*$/
const MULTILINE = /^[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/
const PRESET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/
const PRESET_NAME_PATTERN = /^(?=.*\S)[^\u0000-\u001f\u007f]*$/
const PRESET_TEXT_PATTERN = /^(?=[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*\S)[^\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]*$/

const BUILTIN_TEXT = Object.fromEntries(BUILTIN_PRESETS.map(item => [item.id, item.text]))

const modelSelection = () => z.union([
  z.object({
    provider: z.string().min(1).required().description('提供方'),
    model: z.string().min(1).required().description('模型'),
    reasoningEffort: z.string().min(1).description('推理档位（可选）'),
  }),
  z.const(null),
]).volatile().description('模型覆盖；留空继承 DSH 默认')

const customPresetSchema = z.object({
  id: z.string().min(1).max(48).required().pattern(PRESET_ID_PATTERN),
  name: z.string().min(1).max(PERSONA_LIMITS.presetName).required().pattern(PRESET_NAME_PATTERN),
  text: z.string().min(1).max(PERSONA_LIMITS.presetText).required().pattern(PRESET_TEXT_PATTERN),
})

const builtinText = key => z.string().min(1).max(PERSONA_LIMITS.presetText).pattern(PRESET_TEXT_PATTERN).default(BUILTIN_TEXT[key]).volatile()

export const Config = z.object({
  workspaceRoot: z.string().min(1).default(DEFAULT_WORKSPACE_ROOT)
    .description('工作区根目录'),
  workerPreset: z.string().min(1).default(DEFAULT_WORKER_PRESET)
    .description('工作会话 agent preset'),
  workerAutoReview: z.boolean().volatile()
    .description('旧版自动审查开关（兼容；优先用 workerPermission）'),
  workerPermission: z.union(WORKER_PERMISSION_MODES).volatile()
    .description('新建受管工作会话的默认权限；缺省继承 DSH 默认'),
  supervisorAuthority: z.union(SUPERVISOR_AUTHORITIES).default('full').volatile()
    .description('主管模式：full 可动手 / readonly 只读顾问'),
  supervisorContextLimit: z.union([
    z.const(0),
    z.number().step(1).min(MIN_SUPERVISOR_CONTEXT_LIMIT).max(MAX_SUPERVISOR_CONTEXT_LIMIT),
  ]).default(DEFAULT_SUPERVISOR_CONTEXT_LIMIT).volatile()
    .description(`主管上下文提前压缩阈值（DSH tokenMeter chars/4 启发式估算 tokens，非 BPE/计费）；0 只关闭本提前阈值（保留主管内置自动压缩组），默认 ${DEFAULT_SUPERVISOR_CONTEXT_LIMIT}，范围 ${MIN_SUPERVISOR_CONTEXT_LIMIT}–${MAX_SUPERVISOR_CONTEXT_LIMIT}`),
  handoffReminder: z.boolean().default(DEFAULT_HANDOFF_REMINDER).volatile()
    .description('在 supervisor_catalog 顶部提醒“有回报尚未写进交接卡”的受管会话（只读提示）'),
  proactiveReminder: z.boolean().default(DEFAULT_PROACTIVE_REMINDER).volatile()
    .description('默认关闭；显式开启后仅在主管空闲且存在待补交接卡时按频率上限主动发系统提醒'),
  reportNotification: z.boolean().default(DEFAULT_REPORT_NOTIFICATION).volatile()
    .description('可选：把工作会话回报显示为 DSH 原生通知卡（默认关闭，保持原消息注入）。开启后仍保留报告标记，失败自动回退原通道；通知卡标题由 DSH 决定'),
  messageNotification: z.boolean().default(DEFAULT_MESSAGE_NOTIFICATION).volatile()
    .description('默认开启：把主管发给工作会话的消息显示为 DSH 原生通知卡（来源为 supervisor-message，并加英文 [Supervisor message] 前缀）；queue/steer 语义保持，失败自动回退原 prompt 通道'),
  approvalNotification: z.boolean().default(DEFAULT_APPROVAL_NOTIFICATION).volatile()
    .description('默认开启：把工作会话转呈主管的权限审批请求显示为 DSH 原生通知卡（来源为 supervisor-approval，完整保留审批正文）；失败自动回退普通消息，不丢失内容或影响审批判断'),
  restartCoordinator: z.boolean().default(DEFAULT_RESTART_COORDINATOR).volatile()
    .description('默认关闭；显式开启后，主管可先确认全机稳定空闲并准备一次重启。仍需用户从托盘退出 DSH，插件不会强杀或代点。等待到期自动失效；关闭立即撤销待执行安排'),
  restartWindowMinutes: z.number().step(1).min(MIN_RESTART_WINDOW_MINUTES).max(MAX_RESTART_WINDOW_MINUTES)
    .default(DEFAULT_RESTART_WINDOW_MINUTES).volatile()
    .description(`等待用户退出 DSH 的窗口（分钟，${MIN_RESTART_WINDOW_MINUTES}–${MAX_RESTART_WINDOW_MINUTES}，默认 ${DEFAULT_RESTART_WINDOW_MINUTES}）；到期失效且不拉起`),
  restartForceAfterIdle: z.boolean().default(false).volatile()
    .description('默认关闭；仅在 restartCoordinator 同时开启时生效。受控强杀：主管完成回合且所有会话持续稳定空闲后才结束并重开 DSH；非优雅退出，可能丢失未落盘尾部；取消/过期/新活动不杀，失败需手动打开'),
  supervisorModel: modelSelection().description('主管模型；留空继承 DSH 默认'),
  workerModel: modelSelection().description('工作会话默认模型；留空继承 DSH 默认'),
  supervisorApprovalRouting: z.boolean().default(true).volatile()
    .description('主管审批转呈；关闭后走 DSH 原生审批'),

  // Editable preset texts and user-added presets. All volatile so the settings
  // card can write them in place through ConfigEditor without restarting DSH.
  personaPreset: z.string().min(1).max(48).pattern(PRESET_ID_PATTERN).default('lively').volatile()
    .description('当前预设'),
  personaTextLively: builtinText('lively').description('活泼预设文本'),
  personaTextSteady: builtinText('steady').description('稳重预设文本'),
  personaTextMinimal: builtinText('minimal').description('极简预设文本'),
  personaTextCustom: builtinText('custom').description('自定义预设文本'),
  personaCustomPresets: z.array(customPresetSchema).max(PERSONA_LIMITS.customPresets).default([]).volatile()
    .description('新增预设'),

  // Unified expression settings: independent of the selected preset.
  personaVerbosity: z.union(PERSONA_VERBOSITY).default('balanced').volatile()
    .description('简洁度'),
  personaEmoji: z.union(PERSONA_EMOJI).default('default').volatile()
    .description('表情使用'),
  personaCustomInstructions: z.string().max(PERSONA_LIMITS.customInstructions).pattern(MULTILINE).default('').volatile()
    .description('自定义表达指令（≤800 字）'),

  // Retired 0.4.7 fields: accepted for lossless old-config loading, never
  // rendered in the settings card and never included in persona prompts.
  personaName: z.string().max(24).pattern(SINGLE_LINE).default(''),
  personaAddress: z.string().max(24).pattern(SINGLE_LINE).default(''),
  personaLanguage: z.union(['zh-CN', 'en', 'auto']).default('zh-CN'),
  personaTraits: z.array(z.string().max(16).pattern(SINGLE_LINE)).max(6).default([]),
  personaStyle: z.string().max(200).pattern(MULTILINE).default(''),
})

export default Config
