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
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key)
const objectValue = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}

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

export function metadataWithdrawalOverride(metadata = {}) {
  const meta = objectValue(metadata)
  if (hasOwn(meta, 'withdrawn')) return asBoolean(meta.withdrawn)
  const lifecycle = objectValue(meta.lifecycle)
  if (hasOwn(lifecycle, 'withdrawn')) return asBoolean(lifecycle.withdrawn)
  const announcement = objectValue(meta.announcement)
  if (hasOwn(announcement, 'withdrawn')) return asBoolean(announcement.withdrawn)
  return undefined
}

export function applyKnowledgeWithdrawal(metadata = {}, value) {
  const meta = { ...objectValue(metadata) }
  const withdrawn = asBoolean(value)
  if (withdrawn || hasOwn(meta, 'withdrawn')) meta.withdrawn = withdrawn
  if (hasOwn(meta, 'lifecycle') || withdrawn) {
    meta.lifecycle = { ...objectValue(meta.lifecycle), withdrawn }
  }
  if (hasOwn(meta, 'announcement') && meta.announcement && typeof meta.announcement === 'object'
    && !Array.isArray(meta.announcement)) {
    meta.announcement = { ...meta.announcement, withdrawn }
  }
  return meta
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
  if (hasOwn(patch, 'withdrawn')) return applyKnowledgeWithdrawal(meta, next.withdrawn)
  if (next.withdrawn) return applyKnowledgeWithdrawal(meta, true)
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
