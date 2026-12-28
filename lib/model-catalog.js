/**
 * Read-only projection of DSH's live LLM registry for the settings card.
 * Only provider/model/reasoning metadata is returned: never credentials,
 * adapter settings, headers, or provider secrets.
 */

function cleanString(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function failed(error) {
  return {
    ok: false,
    error: '无法读取 DSH 模型目录；可保持继承 DSH 默认。',
    default: null,
    providers: [],
    failures: [],
  }
}

function service(ctx, name) {
  try {
    const direct = ctx?.[name]
    if (direct !== undefined && direct !== null) return direct
  } catch {}
  try { return ctx?.get?.(name) } catch { return undefined }
}

function defaultSelection(ctx) {
  const raw = service(ctx, 'agentDefaultModel')?.currentSelection?.()
  if (!raw || typeof raw !== 'object') return null
  const provider = cleanString(raw.provider)
  const model = cleanString(raw.model)
  if (provider === '' || model === '') return null
  const reasoningEffort = cleanString(raw.reasoningEffort)
  return { provider, model, ...(reasoningEffort === '' ? {} : { reasoningEffort }) }
}

async function providerModels(llm, provider) {
  const listed = await llm.listModels(provider.id)
  if (!Array.isArray(listed)) return []
  const entries = await Promise.all(listed.map(async model => {
    const id = cleanString(model?.id)
    if (id === '') return null
    let efforts = []
    let defaultEffort = ''
    if (typeof llm.resolveModelInfo === 'function') {
      try {
        const resolved = await llm.resolveModelInfo(provider.id, id)
        const reasoning = resolved?.reasoning
        if (reasoning && Array.isArray(reasoning.efforts)) {
          const seen = new Set()
          efforts = reasoning.efforts.flatMap(effort => {
            const effortId = cleanString(effort?.id)
            if (effortId === '' || seen.has(effortId)) return []
            seen.add(effortId)
            return [{ id: effortId, name: cleanString(effort?.name) || effortId }]
          })
          defaultEffort = cleanString(reasoning.defaultEffort)
        }
      } catch {}
    }
    return {
      id,
      name: cleanString(model?.name) || id,
      efforts,
      ...(defaultEffort === '' ? {} : { defaultEffort }),
    }
  }))
  return entries.filter(Boolean)
}

export async function buildModelCatalog(ctx) {
  const llm = service(ctx, 'llm')
  if (!llm || typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    return failed(new Error('llm registry is unavailable'))
  }
  let declared = []
  try {
    declared = typeof llm.listConfigurableProviders === 'function'
      ? llm.listConfigurableProviders()
      : []
  } catch {}
  const declaredNames = new Map()
  for (const entry of Array.isArray(declared) ? declared : []) {
    const id = cleanString(entry?.provider)
    const name = cleanString(entry?.displayName)
    if (id !== '' && name !== '') declaredNames.set(id, name)
  }
  let registered
  try {
    registered = llm.listProviders()
  } catch (error) {
    return failed(error)
  }
  const results = await Promise.all((Array.isArray(registered) ? registered : []).map(async provider => {
    const id = cleanString(provider?.id)
    if (id === '') return null
    const name = declaredNames.get(id) || cleanString(provider?.name) || id
    try {
      const models = await providerModels(llm, { ...provider, id })
      if (models.length === 0) return { kind: 'failure', failure: { id, name, message: '没有可用模型' } }
      return { kind: 'group', group: { id, name, models } }
    } catch {
      return { kind: 'failure', failure: { id, name, message: '模型目录读取失败' } }
    }
  }))
  const settled = results.filter(Boolean)
  const providers = settled.flatMap(item => item.kind === 'group' ? [item.group] : [])
  const failures = settled.flatMap(item => item.kind === 'failure' ? [item.failure] : [])
  const result = { ok: true }
  try {
    result.default = defaultSelection(ctx)
  } catch {
    result.default = null
  }
  result.providers = providers
  result.failures = failures
  return result
}
