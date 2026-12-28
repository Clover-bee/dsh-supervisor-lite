/**
 * Optional native notification delivery for supervisor_report.
 *
 * Off by default so the historical sessionController.prompt channel remains
 * in use. When explicitly enabled, a report is delivered through the
 * official live-Agent path: resolveAgent -> createUserMessage (custom non-user
 * source) -> agent.followup. Failure throws and lets the caller fall back to
 * the prompt RPC. Every report (prompt, fallback, or notification) has a
 * worker+callId identity; a successful delivery is recorded in a bounded
 * ledger before the existing inbox/state update so a retried tool call does
 * not enqueue the same report twice.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { readConfigValue, stateDir } from './store.js'

export const DEFAULT_REPORT_NOTIFICATION = false
export const REPORT_SOURCE_KIND = 'supervisor-report'
export const REPORT_SOURCE_FORM = 'notice'
export const REPORT_SOURCE_SUMMARY = 'Session report from a worker session'
export const MAX_REPORT_DELIVERIES = 500

export function resolveReportNotificationSetting(config) {
  return readConfigValue(config?.reportNotification, DEFAULT_REPORT_NOTIFICATION) === true
}

/**
 * Stable identity for one worker tool call. DSH supplies exec.callId for every
 * tool execution; without it we fail closed so a retry can never be mistaken
 * for a new report. The worker scope prevents two sessions with the same call
 * id from sharing a report id/request id.
 */
export function reportIdentityFor(exec, sessionId) {
  const callId = typeof exec?.callId === 'string' ? exec.callId.trim() : ''
  const worker = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (callId === '') throw new Error('Report identity is unavailable: exec.callId is missing; the report was not sent.')
  if (worker === '') throw new Error('Report identity is unavailable: worker session id is missing; the report was not sent.')
  const digest = createHash('sha256').update(`${worker}\u0000${callId}`).digest('hex').slice(0, 32)
  return { reportId: `report-${digest}`, requestId: `supervisor-report-${digest}` }
}

export function reportIdForExecution(exec, sessionId) {
  return reportIdentityFor(exec, sessionId).reportId
}

export function reportDeliveriesFile() {
  return path.join(stateDir(), 'report-deliveries.json')
}

function normalizeDelivery(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null
  const reportId = typeof entry.reportId === 'string' ? entry.reportId.trim() : ''
  if (reportId === '') return null
  return {
    reportId,
    deliveredAt: Number.isFinite(Number(entry.deliveredAt)) ? Number(entry.deliveredAt) : 0,
    method: typeof entry.method === 'string' ? entry.method : '',
    sessionId: typeof entry.sessionId === 'string' ? entry.sessionId : '',
    supervisorId: typeof entry.supervisorId === 'string' ? entry.supervisorId : '',
  }
}

function readLedgerFile(file) {
  try {
    if (!fs.existsSync(file)) return null
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.deliveries)) return null
    return parsed.deliveries.map(normalizeDelivery).filter(Boolean)
  } catch {
    return null
  }
}

export function loadReportDeliveries() {
  const file = reportDeliveriesFile()
  const main = readLedgerFile(file)
  if (main !== null) return main
  const backup = readLedgerFile(`${file}.bak`)
  return backup !== null ? backup : []
}

export function findReportDelivery(reportId, sessionId = null) {
  if (typeof reportId !== 'string' || reportId.trim() === '') return null
  const scope = sessionId === null ? null : String(sessionId)
  return loadReportDeliveries().find(entry => entry.reportId === reportId
    && (scope === null || entry.sessionId === scope)) ?? null
}

export function wasReportDelivered(reportId, sessionId = null) {
  return findReportDelivery(reportId, sessionId) !== null
}

function writeDurableDirect(file, text) {
  let fd
  try {
    fd = fs.openSync(file, 'w')
    fs.writeFileSync(fd, text, 'utf8')
    try { fs.fsyncSync(fd) } catch {}
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

export function rememberReportDelivery(entry) {
  const normalized = normalizeDelivery(entry)
  if (!normalized) throw new Error('Invalid report delivery ledger entry')
  const existing = loadReportDeliveries().filter(item => item.reportId !== normalized.reportId)
  existing.push(normalized)
  const deliveries = existing.slice(-MAX_REPORT_DELIVERIES)
  const dir = stateDir()
  fs.mkdirSync(dir, { recursive: true })
  const file = reportDeliveriesFile()
  const tmp = `${file}.${process.pid}.${Date.now()}.${++ledgerSeq}.tmp`
  const json = JSON.stringify({ version: 1, deliveries }, null, 2)
  let fd
  try {
    fd = fs.openSync(tmp, 'w')
    fs.writeFileSync(fd, json, 'utf8')
    try { fs.fsyncSync(fd) } catch {}
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
  try {
    if (fs.existsSync(file) && readLedgerFile(file) !== null) {
      try { fs.copyFileSync(file, `${file}.bak`) } catch {}
    }
    try {
      fs.renameSync(tmp, file)
    } catch (error) {
      if (error?.code && !['EPERM', 'EEXIST', 'EBUSY', 'EACCES'].includes(error.code)) throw error
      try { writeDurableDirect(file, json) } finally {
        try { fs.unlinkSync(tmp) } catch {}
      }
    }
  } catch (error) {
    try { fs.unlinkSync(tmp) } catch {}
    throw error
  }
  return normalized
}

let ledgerSeq = 0

/** Accept either the Agent itself or the public { agent } / { error } result. */
export function unwrapResolvedAgent(result) {
  if (result && typeof result === 'object' && 'error' in result && result.error) {
    throw result.error instanceof Error ? result.error : new Error(String(result.error))
  }
  const agent = result && typeof result === 'object' && 'agent' in result ? result.agent : result
  if (!agent || typeof agent !== 'object') throw new Error('Supervisor agent is unavailable')
  return agent
}

async function loadDefaultMessageFactory(ctx) {
  for (const specifier of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-llm/message']) {
    try {
      const module = await import(specifier)
      if (typeof module?.createUserMessage === 'function') return module.createUserMessage
    } catch {}
  }
  try {
    const anchor = ctx?.get?.('profileContext')?.installAnchor
    if (typeof anchor === 'string' && anchor !== '') {
      const dshScope = path.dirname(path.dirname(anchor))
      for (const relative of [
        path.join('dsh-llm', 'lib', 'index.js'),
        path.join('dsh-llm', 'lib', 'types', 'index.js'),
      ]) {
        try {
          const module = await import(pathToFileURL(path.join(dshScope, relative)).href)
          if (typeof module?.createUserMessage === 'function') return module.createUserMessage
        } catch {}
      }
    }
  } catch {}
  throw new Error('createUserMessage is unavailable')
}

async function resolveMessageFactory(ctx, options) {
  if (typeof options?.createUserMessage === 'function') return options.createUserMessage
  if (typeof options?.loadMessageFactory === 'function') {
    const loaded = await options.loadMessageFactory()
    if (typeof loaded === 'function') return loaded
    throw new Error('createUserMessage is unavailable')
  }
  return loadDefaultMessageFactory(ctx)
}

async function resolveSupervisorAgent(ctx, supervisorId, options) {
  if (typeof options?.resolveAgent === 'function') {
    return unwrapResolvedAgent(await options.resolveAgent(supervisorId))
  }
  const resolve = ctx?.sessionController?.resolveAgent
  if (typeof resolve !== 'function') throw new Error('sessionController.resolveAgent is unavailable')
  return unwrapResolvedAgent(await resolve.call(ctx.sessionController, supervisorId))
}

/**
 * Deliver one report as a non-user message through the public live-Agent API.
 * Returns only after the Agent accepts the queued follow-up. Any failure throws
 * so the caller can fall back to sessionController.prompt.
 */
export async function deliverReportNotification(ctx, options = {}) {
  const supervisorId = typeof options.supervisorId === 'string' ? options.supervisorId.trim() : ''
  const text = typeof options.text === 'string' ? options.text : ''
  if (supervisorId === '') throw new Error('Missing supervisor session id')
  if (text.trim() === '') throw new Error('Missing report text')
  const agent = await resolveSupervisorAgent(ctx, supervisorId, options)
  if (typeof agent.followup !== 'function') throw new Error('Supervisor agent cannot accept a follow-up')
  const factory = await resolveMessageFactory(ctx, options)
  if (typeof factory !== 'function') throw new Error('createUserMessage is unavailable')
  const message = factory({
    content: [{ type: 'text', text }],
    source: {
      kind: REPORT_SOURCE_KIND,
      form: REPORT_SOURCE_FORM,
      summary: REPORT_SOURCE_SUMMARY,
    },
  })
  if (!message) throw new Error('createUserMessage returned no message')
  agent.followup(message)
  try {
    const sessions = ctx?.get?.('sessions')
    if (typeof sessions?.flush === 'function' && agent.session) {
      await Promise.resolve(sessions.flush(agent.session)).catch(() => {})
    }
  } catch {}
  return { messageId: typeof message.id === 'string' ? message.id : null, sourceKind: REPORT_SOURCE_KIND }
}
