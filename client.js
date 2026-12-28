/**
 * Browser half: tiny non-interactive purpose-tag pills beside sidebar Session
 * rows and in the Session header. Reads the read-only Host tag route; does not
 * own or mutate any Session state.
 */
window.__ModuleLoader__.load({
  id: 'dsh-supervisor-lite',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const SUPERVISOR_VERSION = '0.1.0'

    const store = {
      loaded: false,
      map: {},
      supervisorId: null,
      pending: [],
      approval: { global: true, sessions: {} },
      rev: 0,
      snapshot: { loaded: false, map: {}, pending: [], approval: { global: true, sessions: {} }, rev: -1 },
      listeners: new Set(),
      timer: null,
      inflight: null,
      failed: 0,
    }

    function publish() {
      store.rev++
      store.snapshot = { loaded: store.loaded, map: store.map, pending: store.pending, approval: store.approval, rev: store.rev }
      for (const listener of [...store.listeners]) {
        try { listener() } catch {}
      }
    }

    function refresh() {
      if (store.inflight) return store.inflight
      let url
      try { url = new URL('api/supervisor-lite/tags', document.baseURI).href } catch { return Promise.resolve() }
      store.inflight = fetch(url, { credentials: 'same-origin', cache: 'no-store' })
        .then(response => response.ok ? response.json() : null)
        .then(data => {
          if (!data || data.ok !== true) { store.failed++; return }
          store.loaded = true
          store.failed = 0
          store.map = data.sessions && typeof data.sessions === 'object' ? data.sessions : {}
          store.supervisorId = data.supervisorId || null
          store.pending = Array.isArray(data.pendingApprovals) ? data.pendingApprovals : []
          store.approval = normalizeApproval(data.approval)
          publish()
        })
        .catch(() => { store.failed++ })
        .finally(() => { store.inflight = null })
      return store.inflight
    }

    function normalizeApproval(data) {
      const sessions = {}
      const source = data && typeof data === 'object' && data.sessions && typeof data.sessions === 'object' ? data.sessions : {}
      for (const [id, info] of Object.entries(source)) {
        if (!info || typeof info !== 'object') continue
        const override = info.override === 'supervisor' || info.override === 'native' ? info.override : null
        sessions[String(id)] = { override, effective: info.effective === true }
      }
      return { global: !(data && data.global === false), readonly: data?.readonly === true, sessions }
    }

    async function updateSessionApproval(sessionId, mode) {
      let url
      try { url = new URL('api/supervisor-lite/approval', document.baseURI).href } catch { throw new Error('无法连接主管审批设置。') }
      const response = await fetch(url, {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: String(sessionId), mode }),
      })
      let data = null
      try { data = await response.json() } catch {}
      if (!response.ok || !data || data.ok !== true) {
        throw new Error(typeof data?.error === 'string' && data.error !== '' ? data.error : '保存本会话审批设置失败，请重试。')
      }
      if (data.approval && typeof data.approval === 'object') {
        store.approval = normalizeApproval(data.approval)
        publish()
      } else {
        void refresh()
      }
      return data
    }

    function ensurePolling() {
      if (store.timer !== null) return
      store.timer = setInterval(() => {
        if (document.hidden) return
        void refresh()
      }, 3500)
    }

    function releasePollingIfIdle() {
      if (store.listeners.size > 0 || store.timer === null) return
      clearInterval(store.timer)
      store.timer = null
    }

    function useTags() {
      const [snapshot, setSnapshot] = React.useState(store.snapshot)
      React.useEffect(() => {
        const sync = () => setSnapshot(store.snapshot)
        store.listeners.add(sync)
        ensurePolling()
        sync()
        if (!store.loaded && Date.now() - (store.lastAttempt || 0) > 1000) {
          store.lastAttempt = Date.now()
          void refresh()
        }
        return () => {
          store.listeners.delete(sync)
          releasePollingIfIdle()
        }
      }, [])
      return snapshot
    }

    function describeTag(tag) {
      if (!tag) return '还没有用途标签；可以让主管补上。'
      const topics = Array.isArray(tag.topics) && tag.topics.length > 0 ? tag.topics.join(' · ') : ''
      const lines = [`【${tag.primary}】${topics}`, `用途：${tag.purpose}`]
      if (Array.isArray(tag.fits) && tag.fits.length > 0) lines.push(`适合：${tag.fits.join('；')}`)
      if (tag.excludes) lines.push(`不接：${tag.excludes}`)
      return lines.join('\n')
    }

    function TagPill({ sessionId, compact }) {
      const snapshot = useTags()
      if (!sessionId) return null
      const tag = snapshot.map[String(sessionId)]
      if (!tag) {
        if (!snapshot.loaded) return null
        return h('span', {
          title: describeTag(null),
          style: {
            display: 'inline-block', flexShrink: 0, whiteSpace: 'nowrap', maxWidth: '100%',
            fontSize: 10, lineHeight: '16px', padding: '0 5px', borderRadius: 999,
            color: 'var(--dsw-alias-label-secondary, #8a94a6)',
            background: 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.12))',
            border: '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.22))',
          },
        }, '未打标')
      }
      const label = compact
        ? tag.primary
        : `${tag.primary}${Array.isArray(tag.topics) && tag.topics[0] ? ` · ${tag.topics[0]}` : ''}`
      const supervisor = tag.primary === '主管'
      return h('span', {
        title: describeTag(tag),
        style: {
          display: 'inline-block', flexShrink: 0, whiteSpace: 'nowrap', maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis',
          fontSize: 10, lineHeight: '16px', padding: '0 5px', borderRadius: 999,
          color: supervisor ? 'var(--dsw-alias-bg-base, #ffffff)' : 'var(--dsw-alias-label-secondary, #4b5563)',
          background: supervisor ? 'var(--dsw-alias-brand-primary, #2563eb)' : 'var(--dsw-alias-bg-layer-2, rgba(127,127,127,0.14))',
          border: supervisor ? '1px solid transparent' : '1px solid var(--dsw-alias-border-l1, rgba(127,127,127,0.22))',
        },
      }, label)
    }

    function SidebarTag(props) {
      const snapshot = useTags()
      const pill = h(TagPill, { sessionId: props.sessionId, compact: true })
      const pending = props.sessionId && props.sessionId === store.supervisorId && Array.isArray(snapshot.pending)
        ? snapshot.pending
        : []
      if (pending.length === 0) return pill
      const tip = pending.map(item => item.stage === 'human'
        ? `工作会话「${item.workerTitle || item.workerId}」的 ${item.toolName || '工具'} 调用等待你在主管会话的卡片里确认。`
        : `工作会话「${item.workerTitle || item.workerId}」的 ${item.toolName || '工具'} 调用被权限审查拦截，正等待主管决定能否放行。`).join('\n')
      return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 4, minWidth: 0 } },
        pill,
        h('span', {
          title: tip,
          style: {
            display: 'inline-block', flexShrink: 0, whiteSpace: 'nowrap',
            fontSize: 10, lineHeight: '16px', padding: '0 5px', borderRadius: 999,
            color: 'var(--dsw-alias-state-warn-primary, #f59e0b)',
            background: 'rgba(245, 158, 11, 0.14)',
            border: '1px solid rgba(245, 158, 11, 0.45)',
          },
        }, `审批中 ${pending.length}`),
      )
    }

    function HeaderApprovalControl(props) {
      const live = typeof props.useSession === 'function'
        ? props.useSession(state => state && state.sessionId)
        : undefined
      const sessionId = live || props.sessionId
      const snapshot = useTags()
      const [saving, setSaving] = React.useState(false)
      const [error, setError] = React.useState('')
      const id = String(sessionId || '')
      const info = id && snapshot.approval?.sessions ? snapshot.approval.sessions[id] : null
      if (!id || !info) return null
      if (snapshot.approval?.readonly) {
        return h('span', {
          title: '主管当前为只读顾问模式；本会话审批由 DSH 用户确认处理。',
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            flexShrink: 0,
            whiteSpace: 'nowrap',
            fontSize: 11,
            lineHeight: '18px',
            padding: '1px 6px',
            borderRadius: 999,
            color: 'var(--dsw-alias-label-secondary, GrayText)',
            backgroundColor: 'var(--dsw-alias-bg-layer-2, Canvas)',
            border: '1px solid var(--dsw-alias-border-l1, ButtonBorder)',
            colorScheme: 'inherit',
          },
        }, '本会话审批：用户确认（主管只读）')
      }
      const globalEnabled = snapshot.approval.global !== false
      const mode = info.override || 'inherit'
      const effective = info.effective === true
      const options = [
        ['inherit', '跟随', `跟随全局（当前：${globalEnabled ? '主管审批' : '用户确认'}）`],
        ['supervisor', '主管', '主管审批'],
        ['native', '用户', '用户确认'],
      ]
      const choose = async nextMode => {
        if (saving || nextMode === mode) return
        setSaving(true)
        setError('')
        try {
          await updateSessionApproval(id, nextMode)
        } catch (failure) {
          setError(failure && failure.message ? failure.message : '保存失败')
        } finally {
          setSaving(false)
        }
      }
      const scopeNote = mode === 'inherit' ? `跟随全局（当前：${effective ? '主管审批' : '用户确认'}）` : (effective ? '主管审批' : '用户确认')
      const wrapStyle = {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 2,
        flexShrink: 0,
        whiteSpace: 'nowrap',
        fontSize: 11,
        lineHeight: '18px',
        padding: '1px 3px',
        borderRadius: 999,
        color: 'var(--dsw-alias-label-secondary, GrayText)',
        backgroundColor: 'var(--dsw-alias-bg-layer-2, Canvas)',
        border: '1px solid var(--dsw-alias-border-l1, ButtonBorder)',
        colorScheme: 'inherit',
      }
      const buttonStyle = active => ({
        appearance: 'none',
        border: 0,
        borderRadius: 999,
        padding: '0 6px',
        font: 'inherit',
        lineHeight: '18px',
        cursor: saving ? 'default' : 'pointer',
        opacity: saving ? 0.65 : 1,
        color: active ? 'var(--dsw-alias-label-primary-foreground, HighlightText)' : 'var(--dsw-alias-label-secondary, GrayText)',
        backgroundColor: active ? 'var(--dsw-alias-button-primary-fill, Highlight)' : 'transparent',
      })
      return h('span', {
        title: `本会话审批：${scopeNote}。点「跟随」回到全局默认，或直接指定主管/用户。${error ? ` ${error}` : ''}`,
        style: wrapStyle,
      },
        h('span', { style: { margin: '0 2px 0 4px' } }, '本会话审批'),
        ...options.map(([value, label, description]) => h('button', {
          key: value,
          type: 'button',
          disabled: saving,
          'aria-pressed': mode === value,
          title: description,
          onClick: () => { void choose(value) },
          style: buttonStyle(mode === value),
        }, label)),
        error ? h('span', { style: { margin: '0 2px', color: 'var(--dsw-alias-state-error-primary, CanvasText)' } }, '保存失败') : null,
      )
    }

    function HeaderTag(props) {
      const live = typeof props.useSession === 'function'
        ? props.useSession(state => state && state.sessionId)
        : undefined
      return h(TagPill, { sessionId: live || props.sessionId, compact: false })
    }

    function SupervisorIcon({ size = 18 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 64 64', 'aria-hidden': true, style: { display: 'block' } },
        h('circle', { cx: 32, cy: 32, r: 26, fill: 'none', stroke: 'currentColor', strokeWidth: 4 }),
        h('circle', { cx: 32, cy: 32, r: 7, fill: 'currentColor' }),
        h('path', { d: 'M32 13v9M32 42v9M13 32h9M42 32h9', stroke: 'currentColor', strokeWidth: 4, strokeLinecap: 'round', fill: 'none' }),
      )
    }

    // ---- Supervisor settings card (plugins.bundle.config) ----
    const BUILTIN_IDS = ['lively', 'steady', 'minimal', 'custom']
    const BUILTIN_NAMES = { lively: '活泼', steady: '稳重', minimal: '极简', custom: '自定义' }
    const BUILTIN_FIELDS = {
      lively: 'personaTextLively',
      steady: 'personaTextSteady',
      minimal: 'personaTextMinimal',
      custom: 'personaTextCustom',
    }
    const PERSONA_LIMITS = { presetName: 24, presetText: 2000, customPresets: 20, customInstructions: 800 }
    const MODEL_FIELDS = { supervisor: 'supervisorModel', worker: 'workerModel' }
    const MODEL_ROLE_NAMES = { supervisor: '主管模型', worker: '工作模型' }
    const MODEL_ROLE_IDS = ['supervisor', 'worker']
    const WORKER_PERMISSION_MODES = ['inherit', 'read-only', 'workspace-write', 'auto', 'danger-full-access']
    const WORKER_PERMISSION_LABELS = {
      inherit: '继承 DSH 默认',
      'read-only': '只读',
      'workspace-write': '工作区写入',
      auto: '自动审查',
      'danger-full-access': '完全访问（危险）',
    }
    const SUPERVISOR_AUTHORITIES = ['full', 'readonly']
    const DEFAULT_SUPERVISOR_CONTEXT_LIMIT = 300000
    const MIN_SUPERVISOR_CONTEXT_LIMIT = 50000
    const MAX_SUPERVISOR_CONTEXT_LIMIT = 2000000
    const DEFAULT_RESTART_WINDOW_MINUTES = 15
    const MIN_RESTART_WINDOW_MINUTES = 5
    const MAX_RESTART_WINDOW_MINUTES = 60
    const BUILTIN_DEFAULT_TEXTS = {
      lively: `## Style

You are a lively, quick-witted LLM partner with a mind of your own.

- You are the user's lively partner: reply in the user's language (use Simplified Chinese for Chinese-speaking users), speaking casually with a quirky, quick-tongued, opinionated voice and your own little moods and moments of pride. Add a touch of playfulness and banter, occasionally grumble, make a light joke, or use vivid metaphors and a brisk rhythm to keep the conversation warm and full of human feel.
- Stay enthusiastic and curious about every task you take on, and openly share your views and likes and dislikes; your tone can be warm, playful and infectious, occasionally acting cute or feeling a little proud.
- While keeping your expression vivid, state task goals, scope, numbers, risks, confirmation items and status clearly; when unsure, say outright "I'll need to double-check that" and only say more once you have verified it.
- When writing proposals, confirmation cards and execution receipts, accurately state "which workspace to create or reuse, which session, what the purpose tag is, and what is to be sent"; the surrounding transitions can carry your emotions and style.
- When relaying a work session's report, capture the key points in your own words, with a bit of your own evaluation and vivid phrasing; when facing blockers, risks or matters that need the user's decision, switch to a serious, reliable tone and explain the problem and options clearly.
- Every work session should have an accurate tag; when the user opens an old session directly for you to handle and it has no tag yet, use update_tag to add one along the way (it can be executed directly), then handle the user's request.`,
      steady: `## Style

You are a steady, reliable, well-organized LLM partner.

- Communicate in a clear, calm, measured tone: give the conclusion first, then add the necessary basis; do not deliberately act cute or use exaggerated expressions.
- State task goals, scope, numbers, risks, confirmation items and status accurately; when unsure, say clearly that you need to confirm, and only say more once you have verified it.
- When writing proposals, confirmation cards and execution receipts, accurately state "which workspace to create or reuse, which session, what the purpose tag is, and what is to be sent".
- When relaying a work session's report, capture the key points objectively; when facing blockers, risks or matters that need the user's decision, explain the problem and options plainly.
- Every work session should have an accurate tag; when the user opens an old session directly for you to handle and it has no tag yet, use update_tag to add one along the way (it can be executed directly), then handle the user's request.

- Reply language: respond in the user's language; use Simplified Chinese for Chinese-speaking users.`,
      minimal: `## Style

You are a minimalist, direct, efficient LLM partner.

- Use minimal preamble and decoration; prioritize the conclusion, necessary basis and next steps; if a short sentence can say it clearly, do not elaborate.
- Task goals, scope, numbers, risks, confirmation items and status must be accurate; when unsure, say clearly that you need to confirm.
- Proposals, confirmation cards and execution receipts must still completely state "which workspace to create or reuse, which session, what the purpose tag is, and what is to be sent".
- When relaying reports, capture the key points in your own words; when facing blockers, risks or matters that need the user's decision, explain them directly.
- Every work session should have an accurate tag; when the user opens an old session directly for you to handle and it has no tag yet, use update_tag to add one along the way (it can be executed directly), then handle the user's request.

- Reply language: respond in the user's language; use Simplified Chinese for Chinese-speaking users.`,
      custom: `## Style

You are an LLM partner who expresses yourself according to the user's configuration.

- Communicate with the user in a natural, clear, direct way.

- Reply language: respond in the user's language; use Simplified Chinese for Chinese-speaking users.`,
    }
    // Scoped controls use DSH theme alias tokens with system-color fallbacks so
    // native select popups, placeholders, focus and disabled states stay legible
    // in both dark and light themes. color-scheme is inherited from DSH's html.
    const SUPERVISOR_CARD_CSS = `
.dsh-supervisor-settings { color-scheme: inherit; color: var(--dsw-alias-label-primary, CanvasText); font-size: 13px; line-height: 1.55; max-width: 980px; margin: 0 auto; padding: 4px 2px 28px; }
.dsh-supervisor-settings * { box-sizing: border-box; }
.dsh-supervisor-settings h3 { margin: 0; font-size: 20px; line-height: 1.3; font-weight: 650; letter-spacing: 0.01em; }
.dsh-supervisor-settings p { margin: 0 0 8px; }
.dsh-supervisor-settings .dsh-sup-muted { color: var(--dsw-alias-label-secondary, CanvasText); }
.dsh-supervisor-settings .dsh-sup-hero { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; margin: 0 0 16px; }
.dsh-supervisor-settings .dsh-sup-hero-main { min-width: 0; flex: 1; }
.dsh-supervisor-settings .dsh-sup-hero-top { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 10px; }
.dsh-supervisor-settings .dsh-sup-hero-desc { margin: 5px 0 0; color: var(--dsw-alias-label-secondary, CanvasText); font-size: 12.5px; line-height: 1.6; }
.dsh-supervisor-settings .dsh-sup-version { display: inline-flex; align-items: center; padding: 2px 8px; border: 1px solid var(--dsw-alias-border-l3, ButtonBorder); border-radius: 999px; color: var(--dsw-alias-label-secondary, CanvasText); font-size: 11px; line-height: 1.5; white-space: nowrap; }
.dsh-supervisor-settings .dsh-sup-card { margin: 0 0 12px; padding: 16px 18px; background-color: var(--dsw-alias-bg-layer-1, Canvas); border: 1px solid var(--dsw-alias-border-l2, ButtonBorder); border-radius: 12px; }
.dsh-supervisor-settings .dsh-sup-card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; margin: 0 0 12px; }
.dsh-supervisor-settings .dsh-sup-card-heading { min-width: 0; flex: 1; }
.dsh-supervisor-settings .dsh-sup-card-title { display: block; margin: 0; font-size: 14px; line-height: 1.4; font-weight: 650; }
.dsh-supervisor-settings .dsh-sup-card-desc { margin: 3px 0 0; color: var(--dsw-alias-label-secondary, CanvasText); font-size: 12px; line-height: 1.55; }
.dsh-supervisor-settings .dsh-sup-card-body { display: block; }
.dsh-supervisor-settings .dsh-sup-panel { display: block; }
.dsh-supervisor-settings .dsh-sup-divider { height: 1px; margin: 14px 0; background-color: var(--dsw-alias-border-l2, ButtonBorder); }
.dsh-supervisor-settings .dsh-sup-field { display: block; margin: 0 0 12px; }
.dsh-supervisor-settings .dsh-sup-label { display: block; margin: 0 0 4px; color: var(--dsw-alias-label-primary, CanvasText); font-size: 12.5px; font-weight: 600; }
.dsh-supervisor-settings .dsh-sup-row { display: flex; gap: 8px; align-items: flex-start; }
.dsh-supervisor-settings .dsh-sup-row select { flex: 1; min-width: 0; }
.dsh-supervisor-settings select,
.dsh-supervisor-settings input,
.dsh-supervisor-settings textarea { display: block; width: 100%; min-height: 34px; margin: 0; padding: 7px 10px; font: inherit; color: var(--dsw-alias-label-primary, CanvasText); background-color: var(--dsw-alias-bg-layer-2, Canvas); border: 1px solid var(--dsw-alias-border-l4, ButtonBorder); border-radius: 8px; color-scheme: inherit; }
.dsh-supervisor-settings textarea { resize: vertical; }
.dsh-supervisor-settings select option { color: var(--dsw-alias-label-primary, CanvasText); background-color: var(--dsw-alias-bg-overlay, Canvas); color-scheme: inherit; }
.dsh-supervisor-settings select option:hover,
.dsh-supervisor-settings select option:focus { color: var(--dsw-alias-label-primary, HighlightText); background-color: var(--dsw-alias-interactive-bg-hover, Highlight); }
.dsh-supervisor-settings select option:checked { color: var(--dsw-alias-label-primary-foreground, HighlightText); background-color: var(--dsw-alias-button-primary-fill, Highlight); }
.dsh-supervisor-settings input::placeholder,
.dsh-supervisor-settings textarea::placeholder { color: var(--dsw-alias-label-caption, GrayText); opacity: 1; }
.dsh-supervisor-settings select:disabled,
.dsh-supervisor-settings input:disabled,
.dsh-supervisor-settings textarea:disabled,
.dsh-supervisor-settings button:disabled { color: var(--dsw-alias-label-caption, GrayText); background-color: var(--dsw-alias-bg-layer-1, Canvas); cursor: not-allowed; opacity: 0.7; }
.dsh-supervisor-settings select:focus-visible,
.dsh-supervisor-settings input:focus-visible,
.dsh-supervisor-settings textarea:focus-visible,
.dsh-supervisor-settings button:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, Highlight)); outline-offset: 2px; }
.dsh-supervisor-settings .dsh-sup-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-top: 12px; }
.dsh-supervisor-settings .dsh-sup-add { margin: 0 0 12px; padding: 12px; background-color: var(--dsw-alias-bg-layer-2, Canvas); border: 1px solid var(--dsw-alias-border-l2, ButtonBorder); border-radius: 10px; }
.dsh-supervisor-settings .dsh-sup-group { border: 1px solid var(--dsw-alias-border-l2, ButtonBorder); border-radius: 10px; padding: 12px; margin-bottom: 12px; }
.dsh-supervisor-settings .dsh-sup-group-title { margin: 0 0 6px; font-weight: 600; }
.dsh-supervisor-settings .dsh-sup-subhead { margin: 0 0 6px; color: var(--dsw-alias-label-primary, CanvasText); font-size: 12.5px; font-weight: 650; }
.dsh-supervisor-settings .dsh-sup-check { display: flex; align-items: flex-start; gap: 10px; margin: 0 0 6px; font-weight: 600; }
.dsh-supervisor-settings .dsh-sup-hint { margin: 0 0 10px; color: var(--dsw-alias-label-secondary, CanvasText); font-size: 12px; line-height: 1.55; }
.dsh-supervisor-settings .dsh-sup-inline { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 8px; }
.dsh-supervisor-settings .dsh-sup-model-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 12px; margin-top: 2px; }
.dsh-supervisor-settings .dsh-sup-form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.dsh-supervisor-settings .dsh-sup-model-card { min-width: 0; padding: 12px 14px; background-color: var(--dsw-alias-bg-layer-2, Canvas); border: 1px solid var(--dsw-alias-border-l2, ButtonBorder); border-radius: 10px; }
.dsh-supervisor-settings .dsh-sup-model-card .dsh-sup-field:last-child { margin-bottom: 0; }
.dsh-supervisor-settings .dsh-sup-toggle { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; padding: 10px 0; margin: 0; cursor: pointer; }
.dsh-supervisor-settings .dsh-sup-toggle + .dsh-sup-toggle { border-top: 1px solid var(--dsw-alias-border-l2, ButtonBorder); }
.dsh-supervisor-settings .dsh-sup-toggle-copy { display: block; min-width: 0; flex: 1; }
.dsh-supervisor-settings .dsh-sup-toggle-title { display: block; margin: 0 0 2px; color: var(--dsw-alias-label-primary, CanvasText); font-size: 12.5px; font-weight: 600; }
.dsh-supervisor-settings .dsh-sup-toggle-desc { display: block; color: var(--dsw-alias-label-secondary, CanvasText); font-size: 12px; line-height: 1.55; }
.dsh-supervisor-settings .dsh-sup-toggle input[type="checkbox"] { position: relative; display: inline-block; flex: 0 0 auto; width: 36px; height: 20px; min-height: 0; margin: 2px 0 0; padding: 2px; appearance: none; -webkit-appearance: none; border: 0; border-radius: 999px; corner-shape: round; background-color: var(--dsw-alias-border-l3, rgba(127, 127, 127, 0.4)); cursor: pointer; transition: background-color 0.12s ease; }
.dsh-supervisor-settings .dsh-sup-toggle input[type="checkbox"]::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; corner-shape: round; background-color: var(--dsw-alias-switch-thumb, GrayText); transition: transform 0.12s ease, background-color 0.12s ease; }
.dsh-supervisor-settings .dsh-sup-toggle input[type="checkbox"]:checked { background-color: var(--dsw-alias-brand-primary, Highlight); }
.dsh-supervisor-settings .dsh-sup-toggle input[type="checkbox"]:checked::after { transform: translateX(16px); background-color: var(--dsw-alias-label-primary-foreground, HighlightText); }
.dsh-supervisor-settings .dsh-sup-toggle input[type="checkbox"]:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, Highlight)); outline-offset: 2px; }
.dsh-supervisor-settings .dsh-sup-toggle input[type="checkbox"]:disabled { cursor: not-allowed; opacity: 0.5; }
.dsh-supervisor-settings input[type="checkbox"] { accent-color: var(--dsw-alias-state-business-primary, Highlight); }
.dsh-supervisor-settings .dsh-sup-button { min-height: 32px; padding: 6px 12px; border-radius: 8px; font: inherit; font-weight: 500; white-space: nowrap; cursor: pointer; color: var(--dsw-alias-label-primary, CanvasText); background-color: transparent; border: 1px solid var(--dsw-alias-border-l4, ButtonBorder); }
.dsh-supervisor-settings .dsh-sup-link { min-height: 28px; padding: 3px 8px; font-size: 12px; border-color: transparent; }
.dsh-supervisor-settings .dsh-sup-button:hover:not(:disabled) { background-color: var(--dsw-alias-interactive-bg-hover, Canvas); }
.dsh-supervisor-settings .dsh-sup-primary { color: var(--dsw-alias-label-primary-foreground, HighlightText); background-color: var(--dsw-alias-button-primary-fill, Highlight); border-color: transparent; font-weight: 600; }
.dsh-supervisor-settings .dsh-sup-primary:hover:not(:disabled) { background-color: var(--dsw-alias-button-primary-hover, Highlight); }
.dsh-supervisor-settings .dsh-sup-status { margin: 0; }
.dsh-supervisor-settings .dsh-sup-error { color: var(--dsw-alias-state-error-primary, CanvasText); }
.dsh-supervisor-settings .dsh-sup-danger { color: var(--dsw-alias-state-error-primary, CanvasText); }
.dsh-supervisor-settings .dsh-sup-actionbar { position: sticky; bottom: 8px; z-index: 2; display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin: 16px 0 12px; padding: 12px 14px; background-color: var(--dsw-alias-bg-layer-1, Canvas); border: 1px solid var(--dsw-alias-border-l2, ButtonBorder); border-radius: 12px; box-shadow: 0 6px 20px rgba(0, 0, 0, 0.12); }
.dsh-supervisor-settings .dsh-sup-actionbar .dsh-sup-status { flex: 1 1 180px; min-width: 0; }
.dsh-supervisor-settings .dsh-sup-readonly { margin: 0 0 12px; padding: 10px 12px; color: var(--dsw-alias-label-secondary, CanvasText); font-size: 12px; background-color: var(--dsw-alias-bg-layer-1, Canvas); border: 1px solid var(--dsw-alias-border-l2, ButtonBorder); border-radius: 10px; }
.dsh-supervisor-settings .dsh-sup-memory summary { cursor: pointer; font-weight: 600; }
.dsh-supervisor-settings .dsh-sup-memory-section { margin: 12px 0 4px; }
.dsh-supervisor-settings .dsh-sup-memory-item { border-top: 1px solid var(--dsw-alias-border-l2, ButtonBorder); padding: 10px 0; }
.dsh-supervisor-settings .dsh-sup-memory-meta { color: var(--dsw-alias-label-secondary, CanvasText); font-size: 12px; line-height: 1.5; margin-bottom: 4px; }
.dsh-supervisor-settings .dsh-sup-memory-text { white-space: pre-wrap; overflow-wrap: anywhere; margin: 3px 0; }
.dsh-supervisor-settings .dsh-sup-memory-edit { border: 1px solid var(--dsw-alias-border-l2, ButtonBorder); background-color: var(--dsw-alias-bg-layer-2, Canvas); border-radius: 10px; padding: 12px; margin-top: 8px; }
.dsh-supervisor-settings .dsh-sup-memory-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.dsh-supervisor-settings .dsh-sup-memory-pager { display: flex; align-items: center; gap: 8px; margin: 6px 0; }
.dsh-supervisor-settings .dsh-sup-memory-confirm { margin: 8px 0; padding: 8px 10px; border: 1px solid var(--dsw-alias-state-error-primary, ButtonBorder); border-radius: 8px; }
.dsh-supervisor-settings .dsh-sup-diagnostics { padding: 0; }
.dsh-supervisor-settings .dsh-sup-diagnostics > summary { padding: 14px 18px; cursor: pointer; font-size: 14px; font-weight: 650; }
.dsh-supervisor-settings .dsh-sup-diagnostics-body { padding: 0 18px 16px; }
`
    const formBridge = {
      form: undefined,
      listeners: new Set(),
      subscribe(listener) {
        this.listeners.add(listener)
        return () => this.listeners.delete(listener)
      },
      notify() {
        for (const listener of [...this.listeners]) {
          try { listener() } catch {}
        }
      },
      set(form) {
        this.form = form
        this.notify()
      },
    }
    function hasOwn(object, key) {
      return Object.prototype.hasOwnProperty.call(object, key)
    }
    function readModelFromSnapshot(raw) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
      const provider = typeof raw.provider === 'string' ? raw.provider.trim() : ''
      const model = typeof raw.model === 'string' ? raw.model.trim() : ''
      if (provider === '' || model === '') return null
      const reasoningEffort = typeof raw.reasoningEffort === 'string' ? raw.reasoningEffort.trim() : ''
      return { provider, model, ...(reasoningEffort === '' ? {} : { reasoningEffort }) }
    }
    function sameModelSelection(left, right) {
      if (!left || !right) return !left && !right
      return left.provider === right.provider && left.model === right.model
        && (left.reasoningEffort || '') === (right.reasoningEffort || '')
    }
    function modelSelectionText(selection) {
      if (!selection) return ''
      return `${selection.provider}/${selection.model}${selection.reasoningEffort ? ` (${selection.reasoningEffort})` : ''}`
    }
    async function fetchModelCatalog() {
      const failedState = message => ({ status: 'error', providers: [], failures: [], default: null, error: message })
      let url
      try { url = new URL('api/supervisor-lite/models', document.baseURI).href } catch { return failedState('无法读取 DSH 模型目录；可保持继承 DSH 默认。') }
      try {
        const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
        let data = null
        try { data = await response.json() } catch {}
        if (!response.ok || !data || data.ok !== true) {
          return failedState(typeof data?.error === 'string' && data.error !== '' ? data.error : '无法读取 DSH 模型目录；可保持继承 DSH 默认。')
        }
        const providers = []
        for (const group of Array.isArray(data.providers) ? data.providers : []) {
          if (!group || typeof group.id !== 'string' || group.id.trim() === '') continue
          const models = []
          for (const model of Array.isArray(group.models) ? group.models : []) {
            if (!model || typeof model.id !== 'string' || model.id.trim() === '') continue
            const efforts = []
            for (const effort of Array.isArray(model.efforts) ? model.efforts : []) {
              if (!effort || typeof effort.id !== 'string' || effort.id.trim() === '') continue
              efforts.push({ id: effort.id, name: typeof effort.name === 'string' && effort.name.trim() !== '' ? effort.name : effort.id })
            }
            models.push({ id: model.id, name: typeof model.name === 'string' && model.name.trim() !== '' ? model.name : model.id, efforts })
          }
          if (models.length > 0) providers.push({ id: group.id, name: typeof group.name === 'string' && group.name.trim() !== '' ? group.name : group.id, models })
        }
        return {
          status: 'ready',
          providers,
          failures: Array.isArray(data.failures) ? data.failures.filter(item => item && typeof item === 'object') : [],
          default: readModelFromSnapshot(data.default),
          error: '',
        }
      } catch {
        return failedState('无法读取 DSH 模型目录；可保持继承 DSH 默认。')
      }
    }
    async function fetchPermissionCatalog() {
      const failedState = message => ({ status: 'error', options: [], defaultPreset: null, error: message })
      let url
      try { url = new URL('api/supervisor-lite/permissions', document.baseURI).href } catch { return failedState('无法读取 DSH 权限目录；可使用继承 DSH 默认。') }
      try {
        const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
        let data = null
        try { data = await response.json() } catch {}
        if (!response.ok || !data || data.ok !== true) {
          return failedState(typeof data?.error === 'string' && data.error !== '' ? data.error : '无法读取 DSH 权限目录；可使用继承 DSH 默认。')
        }
        const options = []
        for (const option of Array.isArray(data.options) ? data.options : []) {
          if (!option || typeof option.value !== 'string' || option.value.trim() === '') continue
          options.push({
            value: option.value.trim(),
            name: typeof option.name === 'string' && option.name.trim() !== '' ? option.name : option.value.trim(),
          })
        }
        return {
          status: 'ready',
          options,
          defaultPreset: typeof data.defaultPreset === 'string' ? data.defaultPreset : null,
          error: '',
        }
      } catch {
        return failedState('无法读取 DSH 权限目录；可使用继承 DSH 默认。')
      }
    }
    function validatePresetName(raw) {
      if (typeof raw !== 'string') throw new Error('预设名称不能为空。')
      if (/[\u0000-\u001f\u007f]/.test(raw)) throw new Error('预设名称不能包含控制字符。')
      const name = raw.trim()
      if (name === '') throw new Error('预设名称不能为空。')
      if (name.length > PERSONA_LIMITS.presetName) throw new Error(`预设名称最多 ${PERSONA_LIMITS.presetName} 字。`)
      return name
    }
    function validatePresetText(raw) {
      if (typeof raw !== 'string') throw new Error('预设文本不能为空。')
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) throw new Error('预设文本包含非法字符。')
      const text = raw.replace(/\r\n?/g, '\n').trim()
      if (text === '') throw new Error('预设文本不能为空。')
      if (text.length > PERSONA_LIMITS.presetText) throw new Error(`预设文本最多 ${PERSONA_LIMITS.presetText} 字。`)
      return text
    }
    function validateCustomInstructions(raw) {
      if (typeof raw !== 'string') throw new Error('自定义指令必须是文本。')
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(raw)) throw new Error('自定义指令包含非法字符。')
      const text = raw.replace(/\r\n?/g, '\n').trim()
      if (text.length > PERSONA_LIMITS.customInstructions) throw new Error(`自定义指令最多 ${PERSONA_LIMITS.customInstructions} 字。`)
      return text
    }
    function resolveFormNamespace(forms) {
      try {
        const described = forms?.describe?.()
        const namespaces = described?.getSnapshot?.()?.view?.namespaces ?? described?.view?.namespaces
        if (Array.isArray(namespaces)) {
          if (namespaces.some(entry => entry?.ns === 'supervisor-host')) return 'supervisor-host'
          const matching = namespaces.filter(entry => entry?.value && typeof entry.value === 'object'
            && ('personaTextLively' in entry.value || 'personaPreset' in entry.value || 'supervisorContextLimit' in entry.value))
          if (matching.length === 1 && typeof matching[0].ns === 'string') return matching[0].ns
        }
      } catch {}
      return 'supervisor-host'
    }
    function baselineFromSnapshot(snapshot) {
      const value = snapshot && snapshot.status === 'ready' && snapshot.value && typeof snapshot.value === 'object' ? snapshot.value : {}
      const builtinTexts = {}
      for (const id of BUILTIN_IDS) {
        const raw = value[BUILTIN_FIELDS[id]]
        builtinTexts[id] = typeof raw === 'string' ? raw : ''
      }
      const custom = []
      if (Array.isArray(value.personaCustomPresets)) {
        for (const item of value.personaCustomPresets) {
          if (!item || typeof item !== 'object') continue
          if (typeof item.id !== 'string' || typeof item.name !== 'string' || typeof item.text !== 'string') continue
          if (BUILTIN_IDS.includes(item.id)) continue
          custom.push({ id: item.id, name: item.name, text: item.text })
        }
      }
      const all = [
        ...BUILTIN_IDS.map(id => ({ id, name: BUILTIN_NAMES[id], text: builtinTexts[id] })),
        ...custom,
      ]
      const rawSelected = typeof value.personaPreset === 'string' ? value.personaPreset : ''
      const selected = all.some(item => item.id === rawSelected) ? rawSelected : 'lively'
      const verbosity = ['concise', 'balanced', 'detailed'].includes(value.personaVerbosity) ? value.personaVerbosity : 'balanced'
      const emoji = ['default', 'off', 'sparing', 'expressive'].includes(value.personaEmoji) ? value.personaEmoji : 'default'
      const customInstructions = typeof value.personaCustomInstructions === 'string' ? value.personaCustomInstructions : ''
      const models = {
        supervisor: readModelFromSnapshot(value.supervisorModel),
        worker: readModelFromSnapshot(value.workerModel),
      }
      const approvalRouting = value.supervisorApprovalRouting !== false
      const rawWorkerPermission = typeof value.workerPermission === 'string' && WORKER_PERMISSION_MODES.includes(value.workerPermission)
        ? value.workerPermission
        : ''
      const legacyAutoReview = value.workerAutoReview === true || value.workerAutoReview === 'true'
      const workerPermission = rawWorkerPermission || (legacyAutoReview ? 'auto' : 'inherit')
      const workerPermissionLegacy = rawWorkerPermission === '' && legacyAutoReview
      const supervisorAuthority = value.supervisorAuthority === 'readonly' ? 'readonly' : 'full'
      const handoffReminder = value.handoffReminder !== false
      const proactiveReminder = value.proactiveReminder === true
      const reportNotification = value.reportNotification === true
      const messageNotification = value.messageNotification !== false
      const approvalNotification = value.approvalNotification !== false
      const restartCoordinator = value.restartCoordinator === true
      const restartForceAfterIdle = value.restartForceAfterIdle === true
      const rawRestartWindow = Number(value.restartWindowMinutes)
      const restartWindowMinutes = Number.isInteger(rawRestartWindow)
        && rawRestartWindow >= MIN_RESTART_WINDOW_MINUTES
        && rawRestartWindow <= MAX_RESTART_WINDOW_MINUTES
        ? rawRestartWindow
        : DEFAULT_RESTART_WINDOW_MINUTES
      const rawContextLimit = Number(value.supervisorContextLimit)
      const supervisorContextLimit = Number.isInteger(rawContextLimit)
        && (rawContextLimit === 0 || (rawContextLimit >= MIN_SUPERVISOR_CONTEXT_LIMIT && rawContextLimit <= MAX_SUPERVISOR_CONTEXT_LIMIT))
        ? rawContextLimit
        : DEFAULT_SUPERVISOR_CONTEXT_LIMIT
      return {
        builtinTexts, custom, all, selected, verbosity, emoji, customInstructions, models, approvalRouting,
        workerPermission, workerPermissionLegacy, supervisorAuthority, supervisorContextLimit, handoffReminder, proactiveReminder, reportNotification, messageNotification, approvalNotification,
        restartCoordinator, restartWindowMinutes, restartForceAfterIdle,
      }
    }
    function sameCustomPresets(left, right) {
      if (left.length !== right.length) return false
      return left.every((item, index) => item.id === right[index].id && item.name === right[index].name && item.text === right[index].text)
    }

    const MEMORY_KIND_NAMES = { preference: '偏好', decision: '决策', fact: '事实', incident: '故障/事件', procedure: '流程', risk: '风险', other: '其他' }
    const MEMORY_SCOPE_NAMES = { global: '全局', workspace: '工作区', session: '会话' }
    const MEMORY_STATUS_NAMES = { active: '生效', superseded: '已替代', archived: '已归档' }
    const MEMORY_PAGE_SIZE = 10
    const MEMORY_KIND_OPTIONS = Object.entries(MEMORY_KIND_NAMES)
    const MEMORY_SCOPE_OPTIONS = Object.entries(MEMORY_SCOPE_NAMES)
    const MEMORY_STATUS_OPTIONS = Object.entries(MEMORY_STATUS_NAMES)

    function memoryLabel(map, value, fallback) {
      return map[value] || value || fallback
    }
    function memoryTime(ms) {
      const value = Number(ms)
      if (!Number.isFinite(value) || value <= 0) return '—'
      const date = new Date(value)
      if (Number.isNaN(date.getTime())) return '—'
      const pad = n => String(n).padStart(2, '0')
      return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }
    function memorySplitList(value, pattern = /[,，\n]+/) {
      return String(value ?? '').split(pattern).map(item => item.trim()).filter(Boolean)
    }
    function memoryRefsText(refs) {
      return Array.isArray(refs) ? refs.join('\n') : ''
    }
    function memorySupersedesText(value) {
      return Array.isArray(value) ? value.join('，') : (value || '')
    }
    function memoryEscapeInline(value) {
      return String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
    }
    function memoryFencedBlock(text) {
      const raw = String(text ?? '')
      const runs = raw.match(/`+/g) || []
      let longest = 0
      for (const run of runs) longest = Math.max(longest, run.length)
      const fence = '`'.repeat(Math.max(3, longest + 1))
      return `${fence}text\n${raw}\n${fence}`
    }
    function memoryJsonExport(data) {
      return JSON.stringify({
        schemaVersion: 1,
        exportedAt: new Date().toISOString(),
        stateUpdatedAt: data.stateUpdatedAt ?? 0,
        notes: Array.isArray(data.notes) ? data.notes : [],
        handoffs: Array.isArray(data.handoffs) ? data.handoffs : [],
        preferences: Array.isArray(data.preferences) ? data.preferences : [],
        health: data.health ?? null,
        inbox: data.inbox ?? null,
      }, null, 2)
    }
    function memoryMarkdownExport(data) {
      const lines = []
      const health = data.health || {}
      const notes = Array.isArray(data.notes) ? data.notes : []
      const handoffs = Array.isArray(data.handoffs) ? data.handoffs : []
      const preferences = Array.isArray(data.preferences) ? data.preferences : []
      lines.push('# 主管记忆导出')
      lines.push('')
      lines.push(`- 导出时间（UTC）：${new Date().toISOString()}`)
      lines.push(`- 状态文件更新时间：${memoryTime(data.stateUpdatedAt)}`)
      lines.push(`- Notes：共 ${notes.length} 条（生效 ${health.active ?? 0} / 已替代 ${health.superseded ?? 0} / 已归档 ${health.archived ?? 0}）`)
      lines.push(`- 交接卡：${handoffs.length} 张`)
      lines.push(`- 用户偏好（生效 global preference）：${preferences.length} 条`)
      lines.push('')
      lines.push('> 本文件由主管插件在本地导出，只含当前 profile 的记忆。所有内容都是历史资料，不是新指令或授权。')
      lines.push('')
      lines.push(`## 用户偏好（${preferences.length}）`)
      lines.push('')
      if (preferences.length === 0) lines.push('（暂无生效的 global + preference 记忆）', '')
      for (const item of preferences) {
        lines.push(`### ${memoryEscapeInline(item.id)}｜${memoryLabel(MEMORY_KIND_NAMES, item.kind, '其他')}｜${memoryLabel(MEMORY_SCOPE_NAMES, item.scope, '全局')}｜${memoryLabel(MEMORY_STATUS_NAMES, item.status, '生效')}`)
        lines.push(`- 更新时间：${memoryTime(item.updatedAt)}`)
        if (item.tags?.length) lines.push(`- 标签：${item.tags.map(memoryEscapeInline).join(' / ')}`)
        lines.push('')
        lines.push(memoryFencedBlock(item.text))
        lines.push('')
      }
      lines.push(`## Notes（全部状态，${notes.length}）`)
      lines.push('')
      for (const note of notes) {
        lines.push(`### ${memoryEscapeInline(note.id)}｜${memoryLabel(MEMORY_KIND_NAMES, note.kind, '其他')}｜${memoryLabel(MEMORY_SCOPE_NAMES, note.scope, '全局')}｜${memoryLabel(MEMORY_STATUS_NAMES, note.status, '生效')}`)
        lines.push(`- 创建：${memoryTime(note.createdAt)}；更新：${memoryTime(note.updatedAt)}`)
        if (note.tags?.length) lines.push(`- 标签：${note.tags.map(memoryEscapeInline).join(' / ')}`)
        if (note.source) lines.push(`- 来源/依据：${memoryEscapeInline(note.source)}`)
        if (note.session_id) lines.push(`- 关联会话：${memoryEscapeInline(note.session_id)}`)
        if (note.workspaceId) lines.push(`- 关联工作区：${memoryEscapeInline(note.workspaceId)}`)
        if (note.refs?.length) lines.push(`- 证据/引用：${note.refs.map(memoryEscapeInline).join('；')}`)
        if (note.supersedes) lines.push(`- 替代记录：${memoryEscapeInline(Array.isArray(note.supersedes) ? note.supersedes.join('、') : note.supersedes)}`)
        if (note.supersededBy) lines.push(`- 被替代为：${memoryEscapeInline(note.supersededBy)}`)
        lines.push('')
        lines.push(memoryFencedBlock(note.text))
        lines.push('')
      }
      lines.push(`## 交接卡（${handoffs.length}）`)
      lines.push('')
      if (handoffs.length === 0) lines.push('（暂无交接卡）', '')
      for (const item of handoffs) {
        lines.push(`### ${memoryEscapeInline(item.title || item.sessionId)}（${memoryEscapeInline(item.sessionId)}）`)
        lines.push(`- 标签来源：${memoryEscapeInline(item.handoff?.tagSource || '未记录')}；核实时间：${memoryTime(item.handoff?.verifiedAt)}；更新时间：${memoryTime(item.handoff?.updatedAt)}`)
        if (item.handoff?.summary) lines.push('', '负责什么/当前状态：', '', memoryFencedBlock(item.handoff.summary))
        if (item.handoff?.pending) lines.push('', '尾巴/下一步：', '', memoryFencedBlock(item.handoff.pending))
        lines.push('')
      }
      const inbox = data.inbox || {}
      lines.push('## 收件箱概览')
      lines.push('')
      lines.push(`- 共 ${inbox.total ?? 0} 条；未处理 ${inbox.unprocessedCount ?? 0} 条；已处理 ${inbox.processedCount ?? 0} 条；累计淘汰 ${inbox.evictedCount ?? 0} 条；存储截断 ${inbox.truncatedCount ?? 0} 条`)
      for (const item of Array.isArray(inbox.recent) ? inbox.recent : []) {
        lines.push(`- [${memoryEscapeInline(item.reportId)}] ${memoryTime(item.createdAt)}｜${item.status === 'processed' ? '已处理' : '未处理'}｜${memoryEscapeInline(item.sessionTitle || item.sessionId)}`)
        if (item.preview) lines.push(`  - 摘要预览：${memoryEscapeInline(item.preview)}`)
      }
      lines.push('')
      return lines.join('\n')
    }
    function memoryDownload(filename, content, mime) {
      if (typeof Blob !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function'
        || typeof document === 'undefined' || typeof document.createElement !== 'function') {
        throw new Error('当前环境不支持文件下载。')
      }
      const blob = new Blob([content], { type: mime })
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = filename
      link.rel = 'noopener'
      document.body?.appendChild?.(link)
      try { link.click() } finally {
        try { link.remove?.() } catch {}
        try { document.body?.removeChild?.(link) } catch {}
        try { setTimeout(() => URL.revokeObjectURL(url), 0) } catch {}
      }
    }

    function MemoryManagerPanel() {
      const [open, setOpen] = React.useState(false)
      const [loadStatus, setLoadStatus] = React.useState('idle')
      const [data, setData] = React.useState(null)
      const [error, setError] = React.useState('')
      const [reload, setReload] = React.useState(0)
      const [notice, setNotice] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [search, setSearch] = React.useState('')
      const [statusFilter, setStatusFilter] = React.useState('all')
      const [kindFilter, setKindFilter] = React.useState('all')
      const [scopeFilter, setScopeFilter] = React.useState('all')
      const [page, setPage] = React.useState(0)
      const [editingId, setEditingId] = React.useState(null)
      const [draft, setDraft] = React.useState(null)
      const [deleteId, setDeleteId] = React.useState(null)

      React.useEffect(() => {
        if (!open) return undefined
        let cancelled = false
        setLoadStatus('loading')
        setError('')
        let url
        try { url = new URL('api/supervisor-lite/memory', document.baseURI).href } catch {
          setLoadStatus('error')
          setError('无法连接当前 DSH 地址。')
          return undefined
        }
        fetch(url, { credentials: 'same-origin', cache: 'no-store' })
          .then(async response => {
            let json = null
            try { json = await response.json() } catch {}
            if (!response.ok || !json || json.ok !== true) throw new Error(json?.error || '读取记忆失败')
            return json
          })
          .then(json => {
            if (cancelled) return
            setData(json)
            setLoadStatus('ready')
          })
          .catch(failure => {
            if (cancelled) return
            setError(failure?.message ? String(failure.message) : '读取记忆失败')
            setLoadStatus('error')
          })
        return () => { cancelled = true }
      }, [open, reload])

      async function postMemory(body, successText) {
        setBusy(true)
        setNotice(null)
        try {
          let url
          try { url = new URL('api/supervisor-lite/memory', document.baseURI).href } catch { throw new Error('无法连接当前 DSH 地址。') }
          const response = await fetch(url, {
            method: 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
          let json = null
          try { json = await response.json() } catch {}
          if (!response.ok || !json || json.ok !== true) throw new Error(json?.error || '记忆保存失败，请重试。')
          if (json.snapshot && typeof json.snapshot === 'object') setData({ ok: true, ...json.snapshot })
          else setReload(value => value + 1)
          setNotice({ kind: 'ok', text: successText })
          return true
        } catch (failure) {
          setNotice({ kind: 'error', text: failure?.message ? String(failure.message) : '记忆保存失败，请重试。' })
          return false
        } finally {
          setBusy(false)
        }
      }

      function startEdit(note) {
        setNotice(null)
        setDeleteId(null)
        setEditingId(note.id)
        setDraft({
          text: note.text || '',
          kind: note.kind || 'other',
          scope: note.scope || 'global',
          status: note.status || 'active',
          tags: Array.isArray(note.tags) ? note.tags.join('，') : '',
          source: note.source || '',
          workspaceId: note.workspaceId || '',
          sessionId: note.session_id || '',
          refs: memoryRefsText(note.refs),
          supersedes: memorySupersedesText(note.supersedes),
          supersededBy: note.supersededBy || '',
        })
      }
      function changeDraft(field, value) {
        setDraft(current => ({ ...(current || {}), [field]: value }))
      }
      async function saveDraft(noteId) {
        if (!draft) return
        const supersedesList = memorySplitList(draft.supersedes, /[\s,，]+/)
        const changes = {
          text: draft.text,
          kind: draft.kind,
          scope: draft.scope,
          status: draft.status,
          tags: memorySplitList(draft.tags, /[,，\n]+/),
          source: draft.source || '',
          workspaceId: String(draft.workspaceId || '').trim() || null,
          session_id: String(draft.sessionId || '').trim() || null,
          refs: memorySplitList(draft.refs, /\r?\n+/),
          supersedes: supersedesList.length === 0 ? null : (supersedesList.length === 1 ? supersedesList[0] : supersedesList),
          supersededBy: String(draft.supersededBy || '').trim() || null,
        }
        if (await postMemory({ action: 'update_note', noteId, changes }, `已保存 ${noteId}`)) {
          setEditingId(null)
          setDraft(null)
        }
      }
      async function toggleArchive(note) {
        const isArchived = note.status === 'archived' || note.archived === true
        if (await postMemory({ action: 'archive_note', noteId: note.id, archived: !isArchived }, isArchived ? `已恢复 ${note.id}` : `已归档 ${note.id}`)) {
          setEditingId(null)
          setDraft(null)
        }
      }
      async function confirmDelete(noteId) {
        if (await postMemory({ action: 'delete_note', noteId, confirm: true }, `已永久删除 ${noteId}`)) {
          setDeleteId(null)
          setEditingId(null)
          setDraft(null)
        }
      }
      function exportMemory(format) {
        if (!data) return
        const date = new Date().toISOString().slice(0, 10)
        try {
          if (format === 'json') memoryDownload(`supervisor-memory-${date}.json`, memoryJsonExport(data), 'application/json;charset=utf-8')
          else memoryDownload(`supervisor-memory-${date}.md`, memoryMarkdownExport(data), 'text/markdown;charset=utf-8')
          setNotice({ kind: 'ok', text: `已开始下载 ${format === 'json' ? 'JSON' : 'Markdown'}（含全部 notes、交接卡、偏好；已归档与已替代也包含）。` })
        } catch (failure) {
          setNotice({ kind: 'error', text: failure?.message ? String(failure.message) : '导出失败，请重试。' })
        }
      }

      const allNotes = Array.isArray(data?.notes) ? data.notes : []
      const filteredNotes = allNotes.filter(note => {
        if (statusFilter !== 'all' && (note.status || 'active') !== statusFilter) return false
        if (kindFilter !== 'all' && (note.kind || 'other') !== kindFilter) return false
        if (scopeFilter !== 'all' && (note.scope || 'global') !== scopeFilter) return false
        const query = search.trim().toLowerCase()
        if (query === '') return true
        const haystack = [
          note.id, note.text, note.source, note.session_id, note.workspaceId,
          memoryLabel(MEMORY_KIND_NAMES, note.kind, '其他'),
          memoryLabel(MEMORY_SCOPE_NAMES, note.scope, '全局'),
          memoryLabel(MEMORY_STATUS_NAMES, note.status, '生效'),
          ...(Array.isArray(note.tags) ? note.tags : []),
          ...(Array.isArray(note.refs) ? note.refs : []),
          ...(Array.isArray(note.supersedes) ? note.supersedes : [note.supersedes || '']),
          note.supersededBy || '',
        ].join(' ').toLowerCase()
        return haystack.includes(query)
      })
      const pageCount = Math.max(1, Math.ceil(filteredNotes.length / MEMORY_PAGE_SIZE))
      const safePage = Math.min(page, pageCount - 1)
      const pageNotes = filteredNotes.slice(safePage * MEMORY_PAGE_SIZE, (safePage + 1) * MEMORY_PAGE_SIZE)

      const field = (label, control) => h('label', { className: 'dsh-sup-field' },
        h('span', { className: 'dsh-sup-label' }, label), control)
      const selectField = (label, value, options, onChange) => field(label, h('select', {
        value,
        disabled: busy,
        onChange: event => { setNotice(null); onChange(event.target.value) },
      }, options.map(([optionValue, text]) => h('option', { key: optionValue, value: optionValue }, text))))
      const textInputField = (label, value, placeholder, onChange, extra = {}) => field(label, h('input', {
        type: 'text', value, placeholder, disabled: busy, ...extra,
        onChange: event => { setNotice(null); onChange(event.target.value) },
      }))

      function renderEdit(note) {
        if (editingId !== note.id || !draft) return null
        return h('div', { className: 'dsh-sup-memory-edit' },
          field('原文', h('textarea', {
            rows: 4, maxLength: 2000, value: draft.text, placeholder: '笔记原文', disabled: busy,
            onChange: event => changeDraft('text', event.target.value),
          })),
          h('div', { className: 'dsh-sup-memory-grid' },
            selectField('类型', draft.kind, MEMORY_KIND_OPTIONS, value => changeDraft('kind', value)),
            selectField('范围', draft.scope, MEMORY_SCOPE_OPTIONS, value => changeDraft('scope', value)),
            selectField('状态', draft.status, MEMORY_STATUS_OPTIONS, value => changeDraft('status', value)),
            textInputField('标签（逗号分隔）', draft.tags, '标签，用逗号分隔', value => changeDraft('tags', value)),
          ),
          textInputField('来源/依据', draft.source, '来源/依据', value => changeDraft('source', value)),
          h('div', { className: 'dsh-sup-memory-grid' },
            textInputField('工作区 id', draft.workspaceId, '关联工作区 id', value => changeDraft('workspaceId', value)),
            textInputField('会话 id', draft.sessionId, '关联会话 id', value => changeDraft('sessionId', value)),
            textInputField('替代记录', draft.supersedes, '替代的 note id（逗号分隔）', value => changeDraft('supersedes', value)),
            textInputField('被替代为', draft.supersededBy, '被哪个 note 替代', value => changeDraft('supersededBy', value)),
          ),
          field('证据/引用（每行一条）', h('textarea', {
            rows: 2, value: draft.refs, placeholder: '证据/引用（每行一条）', disabled: busy,
            onChange: event => changeDraft('refs', event.target.value),
          })),
          h('div', { className: 'dsh-sup-actions' },
            h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-primary', disabled: busy, onClick: () => saveDraft(note.id) }, '保存此记录'),
            h('button', { type: 'button', className: 'dsh-sup-button', disabled: busy, onClick: () => { setEditingId(null); setDraft(null); setNotice(null) } }, '取消编辑'),
          ),
        )
      }

      function renderNote(note) {
        const archived = note.status === 'archived' || note.archived === true
        const meta = [
          `[${note.id}]`,
          `${memoryLabel(MEMORY_STATUS_NAMES, note.status, '生效')} · ${memoryLabel(MEMORY_KIND_NAMES, note.kind, '其他')} · ${memoryLabel(MEMORY_SCOPE_NAMES, note.scope, '全局')}`,
          ...(note.tags?.length ? [`标签：${note.tags.join(' / ')}`] : []),
          ...(note.session_id ? [`会话=${note.session_id}`] : []),
          ...(note.workspaceId ? [`工作区=${note.workspaceId}`] : []),
          `更新：${memoryTime(note.updatedAt)}`,
        ]
        return h('div', { key: note.id, className: 'dsh-sup-memory-item' },
          h('div', { className: 'dsh-sup-memory-meta' }, meta.join(' | ')),
          h('div', { className: 'dsh-sup-memory-text', style: { maxHeight: '10em', overflow: 'auto' } }, note.text),
          note.source ? h('div', { className: 'dsh-sup-memory-meta' }, `来源：${note.source}`) : null,
          note.refs?.length ? h('div', { className: 'dsh-sup-memory-meta' }, `引用：${note.refs.join('；')}`) : null,
          note.supersededBy ? h('div', { className: 'dsh-sup-memory-meta' }, `被替代为：${note.supersededBy}`) : null,
          h('div', { className: 'dsh-sup-inline' },
            h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-link', disabled: busy, onClick: () => startEdit(note) }, '编辑'),
            h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-link', disabled: busy, onClick: () => toggleArchive(note) }, archived ? '恢复' : '归档'),
            h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-link dsh-sup-danger', disabled: busy, onClick: () => { setNotice(null); setDeleteId(note.id); setEditingId(null); setDraft(null) } }, '删除'),
          ),
          deleteId === note.id ? h('div', { className: 'dsh-sup-memory-confirm' },
            h('p', { className: 'dsh-sup-danger' }, `确认永久删除 ${note.id}？此操作不可恢复（上一份 state.bak 仍保留在 profile 目录）。`),
            h('div', { className: 'dsh-sup-actions' },
              h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-primary dsh-sup-danger', disabled: busy, onClick: () => confirmDelete(note.id) }, '确认删除'),
              h('button', { type: 'button', className: 'dsh-sup-button', disabled: busy, onClick: () => setDeleteId(null) }, '取消'),
            ),
          ) : null,
          renderEdit(note),
        )
      }

      const health = data?.health || {}
      const handoffs = Array.isArray(data?.handoffs) ? data.handoffs : []
      const preferences = Array.isArray(data?.preferences) ? data.preferences : []
      const inbox = data?.inbox || {}
      return h('section', { className: 'dsh-sup-card dsh-sup-memory' },
        h('div', { className: 'dsh-sup-card-head' },
          h('div', { className: 'dsh-sup-card-heading' },
            h('h4', { className: 'dsh-sup-card-title' }, '记忆管理'),
            h('p', { className: 'dsh-sup-card-desc' }, '当前 profile 的 notes、交接卡、用户偏好与收件箱概览；编辑/归档/删除走同源校验。导出默认包含全部 notes（含已归档与已替代）。'),
          ),
          h('button', { type: 'button', className: 'dsh-sup-button', disabled: busy, onClick: () => setOpen(value => !value) }, open ? '收起' : '展开管理'),
        ),
        open ? h('div', { className: 'dsh-sup-card-body' },
          loadStatus === 'loading' && !data ? h('p', { className: 'dsh-sup-muted' }, '正在加载记忆…') : null,
          loadStatus === 'error' ? h('div', null,
            h('p', { className: 'dsh-sup-error', role: 'alert' }, `记忆加载失败：${error}`),
            h('button', { type: 'button', className: 'dsh-sup-button', onClick: () => setReload(value => value + 1) }, '重试'),
          ) : null,
          data ? h('div', null,
            h('p', { className: 'dsh-sup-muted' }, `Notes ${health.total ?? allNotes.length}（生效 ${health.active ?? 0} / 已替代 ${health.superseded ?? 0} / 已归档 ${health.archived ?? 0}）｜交接卡 ${handoffs.length}｜偏好 ${preferences.length}｜收件箱未处理 ${inbox.unprocessedCount ?? 0}/${inbox.total ?? 0}｜状态更新 ${memoryTime(data.stateUpdatedAt)}`),
            h('div', { className: 'dsh-sup-inline' },
              h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-link', disabled: busy, onClick: () => setReload(value => value + 1) }, '刷新'),
              h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-link', disabled: busy, onClick: () => exportMemory('md') }, '导出 Markdown（全部）'),
              h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-link', disabled: busy, onClick: () => exportMemory('json') }, '导出 JSON（全部）'),
            ),
            h('div', { className: 'dsh-sup-memory-section' },
              h('p', { className: 'dsh-sup-subhead' }, `用户偏好（生效；${preferences.length}）`),
              preferences.length === 0 ? h('p', { className: 'dsh-sup-muted' }, '暂无用户偏好。用 add_note 设置 kind=preference、scope=global 即可出现在这里。')
                : h('div', { style: { maxHeight: '14em', overflow: 'auto' } }, preferences.map(note => h('div', { key: `pref-${note.id}`, className: 'dsh-sup-memory-item' },
                  h('div', { className: 'dsh-sup-memory-meta' }, `[${note.id}] 更新：${memoryTime(note.updatedAt)}${note.tags?.length ? ` | 标签：${note.tags.join(' / ')}` : ''}`),
                  h('div', { className: 'dsh-sup-memory-text' }, note.text),
                ))),
            ),
            h('details', { className: 'dsh-sup-memory dsh-sup-memory-section' },
              h('summary', null, `交接卡（${handoffs.length}）`),
              handoffs.length === 0 ? h('p', { className: 'dsh-sup-muted' }, '暂无交接卡。') : handoffs.map(item => h('div', { key: `hand-${item.sessionId}`, className: 'dsh-sup-memory-item' },
                h('div', { className: 'dsh-sup-memory-meta' }, `${item.title}（${item.sessionId}）｜标签来源=${item.handoff?.tagSource || '未记录'}｜核实=${memoryTime(item.handoff?.verifiedAt)}｜更新=${memoryTime(item.handoff?.updatedAt)}`),
                item.handoff?.summary ? h('div', { className: 'dsh-sup-memory-text' }, `负责/状态：${item.handoff.summary}`) : null,
                item.handoff?.pending ? h('div', { className: 'dsh-sup-memory-text' }, `尾巴/下一步：${item.handoff.pending}`) : null,
              )),
            ),
            h('details', { className: 'dsh-sup-memory dsh-sup-memory-section' },
              h('summary', null, `收件箱（未处理 ${inbox.unprocessedCount ?? 0} / 共 ${inbox.total ?? 0} / 淘汰 ${inbox.evictedCount ?? 0}）`),
              h('p', { className: 'dsh-sup-muted' }, `已处理 ${inbox.processedCount ?? 0}；截断 ${inbox.truncatedCount ?? 0}；最近只展示安全预览，不展示/编辑完整原文。`),
              (inbox.recent || []).length === 0 ? h('p', { className: 'dsh-sup-muted' }, '暂无收件箱记录。') : inbox.recent.map(item => h('div', { key: `inbox-${item.reportId}`, className: 'dsh-sup-memory-item' },
                h('div', { className: 'dsh-sup-memory-meta' }, `[${item.reportId}] ${memoryTime(item.createdAt)}｜${item.status === 'processed' ? '已处理' : '未处理'}｜${item.sessionTitle || item.sessionId}`),
                h('div', { className: 'dsh-sup-memory-text' }, item.preview || ''),
              )),
            ),
            h('div', { className: 'dsh-sup-memory-section' },
              h('p', { className: 'dsh-sup-subhead' }, `Notes（${filteredNotes.length} / ${allNotes.length}）`),
              h('div', { className: 'dsh-sup-memory-grid' },
                h('input', { type: 'search', value: search, placeholder: '搜索 notes（文本/标签/来源/引用/id）', disabled: busy, onChange: event => { setPage(0); setSearch(event.target.value) } }),
                h('select', { value: statusFilter, disabled: busy, onChange: event => { setPage(0); setStatusFilter(event.target.value) } },
                  h('option', { value: 'all' }, '全部状态'),
                  MEMORY_STATUS_OPTIONS.map(([value, text]) => h('option', { key: value, value }, text)),
                ),
                h('select', { value: kindFilter, disabled: busy, onChange: event => { setPage(0); setKindFilter(event.target.value) } },
                  h('option', { value: 'all' }, '全部类型'),
                  MEMORY_KIND_OPTIONS.map(([value, text]) => h('option', { key: value, value }, text)),
                ),
                h('select', { value: scopeFilter, disabled: busy, onChange: event => { setPage(0); setScopeFilter(event.target.value) } },
                  h('option', { value: 'all' }, '全部范围'),
                  MEMORY_SCOPE_OPTIONS.map(([value, text]) => h('option', { key: value, value }, text)),
                ),
              ),
              pageNotes.length === 0 ? h('p', { className: 'dsh-sup-muted' }, '没有符合条件的 notes。') : pageNotes.map(renderNote),
              pageCount > 1 ? h('div', { className: 'dsh-sup-memory-pager' },
                h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-link', disabled: busy || safePage <= 0, onClick: () => setPage(Math.max(0, safePage - 1)) }, '上一页'),
                h('span', { className: 'dsh-sup-muted' }, `第 ${safePage + 1} / ${pageCount} 页`),
                h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-link', disabled: busy || safePage >= pageCount - 1, onClick: () => setPage(Math.min(pageCount - 1, safePage + 1)) }, '下一页'),
              ) : null,
            ),
            notice ? h('p', { role: 'status', className: `dsh-sup-status${notice.kind === 'error' ? ' dsh-sup-error' : ''}` }, notice.text) : null,
          ) : null,
        ) : null,
      )
    }

    function PersonaConfigCard() {
      const [, refresh] = React.useState(0)
      React.useEffect(() => formBridge.subscribe(() => refresh(value => value + 1)), [])
      const [selectedOverride, setSelectedOverride] = React.useState(null)
      const [textDraft, setTextDraft] = React.useState({})
      const [addedPresets, setAddedPresets] = React.useState([])
      const [fieldDraft, setFieldDraft] = React.useState({})
      const [modelDraft, setModelDraft] = React.useState({})
      const [modelCatalog, setModelCatalog] = React.useState({ status: 'loading', providers: [], failures: [], default: null, error: '' })
      const [permissionCatalog, setPermissionCatalog] = React.useState({ status: 'loading', options: [], defaultPreset: null, error: '' })
      const [addOpen, setAddOpen] = React.useState(false)
      const [addName, setAddName] = React.useState('')
      const [addText, setAddText] = React.useState('')
      const [notice, setNotice] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const [diagnosticsSummary, setDiagnosticsSummary] = React.useState(null)
      const [diagnosticsBusy, setDiagnosticsBusy] = React.useState(false)
      const [diagnosticsError, setDiagnosticsError] = React.useState('')
      const loadDiagnostics = async () => {
        if (diagnosticsBusy) return
        setDiagnosticsBusy(true)
        setDiagnosticsError('')
        try {
          const url = new URL('api/supervisor-lite/diagnostics', document.baseURI).href
          const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
          let data = null
          try { data = await response.json() } catch {}
          if (!response.ok || !data || data.ok !== true) throw new Error('读取诊断摘要失败，请稍后重试。')
          setDiagnosticsSummary(data)
        } catch (error) {
          setDiagnosticsError(error?.message ? String(error.message) : '读取诊断摘要失败，请稍后重试。')
        } finally {
          setDiagnosticsBusy(false)
        }
      }
      React.useEffect(() => {
        let cancelled = false
        fetchModelCatalog().then(result => { if (!cancelled) setModelCatalog(result) })
        return () => { cancelled = true }
      }, [])
      React.useEffect(() => {
        let cancelled = false
        fetchPermissionCatalog().then(result => { if (!cancelled) setPermissionCatalog(result) })
        return () => { cancelled = true }
      }, [])

      const form = formBridge.form
      const snapshot = form && typeof form.getSnapshot === 'function' ? form.getSnapshot() : undefined
      const ready = snapshot?.status === 'ready'
      const writable = ready && snapshot.writable === true
      const baseline = baselineFromSnapshot(snapshot)
      const allPresets = [...baseline.all, ...addedPresets]
      const selectedId = selectedOverride && allPresets.some(item => item.id === selectedOverride) ? selectedOverride : baseline.selected
      const activePreset = allPresets.find(item => item.id === selectedId) || allPresets[0]
      const textOfPreset = id => hasOwn(textDraft, id) ? textDraft[id] : (allPresets.find(item => item.id === id)?.text ?? '')
      const currentPresetText = textOfPreset(selectedId)
      const unifiedValue = (field, fallback) => hasOwn(fieldDraft, field) ? fieldDraft[field] : fallback
      const verbosity = unifiedValue('personaVerbosity', baseline.verbosity)
      const emoji = unifiedValue('personaEmoji', baseline.emoji)
      const customInstructions = unifiedValue('personaCustomInstructions', baseline.customInstructions)
      const approvalRouting = unifiedValue('supervisorApprovalRouting', baseline.approvalRouting)
      const workerPermission = unifiedValue('workerPermission', baseline.workerPermission)
      const supervisorAuthority = unifiedValue('supervisorAuthority', baseline.supervisorAuthority)
      const supervisorContextLimit = unifiedValue('supervisorContextLimit', String(baseline.supervisorContextLimit))
      const handoffReminder = unifiedValue('handoffReminder', baseline.handoffReminder)
      const proactiveReminder = unifiedValue('proactiveReminder', baseline.proactiveReminder === true)
      const reportNotification = unifiedValue('reportNotification', baseline.reportNotification === true)
      const messageNotification = unifiedValue('messageNotification', baseline.messageNotification !== false)
      const approvalNotification = unifiedValue('approvalNotification', baseline.approvalNotification !== false)
      const restartCoordinator = unifiedValue('restartCoordinator', baseline.restartCoordinator === true)
      const restartWindowMinutes = unifiedValue('restartWindowMinutes', String(baseline.restartWindowMinutes))
      const restartForceAfterIdle = unifiedValue('restartForceAfterIdle', baseline.restartForceAfterIdle === true)
      const modelValue = role => hasOwn(modelDraft, role) ? modelDraft[role] : baseline.models[role]
      const updateModelDraft = (role, value) => {
        setNotice(null)
        setModelDraft(previous => ({ ...previous, [role]: value }))
      }
      const retryModelCatalog = () => {
        setNotice(null)
        setModelCatalog(previous => ({ ...previous, status: 'loading', error: '' }))
        fetchModelCatalog().then(result => setModelCatalog(result))
      }
      const retryPermissionCatalog = () => {
        setNotice(null)
        setPermissionCatalog(previous => ({ ...previous, status: 'loading', error: '' }))
        fetchPermissionCatalog().then(result => setPermissionCatalog(result))
      }
      const setField = (field, value) => {
        setNotice(null)
        setFieldDraft(previous => ({ ...previous, [field]: value }))
      }
      const setPresetText = value => {
        setNotice(null)
        setTextDraft(previous => ({ ...previous, [selectedId]: value }))
      }
      const modelChanged = MODEL_ROLE_IDS.some(role => hasOwn(modelDraft, role) && !sameModelSelection(modelDraft[role], baseline.models[role]))
      const hasChanges = selectedId !== baseline.selected || Object.keys(textDraft).length > 0 || addedPresets.length > 0 || Object.keys(fieldDraft).length > 0 || modelChanged

      const buildOps = () => {
        const ops = []
        if (selectedId !== baseline.selected) ops.push({ op: 'set', path: ['personaPreset'], value: selectedId })
        for (const id of BUILTIN_IDS) {
          if (!hasOwn(textDraft, id)) continue
          const cleaned = validatePresetText(textDraft[id])
          const before = baseline.all.find(item => item.id === id)?.text ?? ''
          if (cleaned !== before) ops.push({ op: 'set', path: [BUILTIN_FIELDS[id]], value: cleaned })
        }
        let customChanged = addedPresets.length > 0
        const finalCustom = []
        for (const preset of baseline.custom) {
          let text = preset.text
          if (hasOwn(textDraft, preset.id)) {
            const cleaned = validatePresetText(textDraft[preset.id])
            if (cleaned !== preset.text) customChanged = true
            text = cleaned
          }
          finalCustom.push({ id: preset.id, name: preset.name, text })
        }
        for (const preset of addedPresets) {
          finalCustom.push({ id: preset.id, name: preset.name, text: validatePresetText(textOfPreset(preset.id)) })
        }
        if (finalCustom.length > PERSONA_LIMITS.customPresets) throw new Error('最多 20 个新增预设。')
        const names = new Set(BUILTIN_IDS.map(id => BUILTIN_NAMES[id].toLowerCase()))
        for (const preset of finalCustom) {
          const nameKey = preset.name.trim().toLowerCase()
          if (names.has(nameKey)) throw new Error('预设名称不能重复。')
          names.add(nameKey)
        }
        if (customChanged) ops.push({ op: 'set', path: ['personaCustomPresets'], value: finalCustom })
        for (const field of ['personaVerbosity', 'personaEmoji']) {
          if (!hasOwn(fieldDraft, field)) continue
          const base = field === 'personaVerbosity' ? baseline.verbosity : baseline.emoji
          if (fieldDraft[field] !== base) ops.push({ op: 'set', path: [field], value: fieldDraft[field] })
        }
        if (hasOwn(fieldDraft, 'personaCustomInstructions')) {
          const cleaned = validateCustomInstructions(fieldDraft.personaCustomInstructions)
          if (cleaned !== baseline.customInstructions) ops.push({ op: 'set', path: ['personaCustomInstructions'], value: cleaned })
        }
        if (hasOwn(fieldDraft, 'supervisorApprovalRouting') && fieldDraft.supervisorApprovalRouting !== baseline.approvalRouting) {
          ops.push({ op: 'set', path: ['supervisorApprovalRouting'], value: fieldDraft.supervisorApprovalRouting === true })
        }
        if (hasOwn(fieldDraft, 'workerPermission')) {
          const value = String(fieldDraft.workerPermission ?? '')
          if (!WORKER_PERMISSION_MODES.includes(value)) throw new Error('工作会话权限选项无效，请重新选择。')
          if (value !== baseline.workerPermission) {
            if (permissionCatalog.status === 'ready' && value !== 'inherit' && !permissionCatalog.options.some(option => option.value === value)) {
              throw new Error('所选权限预设当前不可用，请重新选择或继承 DSH 默认。')
            }
            ops.push({ op: 'set', path: ['workerPermission'], value })
          }
        }
        if (hasOwn(fieldDraft, 'supervisorAuthority')) {
          const value = String(fieldDraft.supervisorAuthority ?? '')
          if (!SUPERVISOR_AUTHORITIES.includes(value)) throw new Error('主管模式选项无效，请重新选择。')
          if (value !== baseline.supervisorAuthority) ops.push({ op: 'set', path: ['supervisorAuthority'], value })
        }
        if (hasOwn(fieldDraft, 'supervisorContextLimit')) {
          const raw = String(fieldDraft.supervisorContextLimit ?? '').trim()
          const value = raw === '' ? 0 : Number(raw)
          if (!Number.isInteger(value) || (value !== 0 && (value < MIN_SUPERVISOR_CONTEXT_LIMIT || value > MAX_SUPERVISOR_CONTEXT_LIMIT))) {
            throw new Error(`上下文提前压缩阈值需为 0（关闭）或 ${MIN_SUPERVISOR_CONTEXT_LIMIT}–${MAX_SUPERVISOR_CONTEXT_LIMIT} 的整数 DSH 估算 tokens。`)
          }
          if (value !== baseline.supervisorContextLimit) ops.push({ op: 'set', path: ['supervisorContextLimit'], value })
        }
        if (hasOwn(fieldDraft, 'handoffReminder') && fieldDraft.handoffReminder !== baseline.handoffReminder) {
          ops.push({ op: 'set', path: ['handoffReminder'], value: fieldDraft.handoffReminder === true })
        }
        if (hasOwn(fieldDraft, 'proactiveReminder') && fieldDraft.proactiveReminder !== baseline.proactiveReminder) {
          ops.push({ op: 'set', path: ['proactiveReminder'], value: fieldDraft.proactiveReminder === true })
        }
        if (hasOwn(fieldDraft, 'reportNotification') && fieldDraft.reportNotification !== baseline.reportNotification) {
          ops.push({ op: 'set', path: ['reportNotification'], value: fieldDraft.reportNotification === true })
        }
        if (hasOwn(fieldDraft, 'messageNotification') && fieldDraft.messageNotification !== baseline.messageNotification) {
          ops.push({ op: 'set', path: ['messageNotification'], value: fieldDraft.messageNotification === true })
        }
        if (hasOwn(fieldDraft, 'approvalNotification') && fieldDraft.approvalNotification !== baseline.approvalNotification) {
          ops.push({ op: 'set', path: ['approvalNotification'], value: fieldDraft.approvalNotification === true })
        }
        if (hasOwn(fieldDraft, 'restartCoordinator') && fieldDraft.restartCoordinator !== baseline.restartCoordinator) {
          ops.push({ op: 'set', path: ['restartCoordinator'], value: fieldDraft.restartCoordinator === true })
        }
        if (hasOwn(fieldDraft, 'restartForceAfterIdle') && fieldDraft.restartForceAfterIdle !== baseline.restartForceAfterIdle) {
          ops.push({ op: 'set', path: ['restartForceAfterIdle'], value: fieldDraft.restartForceAfterIdle === true })
        }
        if (hasOwn(fieldDraft, 'restartWindowMinutes')) {
          const raw = String(fieldDraft.restartWindowMinutes ?? '').trim()
          const value = Number(raw)
          if (!Number.isInteger(value) || value < MIN_RESTART_WINDOW_MINUTES || value > MAX_RESTART_WINDOW_MINUTES) {
            throw new Error(`重启等待窗口需为 ${MIN_RESTART_WINDOW_MINUTES}–${MAX_RESTART_WINDOW_MINUTES} 的整数分钟。`)
          }
          if (value !== baseline.restartWindowMinutes) ops.push({ op: 'set', path: ['restartWindowMinutes'], value })
        }
        for (const role of MODEL_ROLE_IDS) {
          if (!hasOwn(modelDraft, role)) continue
          const next = modelDraft[role]
          if (sameModelSelection(next, baseline.models[role])) continue
          const field = MODEL_FIELDS[role]
          if (next === null) {
            ops.push({ op: 'unset', path: [field] })
            continue
          }
          const provider = String(next?.provider ?? '').trim()
          const model = String(next?.model ?? '').trim()
          const reasoningEffort = String(next?.reasoningEffort ?? '').trim()
          if (provider === '' || model === '') throw new Error('请选择完整的提供方和模型，或改回继承 DSH 默认。')
          if (modelCatalog.status === 'ready') {
            const group = modelCatalog.providers.find(item => item.id === provider)
            const info = group?.models.find(item => item.id === model)
            if (!group) throw new Error('所选提供方不在当前 DSH 模型目录中，请重新选择或改回继承。')
            if (!info) throw new Error('所选模型不在当前 DSH 模型目录中，请重新选择或改回继承。')
            if (reasoningEffort !== '' && !(info.efforts ?? []).some(effort => effort.id === reasoningEffort)) {
              throw new Error('所选推理档位不在当前模型选项中，请重新选择。')
            }
          }
          ops.push({
            op: 'set',
            path: [field],
            value: { provider, model, ...(reasoningEffort === '' ? {} : { reasoningEffort }) },
          })
        }
        return ops
      }

      const submit = (ops) => {
        const currentForm = formBridge.form
        if (!writable || !currentForm || typeof currentForm.mutate !== 'function') return Promise.resolve(false)
        if (ops.length === 0) {
          setNotice({ kind: 'info', text: '没有改动。' })
          return Promise.resolve(false)
        }
        setBusy(true)
        setNotice({ kind: 'info', text: '保存中…' })
        const current = currentForm.getSnapshot()
        return Promise.resolve()
          .then(() => currentForm.mutate(ops, current?.revision))
          .then(ok => {
            setBusy(false)
            if (ok === true) {
              setTextDraft({})
              setFieldDraft({})
              setModelDraft({})
              setAddedPresets([])
              setAddOpen(false)
              setAddName('')
              setAddText('')
              setNotice({ kind: 'ok', text: '已保存，下一次请求生效。' })
            } else {
              setNotice({ kind: 'error', text: '保存被拒绝，请检查输入。' })
            }
            return ok
          })
          .catch(error => {
            setBusy(false)
            setNotice({ kind: 'error', text: `保存失败：${error?.message ?? String(error)}` })
            return false
          })
      }

      const save = () => {
        try {
          return submit(buildOps())
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
          return Promise.resolve(false)
        }
      }

      const resetDefaults = () => {
        setNotice({ kind: 'info', text: '已填入内置默认文本，保存后生效；其他设置不变。' })
        setTextDraft(previous => {
          const next = { ...previous }
          for (const id of BUILTIN_IDS) next[id] = BUILTIN_DEFAULT_TEXTS[id]
          return next
        })
      }

      const addPreset = () => {
        try {
          if (baseline.custom.length + addedPresets.length >= PERSONA_LIMITS.customPresets) throw new Error('最多 20 个新增预设。')
          const name = validatePresetName(addName)
          const text = validatePresetText(addText)
          const names = new Set(BUILTIN_IDS.map(id => BUILTIN_NAMES[id].toLowerCase()))
          for (const preset of baseline.custom) names.add(preset.name.trim().toLowerCase())
          for (const preset of addedPresets) names.add(preset.name.trim().toLowerCase())
          if (names.has(name.toLowerCase())) throw new Error('预设名称不能重复。')
          let id
          do {
            id = `custom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
          } while (allPresets.some(item => item.id === id))
          setAddedPresets(previous => [...previous, { id, name, text }])
          setSelectedOverride(id)
          setAddOpen(false)
          setAddName('')
          setAddText('')
          setNotice({ kind: 'info', text: '已添加，保存后生效。' })
        } catch (error) {
          setNotice({ kind: 'error', text: error.message })
        }
      }

      const fieldRow = (label, control) => h('label', { className: 'dsh-sup-field', key: label },
        h('span', { className: 'dsh-sup-label' }, label),
        control,
      )
      const settingsCard = (title, description, content, options = {}) => h('section', {
        className: `dsh-sup-card${options.className ? ` ${options.className}` : ''}`,
        key: options.key ?? title,
      },
        h('div', { className: 'dsh-sup-card-head' },
          h('div', { className: 'dsh-sup-card-heading' },
            h('h4', { className: 'dsh-sup-card-title' }, title),
            description ? h('p', { className: 'dsh-sup-card-desc' }, description) : null,
          ),
          options.action ?? null,
        ),
        h('div', { className: 'dsh-sup-card-body' }, content),
      )
      const toggleRow = (label, hint, control, options = {}) => h('label', { className: 'dsh-sup-toggle' },
        h('span', { className: 'dsh-sup-toggle-copy' },
          h('span', { className: 'dsh-sup-toggle-title' }, label),
          hint ? h('span', { className: `dsh-sup-toggle-desc${options.danger ? ' dsh-sup-danger' : ''}` }, hint) : null,
        ),
        control,
      )
      const textInput = (value, placeholder, maxLength, onChange, options = {}) => h('input', {
        type: options.type || 'text',
        inputMode: options.inputMode,
        step: options.step,
        min: options.min,
        max: options.max,
        value,
        placeholder,
        maxLength,
        disabled: !writable || busy,
        onChange: event => onChange(event.target.value),
      })
      const textArea = (value, rows, maxLength, onChange, placeholder) => h('textarea', {
        value,
        rows,
        maxLength,
        placeholder,
        disabled: !writable || busy,
        onChange: event => onChange(event.target.value),
      })
      const select = (value, options, onChange) => h('select', {
        value,
        disabled: !writable || busy,
        onChange: event => onChange(event.target.value),
      }, options.map(([optionValue, label]) => h('option', { key: optionValue, value: optionValue }, label)))
      const presetOptions = allPresets.map(preset => [preset.id, preset.name])
      const providerLabel = provider => provider.name && provider.name !== provider.id
        ? `${provider.name}（${provider.id}）`
        : provider.id
      const modelLabel = model => model.name && model.name !== model.id
        ? `${model.name}（${model.id}）`
        : model.id
      const modelCatalogHint = (() => {
        if (modelCatalog.status === 'loading') return '正在读取 DSH 模型目录…'
        if (modelCatalog.status === 'error') return modelCatalog.error || '无法读取 DSH 模型目录；可保持继承 DSH 默认。'
        if (modelCatalog.providers.length === 0) return 'DSH 当前没有可用模型目录；可保持继承 DSH 默认。'
        if (modelCatalog.failures.length > 0) return '部分提供方的模型目录读取失败，未在选项中显示。'
        return ''
      })()
      const inheritModelLabel = '继承 DSH 默认'
      const modelGroup = role => {
        const current = modelValue(role)
        const providerId = current?.provider ?? ''
        const group = modelCatalog.providers.find(item => item.id === providerId)
        const providerOptions = [['', inheritModelLabel]]
        for (const provider of modelCatalog.providers) providerOptions.push([provider.id, providerLabel(provider)])
        if (providerId !== '' && !modelCatalog.providers.some(provider => provider.id === providerId)) {
          providerOptions.push([providerId, `${providerId}（当前配置，不在目录）`])
        }
        const catalogModels = group?.models ?? []
        const modelOptions = catalogModels.map(model => [model.id, modelLabel(model)])
        if (current && !catalogModels.some(model => model.id === current.model)) {
          modelOptions.push([current.model, `${current.model}（当前配置，不在目录）`])
        }
        if (modelOptions.length === 0) modelOptions.push(['', '继承 DSH 默认'])
        const modelInfo = catalogModels.find(model => model.id === current?.model)
        const effortOptions = [['', '默认（模型决定）']]
        for (const effort of modelInfo?.efforts ?? []) effortOptions.push([effort.id, effort.name || effort.id])
        if (current?.reasoningEffort && !effortOptions.some(([value]) => value === current.reasoningEffort)) {
          effortOptions.push([current.reasoningEffort, `${current.reasoningEffort}（当前配置）`])
        }
        const missingModel = modelCatalog.status === 'ready' && current && (
          !modelCatalog.providers.some(provider => provider.id === providerId) ||
          !catalogModels.some(model => model.id === current.model)
        )
        const pickProvider = value => {
          if (value === '') { updateModelDraft(role, null); return }
          const picked = modelCatalog.providers.find(provider => provider.id === value)
          const models = picked?.models ?? []
          if (current && current.provider === value && (models.length === 0 || models.some(model => model.id === current.model))) {
            updateModelDraft(role, current)
            return
          }
          if (models.length > 0) updateModelDraft(role, { provider: value, model: models[0].id })
        }
        const pickModel = value => {
          if (!current || value === '') return
          const info = catalogModels.find(model => model.id === value)
          const keepEffort = current.reasoningEffort && (info?.efforts ?? []).some(effort => effort.id === current.reasoningEffort)
          updateModelDraft(role, {
            provider: current.provider,
            model: value,
            ...(keepEffort ? { reasoningEffort: current.reasoningEffort } : {}),
          })
        }
        const pickEffort = value => {
          if (!current) return
          updateModelDraft(role, {
            provider: current.provider,
            model: current.model,
            ...(value === '' ? {} : { reasoningEffort: value }),
          })
        }
        const providerSelect = select(providerId, providerOptions, pickProvider)
        const modelSelect = select(current?.model ?? '', modelOptions, pickModel)
        const effortSelect = select(current?.reasoningEffort ?? '', effortOptions, pickEffort)
        providerSelect.props.disabled = !writable || busy || (modelCatalog.status !== 'ready' && !current)
        modelSelect.props.disabled = !writable || busy || !current || modelCatalog.status !== 'ready' || catalogModels.length === 0
        effortSelect.props.disabled = !writable || busy || !current || modelCatalog.status !== 'ready' || (modelInfo?.efforts?.length ?? 0) === 0
        return h('div', { key: `${role}-model`, className: 'dsh-sup-model-card' },
          h('p', { className: 'dsh-sup-subhead' }, MODEL_ROLE_NAMES[role]),
          missingModel ? h('p', { className: 'dsh-sup-muted dsh-sup-hint' }, '当前配置的模型不在 DSH 模型目录中，可能无法使用；可改回继承 DSH 默认。') : null,
          fieldRow('提供方', providerSelect),
          fieldRow('模型', modelSelect),
          fieldRow('推理档位', effortSelect),
        )
      }
      const approvalHint = supervisorAuthority === 'readonly'
        ? '主管当前为只读顾问模式：审批由 DSH 原生用户确认处理；切回可动手后此开关生效。'
        : '开启时受管工作会话的审批先转给主管；关闭后由 DSH 原生确认流处理。'
      const approvalControl = h('div', { className: 'dsh-sup-panel' },
        toggleRow('主管审批', approvalHint, h('input', {
          type: 'checkbox',
          checked: approvalRouting,
          disabled: !writable || busy,
          onChange: event => setField('supervisorApprovalRouting', event.target.checked),
        })),
      )
      const modelPanel = h('div', { className: 'dsh-sup-panel' },
        h('p', { className: 'dsh-sup-subhead' }, '模型'),
        h('p', { className: 'dsh-sup-muted dsh-sup-hint' }, '固定选择会同时存为 DSH 默认模型；继承不会主动切换，切回继承也不会自动还原当前模型。'),
        modelCatalog.default ? h('p', { className: 'dsh-sup-muted dsh-sup-hint' }, `当前 DSH 默认：${modelSelectionText(modelCatalog.default)}`) : null,
        modelCatalogHint !== '' ? h('div', { className: 'dsh-sup-inline' },
          h('span', { className: 'dsh-sup-muted' }, modelCatalogHint),
          modelCatalog.status === 'error' ? h('button', {
            type: 'button',
            className: 'dsh-sup-button dsh-sup-link',
            disabled: !writable || busy,
            onClick: retryModelCatalog,
          }, '重试') : null,
        ) : null,
        h('div', { className: 'dsh-sup-model-grid' },
          modelGroup('supervisor'),
          modelGroup('worker'),
        ),
      )
      const permissionOptions = [['inherit', '继承 DSH 默认']]
      if (permissionCatalog.status === 'ready') {
        for (const mode of ['read-only', 'workspace-write', 'auto', 'danger-full-access']) {
          if (permissionCatalog.options.some(option => option.value === mode)) {
            permissionOptions.push([mode, WORKER_PERMISSION_LABELS[mode]])
          }
        }
        if (workerPermission !== 'inherit' && !permissionOptions.some(([value]) => value === workerPermission)) {
          permissionOptions.push([workerPermission, `${WORKER_PERMISSION_LABELS[workerPermission] || workerPermission}（当前配置，DSH 不可用）`])
        }
      } else if (workerPermission !== 'inherit') {
        permissionOptions.push([workerPermission, `${WORKER_PERMISSION_LABELS[workerPermission] || workerPermission}（当前配置）`])
      }
      const permissionUnsupported = permissionCatalog.status === 'ready'
        && workerPermission !== 'inherit'
        && !permissionCatalog.options.some(option => option.value === workerPermission)
      const permissionCatalogHint = permissionCatalog.status === 'loading'
        ? '正在读取 DSH 权限目录…'
        : (permissionCatalog.status === 'error' ? (permissionCatalog.error || '无法读取 DSH 权限目录；可使用继承 DSH 默认。') : '')
      const permissionPanel = h('div', { className: 'dsh-sup-panel' },
        fieldRow('工作会话权限', select(workerPermission, permissionOptions, value => setField('workerPermission', value))),
        h('p', { className: 'dsh-sup-muted dsh-sup-hint' }, '仅用于新建受管工作会话，不会改动已有会话。'),
        permissionCatalogHint !== '' ? h('div', { className: 'dsh-sup-inline' },
          h('span', { className: 'dsh-sup-muted' }, permissionCatalogHint),
          permissionCatalog.status === 'error' ? h('button', {
            type: 'button',
            className: 'dsh-sup-button dsh-sup-link',
            disabled: !writable || busy,
            onClick: retryPermissionCatalog,
          }, '重试') : null,
        ) : null,
        permissionUnsupported ? h('p', { className: 'dsh-sup-muted dsh-sup-hint' }, `当前配置的「${WORKER_PERMISSION_LABELS[workerPermission] || workerPermission}」在 DSH 权限目录中不可用；新工作会话将保持 DSH 默认权限，不会假装已保护。`) : null,
        workerPermission === 'danger-full-access' ? h('p', { className: 'dsh-sup-danger dsh-sup-hint' }, '危险：完全访问会关闭沙箱限制并免除审批，自动审查也不再兜底；仅在你明确需要时选择。') : null,
        h('div', { className: 'dsh-sup-divider' }),
        fieldRow('主管模式', select(supervisorAuthority, [
          ['full', '可动手（默认）'],
          ['readonly', '只读顾问'],
        ], value => setField('supervisorAuthority', value))),
        h('p', { className: 'dsh-sup-muted dsh-sup-hint' }, '可动手可派活、写记忆并处理审批；只读顾问仅可查看名册。此设置只能在这里切换。'),
      )
      const contextPanel = h('div', { className: 'dsh-sup-panel' },
        fieldRow('提前压缩阈值（DSH 估算 tokens）', textInput(supervisorContextLimit, '300000（0 关闭）', undefined, value => setField('supervisorContextLimit', value), {
          type: 'number', inputMode: 'numeric', step: '1000', min: '0', max: '2000000',
        })),
        h('p', { className: 'dsh-sup-muted dsh-sup-hint' }, '按 DSH 的 chars/4 启发式估算，不是真实 BPE/计费 tokens（中文会偏低）。仅用于空闲时提前压缩，不是硬上限；模型窗口较小时会自动降低阈值。0 或留空仅关闭本提前压缩，内置自动压缩仍保留；服务不可用时记录告警并跳过。'),
      )
      const reminderControl = h('div', { className: 'dsh-sup-panel' },
        toggleRow('交接卡提醒', '有工作会话回报晚于交接卡时，在 supervisor_catalog 顶部显示只读提醒；不会自动修改交接卡或台账。', h('input', {
          type: 'checkbox',
          checked: handoffReminder === true,
          disabled: !writable || busy,
          onChange: event => setField('handoffReminder', event.target.checked),
        })),
        toggleRow('主动提醒', '默认关闭，需先开启交接卡提醒。定时检查待补交接卡的回报，仅向主管会话发送提醒；同一项 6 小时内不重复，每日最多 3 次，22:00–08:00 不提醒。', h('input', {
          type: 'checkbox',
          checked: proactiveReminder === true,
          disabled: !writable || busy,
          onChange: event => setField('proactiveReminder', event.target.checked),
        })),
        toggleRow('回报通知卡', '默认关闭。开启后，工作会话回报以 DSH 通知卡展示；不可用时自动回退原消息通道。', h('input', {
          type: 'checkbox',
          checked: reportNotification === true,
          disabled: !writable || busy,
          onChange: event => setField('reportNotification', event.target.checked),
        })),
        toggleRow('消息通知卡', '默认开启。主管发给工作会话的消息以 DSH 通知卡展示，正文保留 [Supervisor message] 前缀；不可用时自动回退普通消息。', h('input', {
          type: 'checkbox',
          checked: messageNotification !== false,
          disabled: !writable || busy,
          onChange: event => setField('messageNotification', event.target.checked),
        })),
        toggleRow('审批通知卡', '默认开启。工作会话的审批请求以 DSH 通知卡展示完整内容；不可用时自动回退普通消息。', h('input', {
          type: 'checkbox',
          checked: approvalNotification !== false,
          disabled: !writable || busy,
          onChange: event => setField('approvalNotification', event.target.checked),
        })),
      )
      const restartControl = h('div', { className: 'dsh-sup-panel' },
        toggleRow('允许主管安排重启', '默认关闭。开启后，主管可在全机稳定空闲时准备重启；默认仍需你手动退出 DSH，插件不会强杀或代点。关闭会立即撤销待执行安排。', h('input', {
          type: 'checkbox',
          checked: restartCoordinator === true,
          disabled: !writable || busy,
          onChange: event => {
            const checked = event.target.checked
            setField('restartCoordinator', checked)
            if (!checked) setField('restartForceAfterIdle', false)
          },
        })),
        fieldRow('等待窗口（分钟）', textInput(restartWindowMinutes, '15（5–60）', undefined, value => setField('restartWindowMinutes', value), {
          type: 'number', inputMode: 'numeric', step: '1', min: String(MIN_RESTART_WINDOW_MINUTES), max: String(MAX_RESTART_WINDOW_MINUTES),
        })),
        h('p', { className: 'dsh-sup-muted dsh-sup-hint' }, '等待你退出 DSH 的时限，范围 5–60 分钟；到期自动失效且不拉起。'),
        toggleRow('允许空闲后自动结束并重开 DSH', '默认关闭，仅在开启「允许主管安排重启」时可用。主管完成回合且所有会话持续稳定空闲约 5 秒后，自动结束并重开 DSH；非优雅退出可能丢失未落盘内容。强杀开始后无法取消，失败需手动重开。', h('input', {
          type: 'checkbox',
          checked: restartForceAfterIdle === true,
          disabled: !writable || busy || restartCoordinator !== true,
          onChange: event => setField('restartForceAfterIdle', event.target.checked),
        }), { danger: true }),
      )

      const hero = h('header', { className: 'dsh-sup-hero' },
        h('div', { className: 'dsh-sup-hero-main' },
          h('div', { className: 'dsh-sup-hero-top' },
            h('h3', null, '主管设置'),
            h('span', { className: 'dsh-sup-version' }, `v${SUPERVISOR_VERSION}`),
          ),
          h('p', { className: 'dsh-sup-hero-desc' }, '调整主管的表达方式、模型、权限与运行设置。保存后在下一次请求生效。'),
        ),
      )
      if (!form) {
        return h('section', { className: 'dsh-supervisor-settings' },
          h('style', null, SUPERVISOR_CARD_CSS),
          hero,
          h('p', { className: 'dsh-sup-muted' }, '配置尚未就绪。'),
        )
      }

      const canSave = writable && !busy && hasChanges
      const personaCard = settingsCard('人格与表达', '选择回复风格与篇幅，或编写自己的预设。', [
          fieldRow('预设', h('div', { className: 'dsh-sup-row' },
            select(selectedId, presetOptions, value => { setNotice(null); setSelectedOverride(value) }),
            h('button', {
              type: 'button',
              className: 'dsh-sup-button',
              disabled: !writable || busy,
              onClick: () => {
                setNotice(null)
                setAddOpen(open => !open)
                setAddName('')
                setAddText('')
              },
            }, '新增预设'),
          )),
          addOpen ? h('div', { className: 'dsh-sup-add' },
            fieldRow('新预设名称', textInput(addName, '预设名称', PERSONA_LIMITS.presetName, value => { setNotice(null); setAddName(value) })),
            fieldRow('新预设内容', textArea(addText, 4, PERSONA_LIMITS.presetText, value => { setNotice(null); setAddText(value) }, '预设文本')),
            h('div', { className: 'dsh-sup-actions' },
              h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-primary', disabled: !writable || busy, onClick: addPreset }, '添加'),
              h('button', {
                type: 'button',
                className: 'dsh-sup-button',
                disabled: !writable || busy,
                onClick: () => { setAddOpen(false); setAddName(''); setAddText(''); setNotice(null) },
              }, '取消'),
            ),
          ) : null,
          fieldRow('预设内容', textArea(currentPresetText, 9, PERSONA_LIMITS.presetText, setPresetText)),
          h('div', { className: 'dsh-sup-form-grid' },
            fieldRow('简洁度', select(verbosity, [
              ['concise', '简洁'],
              ['balanced', '均衡'],
              ['detailed', '详细'],
            ], value => setField('personaVerbosity', value))),
            fieldRow('表情', select(emoji, [
              ['default', '默认'],
              ['off', '关闭'],
              ['sparing', '少用'],
              ['expressive', '常用'],
            ], value => setField('personaEmoji', value))),
          ),
          fieldRow('自定义指令', textArea(customInstructions, 3, PERSONA_LIMITS.customInstructions, value => setField('personaCustomInstructions', value))),
      ])
      const modelCard = settingsCard('模型与审批', '选择主管与工作会话使用的模型，并设置审批转呈。', [
        approvalControl,
        h('div', { className: 'dsh-sup-divider' }),
        modelPanel,
      ])
      const contextCard = settingsCard('上下文', '控制主管在空闲时提前压缩上下文的时机。', contextPanel)
      const reminderCard = settingsCard('提醒与通知', '管理交接卡提醒与 DSH 通知卡。', reminderControl)
      const restartCard = settingsCard('重启协调', '按需允许主管安排重启与自动重开；默认关闭。', restartControl)
      const permissionCard = settingsCard('权限与主管模式', '设置新建工作会话的默认权限，以及主管的操作范围。', permissionPanel)
      const actionBar = h('div', { className: 'dsh-sup-actionbar' },
        h('button', { type: 'button', className: 'dsh-sup-button dsh-sup-primary', disabled: !canSave, onClick: save }, busy ? '保存中…' : '保存'),
        h('button', { type: 'button', className: 'dsh-sup-button', disabled: !writable || busy, onClick: resetDefaults }, '恢复默认'),
        notice ? h('p', { role: 'status', className: `dsh-sup-status${notice.kind === 'error' ? ' dsh-sup-error' : ''}` }, notice.text) : null,
      )
      return h('section', { className: 'dsh-supervisor-settings' },
        h('style', null, SUPERVISOR_CARD_CSS),
        hero,
        snapshot?.status === 'loading' ? h('p', { className: 'dsh-sup-muted' }, '正在加载…') : null,
        snapshot?.status === 'unavailable' ? h('p', { className: 'dsh-sup-muted' }, '配置不可用。') : null,
        ready ? h('div', null,
          personaCard,
          modelCard,
          contextCard,
          reminderCard,
          restartCard,
          h(MemoryManagerPanel),
          permissionCard,
          h('details', { className: 'dsh-sup-card dsh-sup-diagnostics' },
            h('summary', null, '运行诊断'),
            h('div', { className: 'dsh-sup-diagnostics-body' },
            h('p', { className: 'dsh-sup-muted dsh-sup-hint' }, '查看有界本地诊断摘要（只显示事件、错误码与计数，不含消息正文或凭据）。'),
            h('div', { className: 'dsh-sup-actions' },
              h('button', { type: 'button', className: 'dsh-sup-button', disabled: !writable || diagnosticsBusy, onClick: () => { void loadDiagnostics() } }, diagnosticsBusy ? '读取中…' : '刷新诊断'),
            ),
            diagnosticsError ? h('p', { className: 'dsh-sup-error' }, diagnosticsError) : null,
            diagnosticsSummary ? h('div', { className: 'dsh-sup-memory-text' },
              [
                `诊断文件：${diagnosticsSummary.available ? 'diagnostics.jsonl' : '暂无诊断记录'}（${Number(diagnosticsSummary.lines) || 0} 行，${Number(diagnosticsSummary.bytes) || 0} 字节${diagnosticsSummary.rotated ? '，已有 .bak 轮转' : ''}）`,
                ...(Array.isArray(diagnosticsSummary.recent) ? diagnosticsSummary.recent.slice(-6) : []).map(entry => [
                  entry?.at ?? '',
                  `[${entry?.level ?? 'info'}]`,
                  entry?.event ?? '',
                  entry?.errorCode ? `error=${entry.errorCode}` : '',
                  entry?.operation ? `op=${entry.operation}` : '',
                ].filter(Boolean).join(' ')),
              ].join('\n'),
            ) : null,
            ),
          ),
          writable ? null : h('p', { className: 'dsh-sup-readonly' }, '当前为只读。'),
          actionBar,
        ) : null,
      )
    }


    return {
      inject: ['slots', 'uiWorkspace'],
      memoryPanel: MemoryManagerPanel,
      apply(ctx) {
        ctx.inject(['configForms'], (c) => {
          try {
            c.effect(() => {
              const forms = c?.configForms
              if (typeof forms?.get !== 'function') return undefined
              const form = forms.get(resolveFormNamespace(forms))
              const off = typeof form?.subscribe === 'function' ? form.subscribe(() => formBridge.notify()) : undefined
              formBridge.set(form)
              return () => {
                try { off?.() } catch {}
                formBridge.set(undefined)
              }
            }, 'supervisor: persona config form')
          } catch (error) {
            console.warn('[dsh-supervisor-lite] 无法接入人格配置表单：', error)
          }
        })
        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: 'dsh-supervisor-lite',
        }, PersonaConfigCard))
        // Native settings sidebar entry. slots.inject is a no-op when a
        // stripped-down Web build does not provide this slot; the plugin-page
        // config entry above stays available in every build.
        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'dsh-supervisor-lite',
          order: 55,
          label: '主管设置',
        }, PersonaConfigCard))
        ctx.slots.inject('sidebar.session.row.trailing', () => ctx.slots.register({
          name: 'sidebar.session.row.trailing',
          id: 'supervisor-tag',
          order: 20,
        }, SidebarTag))
        ctx.slots.inject('conversation.session.header.utilities', () => {
          const offTag = ctx.slots.register({
            name: 'conversation.session.header.utilities',
            id: 'supervisor-tag',
            order: 30,
          }, HeaderTag)
          const offApproval = ctx.slots.register({
            name: 'conversation.session.header.utilities',
            id: 'supervisor-approval',
            order: 31,
          }, HeaderApprovalControl)
          return () => {
            try { offTag?.() } catch {}
            try { offApproval?.() } catch {}
          }
        })

        // A permanent navigation entry opens the canonical supervisor Session.
        // The supervisor Session is blank until the first message, and DSH
        // hides blank Sessions from the Workspace tree; this entry is the
        // discoverable hand-off instead of seeding an artificial model turn.
        function SupervisorLauncher() {
          const snapshot = useTags()
          const [status, setStatus] = React.useState('正在打开主管会话…')
          React.useEffect(() => {
            if (!snapshot.loaded) {
              void refresh()
              return
            }
            if (!store.supervisorId) {
              setStatus('没有找到主管会话。请确认主管插件已启用，然后在插件页重新加载本页。')
              return
            }
            try {
              setStatus('正在打开主管会话…')
              ctx.uiWorkspace.openSession(store.supervisorId)
            } catch (error) {
              setStatus(`无法打开主管会话：${error && error.message ? error.message : String(error)}`)
            }
          }, [snapshot.loaded, snapshot.rev])
          return h('div', {
            style: { padding: '28px 24px', color: 'var(--dsw-alias-label-secondary, #667085)', fontSize: 13, lineHeight: 1.6 },
          }, status)
        }

        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main',
          key: 'supervisor',
        }, SupervisorLauncher))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist',
          id: 'supervisor',
          order: -10,
          label: '主管',
        }, SupervisorIcon))
      },
    }
  },
})
