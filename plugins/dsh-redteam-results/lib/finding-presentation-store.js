// Append-only presentation metadata: normalized display name fields and human
// formal severity decisions. Original finding rows, evidence reviews and notes
// are never overwritten by these helpers.
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { FORMAL_SEVERITIES, normalizeFormalSeverity, normalizeSourceKind, parseCvssV4Score,
  toFindingPresentation, findingPresentationRevision } from './finding-presentation.js'
import { redactSensitiveText } from './redaction.js'
import { buildEvidenceIndex, resolveEvidenceRef } from './evidence-resolve.js'

export const FINDING_PRESENTATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS saker_finding_meta (
 session_id TEXT NOT NULL, finding_id TEXT NOT NULL,
 source_kind TEXT NOT NULL DEFAULT 'formal', record_type TEXT NOT NULL DEFAULT 'issue',
 round_id TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id, finding_id));
CREATE TABLE IF NOT EXISTS saker_finding_names (
 session_id TEXT NOT NULL, finding_id TEXT NOT NULL, name_seq INTEGER NOT NULL,
 round_id TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL, input_digest TEXT NOT NULL,
 finding_revision TEXT NOT NULL, entity TEXT NOT NULL DEFAULT '', system_name TEXT NOT NULL DEFAULT '',
 location TEXT NOT NULL DEFAULT '', issue_type TEXT NOT NULL DEFAULT '',
 subject_proof TEXT NOT NULL DEFAULT '',
 substantive INTEGER NOT NULL DEFAULT 1,
 author TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
 PRIMARY KEY(session_id, finding_id, name_seq));
CREATE UNIQUE INDEX IF NOT EXISTS idx_saker_finding_names_request
 ON saker_finding_names(session_id, finding_id, request_id);
CREATE TABLE IF NOT EXISTS saker_finding_formal_reviews (
 session_id TEXT NOT NULL, finding_id TEXT NOT NULL, review_seq INTEGER NOT NULL,
 round_id TEXT NOT NULL DEFAULT '', request_id TEXT NOT NULL, input_digest TEXT NOT NULL,
 finding_revision TEXT NOT NULL, basis_digest TEXT NOT NULL,
 decision TEXT NOT NULL, issue_confirmed INTEGER NOT NULL DEFAULT 0,
 formal_severity TEXT NOT NULL DEFAULT '', rating_system TEXT NOT NULL DEFAULT '',
 rating_score TEXT NOT NULL DEFAULT '', rating_vector TEXT NOT NULL DEFAULT '',
 rule_version TEXT NOT NULL DEFAULT '', basis_note TEXT NOT NULL DEFAULT '',
 disposition TEXT NOT NULL DEFAULT '', author TEXT NOT NULL DEFAULT '',
 identity_verified INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL,
 PRIMARY KEY(session_id, finding_id, review_seq));
CREATE UNIQUE INDEX IF NOT EXISTS idx_saker_finding_formal_reviews_request
 ON saker_finding_formal_reviews(session_id, finding_id, request_id);
CREATE TABLE IF NOT EXISTS saker_finding_access (
 session_id TEXT NOT NULL, finding_id TEXT NOT NULL,
 visible INTEGER NOT NULL DEFAULT 1, authorized INTEGER NOT NULL DEFAULT 1,
 can_edit INTEGER NOT NULL DEFAULT 1,
 updated_at TEXT NOT NULL, PRIMARY KEY(session_id, finding_id));
`

const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const cleanText = (value, max = 200) => redactSensitiveText(value).slice(0, max)
const cleanMultiline = (value, max = 2000) => redactSensitiveText(value, { multiline: true }).slice(0, max)
const json = (value, fallback) => { try { return JSON.parse(value) } catch { return fallback } }
const conflict = (message, code = 'PRESENTATION_CONFLICT', details = {}) =>
  Object.assign(new Error(message), { code, details })
const requestIdOf = value => {
  const id = String(value || '').trim()
  if (!/^[A-Za-z0-9._:-]{8,200}$/.test(id))
    throw new Error('requestId 需要 8–200 位稳定标识（用于幂等与超时取回）')
  return id
}
const nowIso = () => new Date().toISOString()

function subjectKey(value) {
  return cleanText(value, 200).normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

export function writeFindingMeta(store, rootId, findingId, { sourceKind, recordType, roundId = '' } = {}) {
  const root = String(rootId || '')
  const id = String(findingId || '')
  if (!root || !id) return
  const existing = store.db.prepare('SELECT source_kind,record_type,round_id FROM saker_finding_meta WHERE session_id=? AND finding_id=?').get(root, id)
  const source = sourceKind === undefined ? (existing?.source_kind || 'unverified')
    : normalizeSourceKind(sourceKind)
  const type = recordType === undefined ? (existing?.record_type || 'issue')
    : (String(recordType) === 'info' ? 'info' : 'issue')
  store.db.prepare(`INSERT INTO saker_finding_meta(session_id,finding_id,source_kind,record_type,round_id,updated_at)
    VALUES(@root,@id,@source,@type,@round,@at) ON CONFLICT(session_id,finding_id) DO UPDATE SET
    source_kind=excluded.source_kind, record_type=excluded.record_type,
    round_id=CASE WHEN excluded.round_id<>'' THEN excluded.round_id ELSE round_id END, updated_at=excluded.updated_at`)
    .run({root,id,source,type,round:String(roundId || ''),at:nowIso()})
}

export function readFindingMeta(store, rootId, findingId) {
  return store.db.prepare('SELECT source_kind,record_type,round_id FROM saker_finding_meta WHERE session_id=? AND finding_id=?')
    .get(String(rootId || ''), String(findingId || '')) || null
}

export function writeFindingAccess(store, rootId, findingId, { visible, authorized, canEdit, can_edit } = {}) {
  const root = String(rootId || '')
  const id = String(findingId || '')
  if (!root || !id) return
  const current = readFindingAccess(store, root, id) || { visible: 1, authorized: 1, can_edit: 1 }
  const nextVisible = visible === undefined ? Number(current.visible) !== 0 : visible === true
  const nextAuthorized = authorized === undefined ? Number(current.authorized) !== 0 : authorized === true
  const requestedEdit = canEdit === undefined ? can_edit : canEdit
  const nextEdit = requestedEdit === undefined ? Number(current.can_edit) !== 0 : requestedEdit === true
  store.db.prepare(`INSERT INTO saker_finding_access(session_id,finding_id,visible,authorized,can_edit,updated_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(session_id,finding_id) DO UPDATE SET
    visible=excluded.visible, authorized=excluded.authorized, can_edit=excluded.can_edit, updated_at=excluded.updated_at`)
    .run(root, id, nextVisible ? 1 : 0, nextAuthorized ? 1 : 0, nextEdit ? 1 : 0, nowIso())
}

export function readFindingAccess(store, rootId, findingId) {
  return store.db.prepare('SELECT visible,authorized,can_edit FROM saker_finding_access WHERE session_id=? AND finding_id=?')
    .get(String(rootId || ''), String(findingId || '')) || null
}

export function findingAccessAllowed(store, rootId, findingId, ctx = null) {
  const owner = String(rootId || '')
  const id = String(findingId || '')
  try {
    if (ctx && typeof ctx.canViewFinding === 'function') {
      return ctx.canViewFinding({ sessionId: owner, findingId: id }) === true
    }
  } catch { /* Cordis throws for services not injected into this context. */ }
  try {
    if (ctx && ctx.findingAccess && typeof ctx.findingAccess.canView === 'function') {
      return ctx.findingAccess.canView({ sessionId: owner, findingId: id }) === true
    }
  } catch { /* optional host access service is unavailable */ }
  const access = readFindingAccess(store, owner, id)
  return !access || (Number(access.visible) !== 0 && Number(access.authorized) !== 0)
}

export function assertFindingVisible(store, rootId, findingId, ctx = null) {
  if (!findingAccessAllowed(store, rootId, findingId, ctx)) {
    throw Object.assign(new Error('finding not found'), { code: 'MISSING_PREREQUISITE' })
  }
}

export function findingEditAllowed(store, rootId, findingId, ctx = null) {
  if (!findingAccessAllowed(store, rootId, findingId, ctx)) return false
  try {
    if (ctx && typeof ctx.canEditFinding === 'function')
      return ctx.canEditFinding({ sessionId: String(rootId || ''), findingId: String(findingId || '') }) === true
  } catch { /* optional host service */ }
  try {
    if (ctx && ctx.findingAccess && typeof ctx.findingAccess.canEdit === 'function')
      return ctx.findingAccess.canEdit({ sessionId: String(rootId || ''), findingId: String(findingId || '') }) === true
  } catch { /* optional host service */ }
  const access = readFindingAccess(store, String(rootId || ''), String(findingId || ''))
  return !access || Number(access.can_edit) !== 0
}

export function assertFindingEditable(store, rootId, findingId, ctx = null) {
  assertFindingVisible(store, rootId, findingId, ctx)
  if (!findingEditAllowed(store, rootId, findingId, ctx))
    throw Object.assign(new Error('这条发现当前为只读：可以查看，但不能修改名称、备注或人工结论'), { code: 'READ_ONLY' })
}

function orphanInputDigest(kind, payload) {
  return sha(JSON.stringify([kind, payload]))
}

export function formalBasisDigest(finding = {}) {
  const refs = Array.isArray(finding.evidenceRefs) ? finding.evidenceRefs
    : Array.isArray(finding.evidence_refs) ? finding.evidence_refs
      : (() => { const parsed = json(finding.evidence_refs, []); return Array.isArray(parsed) ? parsed : [] })()
  const stableRefs = refs.map(ref => [String(ref?.kind || ''), String(ref?.id || ''), String(ref?.revision || '')])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return sha({
    id: String(finding.id ?? finding.findingId ?? ''),
    mode: String(finding.mode || ''),
    target: cleanText(finding.target, 500),
    identity: cleanText(finding.identity, 300),
    type: cleanText(finding.type ?? finding.issueType, 120),
    description: cleanMultiline(finding.description, 20000),
    impact: cleanMultiline(finding.impact, 20000),
    evidence: cleanMultiline(finding.evidence, 20000),
    proofKind: cleanText(finding.proofKind ?? finding.proof_kind, 80),
    reproduction: cleanMultiline(finding.reproduction, 20000),
    cwe: cleanText(finding.cwe, 120),
    family: cleanText(finding.family, 120),
    packer: cleanText(finding.packer, 120),
    iocs: cleanText(finding.iocs, 2000),
    patch: cleanText(finding.patch, 2000),
    evidenceRefs: stableRefs,
  })
}

function formalContentDigest(finding = {}) {
  const refs = Array.isArray(finding.evidenceRefs) ? finding.evidenceRefs
    : Array.isArray(finding.evidence_refs) ? finding.evidence_refs
      : (() => { const parsed = json(finding.evidence_refs, []); return Array.isArray(parsed) ? parsed : [] })()
  const stableRefs = refs.map(ref => [String(ref?.kind || ''), String(ref?.id || ''), String(ref?.revision || '')])
    .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  return sha({
    legacy: formalBasisDigest(finding),
    status: cleanText(finding.status, 80),
    validity: cleanText(finding.validity ?? finding.valid, 120),
    responsibility: cleanText(finding.owner ?? finding.responsible ?? finding.responsibility, 300),
    system: cleanText(finding.system ?? finding.systemName, 300),
    component: cleanText(finding.component ?? finding.asset ?? finding.service, 300),
    baseline: cleanText(finding.baseline, 4000),
    diffEvidence: cleanText(finding.diffEvidence ?? finding.diff_evidence, 4000),
    markerEcho: cleanText(finding.markerEcho ?? finding.marker_echo, 4000),
    chainVerdict: cleanText(finding.chainVerdict ?? finding.chain_verdict, 4000),
    secondRating: cleanText(finding.secondRating ?? finding.second_rating, 80),
    evidenceRefs: stableRefs,
  })
}

export function formalContentBasisDigest(finding = {}) {
  return formalContentDigest(finding)
}

export function nameBasisFingerprint(name = null) {
  if (!name) return 'none'
  const values = name.name || name
  return sha({
    seq: Number(name.nameSeq || name.revision || 0) || 0,
    entity: cleanText(values.entity, 200),
    system: cleanText(values.system ?? values.systemName, 240),
    location: cleanText(values.location, 300),
    issueType: cleanText(values.issueType ?? values.issue_type, 200),
  })
}

export function versionedFormalBasisDigest(finding = {}, name = null) {
  return 'v3:' + formalContentDigest(finding) + ':' + nameBasisFingerprint(name)
}

function basisMatches(rowBasis, currentLegacy, currentVersioned) {
  const stored = String(rowBasis || '')
  if (!stored) return true
  if (stored.startsWith('v2:') || stored.startsWith('v3:')) return stored === currentVersioned
  return stored === currentLegacy
}

function nameRowView(row) {
  return {
    nameSeq: Number(row.name_seq) || 0, revision: Number(row.name_seq) || 0,
    roundId: row.round_id || '', requestId: row.request_id,
    findingRevision: row.finding_revision,
    name: { entity: redactSensitiveText(row.entity || ''), system: redactSensitiveText(row.system_name || ''),
      location: redactSensitiveText(row.location || ''), issueType: redactSensitiveText(row.issue_type || '') },
    subjectProof: json(row.subject_proof, null),
    substantive: row.substantive === undefined ? true : Number(row.substantive) !== 0,
    author: row.author || '', identityVerified: false, createdAt: row.created_at,
  }
}

function formalRowView(row, currentBasis = null) {
  const legacy = currentBasis && typeof currentBasis === 'object' ? currentBasis.legacy : currentBasis
  const versioned = currentBasis && typeof currentBasis === 'object' ? currentBasis.versioned : null
  const basisCurrent = currentBasis === null
    || (versioned !== null ? basisMatches(row.basis_digest, legacy, versioned)
      : String(row.basis_digest || '') === String(legacy))
  const revoked = row.decision === 'revoked' || row.decision === 'superseded'
  return {
    reviewSeq: Number(row.review_seq) || 0, revision: Number(row.review_seq) || 0,
    roundId: row.round_id || '', requestId: row.request_id,
    findingRevision: row.finding_revision, basisDigest: row.basis_digest,
    decision: row.decision || 'confirmed',
    issueConfirmed: Number(row.issue_confirmed) === 1 || row.issue_confirmed === true,
    formalSeverity: normalizeFormalSeverity(row.formal_severity),
    ratingSystem: row.rating_system || '', ratingScore: row.rating_score ?? '',
    ratingVector: row.rating_vector || '', ruleVersion: row.rule_version || '',
    basisNote: redactSensitiveText(row.basis_note || ''), disposition: row.disposition || '',
    author: row.author || '', identityVerified: Number(row.identity_verified) === 1,
    createdAt: row.created_at,
    current: basisCurrent && !revoked,
    stale: !basisCurrent,
    revoked,
    reasonCode: revoked ? 'formal-review-revoked' : basisCurrent ? '' : 'formal-basis-changed',
  }
}

function readFindingRow(store, rootId, findingId) {
  return store.db.prepare('SELECT * FROM findings WHERE session_id=? AND id=?').get(String(rootId || ''), String(findingId || ''))
}

function readNameRows(store, rootId, findingId, { historical = false, roundId = '', asOfCutoff = '' } = {}) {
  const db = store.db
  const params = [rootId, findingId]
  let sql = `SELECT * FROM saker_finding_names n WHERE n.session_id=? AND n.finding_id=?
    AND NOT EXISTS (SELECT 1 FROM saker_finding_presentation_undos u
      WHERE u.session_id=n.session_id AND u.finding_id=n.finding_id
        AND u.target_table='saker_finding_names' AND u.target_seq=n.name_seq)`
  if (historical && roundId) { sql += ' AND round_id=?'; params.push(roundId) }
  if (historical && asOfCutoff) { sql += ' AND created_at<=?'; params.push(String(asOfCutoff)) }
  return db.prepare(sql + ' ORDER BY name_seq DESC').all(...params).map(nameRowView)
}

function readFormalRows(store, rootId, findingId, { historical = false, roundId = '', currentBasis = null, asOfCutoff = '' } = {}) {
  const db = store.db
  const params = [rootId, findingId]
  let sql = `SELECT * FROM saker_finding_formal_reviews r WHERE r.session_id=? AND r.finding_id=?
    AND NOT EXISTS (SELECT 1 FROM saker_finding_presentation_undos u
      WHERE u.session_id=r.session_id AND u.finding_id=r.finding_id
        AND u.target_table='saker_finding_formal_reviews' AND u.target_seq=r.review_seq)`
  if (historical && roundId) { sql += ' AND round_id=?'; params.push(roundId) }
  if (historical && asOfCutoff) { sql += ' AND created_at<=?'; params.push(String(asOfCutoff)) }
  return db.prepare(sql + ' ORDER BY review_seq DESC').all(...params).map(row => formalRowView(row, currentBasis))
}

function latestSubstantiveName(names = []) {
  return names.find(item => item && item.substantive !== false) || null
}

function basisContext(finding, names = []) {
  const legacy = finding ? formalBasisDigest(finding) : null
  const name = latestSubstantiveName(names)
  return {
    legacy,
    versioned: legacy ? versionedFormalBasisDigest(finding, name) : null,
    name,
  }
}

export function readFindingPresentationMeta(store, rootId, findingId, options = {}) {
  const root = String(rootId || '')
  const id = String(findingId || '')
  const finding = readFindingRow(store, root, id)
  const names = readNameRows(store, root, id, options)
  const context = basisContext(finding, names)
  const reviews = readFormalRows(store, root, id, { ...options, currentBasis: context })
  return {
    findingRevision: String(finding?.updated_at || ''),
    basisDigest: context.legacy,
    versionedBasisDigest: context.versioned,
    nameHistory: names,
    nameLatest: names[0] || null,
    formalHistory: reviews,
    formalLatest: reviews[0] || null,
  }
}

export function readFindingNames(store, rootId, findingId, options = {}) {
  return readNameRows(store, rootId, findingId, options)
}

export function readFindingFormalReviews(store, rootId, findingId, options = {}) {
  const finding = readFindingRow(store, rootId, findingId)
  const names = readNameRows(store, rootId, findingId, options)
  return readFormalRows(store, rootId, findingId, { ...options, currentBasis: basisContext(finding, names) })
}

function normalizedName(input = {}) {
  return {
    entity: cleanText(input.entity, 200),
    system: cleanText(input.system ?? input.systemName ?? input.system_name, 240),
    location: cleanText(input.location, 300),
    issueType: cleanText(input.issueType ?? input.issue_type, 200),
  }
}

function subjectProofCandidateRefs(finding, payload) {
  const refs = []
  const proof = payload.sameSubjectProof
  if (Array.isArray(proof)) refs.push(...proof)
  else if (proof && typeof proof === 'object') refs.push(proof.ref || proof)
  if (Array.isArray(payload.subjectProofRefs)) refs.push(...payload.subjectProofRefs)
  const source = finding.evidence_refs || finding.evidenceRefs || []
  let parsed = source
  if (typeof source === 'string') {
    try { parsed = JSON.parse(source) } catch { parsed = [] }
  }
  if (Array.isArray(parsed)) refs.push(...parsed)
  const seen = new Set()
  return refs.filter(ref => ref && typeof ref === 'object' && ['file', 'material', 'source'].includes(String(ref.kind || '').toLowerCase()))
    .filter(ref => {
      const key = String(ref.kind || '').toLowerCase() + '\0' + String(ref.id || '')
      if (!ref.id || seen.has(key)) return false
      seen.add(key)
      return true
    })
}

function verifiedSubjectProof(store, rootId, finding, payload, oldEntity, nextEntity) {
  const oldKey = subjectKey(oldEntity)
  const nextKey = subjectKey(nextEntity)
  if (!oldKey || !nextKey) return false
  if (oldKey === nextKey) return { ref: null, equal: true }
  let index = null
  for (const ref of subjectProofCandidateRefs(finding, payload)) {
    index = index || buildEvidenceIndex(store, rootId)
    const resolved = resolveEvidenceRef(store, rootId, ref, index)
    if (resolved.quality !== 'current' || resolved.integrityValid !== true || resolved.location !== 'exact') continue
    const id = String(ref.id || '')
    const row = store.db.prepare('SELECT record FROM business_materials WHERE session_id=? AND id=?').get(rootId, id)
    const record = json(row?.record, null)
    const file = String(record?.file || record?.path || '')
    if (!file || !existsSync(file)) continue
    let text = ''
    try {
      const stat = statSync(file)
      if (!stat.isFile() || stat.size > 512 * 1024) continue
      text = readFileSync(file).toString('utf8').normalize('NFKC').toLowerCase()
    } catch { continue }
    if (!text.includes(oldKey) || !text.includes(nextKey)) continue
    return {
      ref: { kind: String(ref.kind || 'file').toLowerCase(), id },
      fingerprint: String(resolved.fingerprint || ''),
      registeredDigest: String(resolved.registeredDigest || ''),
      matched: [oldEntity, nextEntity],
    }
  }
  return null
}

function normalizeNameClass(store, rootId, findingId, payload, current, name) {
  const requested = String(payload.editKind || payload.changeKind || '').toLowerCase()
  const nonSubstantive = payload.nonSubstantive === true || ['alias', 'typo', 'correction'].includes(requested)
  if (!nonSubstantive) return { substantive: true, proof: null }
  const previous = normalizedName(current || {})
  if (subjectKey(previous.system) !== subjectKey(name.system)
    || subjectKey(previous.location) !== subjectKey(name.location)
    || subjectKey(previous.issueType) !== subjectKey(name.issueType))
    throw conflict('更换系统、位置或问题性质属于实质变更，不能按别名或错字豁免', 'SUBSTANTIVE_CHANGE_REQUIRED')
  if (previous.entity !== name.entity) {
    const finding = readFindingRow(store, rootId, findingId)
    const proof = verifiedSubjectProof(store, rootId, finding, payload, previous.entity, name.entity)
    if (!proof)
      throw conflict('无法证明更换后的单位属于同一主体；请提供当前有效的材料证据，或取消错字豁免并按实质变更重新核实',
        'SUBSTANTIVE_CHANGE_REQUIRED', { reason: 'UNVERIFIED_SUBJECT_CHANGE' })
    return { substantive: false, proof: proof.equal ? null : proof }
  }
  return { substantive: false, proof: null }
}

export function saveFindingName(store, payload = {}, author = 'desktop-user', ctx = null) {
  const root = String(payload.rootId || payload.sessionId || '')
  const findingId = String(payload.findingId || payload.findingRef?.id || '')
  if (!root || !findingId) throw conflict('缺少 rootId 或 findingId', 'MISSING_PREREQUISITE')
  const requestId = requestIdOf(payload.requestId)
  const roundId = String(payload.roundId || '')
  const name = normalizedName(payload.name || payload.fields || payload)
  const finding = readFindingRow(store, root, findingId)
  assertFindingEditable(store, root, findingId, ctx)
  if (!finding) throw conflict('finding not found', 'MISSING_PREREQUISITE')
  const currentRows = readNameRows(store, root, findingId)
  const classification = normalizeNameClass(store, root, findingId, payload, currentRows[0]?.name || {}, name)
  const substantive = classification.substantive
  const subjectProof = classification.proof ? JSON.stringify(classification.proof) : ''
  const inputDigest = orphanInputDigest('name', [root, findingId, roundId, substantive, name.entity, name.system,
    name.location, name.issueType, classification.proof?.ref?.kind || '', classification.proof?.ref?.id || '',
    classification.proof?.fingerprint || ''])
  const existing = store.db.prepare('SELECT * FROM saker_finding_names WHERE session_id=? AND finding_id=? AND request_id=?')
    .get(root, findingId, requestId)
  if (existing) {
    if (existing.input_digest !== inputDigest)
      throw conflict('同一请求 ID 已用于不同的名称内容；请用新的请求 ID', 'NAME_CONFLICT')
    return { ok: true, idempotent: true, name: nameRowView(existing), nameRevision: Number(existing.name_seq) || 0 }
  }
  if (payload.expectedFindingRevision !== undefined && String(payload.expectedFindingRevision) !== String(finding.updated_at || ''))
    throw conflict('这条发现或它的依据已在另一窗口更新；请刷新后重新确认', 'PRESENTATION_CONFLICT', { currentRevision: finding.updated_at || '' })
  const expectedNameSeq = Number(payload.expectedNameRevision)
  if (payload.expectedNameRevision !== undefined && Number.isFinite(expectedNameSeq)
    && expectedNameSeq !== (currentRows[0]?.nameSeq || 0))
    throw conflict('名称已在另一窗口更新', 'NAME_CONFLICT', { current: currentRows[0] || null })
  store.db.exec('BEGIN IMMEDIATE')
  try {
    const existing = store.db.prepare('SELECT * FROM saker_finding_names WHERE session_id=? AND finding_id=? AND request_id=?')
      .get(root, findingId, requestId)
    if (existing) {
      if (existing.input_digest !== inputDigest)
        throw conflict('同一请求 ID 已用于不同的名称内容；请用新的请求 ID', 'NAME_CONFLICT')
      store.db.exec('COMMIT')
      return { ok: true, idempotent: true, name: nameRowView(existing), nameRevision: Number(existing.name_seq) || 0 }
    }
    const lockedFinding = readFindingRow(store, root, findingId)
    const lockedRows = readNameRows(store, root, findingId)
    if (payload.expectedFindingRevision !== undefined && String(payload.expectedFindingRevision) !== String(lockedFinding?.updated_at || ''))
      throw conflict('这条发现或它的依据已在另一窗口更新；请刷新后重新确认', 'PRESENTATION_CONFLICT',
        { currentRevision: lockedFinding?.updated_at || '' })
    if (payload.expectedNameRevision !== undefined && Number.isFinite(expectedNameSeq)
      && expectedNameSeq !== (lockedRows[0]?.nameSeq || 0))
      throw conflict('名称已在另一窗口更新', 'NAME_CONFLICT', { current: lockedRows[0] || null })
    const maxSeq = Number(store.db.prepare('SELECT COALESCE(MAX(name_seq),0) AS n FROM saker_finding_names WHERE session_id=? AND finding_id=?')
      .get(root, findingId)?.n || 0)
    const seq = maxSeq + 1
    const createdAt = nowIso()
    store.db.prepare(`INSERT INTO saker_finding_names
      (session_id,finding_id,name_seq,round_id,request_id,input_digest,finding_revision,entity,system_name,location,issue_type,subject_proof,substantive,author,created_at)
      VALUES(@root,@id,@seq,@round,@request,@digest,@findingRevision,@entity,@system,@location,@issueType,@subjectProof,@substantive,@author,@createdAt)`)
      .run({root,id:findingId,seq,round:roundId,request:requestId,digest:inputDigest,findingRevision:String(lockedFinding?.updated_at || ''),
        entity:name.entity,system:name.system,location:name.location,issueType:name.issueType,subjectProof,substantive:substantive?1:0,
        author:cleanText(author,80)||'desktop-user',createdAt})
    store.db.exec('COMMIT')
    return { ok: true, idempotent: false, name: { nameSeq: seq, revision: seq, roundId, requestId, findingRevision: String(lockedFinding?.updated_at || ''), name, subjectProof: classification.proof, author: cleanText(author, 80) || 'desktop-user', identityVerified: false, createdAt }, nameRevision: seq }
  } catch (error) {
    try { store.db.exec('ROLLBACK') } catch { /* already committed */ }
    throw error
  }
}

function normalizeFormalInput(payload = {}) {
  const decision = String(payload.decision || 'confirmed').trim().toLowerCase()
  if (!['confirmed', 'insufficient', 'superseded', 'revoked'].includes(decision))
    throw conflict('decision 只能是 confirmed / insufficient / superseded / revoked', 'INVALID_FORMAL_REVIEW')
  const dispositionRaw = String(payload.disposition || '').trim().toLowerCase()
  if (dispositionRaw && !['excluded', 'fixed', 'none'].includes(dispositionRaw))
    throw conflict('disposition 只能是 excluded / fixed / none', 'INVALID_FORMAL_REVIEW')
  const disposition = dispositionRaw === 'none' ? '' : dispositionRaw
  const issueConfirmed = decision === 'confirmed'
    ? (payload.issueConfirmed === undefined ? disposition === '' : payload.issueConfirmed === true)
    : false
  let ratingSystem = cleanText(payload.ratingSystem ?? payload.rating_system, 80)
  let formalSeverity = normalizeFormalSeverity(payload.formalSeverity ?? payload.formal_severity)
  const rawSeverity = payload.formalSeverity ?? payload.formal_severity
  if (rawSeverity !== undefined && rawSeverity !== null && String(rawSeverity).trim() !== '' && !formalSeverity)
    throw conflict('formalSeverity 只能是 critical/high/medium/low/none', 'INVALID_FORMAL_REVIEW')
  const rawScore = payload.ratingScore ?? payload.rating_score ?? payload.score ?? ''
  const ratingScore = rawScore === undefined || rawScore === null ? '' : String(rawScore).trim()
  if (decision === 'confirmed' && issueConfirmed === false && disposition === '')
    throw conflict('确认决定需要 issueConfirmed=true 或明确处置', 'INVALID_FORMAL_REVIEW')
  const ruleVersion = cleanText(payload.ruleVersion ?? payload.rule_version, 200)
  const basisNote = cleanMultiline(payload.basisNote ?? payload.note ?? payload.reason, 4000)
  if (decision === 'confirmed' && issueConfirmed && !basisNote)
    throw conflict('确认问题事实需要人工依据说明', 'INVALID_FORMAL_REVIEW')
  if (decision === 'confirmed' && formalSeverity && !ratingSystem)
    throw conflict('正式定级需要明确的评级制度', 'INVALID_FORMAL_REVIEW')
  if (decision === 'confirmed' && formalSeverity && !ruleVersion)
    throw conflict('正式定级需要制度或规则版本', 'INVALID_FORMAL_REVIEW')
  if (decision === 'confirmed' && formalSeverity && !basisNote)
    throw conflict('正式定级需要人工依据说明', 'INVALID_FORMAL_REVIEW')
  if (ratingSystem.toLowerCase() === 'cvss-v4.0' || ratingSystem.toLowerCase() === 'cvss4' || ratingSystem.toLowerCase() === 'cvss_v4') {
    const parsed = parseCvssV4Score(ratingScore, formalSeverity || null)
    if (!parsed.valid) throw conflict(`CVSS v4.0 评分无效：${parsed.reason}`, 'INVALID_CVSS')
    formalSeverity = parsed.derivedSeverity
  } else if (formalSeverity && !ratingSystem) {
    throw conflict('正式定级需要明确的评级制度', 'INVALID_FORMAL_REVIEW')
  }
  if (decision === 'confirmed' && disposition === 'excluded' && !basisNote)
    throw conflict('排除处置需要依据说明', 'INVALID_FORMAL_REVIEW')
  if (decision === 'confirmed' && disposition === 'fixed' && !basisNote)
    throw conflict('修复处置需要依据说明', 'INVALID_FORMAL_REVIEW')
  return {
    decision, issueConfirmed, formalSeverity: formalSeverity || '', ratingSystem,
    ratingScore, ratingVector: cleanText(payload.ratingVector ?? payload.rating_vector, 800),
    ruleVersion,
    basisNote, disposition,
    author: cleanText(payload.author, 80) || 'desktop-action',
  }
}

export function saveFindingFormalReview(store, payload = {}, author = 'desktop-action', ctx = null) {
  const root = String(payload.rootId || payload.sessionId || '')
  const findingId = String(payload.findingId || payload.findingRef?.id || '')
  if (!root || !findingId) throw conflict('缺少 rootId 或 findingId', 'MISSING_PREREQUISITE')
  const requestId = requestIdOf(payload.requestId)
  const roundId = String(payload.roundId || '')
  const finding = readFindingRow(store, root, findingId)
  assertFindingEditable(store, root, findingId, ctx)
  if (!finding) throw conflict('finding not found', 'MISSING_PREREQUISITE')
  const actor = cleanText(author || payload.author, 80) || 'desktop-action'
  if (author && payload.author && cleanText(payload.author, 80) !== cleanText(author, 80))
    throw conflict('提交者身份与可信调用者不一致', 'IDENTITY_MISMATCH')
  const identityVerified = actor !== 'desktop-action' && actor !== 'desktop-user'
  const legacyBasis = formalBasisDigest(finding)
  const name = latestSubstantiveName(readNameRows(store, root, findingId, { historical: Boolean(roundId), roundId }))
  const basisDigest = versionedFormalBasisDigest(finding, name)
  const input = normalizeFormalInput({ ...payload, author: actor })
  const inputDigest = orphanInputDigest('formal', [root, findingId, roundId, input.decision, input.issueConfirmed,
    input.formalSeverity, input.ratingSystem, input.ratingScore, input.ratingVector, input.ruleVersion, input.basisNote, input.disposition])
  const existing = store.db.prepare('SELECT * FROM saker_finding_formal_reviews WHERE session_id=? AND finding_id=? AND request_id=?')
    .get(root, findingId, requestId)
  if (existing) {
    if (existing.input_digest !== inputDigest)
      throw conflict('同一请求 ID 已用于不同的复核内容；请用新的请求 ID', 'REVIEW_CONFLICT')
    return { ok: true, idempotent: true, formalReview: formalRowView(existing, basisDigest), reviewRevision: Number(existing.review_seq) || 0 }
  }
  if (payload.expectedFindingRevision !== undefined && String(payload.expectedFindingRevision) !== String(finding.updated_at || ''))
    throw conflict('这条发现或它的内容已在另一窗口更新', 'PRESENTATION_CONFLICT', { currentRevision: finding.updated_at || '' })
  if (payload.expectedBasisDigest !== undefined && String(payload.expectedBasisDigest)
    && ![basisDigest, legacyBasis].includes(String(payload.expectedBasisDigest)))
    throw conflict('复核依据已变化；请重新核对后提交', 'BASIS_CONFLICT', { currentBasisDigest: basisDigest })
  const currentRows = readFormalRows(store, root, findingId, { currentBasis: basisDigest })
  const headSeq = currentRows[0]?.reviewSeq || 0
  const expectedHead = Number(payload.expectedHeadSeq)
  if (payload.expectedHeadSeq !== undefined && Number.isFinite(expectedHead) && expectedHead !== headSeq)
    throw conflict('人工复核历史已在另一窗口更新', 'REVIEW_CONFLICT', { current: currentRows[0] || null })
  store.db.exec('BEGIN IMMEDIATE')
  try {
    const existing = store.db.prepare('SELECT * FROM saker_finding_formal_reviews WHERE session_id=? AND finding_id=? AND request_id=?')
      .get(root, findingId, requestId)
    if (existing) {
      if (existing.input_digest !== inputDigest)
        throw conflict('同一请求 ID 已用于不同的复核内容；请用新的请求 ID', 'REVIEW_CONFLICT')
      store.db.exec('COMMIT')
      return { ok: true, idempotent: true, formalReview: formalRowView(existing, basisDigest), reviewRevision: Number(existing.review_seq) || 0 }
    }
    const lockedFinding = readFindingRow(store, root, findingId)
    if (payload.expectedFindingRevision !== undefined && String(payload.expectedFindingRevision) !== String(lockedFinding?.updated_at || ''))
      throw conflict('这条发现或它的内容已在另一窗口更新', 'PRESENTATION_CONFLICT',
        { currentRevision: lockedFinding?.updated_at || '' })
    const lockedNames = readNameRows(store, root, findingId, { historical: Boolean(roundId), roundId })
    const lockedLegacy = formalBasisDigest(lockedFinding)
    const lockedBasis = versionedFormalBasisDigest(lockedFinding, latestSubstantiveName(lockedNames))
    if (payload.expectedBasisDigest !== undefined && String(payload.expectedBasisDigest)
      && ![lockedBasis, lockedLegacy].includes(String(payload.expectedBasisDigest)))
      throw conflict('复核依据已变化；请重新核对后提交', 'BASIS_CONFLICT', { currentBasisDigest: lockedBasis })
    const lockedContext = { legacy: lockedLegacy, versioned: lockedBasis }
    const lockedRows = readFormalRows(store, root, findingId, { currentBasis: lockedContext })
    const lockedHeadSeq = lockedRows[0]?.reviewSeq || 0
    if (payload.expectedHeadSeq !== undefined && Number.isFinite(expectedHead) && expectedHead !== lockedHeadSeq)
      throw conflict('人工复核历史已在另一窗口更新', 'REVIEW_CONFLICT', { current: lockedRows[0] || null })
    const maxReviewSeq = Number(store.db.prepare('SELECT COALESCE(MAX(review_seq),0) AS n FROM saker_finding_formal_reviews WHERE session_id=? AND finding_id=?')
      .get(root, findingId)?.n || 0)
    const seq = maxReviewSeq + 1
    const createdAt = nowIso()
    store.db.prepare(`INSERT INTO saker_finding_formal_reviews
      (session_id,finding_id,review_seq,round_id,request_id,input_digest,finding_revision,basis_digest,decision,issue_confirmed,
       formal_severity,rating_system,rating_score,rating_vector,rule_version,basis_note,disposition,author,identity_verified,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(root, findingId, seq, roundId, requestId, inputDigest, String(lockedFinding?.updated_at || ''), lockedBasis, input.decision,
        input.issueConfirmed ? 1 : 0, input.formalSeverity || '', input.ratingSystem || '', input.ratingScore || '',
        input.ratingVector || '', input.ruleVersion || '', input.basisNote || '', input.disposition || '',
        actor, identityVerified ? 1 : 0, createdAt)
    store.db.exec('COMMIT')
    const formalReview = {
      reviewSeq: seq, revision: seq, roundId, requestId, findingRevision: String(lockedFinding?.updated_at || ''),
      basisDigest: lockedBasis, decision: input.decision, issueConfirmed: input.issueConfirmed,
      formalSeverity: input.formalSeverity || null, ratingSystem: input.ratingSystem || '',
      ratingScore: input.ratingScore || '', ratingVector: input.ratingVector || '',
      ruleVersion: input.ruleVersion || '', basisNote: input.basisNote || '',
      disposition: input.disposition || '', author: actor,
      identityVerified, createdAt, current: input.decision !== 'revoked' && input.decision !== 'superseded',
      stale: false, revoked: input.decision === 'revoked',
    }
    return { ok: true, idempotent: false, formalReview, reviewRevision: seq }
  } catch (error) {
    try { store.db.exec('ROLLBACK') } catch { /* already committed */ }
    throw error
  }
}

export function readFindingNameRequest(store, rootId, findingId, requestId) {
  const row = store.db.prepare('SELECT * FROM saker_finding_names WHERE session_id=? AND finding_id=? AND request_id=?')
    .get(String(rootId || ''), String(findingId || ''), String(requestId || ''))
  return row ? nameRowView(row) : null
}

export function readFindingFormalRequest(store, rootId, findingId, requestId) {
  const row = store.db.prepare('SELECT * FROM saker_finding_formal_reviews WHERE session_id=? AND finding_id=? AND request_id=?')
    .get(String(rootId || ''), String(findingId || ''), String(requestId || ''))
  if (!row) return null
  const finding = readFindingRow(store, rootId, findingId)
  const names = readNameRows(store, rootId, findingId, { historical: Boolean(row.round_id), roundId: row.round_id || '' })
  return formalRowView(row, basisContext(finding, names))
}

function latestByKey(rows, owner, id) {
  return rows.find(row => String(row.session_id) === String(owner) && String(row.finding_id) === String(id)) || null
}

// Batch attach presentations for a page of findings. This issues a fixed
// number of SQL queries for names, formal reviews and basis rows, never one
// query per finding.
export function attachFindingPresentations(store, rows, options = {}) {
  if (!Array.isArray(rows) || !rows.length) return rows || []
  const historical = options.historical === true
  const historicalBlocked = historical && options.historicalAvailable === false
  const roundFilter = historical ? String(options.roundId || '') : ''
  const keyOf = row => String(row.sessionId || row.session_id || options.rootId || '') + '\0'
    + String(row.findingId || row.id || '')
  const byOwner = new Map()
  for (const row of rows) {
    const owner = String(row.sessionId || row.session_id || options.rootId || '')
    const id = String(row.findingId || row.id || '')
    if (!owner || !id) continue
    if (!byOwner.has(owner)) byOwner.set(owner, new Set())
    byOwner.get(owner).add(id)
  }
  const queryIn = (table, owner, ids, roundColumn = null, orderBy = '') => {
    const marks = Array.from({ length: ids.length }, () => '?').join(',')
    const params = [owner, ...ids]
    let sql = 'SELECT * FROM ' + table + ' WHERE session_id=? AND finding_id IN (' + marks + ')'
    if (table === 'saker_finding_names') {
      sql += ` AND NOT EXISTS (SELECT 1 FROM saker_finding_presentation_undos u
        WHERE u.session_id=saker_finding_names.session_id AND u.finding_id=saker_finding_names.finding_id
          AND u.target_table='saker_finding_names' AND u.target_seq=saker_finding_names.name_seq)`
    } else if (table === 'saker_finding_formal_reviews') {
      sql += ` AND NOT EXISTS (SELECT 1 FROM saker_finding_presentation_undos u
        WHERE u.session_id=saker_finding_formal_reviews.session_id AND u.finding_id=saker_finding_formal_reviews.finding_id
          AND u.target_table='saker_finding_formal_reviews' AND u.target_seq=saker_finding_formal_reviews.review_seq)`
    }
    if (roundColumn && roundFilter) { sql += ' AND ' + roundColumn + '=?'; params.push(roundFilter) }
    if (roundColumn && roundFilter && options.asOfCutoff) { sql += ' AND created_at<=?'; params.push(String(options.asOfCutoff)) }
    return store.db.prepare(sql + (orderBy ? ' ORDER BY ' + orderBy : '')).all(...params)
  }
  const metaMap = new Map()
  const accessMap = new Map()
  const sourceErrors = new Map()
  const nameRows = []
  const nameErrors = new Map()
  const reviewErrors = new Map()
  const formalRows = []
  const basisMap = new Map()
  const contentMap = new Map()
  for (const row of rows) {
    const key = keyOf(row)
    if (typeof row.basisDigest === 'string' && row.basisDigest) basisMap.set(key, row.basisDigest)
    if (typeof row.contentDigest === 'string' && row.contentDigest) contentMap.set(key, row.contentDigest)
  }
  for (const [owner, idSet] of byOwner) {
    const ids = [...idSet]
    for (let chunkStart = 0; chunkStart < ids.length; chunkStart += 400) {
      const chunk = ids.slice(chunkStart, chunkStart + 400)
      try {
        for (const row of queryIn('saker_finding_meta', owner, chunk))
          metaMap.set(String(row.session_id) + '\0' + String(row.finding_id), row)
      } catch (batchError) {
        for (const id of chunk) {
          try {
            const row = queryIn('saker_finding_meta', owner, [id])[0]
            if (row) metaMap.set(String(row.session_id) + '\0' + String(row.finding_id), row)
          } catch (error) { sourceErrors.set(owner + '\0' + id, String(error?.message || batchError || error)) }
        }
      }
      try {
        for (const row of queryIn('saker_finding_access', owner, chunk))
          accessMap.set(String(row.session_id) + '\0' + String(row.finding_id), row)
      } catch {
        for (const id of chunk) accessMap.set(owner + '\0' + id, { visible: 0, authorized: 0, __readError: 1 })
      }
      if (!historicalBlocked) {
        try {
          for (const row of queryIn('saker_finding_names', owner, chunk, 'round_id', 'name_seq DESC'))
            nameRows.push(row)
        } catch (batchError) {
          for (const id of chunk) {
            try {
              for (const row of queryIn('saker_finding_names', owner, [id], 'round_id', 'name_seq DESC'))
                nameRows.push(row)
            } catch (error) { nameErrors.set(owner + '\0' + id, String(error?.message || batchError || error)) }
          }
        }
      }
      try {
        const missing = chunk.filter(id => !basisMap.has(owner + '\0' + id) || !contentMap.has(owner + '\0' + id))
        if (missing.length) {
          const marks = Array.from({ length: missing.length }, () => '?').join(',')
          for (const row of store.db.prepare('SELECT * FROM findings WHERE session_id=? AND id IN (' + marks + ')')
            .all(owner, ...missing)) {
            const rowKey = owner + '\0' + String(row.id)
            if (!basisMap.has(rowKey)) basisMap.set(rowKey, formalBasisDigest(row))
            if (!contentMap.has(rowKey)) contentMap.set(rowKey, formalContentDigest(row))
          }
        }
      } catch (batchError) {
        for (const id of chunk) reviewErrors.set(owner + '\0' + id, String(batchError?.message || batchError))
      }
      if (!historicalBlocked) {
        try {
          for (const row of queryIn('saker_finding_formal_reviews', owner, chunk, 'round_id', 'review_seq DESC'))
            formalRows.push(row)
        } catch (batchError) {
          for (const id of chunk) {
            try {
              for (const row of queryIn('saker_finding_formal_reviews', owner, [id], 'round_id', 'review_seq DESC'))
                formalRows.push(row)
            } catch (error) { reviewErrors.set(owner + '\0' + id, String(error?.message || batchError || error)) }
          }
        }
      }
    }
  }
  nameRows.sort((a, b) => Number(b.name_seq) - Number(a.name_seq))
  formalRows.sort((a, b) => Number(b.review_seq) - Number(a.review_seq))
  const allowed = row => {
    const key = keyOf(row)
    if (options.canView && options.canView({ sessionId: String(row.sessionId || row.session_id || options.rootId || ''),
      findingId: String(row.findingId || row.id || '') }) !== true) return false
    const access = accessMap.get(key)
    if (!access) return true
    return Number(access.visible) !== 0 && Number(access.authorized) !== 0 && !access.__readError
  }
  return rows.filter(row => options.enforceAccess === false || allowed(row)).map(row => {
    const owner = String(row.sessionId || row.session_id || options.rootId || '')
    const id = String(row.findingId || row.id || '')
    const key = owner + '\0' + id
    const meta = metaMap.get(key) || null
    const namesForRow = nameRows.filter(item => String(item.session_id) === owner && String(item.finding_id) === id)
    const latestName = namesForRow[0] || null
    const substantiveName = namesForRow.find(item => Number(item.substantive) !== 0) || null
    const formalForRow = formalRows.filter(item => String(item.session_id) === owner && String(item.finding_id) === id)
    const latestFormal = formalForRow[0] || null
    const versionUnresolved = historical && (
      (row.archived === true && !String(row.objectVersion ?? row.object_version ?? '').trim())
      || [...namesForRow, ...formalForRow].some(item => !String(item.finding_revision ?? '').trim())
    )
    const legacy = basisMap.get(key) || null
    const contentDigest = contentMap.get(key) || legacy
    const versioned = contentDigest
      ? 'v3:' + contentDigest + ':' + nameBasisFingerprint(substantiveName ? nameRowView(substantiveName) : null) : null
    const basis = legacy ? { legacy, versioned } : null
    const conflict = formalForRow.length > 1
      && String(formalForRow[0].basis_digest) === String(formalForRow[1].basis_digest)
      && String(formalForRow[0].created_at) === String(formalForRow[1].created_at)
      && (formalForRow[0].decision !== formalForRow[1].decision
        || formalForRow[0].formal_severity !== formalForRow[1].formal_severity)
    const formalReview = latestFormal ? { ...formalRowView(latestFormal, basis), conflict } : null
    const nameMeta = latestName ? nameRowView(latestName).name : undefined
    const sourceKind = row.sourceKind ?? row.presentation?.sourceKind ?? meta?.source_kind ?? 'unverified'
    const sourceReadError = sourceErrors.get(key) || ''
    const readError = reviewErrors.get(key) || nameErrors.get(key) || ''
    const historicalAvailable = historical
      ? (!historicalBlocked && (!!latestName || !!latestFormal))
      : true
    const presentation = toFindingPresentation({
      ...row, sessionId: owner, findingId: id,
      sourceKind, sourceReadError,
      recordType: row.recordType ?? row.presentation?.recordType ?? meta?.record_type,
    }, {
      ...options, nameMeta, formalReview, roundId: row.roundId || options.roundId || '',
      reviewReadError: readError || row.reviewReadError || options.reviewReadError || '',
      sourceReadError,
      historical, historicalAvailable, versionUnresolved,
      reviewConflict: conflict,
    })
    const nameRevision = Number(latestName?.name_seq || 0)
    const attached = {
      ...row, presentation,
      displayTitle: presentation.displayTitle,
      finalSeverity: presentation.finalSeverity,
      finalSeverityLabel: presentation.finalSeverityLabel,
      originalSeverity: presentation.originalSeverity,
      originalSeverityLabel: presentation.originalSeverityLabel,
      reviewState: presentation.reviewState,
      reviewStateLabel: presentation.reviewStateLabel,
      sourceKind: presentation.sourceKind,
      sourceReadError,
      recordType: presentation.recordType,
      titleState: presentation.titleState,
      referenceState: presentation.referenceState,
      referenceLabel: presentation.referenceLabel,
      deliveryState: presentation.deliveryState,
      deliveryLabel: presentation.deliveryLabel,
      formalReview,
      nameRevision,
      reviewReadError: readError || row.reviewReadError || '',
    }
    attached.presentationRevision = findingPresentationRevision(attached)
    return attached
  })
}

// Single-finding metadata used by the detail inspector. Returns full history so
// the UI can show prior decisions and current validity separately.
export function findingPresentationDetail(store, rootId, findingId, row, options = {}) {
  const root = String(rootId || '')
  const id = String(findingId || row?.findingId || row?.id || '')
  const finding = readFindingRow(store, root, id)
  const historical = options.historical === true
  const historicalBlocked = historical && options.historicalAvailable === false
  const roundId = String(options.roundId || '')
  const asOfCutoff = historical ? String(options.asOfCutoff || '') : ''
  let names = [], nameReadError = ''
  if (!historicalBlocked) {
    try {
      names = readNameRows(store, root, id, { historical, roundId, asOfCutoff })
    } catch (error) {
      nameReadError = String(error?.message || error)
    }
  }
  const basisView = options.historical === true && row && Object.prototype.hasOwnProperty.call(row, 'description')
    ? {
        legacy: formalBasisDigest(row),
        versioned: versionedFormalBasisDigest(row, latestSubstantiveName(names)),
      }
    : basisContext(finding, names)
  const basis = basisView.versioned || basisView.legacy || null
  let formal = [], reviewReadError = ''
  if (!historicalBlocked) {
    try {
      formal = readFormalRows(store, root, id, { historical, roundId, currentBasis: basisView, asOfCutoff })
    } catch (error) {
      reviewReadError = String(error?.message || error)
    }
  }
  if (!reviewReadError && nameReadError) reviewReadError = nameReadError
  const versionUnresolved = options.versionUnresolved === true || (historical && (
    (row && Object.prototype.hasOwnProperty.call(row, 'objectVersion') && !String(row.objectVersion || '').trim())
    || names.some(item => !String(item.findingRevision || item.finding_revision || '').trim())
    || formal.some(item => !String(item.findingRevision || item.finding_revision || '').trim())
  ))
  const reviewConflict = formal.length > 1
    && formal[0].basisDigest === formal[1].basisDigest
    && String(formal[0].createdAt || '') === String(formal[1].createdAt || '')
    && (formal[0].decision !== formal[1].decision || formal[0].formalSeverity !== formal[1].formalSeverity)
  if (reviewConflict && formal[0]) formal[0] = { ...formal[0], conflict: true }
  let meta = null, sourceReadError = ''
  try {
    meta = readFindingMeta(store, root, id)
  } catch (error) {
    sourceReadError = String(error?.message || error)
  }
  const historicalAvailable = historical ? (!historicalBlocked && (names.length > 0 || formal.length > 0)) : true
  const presentation = toFindingPresentation({
    ...(row || {}), sessionId: root, findingId: id,
    sourceKind: row?.sourceKind ?? row?.presentation?.sourceKind ?? meta?.source_kind,
    recordType: row?.recordType ?? row?.presentation?.recordType ?? meta?.record_type,
  }, {
    ...options, nameMeta: names[0]?.name, formalReview: formal[0] || null, reviewConflict,
    reviewReadError, sourceReadError,
    roundId, historical, historicalAvailable, versionUnresolved,
  })
  const revision = historical && row && (row.updatedAt || row.updated_at)
    ? String(row.updatedAt || row.updated_at || '')
    : String(finding?.updated_at || row?.updatedAt || row?.revision || '')
  const detail = {
    presentation: { ...presentation, editable: !historical && !!finding
      && (options.canEdit === undefined ? findingEditAllowed(store, root, id) : options.canEdit === true) },
    reviewReadError, sourceReadError,
    nameLatest: names[0] || null, nameHistory: names,
    nameRevision: Number(names[0]?.nameSeq || 0),
    formalReview: formal[0] || null, formalHistory: formal,
    findingRevision: revision,
    historicalAvailable,
    presentationBasisDigest: basis || '',
    displayTitle: presentation.displayTitle, finalSeverity: presentation.finalSeverity,
    finalSeverityLabel: presentation.finalSeverityLabel, reviewState: presentation.reviewState,
    reviewStateLabel: presentation.reviewStateLabel,
    originalSeverity: presentation.originalSeverity, originalSeverityLabel: presentation.originalSeverityLabel,
    sourceKind: presentation.sourceKind, recordType: presentation.recordType, titleState: presentation.titleState,
    referenceState: presentation.referenceState, referenceLabel: presentation.referenceLabel,
    deliveryState: presentation.deliveryState, deliveryLabel: presentation.deliveryLabel,
    reasonCode: presentation.reasonCode, formalCounted: presentation.formalCounted,
    originalTitle: presentation.originalTitle,
  }
  detail.presentationRevision = findingPresentationRevision({ ...row, ...detail, presentation: detail.presentation })
  return detail
}
