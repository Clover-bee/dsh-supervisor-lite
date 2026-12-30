/**
 * Host half of dsh-supervisor-lite.
 *
 * - Ensures one idle canonical supervisor Session (preset "supervisor") inside
 *   its own "主管" workspace on first load; no model turn is started.
 * - Registers the worker-side supervisor_report tool. Workers call it to wake
 *   only their own supervisor; the supervisor is the only reader.
 * - Routes managed workers' tool-permission approvals into the supervisor
 *   Session UI instead of letting each worker Session interrupt the user.
 */
import { listPendingApprovals, registerApprovalRouting } from './lib/approval.js'
import * as supervisorCore from './lib/core.js'
import * as storeModule from './lib/store.js'
import { setPersonaRuntime, updatePersonaRuntimeFromConfig } from './lib/persona-runtime.js'
import { applyModelConfigUpdate } from './lib/model-apply.js'
import { buildModelCatalog } from './lib/model-catalog.js'
import {
  approvalRoutingForRequest,
  approvalSettingsForState,
  readJsonBody,
  setSessionApprovalOverride,
} from './lib/session-approval.js'
import { buildPermissionCatalog, syncPermissionState } from './lib/permissions.js'
import { createSupervisorContextGuard } from './lib/context-limit.js'
import { resolveHandoffReminderSetting, setHandoffReminderEnabled } from './lib/handoff-reminder.js'
import { createProactiveReminderScheduler } from './lib/proactive-reminder.js'
import { resolveReportNotificationSetting } from './lib/report-delivery.js'
import { applyMessageNotificationSetting } from './lib/message-delivery.js'
import { applyApprovalNotificationSetting } from './lib/approval-notification.js'
import { readDiagnosticsSummary } from './lib/diagnostics.js'
import {
  applyRestartRuntimeFromConfig,
  getRestartCoordinator,
  setRestartCoordinator,
  subscribeRestartRuntime,
} from './lib/restart-runtime.js'
import { createRestartCoordinator } from './lib/restart-coordinator.js'

const { loadState } = storeModule
const { TOOL_REPORT, ensureSupervisor, handleReport, renderReport } = supervisorCore
// HMR may keep the previously loaded old core module during installation. The
// new memory administration capability is optional until DSH fully restarts;
// missing it must never prevent the updated entry from linking and activating.
const MEMORY_ADMIN_SUPPORTED = typeof supervisorCore.buildMemorySnapshot === 'function'
  && typeof supervisorCore.handleMemoryAdmin === 'function'

export const name = 'supervisor-host'
export const inject = ['tools', 'sessionController', 'workspaceRegistry', 'webServer', 'userQuestions', 'permissionPresets']
export { Config } from './lib/config.js'

/** HTTP handler for the memory management panel (same DSH webServer auth surface). */
export function createMemoryRouteHandler(ctx) {
  return async function memoryRouteHandler(req, res) {
    const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
    if (req.method === 'GET' || req.method === 'HEAD') {
      try {
        const snapshot = supervisorCore.buildMemorySnapshot()
        res.writeHead(200, headers)
        if (req.method === 'HEAD') { res.end(); return }
        res.end(JSON.stringify({ ok: true, ...snapshot }))
      } catch (error) {
        try { ctx?.logger?.warn?.(`[dsh-supervisor-lite] 读取记忆管理数据失败：${error instanceof Error ? error.name : 'error'}`) } catch {}
        res.writeHead(500, headers)
        res.end(JSON.stringify({ ok: false, error: '读取记忆数据失败，请稍后重试。' }))
      }
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { ...headers, allow: 'GET, HEAD, POST' })
      res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
      return
    }
    try {
      const body = await readJsonBody(req)
      const result = await supervisorCore.handleMemoryAdmin(ctx, body)
      res.writeHead(200, headers)
      res.end(JSON.stringify({ ok: true, ...result }))
    } catch (error) {
      const code = error?.code
      const known = code === 'BAD_REQUEST' || code === 'MEMORY_BAD_REQUEST' || code === 'MEMORY_FAILED'
      const status = code === 'MEMORY_FAILED' ? 409 : (known ? 400 : 500)
      if (!known) {
        try { ctx?.logger?.warn?.(`[dsh-supervisor-lite] 保存记忆条目失败：${error instanceof Error ? error.name : 'error'}`) } catch {}
      }
      res.writeHead(status, headers)
      res.end(JSON.stringify({
        ok: false,
        error: known ? (error?.message || '记忆保存失败，请重试。') : '记忆保存失败，请稍后重试。',
      }))
    }
  }
}

const anyObjectOutput = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
}

export function apply(ctx, config = {}) {
  // DSH's desktop Host does not export DSH_PROFILE* to its own plugins; the
  // official profileContext service (name/dir/home) is the authoritative key
  // for profile-scoped state. Must run before any state read or timer.
  // A hot activation may keep the previously loaded store module; only call
  // the new profile hook when it exists. After a full restart the new store is
  // loaded and every state read uses the profileContext-derived directory.
  if (typeof storeModule.adoptProfileContext === 'function') storeModule.adoptProfileContext(ctx)
  applyMessageNotificationSetting(config)
  applyApprovalNotificationSetting(config)
  setHandoffReminderEnabled(resolveHandoffReminderSetting(config))
  const restartCoordinator = createRestartCoordinator(ctx)
  setRestartCoordinator(restartCoordinator)
  applyRestartRuntimeFromConfig(config)
  ctx.effect(() => {
    const offRuntime = subscribeRestartRuntime(() => {
      void restartCoordinator.syncRuntime().catch(() => {})
    })
    void restartCoordinator.start().catch((error) => {
      try {
        ctx.logger?.warn?.(`[dsh-supervisor-lite] restart coordinator start failed (${error?.code || error?.name || 'error'})`)
      } catch {}
    })
    return () => {
      try { offRuntime() } catch {}
      if (getRestartCoordinator() === restartCoordinator) setRestartCoordinator(null)
      void restartCoordinator.dispose()
    }
  }, 'supervisor: restart coordinator')
  const contextGuard = createSupervisorContextGuard(ctx, config)
  const proactiveReminders = createProactiveReminderScheduler(ctx, config)
  ctx.effect(() => {
    proactiveReminders.sync()
    return () => proactiveReminders.dispose()
  }, 'supervisor: proactive reminders')
  // The preset row renders persona from the shared runtime; keep it in sync
  // with this row's volatile config (the settings card writes it in place).
  ctx.effect(() => {
    updatePersonaRuntimeFromConfig(config, ctx.logger)
    const off = typeof ctx.on === 'function'
      ? ctx.on('loader/volatile-update', () => updatePersonaRuntimeFromConfig(config, ctx.logger))
      : undefined
    return () => {
      try { off?.() } catch {}
      setPersonaRuntime(null)
    }
  }, 'supervisor: persona runtime')

  // Model fields are volatile too: re-read them after a settings-card save,
  // persist the worker default for future/reused workers, and apply an
  // explicit supervisor choice now. Inherit does not call selectModel.
  ctx.effect(() => {
    const off = typeof ctx.on === 'function'
      ? ctx.on('loader/volatile-update', () => {
        applyMessageNotificationSetting(config)
        applyApprovalNotificationSetting(config)
        applyRestartRuntimeFromConfig(config)
        void applyModelConfigUpdate(ctx, config, ctx.logger).catch(() => {})
        void syncPermissionState(config, ctx.logger).catch(() => {})
        setHandoffReminderEnabled(resolveHandoffReminderSetting(config))
        proactiveReminders.sync()
        contextGuard.schedule()
      })
      : undefined
    return () => {
      try { off?.() } catch {}
    }
  }, 'supervisor: model runtime')

  // DSH has no per-Agent hard context-window override. This supervisor-only
  // guard watches its idle transitions and, only above the configured soft
  // threshold, asks DSH's official compaction service for one idle compaction.
  ctx.effect(() => {
    const off = typeof ctx.on === 'function'
      ? ctx.on('agent/status', payload => {
        if (payload?.status !== 'idle' || !payload.agent) return
        contextGuard.schedule(payload.agent)
      })
      : undefined
    return () => {
      try { off?.() } catch {}
      contextGuard.dispose()
    }
  }, 'supervisor: context limit guard')

  // Read-only tag feed for the browser halves that show purpose tags beside
  // sessions. It returns derived metadata only, never conversation content.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/supervisor-lite/tags',
    handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
        return
      }
      const state = loadState()
      const sessions = {}
      if (state.supervisor?.sessionId) sessions[state.supervisor.sessionId] = state.supervisor.tag
      for (const record of Object.values(state.sessions)) {
        if (record?.sessionId && record.tag) sessions[record.sessionId] = record.tag
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      if (req.method === 'HEAD') { res.end(); return }
      res.end(JSON.stringify({
        ok: true,
        version: 3,
        supervisorId: state.supervisor?.sessionId ?? null,
        sessions,
        pendingApprovals: listPendingApprovals(),
        approval: approvalSettingsForState(state, config),
      }))
    },
  }), 'supervisor: tags route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/supervisor-lite/models',
    async handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
        return
      }
      let catalog
      try {
        catalog = await buildModelCatalog(ctx)
      } catch {
        catalog = { ok: false, error: '无法读取 DSH 模型目录；可保持继承 DSH 默认。', default: null, providers: [], failures: [] }
      }
      res.writeHead(catalog.ok ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      if (req.method === 'HEAD') { res.end(); return }
      res.end(JSON.stringify(catalog))
    },
  }), 'supervisor: models route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/supervisor-lite/permissions',
    async handler(req, res) {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
        return
      }
      let catalog
      try {
        catalog = await buildPermissionCatalog(ctx)
      } catch {
        catalog = { ok: false, error: '无法读取 DSH 权限预设目录；可使用继承 DSH 默认。', options: [], defaultPreset: null }
      }
      res.writeHead(catalog.ok ? 200 : 503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      if (req.method === 'HEAD') { res.end(); return }
      res.end(JSON.stringify(catalog))
    },
  }), 'supervisor: permissions route')

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/supervisor-lite/approval',
    async handler(req, res) {
      const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
      if (req.method !== 'POST') {
        res.writeHead(405, { ...headers, allow: 'POST' })
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
        return
      }
      try {
        const body = await readJsonBody(req)
        const result = await setSessionApprovalOverride(body.sessionId, body.mode, config)
        res.writeHead(200, headers)
        res.end(JSON.stringify({ ok: true, ...result }))
      } catch (error) {
        const known = error?.code === 'BAD_REQUEST' || error?.code === 'INVALID_MODE' || error?.code === 'SESSION_NOT_FOUND'
        const status = error?.code === 'SESSION_NOT_FOUND' ? 404 : (error?.code === 'BAD_REQUEST' || error?.code === 'INVALID_MODE') ? 400 : 500
        if (!known) {
          try { ctx.logger?.warn?.(`[dsh-supervisor-lite] 保存本会话审批设置失败：${error instanceof Error ? error.message : String(error)}`) } catch {}
        }
        res.writeHead(status, headers)
        res.end(JSON.stringify({ ok: false, error: known ? error.message : '保存本会话审批设置失败，请稍后重试。' }))
      }
    },
  }), 'supervisor: session approval route')

  // User-facing memory management panel data and mutations. Same authenticated
  // DSH webServer route surface as the other read-only feeds; mutations reuse
  // the same validation and state lock as supervisor_act.
  if (MEMORY_ADMIN_SUPPORTED) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: '/api/supervisor-lite/memory',
      handler: createMemoryRouteHandler(ctx),
    }), 'supervisor: memory management route')
  }

  // Read-only, bounded health/diagnostics summary. It exposes only fixed
  // status/event/code fields recorded by this plugin, never message text.
  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: '/api/supervisor-lite/diagnostics',
    handler(req, res) {
      const headers = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, { ...headers, allow: 'GET, HEAD' })
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
        return
      }
      try {
        const summary = readDiagnosticsSummary({ limit: 30 })
        res.writeHead(200, headers)
        if (req.method === 'HEAD') { res.end(); return }
        res.end(JSON.stringify({ ok: true, ...summary }))
      } catch {
        res.writeHead(200, headers)
        if (req.method === 'HEAD') { res.end(); return }
        res.end(JSON.stringify({ ok: true, available: false, path: null, rotated: false, bytes: 0, lines: 0, byLevel: {}, byEvent: {}, recent: [] }))
      }
    },
  }), 'supervisor: diagnostics route')

  registerApprovalRouting(ctx, ctx.logger, request => {
    try { return approvalRoutingForRequest(config, request) } catch { return true }
  })
  const reportTool = {
    name: TOOL_REPORT,
    description: 'Report a concise result, blocker, or question to the supervisor that manages this session. Only managed worker sessions may use it; the supervisor receives it as a message and decides next steps. Call it once when done/failed/blocked needs attention, not for routine progress.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        message: {
          type: 'string',
          description: 'Required; non-empty after trim, <=20000 chars; self-contained report: conclusion, outputs/changed files, verification, remaining problems or the exact question for the supervisor. Keep it concise.',
        },
      },
      required: ['message'],
    },
    output: {
      schema: anyObjectOutput.schema,
      render: (_args, value) => [{ type: 'text', text: renderReport(value) }],
    },
    presentCall() {
      return { card: 'generic', title: '向主管汇报', kind: 'other' }
    },
    async execute(args, exec) {
      return handleReport(ctx, args ?? {}, exec, {
        reportNotification: resolveReportNotificationSetting(config),
      })
    },
  }
  ctx.effect(() => ctx.tools.register(reportTool), 'supervisor: worker report tool')

  ctx.effect(() => {
    let stopped = false
    let timer
    let attempts = 0
    const run = async () => {
      if (stopped) return
      try {
        await ensureSupervisor(ctx, config, ctx.logger)
        contextGuard.schedule()
      } catch (error) {
        attempts++
        try { ctx.logger?.warn?.(`[dsh-supervisor-lite] 初始化主管会话失败（第 ${attempts} 次）：${error instanceof Error ? error.message : String(error)}`) } catch {}
        if (!stopped && attempts < 10) timer = setTimeout(run, Math.min(5000, 800 * attempts))
      }
    }
    timer = setTimeout(run, 250)
    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
    }
  }, 'supervisor: ensure idle supervisor session')
}
