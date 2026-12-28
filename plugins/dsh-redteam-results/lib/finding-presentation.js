// Read-only presentation model for findings. Nothing in this module mutates a
// finding, evaluates a target or calls a model. Legacy original values stay on
// the record; final grade comes only from an explicit human formal review.

import { createHash } from 'node:crypto'
import { redactSensitiveText } from './redaction.js';

export const FORMAL_SEVERITIES = ['critical', 'high', 'medium', 'low', 'none']
export const ORIGINAL_SEVERITIES = ['critical', 'high', 'medium', 'low', 'info']
export const FORMAL_SEVERITY_LABELS = { critical: '严重', high: '高危', medium: '中危', low: '低危', none: '无' }
export const ORIGINAL_SEVERITY_LABELS = { critical: '严重', high: '高危', medium: '中危', low: '低危', info: '信息' }
export const SOURCE_KINDS = ['formal', 'sample', 'unverified']
export const RECORD_TYPES = ['issue', 'info']
export const REVIEW_STATES = ['review', 'needs-grade', 'confirmed', 'excluded', 'fixed', 'unknown', 'info']
export const REVIEW_STATE_LABELS = {
  review: '待复核', 'needs-grade': '待定级', confirmed: '已确认',
  excluded: '已排除', fixed: '已修复', unknown: '状态待核', info: '信息记录',
}
export const REFERENCE_STATES = ['available', 'unresolved', 'missing', 'none', 'unknown']
export const FORMAL_SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'none', 'unrated', 'unknown']

const text = value => value === undefined || value === null ? '' : String(value)
const clean = value => redactSensitiveText(value);
const shaLike = value => text(value).trim()

function stripTrailingRepeats(value, suffix) {
  let out = value
  while (suffix && out.endsWith(suffix)) out = out.slice(0, -suffix.length).trimEnd()
  return out
}

export function normalizeSourceKind(value) {
  const normalized = clean(value).toLowerCase()
  if (normalized === 'sample' || normalized === 'test' || normalized === 'demo' || normalized === '样例') return 'sample'
  if (normalized === 'unverified' || normalized === 'unknown' || normalized === 'pending' || normalized === '待核') return 'unverified'
  if (normalized === 'formal' || normalized === 'business' || normalized === '正式') return 'formal'
  return 'unverified'
}

export function normalizeRecordType(value, record = {}) {
  const normalized = clean(value).toLowerCase()
  if (normalized === 'info' || normalized === '信息' || normalized === 'information') return 'info'
  if (normalized === 'issue' || normalized === 'problem' || normalized === '问题') return 'issue'
  if (record.recordType || record.record_type) return normalizeRecordType(record.recordType || record.record_type, {})
  return clean(record.severity).toLowerCase() === 'info' ? 'info' : 'issue'
}

export function normalizeFormalSeverity(value) {
  const normalized = clean(value).toLowerCase()
  return FORMAL_SEVERITIES.includes(normalized) ? normalized : null
}

export function normalizeOriginalSeverity(value) {
  const normalized = clean(value).toLowerCase()
  return ORIGINAL_SEVERITIES.includes(normalized) ? normalized : null
}

export function formalSeverityLabel(value) {
  const key = normalizeFormalSeverity(value)
  return key ? FORMAL_SEVERITY_LABELS[key] : '未定级'
}

export function formalSeverityRank(value) {
  const normalized = normalizeFormalSeverity(value)
  if (normalized) return FORMAL_SEVERITY_ORDER.indexOf(normalized)
  if (clean(value).toLowerCase() === 'unrated') return FORMAL_SEVERITY_ORDER.indexOf('unrated')
  if (clean(value).toLowerCase() === 'unknown') return FORMAL_SEVERITY_ORDER.indexOf('unknown')
  return FORMAL_SEVERITY_ORDER.length
}

// CVSS v4.0 base score bands: 0.0 none; 0.1-3.9 low; 4.0-6.9 medium;
// 7.0-8.9 high; 9.0-10.0 critical. Numeric 0 is a real formal "无" rating;
// missing/invalid input stays invalid and is never treated as 0.
export function parseCvssV4Score(input, expectedSeverity = null) {
  if (input === undefined || input === null || (typeof input === 'string' && input.trim() === '')) {
    return { valid: false, score: null, derivedSeverity: null, reason: 'missing-score' }
  }
  const raw = String(input).trim()
  if (!/^(?:\d+(?:\.\d+)?)$/.test(raw)) return { valid: false, score: null, derivedSeverity: null, reason: 'non-numeric-or-negated' }
  const normalized = raw.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
  const fraction = normalized.includes('.') ? normalized.split('.')[1] : ''
  if (fraction.length > 1) return { valid: false, score: null, derivedSeverity: null, reason: 'excess-precision' }
  const score = Number(normalized)
  if (!Number.isFinite(score) || score < 0 || score > 10) return { valid: false, score: null, derivedSeverity: null, reason: 'out-of-range' }
  const derivedSeverity = score === 0 ? 'none'
    : score >= 9 ? 'critical'
      : score >= 7 ? 'high'
        : score >= 4 ? 'medium' : 'low'
  const expected = normalizeFormalSeverity(expectedSeverity)
  if (expectedSeverity !== undefined && expectedSeverity !== null && expectedSeverity !== ''
    && (!expected || expected !== derivedSeverity)) {
    return { valid: false, score, derivedSeverity, reason: 'rating-mismatch' }
  }
  return { valid: true, score, derivedSeverity, reason: '' }
}

function normalizeSystemName(value) {
  const raw = clean(value)
  if (!raw) return { value: '系统待补', placeholder: true }
  if (raw.endsWith('系统')) {
    let value = raw
    while (value.endsWith('系统系统')) value = value.slice(0, -2)
    return { value, placeholder: false }
  }
  if (/(平台|门户|客户端)$/.test(raw)) return { value: raw, placeholder: false }
  return { value: raw + '系统', placeholder: false }
}

function normalizeLocation(value) {
  const raw = clean(value)
  if (!raw) return { value: '位置待补', placeholder: true, base: '' }
  return { value: raw, placeholder: false, base: stripTrailingRepeats(raw, '处') }
}

function normalizeIssueType(value) {
  const raw = clean(value)
  if (!raw) return { value: '问题类型待补', base: '', placeholder: true }
  const base = stripTrailingRepeats(raw, '漏洞')
  return { value: base, base, placeholder: false }
}

export function normalizeTitleParts(input = {}) {
  const name = input.nameMeta || input.name || input.titleParts || {}
  const pick = (...keys) => {
    for (const key of keys) {
      if (input[key] !== undefined) return input[key]
      if (name[key] !== undefined) return name[key]
    }
    return ''
  }
  return {
    entity: clean(pick('entity')),
    system: clean(pick('system', 'systemName', 'system_name')),
    location: clean(pick('location')),
    issueType: clean(pick('issueType', 'issue_type', 'type', 'vulnerabilityType')),
  }
}

export function buildFindingTitle(input = {}) {
  const raw = normalizeTitleParts(input)
  const recordType = normalizeRecordType(input.recordType || input.record_type, input)
  const reviewState = clean(input.reviewState || input.state).toLowerCase()
  const disposed = ['excluded', 'fixed'].includes(reviewState) || ['excluded', 'fixed'].includes(clean(input.disposition).toLowerCase())
  const shortId = clean(input.shortId || input.short_id || input.findingId || input.id).slice(-6)
  const placeholders = []
  const allEmpty = !raw.entity && !raw.system && !raw.location && !raw.issueType
  if (allEmpty) {
    return {
      displayTitle: shortId ? `待整理记录 · ${shortId}` : '待整理记录',
      titleParts: raw, titleState: 'empty', complete: false,
      placeholders: ['entity', 'system', 'location', 'issueType'],
    }
  }
  const entity = raw.entity || (placeholders.push('entity'), '单位待补')
  const systemInfo = normalizeSystemName(raw.system)
  if (systemInfo.placeholder) placeholders.push('system')
  const locationInfo = normalizeLocation(raw.location)
  if (locationInfo.placeholder) placeholders.push('location')
  const typeInfo = normalizeIssueType(raw.issueType)
  if (typeInfo.placeholder && recordType !== 'info') placeholders.push('issueType')
  const system = systemInfo.value
  const type = typeInfo.value
  const complete = placeholders.length === 0
  const location = !locationInfo.placeholder
    ? complete && recordType !== 'info' ? locationInfo.base + '处' : locationInfo.base
    : '位置待补'
  if (recordType === 'info') {
    const infoComplete = placeholders.length === 0
    return { displayTitle: `${entity}-${system}-${location}-信息记录`,
      titleParts: { ...raw, entity, system, location, issueType: typeInfo.value }, titleState: infoComplete ? 'info' : 'incomplete',
      complete: infoComplete, placeholders }
  }
  const neutral = `${entity}-${system}-${location}-${type}`
  if (!complete) {
    return { displayTitle: neutral, titleParts: { ...raw, entity, system, location, issueType: type },
      titleState: 'incomplete', complete: false, placeholders }
  }
  if (disposed) {
    return { displayTitle: neutral, titleParts: { ...raw, entity, system, location, issueType: type },
      titleState: 'disposed', complete: true, placeholders: [] }
  }
  const confirmed = input.confirmed === true || ['confirmed', 'needs-grade'].includes(reviewState)
  if (confirmed) {
    return { displayTitle: `${entity}-${system}-${location}存在${typeInfo.base}漏洞`,
      titleParts: { ...raw, entity, system, location, issueType: type }, titleState: 'confirmed', complete: true, placeholders: [] }
  }
  return { displayTitle: `${entity}-${system}-${location}疑似存在${typeInfo.base}问题`,
    titleParts: { ...raw, entity, system, location, issueType: type }, titleState: 'unconfirmed', complete: true, placeholders: [] }
}

export function formatFindingTitle(input = {}) {
  return buildFindingTitle(input).displayTitle
}

function validFormalReview(review) {
  if (!review || typeof review !== 'object') return false
  if (review.current === false || review.stale === true || review.conflict === true || review.revoked === true) return false
  if (['insufficient', 'superseded', 'revoked', 'rejected'].includes(clean(review.decision).toLowerCase())) return false
  return review.issueConfirmed === true || review.issue_confirmed === true || review.issue_confirmed === 1 || review.issueConfirmed === 1
}

export function resolveReviewState(input = {}) {
  const record = input.record || input.finding || input.row || input
  const formal = input.formalReview || input.formal || record.formalReview || record.formal_review || null
  const sourceKind = normalizeSourceKind(input.sourceKind ?? record.sourceKind ?? record.source_kind)
  const recordType = normalizeRecordType(input.recordType ?? record.recordType ?? record.record_type, record)
  const originalSeverity = normalizeOriginalSeverity(input.originalSeverity ?? record.severity ?? record.original_severity)
  const base = {
    sourceKind, recordType, originalSeverity,
    originalSeverityRaw: text(input.originalSeverityRaw ?? record.severity ?? record.original_severity),
    finalSeverity: null, formalSeverity: null, formalSeverityLabel: '',
    reviewState: 'review', reviewStateLabel: REVIEW_STATE_LABELS.review,
    disposition: null, ratingSource: 'original', ratingSystem: '', ratingScore: null,
    ruleVersion: '', formalReviewCurrent: false, reasonCode: 'no-formal-review',
  }
  if (input.historicalUnavailable === true || record.historicalUnavailable === true) {
    return { ...base, reviewState: 'review', reviewStateLabel: REVIEW_STATE_LABELS.review,
      reasonCode: 'historical-cutoff-missing' }
  }
  const readError = input.reviewReadError || input.loadError || record.reviewReadError
  if (readError) return { ...base, reviewState: 'unknown', reviewStateLabel: REVIEW_STATE_LABELS.unknown, reasonCode: 'review-read-failed' }
  if (input.ambiguousVersion || input.versionUnresolved || record.ambiguousVersion || record.versionUnresolved || record.historicalVersionUnresolved) {
    return { ...base, reviewState: 'unknown', reviewStateLabel: REVIEW_STATE_LABELS.unknown, reasonCode: 'version-unresolved' }
  }
  if (input.reviewConflict || formal?.conflict === true) {
    return { ...base, reviewState: 'unknown', reviewStateLabel: REVIEW_STATE_LABELS.unknown, reasonCode: 'formal-review-conflict' }
  }
  if (recordType === 'info') {
    return { ...base, reviewState: 'info', reviewStateLabel: REVIEW_STATE_LABELS.info, reasonCode: 'info-record' }
  }
  const explicitDisposition = clean(input.disposition || formal?.disposition || record.presentationDisposition || record.disposition).toLowerCase()
  const disposition = ['excluded', 'fixed'].includes(explicitDisposition) ? explicitDisposition : null
  if (disposition && input.dispositionConflict !== true && formal?.conflict !== true) {
    if (formal && !clean(formal.basisNote || formal.basis_note)) {
      return { ...base, reviewState: 'review', reviewStateLabel: REVIEW_STATE_LABELS.review, reasonCode: 'disposition-basis-missing' }
    }
    return { ...base, disposition, reviewState: disposition, reviewStateLabel: REVIEW_STATE_LABELS[disposition],
      reasonCode: disposition === 'fixed' ? 'disposition-fixed' : 'disposition-excluded' }
  }
  if (formal && (formal.revoked === true || clean(formal.decision).toLowerCase() === 'revoked')) {
    return { ...base, reviewState: 'review', reviewStateLabel: REVIEW_STATE_LABELS.review, reasonCode: 'formal-review-revoked' }
  }
  if (formal && (formal.current === false || formal.stale === true || clean(formal.decision).toLowerCase() === 'superseded')) {
    return { ...base, reviewState: 'review', reviewStateLabel: REVIEW_STATE_LABELS.review,
      reasonCode: clean(formal.reasonCode) || 'formal-review-stale' }
  }
  if (formal && clean(formal.decision).toLowerCase() === 'insufficient') {
    return { ...base, reviewState: 'review', reviewStateLabel: REVIEW_STATE_LABELS.review, reasonCode: 'evidence-insufficient' }
  }
  if (!validFormalReview(formal)) {
    return { ...base, reviewState: 'review', reviewStateLabel: REVIEW_STATE_LABELS.review,
      reasonCode: sourceKind === 'unverified' ? 'source-unverified' : 'no-formal-review' }
  }
  const ratingSystem = clean(formal.ratingSystem || formal.rating_system || formal.ratingRule || formal.ruleSource).toLowerCase()
  const formalSeverityRaw = formal.formalSeverity ?? formal.formal_severity ?? formal.severity ?? ''
  const scoreRaw = formal.ratingScore ?? formal.rating_score ?? formal.score ?? ''
  const ruleVersion = clean(formal.ruleVersion || formal.rule_version || formal.ruleVersion || '')
  const basisNote = clean(formal.basisNote || formal.basis_note || formal.reason || '')
  const current = {
    ...base, formalReviewCurrent: true, ratingSource: 'formal', ratingSystem,
    ratingScore: scoreRaw === '' ? null : scoreRaw, ruleVersion, basisNote,
  }
  if (!basisNote) {
    return { ...current, reviewState: 'needs-grade', reviewStateLabel: REVIEW_STATE_LABELS['needs-grade'],
      reasonCode: 'formal-basis-missing' }
  }
  if (ratingSystem === 'cvss-v4.0' || ratingSystem === 'cvss4' || ratingSystem === 'cvss_v4') {
    if (!ruleVersion) {
      return { ...current, reviewState: 'needs-grade', reviewStateLabel: REVIEW_STATE_LABELS['needs-grade'],
        reasonCode: 'rule-version-missing' }
    }
    const parsed = parseCvssV4Score(scoreRaw, formalSeverityRaw)
    if (!parsed.valid) {
      return { ...current, reviewState: 'needs-grade', reviewStateLabel: REVIEW_STATE_LABELS['needs-grade'],
        reasonCode: parsed.reason || 'invalid-rating-score' }
    }
    return { ...current, finalSeverity: parsed.derivedSeverity, formalSeverity: parsed.derivedSeverity,
      formalSeverityLabel: FORMAL_SEVERITY_LABELS[parsed.derivedSeverity],
      reviewState: 'confirmed', reviewStateLabel: REVIEW_STATE_LABELS.confirmed, reasonCode: 'formal-confirmed' }
  }
  if (!ratingSystem || ratingSystem === 'unspecified' || ratingSystem === 'unknown') {
    if (formalSeverityRaw !== '' && formalSeverityRaw !== null && formalSeverityRaw !== undefined) {
      return { ...current, reviewState: 'needs-grade', reviewStateLabel: REVIEW_STATE_LABELS['needs-grade'], reasonCode: 'rating-system-unknown' }
    }
    return { ...current, reviewState: 'needs-grade', reviewStateLabel: REVIEW_STATE_LABELS['needs-grade'], reasonCode: 'formal-grade-missing' }
  }
  if (!ruleVersion) {
    return { ...current, reviewState: 'needs-grade', reviewStateLabel: REVIEW_STATE_LABELS['needs-grade'],
      reasonCode: 'rule-version-missing' }
  }
  const formalSeverity = normalizeFormalSeverity(formalSeverityRaw)
  if (!formalSeverity) {
    return { ...current, reviewState: 'needs-grade', reviewStateLabel: REVIEW_STATE_LABELS['needs-grade'],
      reasonCode: formalSeverityRaw === '' || formalSeverityRaw === null ? 'formal-grade-missing' : 'invalid-formal-grade' }
  }
  return { ...current, finalSeverity: formalSeverity, formalSeverity,
    formalSeverityLabel: FORMAL_SEVERITY_LABELS[formalSeverity],
    reviewState: 'confirmed', reviewStateLabel: REVIEW_STATE_LABELS.confirmed, reasonCode: 'formal-confirmed' }
}

function referenceLabel(state) {
  return ({ available: '可查看', unresolved: '待解析', missing: '缺引用', none: '无原件', unknown: '状态未知' })[state] || '状态未知'
}

function deliveryLabel(state) {
  return ({ ready: '可交付', incomplete: '待补齐', unknown: '待计算', deliverable: '可交付' })[state] || '待计算'
}

export function toFindingPresentation(record = {}, options = {}) {
  const sessionId = text(record.sessionId ?? record.session_id ?? options.sessionId)
  const findingId = text(record.findingId ?? record.finding_id ?? record.id ?? options.findingId)
  const roundId = text(record.roundId ?? record.round_id ?? options.roundId)
  const revision = shaLike(record.revision ?? record.objectVersion ?? record.object_version ?? record.updatedAt ?? record.updated_at)
  const domain = text(options.domain || 'saker.finding')
  const entityKey = JSON.stringify([domain, sessionId, findingId])
  const snapshotKey = JSON.stringify([domain, sessionId, findingId, roundId, revision])
  const sourceKind = normalizeSourceKind(record.sourceKind ?? record.source_kind ?? options.sourceKind)
  const sourceReadError = clean(options.sourceReadError || record.sourceReadError || record.source_read_error)
  const recordType = normalizeRecordType(record.recordType ?? record.record_type ?? options.recordType, record)
  const historicalUnavailable = options.historical === true && options.historicalAvailable === false
  const review = resolveReviewState({
    ...record, ...options, sourceKind, recordType,
    historicalUnavailable,
    formalReview: historicalUnavailable ? null : (options.formalReview ?? record.formalReview),
    reviewReadError: options.reviewReadError ?? record.reviewReadError,
  })
  const nameMeta = historicalUnavailable ? {} : (options.nameMeta || record.nameMeta || record.titleParts || record.name || {})
  const titleInfo = historicalUnavailable
    ? { displayTitle: text(record.title) || (findingId ? `待整理记录 · ${findingId.slice(-6)}` : '待整理记录'),
      titleParts: normalizeTitleParts({}), titleState: 'empty', complete: false, placeholders: ['entity', 'system', 'location', 'issueType'] }
    : buildFindingTitle({
      ...nameMeta, recordType, reviewState: review.reviewState, disposition: review.disposition,
      confirmed: ['confirmed', 'needs-grade'].includes(review.reviewState),
      shortId: findingId.slice(-6), title: record.title,
    })
  let referenceState = clean(options.referenceState || record.presentation?.referenceState || record.referenceState).toLowerCase()
  if (!REFERENCE_STATES.includes(referenceState)) {
    const refs = Array.isArray(record.evidenceRefs) ? record.evidenceRefs : []
    referenceState = refs.length ? 'unresolved' : 'none'
  }
  let deliveryState = clean(options.deliveryState || record.presentation?.deliveryState || record.deliveryState).toLowerCase()
  if (!['ready', 'incomplete', 'unknown', 'deliverable'].includes(deliveryState)) {
    deliveryState = record.delivery ? (record.delivery.ready === true ? 'ready' : 'incomplete') : 'unknown'
  }
  if (deliveryState === 'deliverable') deliveryState = 'ready'
  const finalSeverity = review.reviewState === 'confirmed' ? review.finalSeverity : null
  const finalSeverityLabel = review.reviewState === 'confirmed' && finalSeverity
    ? FORMAL_SEVERITY_LABELS[finalSeverity]
    : review.reviewState === 'info' ? '信息'
      : ['excluded', 'fixed'].includes(review.reviewState) ? '—'
        : review.reviewState === 'unknown' ? '状态待核' : '未定级'
  const originalSeverity = normalizeOriginalSeverity(record.originalSeverity ?? record.severity)
  const originalSeverityLabel = originalSeverity ? ORIGINAL_SEVERITY_LABELS[originalSeverity]
    : (clean(record.severity) ? '未识别原等级' : '未提供')
  const searchText = [
    titleInfo.displayTitle, clean(record.title), findingId, sessionId, roundId,
    titleInfo.titleParts.entity, titleInfo.titleParts.system, titleInfo.titleParts.location, titleInfo.titleParts.issueType,
    finalSeverityLabel, review.reviewStateLabel,
  ].filter(Boolean).join(' ').toLowerCase()
  return {
    findingId, sessionId, entityKey, snapshotKey, revision, domain,
    sourceKind, recordType, roundId,
    sourceReadError,
    titleParts: titleInfo.titleParts,
    displayTitle: titleInfo.displayTitle,
    titleState: titleInfo.titleState,
    originalTitle: clean(record.title),
    originalSeverity, originalSeverityRaw: clean(record.severity), originalSeverityLabel,
    ratingSource: review.ratingSource, finalSeverity, finalSeverityLabel,
    formalSeverity: review.formalSeverity, formalSeverityLabel: review.formalSeverityLabel,
    reviewState: review.reviewState, reviewStateLabel: review.reviewStateLabel,
    disposition: review.disposition, ratingSystem: review.ratingSystem, ratingScore: review.ratingScore,
    ruleVersion: review.ruleVersion, formalReviewCurrent: review.formalReviewCurrent,
    basisNote: review.basisNote || '',
    ratingKey: review.reviewState === 'confirmed'
      ? [review.ratingSystem || '', review.ruleVersion || ''].join('@') : '',
    referenceState, referenceLabel: referenceLabel(referenceState),
    deliveryState, deliveryLabel: deliveryLabel(deliveryState),
    reasonCode: review.reasonCode,
    formalCounted: sourceKind === 'formal' && recordType === 'issue' && review.reviewState === 'confirmed',
    searchText,
    asOf: text(options.asOf || record.asOf || record.updatedAt || record.updated_at || ''),
  }
}

export function findingPresentationRevision(row = {}) {
  const p = row.presentation || toFindingPresentation(row)
  const formal = row.formalReview || row.formal_review || p.formalReview || null
  const nameRevision = Number(row.nameRevision ?? row.nameLatest?.nameSeq
    ?? row.name_latest?.nameSeq ?? p.nameRevision ?? 0) || 0
  const value = [
    p.findingId, p.sessionId, p.roundId, p.sourceKind, p.recordType,
    p.displayTitle, p.originalTitle, p.titleParts,
    p.titleState, p.originalSeverity, p.originalSeverityRaw, p.finalSeverity, p.formalSeverity,
    p.reviewState, p.ratingSource, p.ratingSystem, p.ratingScore, p.ruleVersion, p.basisNote, p.disposition,
    p.formalReviewCurrent, p.referenceState, p.deliveryState,
    nameRevision,
    Number(formal?.reviewSeq ?? formal?.revision ?? 0) || 0,
    String(formal?.decision || ''),
    formal?.issueConfirmed === true || Number(formal?.issueConfirmed) === 1,
    String(formal?.formalSeverity || ''),
    String(formal?.ratingSystem || ''),
    String(formal?.ruleVersion || ''),
    String(formal?.ratingScore ?? ''),
    String(formal?.ratingVector || ''),
    String(formal?.basisNote || ''),
    String(formal?.disposition || ''),
    formal?.revoked === true,
    formal?.stale === true,
    formal?.current === false,
    formal?.conflict === true,
  ]
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export function findingsSummary(rows = [], { source = 'formal', recordType = 'issue' } = {}) {
  const states = { review: 0, 'needs-grade': 0, confirmed: 0, excluded: 0, fixed: 0, unknown: 0, info: 0 }
  const grades = { critical: 0, high: 0, medium: 0, low: 0, none: 0 }
  const gradeGroupsMap = new Map()
  let visible = 0, inScope = 0, info = 0, issues = 0, formalIssues = 0, formal = 0, sample = 0, unverified = 0
  let sourceReadFailed = 0, reviewReadFailed = 0
  for (const row of dedupeFindingPresentations(rows)) {
    const p = row.presentation || toFindingPresentation(row)
    if (p.sourceReadError || row.sourceReadError) sourceReadFailed += 1
    if (p.reviewReadError || row.reviewReadError || p.reviewState === 'unknown') reviewReadFailed += 1
    if (p.sourceKind === 'formal') formal += 1
    else if (p.sourceKind === 'sample') sample += 1
    else unverified += 1
    if (p.recordType === 'info') info += 1
    else if (p.sourceKind === 'formal') formalIssues += 1
    if (source && source !== 'all' && p.sourceKind !== source) continue
    if (recordType === 'issue' && p.recordType === 'info') continue
    if (recordType === 'info' && p.recordType !== 'info') continue
    inScope += 1
    visible += 1
    if (p.recordType === 'info') {
      if (recordType === 'all') states.info += 1
    } else {
      issues += 1
      if (Object.prototype.hasOwnProperty.call(states, p.reviewState)) states[p.reviewState] += 1
    }
    if (p.formalCounted && p.finalSeverity && Object.prototype.hasOwnProperty.call(grades, p.finalSeverity)) grades[p.finalSeverity] += 1
    if (p.formalCounted && p.finalSeverity) {
      const key = p.ratingKey || [p.ratingSystem || '', p.ruleVersion || ''].join('@')
      if (!gradeGroupsMap.has(key)) gradeGroupsMap.set(key, {
        ratingSystem: p.ratingSystem || '', ruleVersion: p.ruleVersion || '',
        grades: { critical: 0, high: 0, medium: 0, low: 0, none: 0 }, total: 0,
      })
      const group = gradeGroupsMap.get(key)
      if (Object.prototype.hasOwnProperty.call(group.grades, p.finalSeverity)) group.grades[p.finalSeverity] += 1
      group.total += 1
    }
  }
  const readable = sourceReadFailed === 0 && states.unknown === 0
  const gradeGroups = [...gradeGroupsMap.values()]
  const gradesCombinable = gradeGroups.length <= 1
  const exposedGrades = readable && gradesCombinable ? (gradeGroups[0]?.grades || grades) : null
  return {
    total: inScope, visible, formal, sample, unverified, info,
    issues, formalIssues,
    states, grades: exposedGrades, gradeGroups, gradesCombinable,
    incomplete: states.unknown > 0 || unverified > 0 || sourceReadFailed > 0,
    sourceComplete: sourceReadFailed === 0,
    sourceReadFailed,
    reviewReadFailed,
    gradeComplete: readable,
    confirmedTotal: gradeGroups.reduce((sum, group) => sum + group.total, 0),
    midHigh: readable && gradesCombinable ? exposedGrades.medium + exposedGrades.high : null,
    highPlus: readable && gradesCombinable ? exposedGrades.high + exposedGrades.critical : null,
  }
}

export function dedupeFindingPresentations(rows = []) {
  const unique = new Map()
  for (const row of rows) {
    const p = row.presentation || toFindingPresentation(row)
    const key = p.sourceKind === 'formal' && row.archived === true
      ? p.snapshotKey
      : p.entityKey
    const previous = unique.get(key)
    const previousPresentation = previous && (previous.presentation || toFindingPresentation(previous))
    const previousTime = previousPresentation ? Date.parse(previousPresentation.asOf || '') || 0 : 0
    const currentTime = Date.parse(p.asOf || '') || 0
    if (!previous || currentTime >= previousTime) unique.set(key, row)
  }
  return [...unique.values()]
}
