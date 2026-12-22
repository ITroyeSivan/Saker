// Append-only presentation metadata: normalized display name fields and human
// formal severity decisions. Original finding rows, evidence reviews and notes
// are never overwritten by these helpers.
import { createHash } from 'node:crypto'
import { FORMAL_SEVERITIES, normalizeFormalSeverity, parseCvssV4Score, toFindingPresentation } from './finding-presentation.js'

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
`

const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const cleanText = (value, max = 200) => String(value ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
const cleanMultiline = (value, max = 2000) => String(value ?? '').replace(/\u0000/g, '').trim().slice(0, max)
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

export function writeFindingMeta(store, rootId, findingId, { sourceKind, recordType, roundId = '' } = {}) {
  const root = String(rootId || '')
  const id = String(findingId || '')
  if (!root || !id) return
  const existing = store.db.prepare('SELECT source_kind,record_type,round_id FROM saker_finding_meta WHERE session_id=? AND finding_id=?').get(root, id)
  const source = sourceKind === undefined ? (existing?.source_kind || 'formal')
    : (String(sourceKind) === 'sample' || String(sourceKind) === 'unverified' ? String(sourceKind) : 'formal')
  const type = recordType === undefined ? (existing?.record_type || 'issue')
    : (String(recordType) === 'info' ? 'info' : 'issue')
  store.db.prepare(`INSERT INTO saker_finding_meta(session_id,finding_id,source_kind,record_type,round_id,updated_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(session_id,finding_id) DO UPDATE SET
    source_kind=excluded.source_kind, record_type=excluded.record_type,
    round_id=CASE WHEN excluded.round_id<>'' THEN excluded.round_id ELSE round_id END, updated_at=excluded.updated_at`)
    .run(root, id, source, type, String(roundId || ''), nowIso())
}

export function readFindingMeta(store, rootId, findingId) {
  try {
    return store.db.prepare('SELECT source_kind,record_type,round_id FROM saker_finding_meta WHERE session_id=? AND finding_id=?')
      .get(String(rootId || ''), String(findingId || '')) || null
  } catch { return null }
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

function nameRowView(row) {
  return {
    nameSeq: Number(row.name_seq) || 0, revision: Number(row.name_seq) || 0,
    roundId: row.round_id || '', requestId: row.request_id,
    findingRevision: row.finding_revision,
    name: { entity: row.entity || '', system: row.system_name || '', location: row.location || '', issueType: row.issue_type || '' },
    author: row.author || '', identityVerified: false, createdAt: row.created_at,
  }
}

function formalRowView(row, currentBasis = null) {
  const basisCurrent = currentBasis === null || String(row.basis_digest || '') === String(currentBasis)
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
    basisNote: row.basis_note || '', disposition: row.disposition || '',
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

function readNameRows(store, rootId, findingId, { historical = false, roundId = '' } = {}) {
  const db = store.db
  const rows = historical && roundId
    ? db.prepare('SELECT * FROM saker_finding_names WHERE session_id=? AND finding_id=? AND round_id=? ORDER BY name_seq DESC').all(rootId, findingId, roundId)
    : db.prepare('SELECT * FROM saker_finding_names WHERE session_id=? AND finding_id=? ORDER BY name_seq DESC').all(rootId, findingId)
  return rows.map(nameRowView)
}

function readFormalRows(store, rootId, findingId, { historical = false, roundId = '', currentBasis = null } = {}) {
  const db = store.db
  const rows = historical && roundId
    ? db.prepare('SELECT * FROM saker_finding_formal_reviews WHERE session_id=? AND finding_id=? AND round_id=? ORDER BY review_seq DESC').all(rootId, findingId, roundId)
    : db.prepare('SELECT * FROM saker_finding_formal_reviews WHERE session_id=? AND finding_id=? ORDER BY review_seq DESC').all(rootId, findingId)
  return rows.map(row => formalRowView(row, currentBasis))
}

export function readFindingPresentationMeta(store, rootId, findingId, options = {}) {
  const root = String(rootId || '')
  const id = String(findingId || '')
  const finding = readFindingRow(store, root, id)
  const basis = finding ? formalBasisDigest(finding) : null
  const names = readNameRows(store, root, id, options)
  const reviews = readFormalRows(store, root, id, { ...options, currentBasis: basis })
  return {
    findingRevision: String(finding?.updated_at || ''),
    basisDigest: basis,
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
  const basis = finding ? formalBasisDigest(finding) : null
  return readFormalRows(store, rootId, findingId, { ...options, currentBasis: basis })
}

function normalizedName(input = {}) {
  return {
    entity: cleanText(input.entity, 200),
    system: cleanText(input.system ?? input.systemName ?? input.system_name, 240),
    location: cleanText(input.location, 300),
    issueType: cleanText(input.issueType ?? input.issue_type, 200),
  }
}

export function saveFindingName(store, payload = {}, author = 'desktop-user') {
  const root = String(payload.rootId || payload.sessionId || '')
  const findingId = String(payload.findingId || payload.findingRef?.id || '')
  if (!root || !findingId) throw conflict('缺少 rootId 或 findingId', 'MISSING_PREREQUISITE')
  const requestId = requestIdOf(payload.requestId)
  const roundId = String(payload.roundId || '')
  const name = normalizedName(payload.name || payload.fields || payload)
  const finding = readFindingRow(store, root, findingId)
  if (!finding) throw conflict('finding not found', 'MISSING_PREREQUISITE')
  const currentRows = readNameRows(store, root, findingId)
  const inputDigest = orphanInputDigest('name', [root, findingId, roundId, name.entity, name.system, name.location, name.issueType])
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
    const seq = (Number(currentRows[0]?.nameSeq) || 0) + 1
    const createdAt = nowIso()
    store.db.prepare(`INSERT INTO saker_finding_names
      (session_id,finding_id,name_seq,round_id,request_id,input_digest,finding_revision,entity,system_name,location,issue_type,author,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(root, findingId, seq, roundId, requestId, inputDigest, String(finding.updated_at || ''), name.entity, name.system, name.location, name.issueType, cleanText(author, 80) || 'desktop-user', createdAt)
    store.db.exec('COMMIT')
    return { ok: true, idempotent: false, name: { nameSeq: seq, revision: seq, roundId, requestId, findingRevision: String(finding.updated_at || ''), name, author: cleanText(author, 80) || 'desktop-user', identityVerified: false, createdAt }, nameRevision: seq }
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
  if (ratingSystem.toLowerCase() === 'cvss-v4.0' || ratingSystem.toLowerCase() === 'cvss4' || ratingSystem.toLowerCase() === 'cvss_v4') {
    const parsed = parseCvssV4Score(ratingScore, formalSeverity || null)
    if (!parsed.valid) throw conflict(`CVSS v4.0 评分无效：${parsed.reason}`, 'INVALID_CVSS')
    formalSeverity = parsed.derivedSeverity
  } else if (formalSeverity && !ratingSystem) {
    // Persisted but intentionally unresolved until a rule source is supplied.
    ratingSystem = ''
  }
  const basisNote = cleanMultiline(payload.basisNote ?? payload.note ?? payload.reason, 4000)
  if (decision === 'confirmed' && disposition === 'excluded' && !basisNote)
    throw conflict('排除处置需要依据说明', 'INVALID_FORMAL_REVIEW')
  if (decision === 'confirmed' && disposition === 'fixed' && !basisNote)
    throw conflict('修复处置需要依据说明', 'INVALID_FORMAL_REVIEW')
  return {
    decision, issueConfirmed, formalSeverity: formalSeverity || '', ratingSystem,
    ratingScore, ratingVector: cleanText(payload.ratingVector ?? payload.rating_vector, 800),
    ruleVersion: cleanText(payload.ruleVersion ?? payload.rule_version, 200),
    basisNote, disposition,
    author: cleanText(payload.author, 80) || 'desktop-action',
  }
}

export function saveFindingFormalReview(store, payload = {}, author = 'desktop-action') {
  const root = String(payload.rootId || payload.sessionId || '')
  const findingId = String(payload.findingId || payload.findingRef?.id || '')
  if (!root || !findingId) throw conflict('缺少 rootId 或 findingId', 'MISSING_PREREQUISITE')
  const requestId = requestIdOf(payload.requestId)
  const roundId = String(payload.roundId || '')
  const finding = readFindingRow(store, root, findingId)
  if (!finding) throw conflict('finding not found', 'MISSING_PREREQUISITE')
  const basisDigest = formalBasisDigest(finding)
  const input = normalizeFormalInput({ ...payload, author: author || payload.author })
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
    && String(payload.expectedBasisDigest) !== basisDigest)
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
    const seq = headSeq + 1
    const createdAt = nowIso()
    store.db.prepare(`INSERT INTO saker_finding_formal_reviews
      (session_id,finding_id,review_seq,round_id,request_id,input_digest,finding_revision,basis_digest,decision,issue_confirmed,
       formal_severity,rating_system,rating_score,rating_vector,rule_version,basis_note,disposition,author,identity_verified,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(root, findingId, seq, roundId, requestId, inputDigest, String(finding.updated_at || ''), basisDigest, input.decision,
        input.issueConfirmed ? 1 : 0, input.formalSeverity || '', input.ratingSystem || '', input.ratingScore || '',
        input.ratingVector || '', input.ruleVersion || '', input.basisNote || '', input.disposition || '',
        input.author || 'desktop-action', 0, createdAt)
    store.db.exec('COMMIT')
    const formalReview = {
      reviewSeq: seq, revision: seq, roundId, requestId, findingRevision: String(finding.updated_at || ''),
      basisDigest, decision: input.decision, issueConfirmed: input.issueConfirmed,
      formalSeverity: input.formalSeverity || null, ratingSystem: input.ratingSystem || '',
      ratingScore: input.ratingScore || '', ratingVector: input.ratingVector || '',
      ruleVersion: input.ruleVersion || '', basisNote: input.basisNote || '',
      disposition: input.disposition || '', author: input.author || 'desktop-action',
      identityVerified: false, createdAt, current: input.decision !== 'revoked' && input.decision !== 'superseded',
      stale: false, revoked: input.decision === 'revoked',
    }
    return { ok: true, idempotent: false, formalReview, reviewRevision: seq }
  } catch (error) {
    try { store.db.exec('ROLLBACK') } catch { /* already committed */ }
    throw error
  }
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
  const roundFilter = historical ? String(options.roundId || '') : ''
  const keys = new Map()
  for (const row of rows) {
    const owner = String(row.sessionId || row.session_id || options.rootId || '')
    const id = String(row.findingId || row.id || '')
    if (owner && id) keys.set(owner + '\0' + id, { owner, id })
  }
  const byOwner = new Map()
  for (const { owner, id } of keys.values()) {
    if (!byOwner.has(owner)) byOwner.set(owner, [])
    byOwner.get(owner).push(id)
  }
  const nameRows = []
  const formalRows = []
  const basisMap = new Map()
  for (const row of rows) {
    const owner = String(row.sessionId || row.session_id || options.rootId || '')
    const id = String(row.findingId || row.id || '')
    if (!owner || !id) continue
    if (typeof row.basisDigest === 'string') basisMap.set(owner + '\0' + id, row.basisDigest)
  }
  const metaMap = new Map()
  const readErrors = new Map()
  const queryIn = (table, owner, ids, roundColumn = null, orderBy = '') => {
    const placeholders = ids.map(() => '?').join(',')
    const params = [owner, ...ids]
    let sql = `SELECT * FROM ${table} WHERE session_id=? AND finding_id IN (${placeholders})`
    if (roundColumn && roundFilter) { sql += ` AND ${roundColumn}=?`; params.push(roundFilter) }
    return store.db.prepare(sql + (orderBy ? ' ORDER BY ' + orderBy : '')).all(...params)
  }
  for (const [owner, ids] of byOwner) {
    for (let chunkStart = 0; chunkStart < ids.length; chunkStart += 400) {
      const chunk = ids.slice(chunkStart, chunkStart + 400)
      try {
        for (const row of store.db.prepare(`SELECT session_id,finding_id,source_kind,record_type,round_id FROM saker_finding_meta WHERE session_id=? AND finding_id IN (${chunk.map(() => '?').join(',')})`)
          .all(owner, ...chunk)) metaMap.set(String(row.session_id) + '\0' + String(row.finding_id), row)
      } catch { /* metadata is optional; formal/issue defaults */ }
      try {
        for (const row of queryIn('saker_finding_names', owner, chunk, 'round_id', 'name_seq DESC')) nameRows.push(row)
      } catch { /* invalid name history does not hide the record */ }
      try {
        const missing = chunk.filter(id => !basisMap.has(owner + '\0' + id))
        if (missing.length) {
          const basisSql = `SELECT * FROM findings WHERE session_id=? AND id IN (${missing.map(() => '?').join(',')})`
          for (const row of store.db.prepare(basisSql).all(owner, ...missing)) {
            const basis = formalBasisDigest(row)
            basisMap.set(owner + '\0' + String(row.id), basis)
          }
        }
      } catch { /* compare with no basis => review unknown below if formal data is unreadable */ }
      try {
        for (const row of queryIn('saker_finding_formal_reviews', owner, chunk, 'round_id', 'review_seq DESC')) {
          formalRows.push({ ...row, __basis: basisMap.get(owner + '\0' + String(row.finding_id)) ?? null })
        }
      } catch (batchError) {
        // Isolate an unreadable formal-review row without discarding the rest of
        // the visible findings. This fallback only runs after the batch failure.
        for (const id of chunk) {
          try {
            for (const row of queryIn('saker_finding_formal_reviews', owner, [id], 'round_id', 'review_seq DESC')) {
              formalRows.push({ ...row, __basis: basisMap.get(owner + '\0' + String(row.finding_id)) ?? null })
            }
          } catch (error) {
            readErrors.set(owner + '\0' + id, String(error?.message || batchError || error))
          }
        }
      }
    }
  }
  nameRows.sort((a, b) => Number(b.name_seq) - Number(a.name_seq))
  formalRows.sort((a, b) => Number(b.review_seq) - Number(a.review_seq))
  return rows.map(row => {
    const owner = String(row.sessionId || row.session_id || options.rootId || '')
    const id = String(row.findingId || row.id || '')
    const key = owner + '\0' + id
    const latestName = latestByKey(nameRows, owner, id)
    const latestFormal = latestByKey(formalRows, owner, id)
    const formalReview = latestFormal ? formalRowView(latestFormal, basisMap.get(key) ?? null) : null
    const nameMeta = latestName ? nameRowView(latestName).name : undefined
    if (readErrors.has(key)) {
      const failurePresentation = toFindingPresentation({
        ...row, sessionId: owner, findingId: id,
        sourceKind: row.sourceKind ?? row.presentation?.sourceKind ?? metaMap.get(key)?.source_kind,
        recordType: row.recordType ?? row.presentation?.recordType ?? metaMap.get(key)?.record_type,
      }, { ...options, nameMeta, formalReview: null, reviewReadError: readErrors.get(key),
        roundId: row.roundId || options.roundId || '', historical })
      return {
        ...row, presentation: { ...failurePresentation, reviewState: 'unknown', reviewStateLabel: '状态待核', finalSeverity: null, finalSeverityLabel: '状态待核' },
        displayTitle: failurePresentation.displayTitle || row.title || id,
        finalSeverity: null, finalSeverityLabel: '状态待核',
        originalSeverity: failurePresentation.originalSeverity, originalSeverityLabel: failurePresentation.originalSeverityLabel,
        reviewState: 'unknown', reviewStateLabel: '状态待核', sourceKind: failurePresentation.sourceKind,
        recordType: failurePresentation.recordType, titleState: failurePresentation.titleState,
        referenceState: failurePresentation.referenceState, referenceLabel: failurePresentation.referenceLabel,
        deliveryState: failurePresentation.deliveryState, deliveryLabel: failurePresentation.deliveryLabel,
        reviewReadError: readErrors.get(key),
        formalReview: null,
      }
    }
    const presentation = toFindingPresentation({
      ...row, sessionId: owner, findingId: id,
      sourceKind: row.sourceKind ?? row.presentation?.sourceKind ?? metaMap.get(key)?.source_kind,
      recordType: row.recordType ?? row.presentation?.recordType ?? metaMap.get(key)?.record_type,
    }, {
      ...options, nameMeta, formalReview, roundId: row.roundId || options.roundId || '',
      reviewReadError: row.reviewReadError || options.reviewReadError || '',
      historical, historicalAvailable: historical ? !!latestName || !!latestFormal || options.historicalAvailable === true : true,
    })
    return {
      ...row,
      presentation,
      displayTitle: presentation.displayTitle,
      finalSeverity: presentation.finalSeverity,
      finalSeverityLabel: presentation.finalSeverityLabel,
      originalSeverity: presentation.originalSeverity,
      originalSeverityLabel: presentation.originalSeverityLabel,
      reviewState: presentation.reviewState,
      reviewStateLabel: presentation.reviewStateLabel,
      sourceKind: presentation.sourceKind,
      recordType: presentation.recordType,
      titleState: presentation.titleState,
      referenceState: presentation.referenceState === 'unknown' ? (row.referenceState || 'unknown') : presentation.referenceState,
      referenceLabel: presentation.referenceLabel,
      deliveryState: presentation.deliveryState,
      deliveryLabel: presentation.deliveryLabel,
      formalReview,
    }
  })
}

// Single-finding metadata used by the detail inspector. Returns full history so
// the UI can show prior decisions and current validity separately.
export function findingPresentationDetail(store, rootId, findingId, row, options = {}) {
  const root = String(rootId || '')
  const id = String(findingId || row?.findingId || row?.id || '')
  const finding = readFindingRow(store, root, id)
  const basis = options.historical === true && row && Object.prototype.hasOwnProperty.call(row, 'description')
    ? formalBasisDigest(row)
    : finding ? formalBasisDigest(finding) : null
  const historical = options.historical === true
  const roundId = String(options.roundId || '')
  const names = readNameRows(store, root, id, { historical, roundId })
  const formal = readFormalRows(store, root, id, { historical, roundId, currentBasis: basis })
  const presentation = toFindingPresentation({
    ...(row || {}), sessionId: root, findingId: id,
    sourceKind: row?.sourceKind ?? row?.presentation?.sourceKind ?? readFindingMeta(store, root, id)?.source_kind,
    recordType: row?.recordType ?? row?.presentation?.recordType ?? readFindingMeta(store, root, id)?.record_type,
  }, {
    ...options, nameMeta: names[0]?.name, formalReview: formal[0] || null,
    roundId, historical, historicalAvailable: historical ? names.length > 0 || formal.length > 0 : true,
  })
  const revision = historical && row && (row.updatedAt || row.updated_at)
    ? String(row.updatedAt || row.updated_at || '')
    : String(finding?.updated_at || row?.updatedAt || row?.revision || '')
  return {
    presentation: { ...presentation, editable: !historical && !!finding },
    nameLatest: names[0] || null, nameHistory: names,
    formalReview: formal[0] || null, formalHistory: formal,
    findingRevision: revision,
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
}
