const clean = (value, max) => String(value ?? '').trim().slice(0, max)
const dateOnly = value => {
  const raw = clean(value, 80)
  if (!raw) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const parsed = new Date(raw + 'T00:00:00.000Z')
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === raw) return raw
    return ''
  }
  const parsed = new Date(raw)
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : ''
}
const asBoolean = value => value === true || value === 'true' || value === 1 || value === '1'

export function lifecycleInput(value = {}) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  return {
    effectiveDate: dateOnly(raw.effectiveDate),
    supersedes: clean(raw.supersedes, 300),
    supersededBy: clean(raw.supersededBy, 300),
    correctionNote: clean(raw.correctionNote, 2000),
    insufficient: asBoolean(raw.insufficient),
    readOnly: asBoolean(raw.readOnly),
    withdrawn: asBoolean(raw.withdrawn),
  }
}

export function lifecycleFromMetadata(metadata = {}) {
  const meta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? metadata : {}
  const raw = meta.lifecycle && typeof meta.lifecycle === 'object' && !Array.isArray(meta.lifecycle) ? meta.lifecycle : {}
  const merged = {
    ...raw,
    withdrawn: asBoolean(meta.withdrawn) || asBoolean(meta.announcement?.withdrawn) || asBoolean(raw.withdrawn),
  }
  return lifecycleInput(merged)
}

export function mergeKnowledgeLifecycle(metadata = {}, patch = {}) {
  const meta = metadata && typeof metadata === 'object' && !Array.isArray(metadata) ? { ...metadata } : {}
  const current = lifecycleFromMetadata(meta)
  const next = { ...current }
  for (const key of ['effectiveDate', 'supersedes', 'supersededBy', 'correctionNote', 'insufficient', 'readOnly', 'withdrawn']) {
    if (patch[key] !== undefined) next[key] = patch[key]
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'effectiveDate')) {
    const normalized = dateOnly(patch.effectiveDate)
    if (patch.effectiveDate && !normalized)
      throw Object.assign(new Error('生效日期格式无效：' + String(patch.effectiveDate).slice(0, 80)),
        { code: 'invalid_field', field: 'effectiveDate' })
    next.effectiveDate = normalized
  }
  meta.lifecycle = { ...next }
  if (next.withdrawn) meta.withdrawn = true
  else if (patch.withdrawn === false) delete meta.withdrawn
  return meta
}

export function knowledgeLifecycle(metadata = {}, { at = new Date() } = {}) {
  const value = lifecycleFromMetadata(metadata)
  const now = at instanceof Date ? at : new Date(at)
  let state = 'current'
  let stateLabel = '当前'
  let usable = true
  let authoritative = true
  if (value.withdrawn) {
    state = 'withdrawn'; stateLabel = '已撤回'; usable = false; authoritative = false
  } else if (value.supersededBy) {
    state = 'superseded'; stateLabel = '已被取代'; usable = false; authoritative = false
  } else if (value.insufficient) {
    state = 'needs_check'; stateLabel = '待核'; usable = true; authoritative = false
  } else if (value.effectiveDate) {
    const effective = Date.parse(value.effectiveDate.length === 10 ? value.effectiveDate + 'T23:59:59.999Z' : value.effectiveDate)
    if (Number.isFinite(effective) && Number.isFinite(now.getTime()) && effective > now.getTime()) {
      state = 'scheduled'; stateLabel = '尚未生效'; usable = false; authoritative = false
    }
  }
  const labels = {
    current: value.effectiveDate ? '当前（生效于 ' + value.effectiveDate + '）' : '当前（未填生效日期）',
    withdrawn: '已撤回，不再用于回答',
    superseded: value.supersededBy ? '已被 ' + value.supersededBy + ' 取代' : '已被取代',
    needs_check: '资料不足，待核',
    scheduled: '尚未生效（' + value.effectiveDate + '）',
  }
  return {
    ...value,
    state,
    stateLabel: labels[state] || stateLabel,
    usable,
    authoritative,
  }
}

export function knowledgeLifecycleBlocked(lifecycle) {
  return !!lifecycle && (lifecycle.state === 'withdrawn' || lifecycle.state === 'superseded' || lifecycle.state === 'scheduled')
}
