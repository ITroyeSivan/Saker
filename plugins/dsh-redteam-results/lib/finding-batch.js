// Auditable batch operations for presentation metadata. Original findings,
// evidence, formal reviews and notes are never deleted. Undo is represented
// by append-only exclusion rows so later independent edits remain effective.
import { createHash } from 'node:crypto'
import { readFindingPresentationMeta, saveFindingName, saveFindingFormalReview,
  findingEditAllowed } from './finding-presentation-store.js'

export const FINDING_BATCH_SCHEMA = `
CREATE TABLE IF NOT EXISTS saker_finding_presentation_batches (
 batch_id TEXT PRIMARY KEY,
 label TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'preview',
 attempt INTEGER NOT NULL DEFAULT 0,
 fingerprint TEXT NOT NULL DEFAULT '',
 input_hash TEXT NOT NULL DEFAULT '',
 message TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS saker_finding_batch_items (
 batch_id TEXT NOT NULL,
 item_key TEXT NOT NULL,
 session_id TEXT NOT NULL,
 finding_id TEXT NOT NULL,
 round_id TEXT NOT NULL DEFAULT '',
 name_seq INTEGER NOT NULL DEFAULT 0,
 review_seq INTEGER NOT NULL DEFAULT 0,
 before_json TEXT NOT NULL DEFAULT '{}',
 after_json TEXT NOT NULL DEFAULT '{}',
 state TEXT NOT NULL DEFAULT 'pending',
 conflict INTEGER NOT NULL DEFAULT 0,
 updated_at TEXT NOT NULL,
 PRIMARY KEY(batch_id,item_key)
);
CREATE TABLE IF NOT EXISTS saker_finding_presentation_undos (
 session_id TEXT NOT NULL,
 finding_id TEXT NOT NULL,
 target_table TEXT NOT NULL,
 target_seq INTEGER NOT NULL,
 batch_id TEXT NOT NULL,
 item_key TEXT NOT NULL DEFAULT '',
 reason TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL,
 PRIMARY KEY(session_id,finding_id,target_table,target_seq)
);
`

const nowIso = () => new Date().toISOString()
const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const clean = (value, max = 200) => String(value ?? '').trim().slice(0, max)
const parse = (value, fallback = {}) => { try { const out = JSON.parse(value); return out && typeof out === 'object' ? out : fallback } catch { return fallback } }
const stable = value => {
  if (Array.isArray(value)) return value.map(stable)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
}

function conflict(message, code = 'BATCH_CONFLICT', details = {}) {
  return Object.assign(new Error(message), { code, details })
}

function normalizeItem(raw = {}, index = 0) {
  const sessionId = clean(raw.sessionId || raw.rootId || raw.session_id, 200)
  const findingId = clean(raw.findingId || raw.id || raw.finding_id, 200)
  if (!sessionId || !findingId) throw conflict('批次项缺少会话或发现标识', 'MISSING_PREREQUISITE')
  const itemKey = clean(raw.itemKey || raw.key || `${findingId}:${index}`, 120)
  const name = raw.name || (raw.nameFields ? raw.nameFields : null)
  const review = raw.review || raw.formalReview || null
  const normalizedName = name ? {
    entity: clean(name.entity, 200), system: clean(name.system ?? name.systemName, 240),
    location: clean(name.location, 300), issueType: clean(name.issueType ?? name.type, 200),
  } : null
  const normalizedReview = review ? {
    decision: clean(review.decision || 'confirmed', 40).toLowerCase(),
    issueConfirmed: review.issueConfirmed === true || review.issue_confirmed === true,
    formalSeverity: clean(review.formalSeverity ?? review.formal_severity, 40).toLowerCase(),
    ratingSystem: clean(review.ratingSystem ?? review.rating_system, 80),
    ratingScore: clean(review.ratingScore ?? review.rating_score, 40),
    ratingVector: clean(review.ratingVector ?? review.rating_vector, 800),
    ruleVersion: clean(review.ruleVersion ?? review.rule_version, 200),
    basisNote: clean(review.basisNote ?? review.note ?? review.reason, 4000),
    disposition: clean(review.disposition, 40).toLowerCase(),
    author: clean(review.author || 'batch-user', 80),
  } : null
  return {
    itemKey, sessionId, findingId, roundId: clean(raw.roundId || raw.round_id, 200),
    name: normalizedName, review: normalizedReview,
  }
}

function readFinding(store, sessionId, findingId) {
  return store.db.prepare('SELECT * FROM findings WHERE session_id=? AND id=?').get(sessionId, findingId) || null
}

function latestSequences(store, sessionId, findingId) {
  const name = store.db.prepare(`SELECT name_seq FROM saker_finding_names
    WHERE session_id=? AND finding_id=?
      AND NOT EXISTS (SELECT 1 FROM saker_finding_presentation_undos u
        WHERE u.session_id=saker_finding_names.session_id AND u.finding_id=saker_finding_names.finding_id
          AND u.target_table='saker_finding_names' AND u.target_seq=saker_finding_names.name_seq)
    ORDER BY name_seq DESC LIMIT 1`).get(sessionId, findingId)
  const review = store.db.prepare(`SELECT review_seq FROM saker_finding_formal_reviews
    WHERE session_id=? AND finding_id=?
      AND NOT EXISTS (SELECT 1 FROM saker_finding_presentation_undos u
        WHERE u.session_id=saker_finding_formal_reviews.session_id AND u.finding_id=saker_finding_formal_reviews.finding_id
          AND u.target_table='saker_finding_formal_reviews' AND u.target_seq=saker_finding_formal_reviews.review_seq)
    ORDER BY review_seq DESC LIMIT 1`).get(sessionId, findingId)
  return { latestNameSeq: Number(name?.name_seq) || 0, latestReviewSeq: Number(review?.review_seq) || 0 }
}

function snapshotItem(store, item) {
  const finding = readFinding(store, item.sessionId, item.findingId)
  if (!finding) return { ok: false, reason: 'finding-not-found' }
  if (!findingEditAllowed(store, item.sessionId, item.findingId))
    return { ok: false, reason: 'read-only' }
  const meta = readFindingPresentationMeta(store, item.sessionId, item.findingId)
  return {
    ok: true,
    findingRevision: String(finding.updated_at || ''),
    nameSeq: Number(meta.nameLatest?.nameSeq) || 0,
    reviewSeq: Number(meta.formalLatest?.reviewSeq) || 0,
    name: meta.nameLatest?.name || null,
    formalReview: meta.formalLatest || null,
  }
}

function normalizeItems(items) {
  if (!Array.isArray(items) || !items.length) throw conflict('批次至少需要一项', 'INVALID_BATCH')
  const normalized = items.map(normalizeItem)
  const keys = new Set()
  for (const item of normalized) {
    if (keys.has(item.itemKey)) throw conflict('批次项标识重复：' + item.itemKey, 'INVALID_BATCH')
    keys.add(item.itemKey)
    if (!item.name && !item.review) throw conflict('批次项没有可应用的展示变更：' + item.itemKey, 'INVALID_BATCH')
    if (item.review && !['confirmed', 'insufficient', 'superseded', 'revoked'].includes(item.review.decision))
      throw conflict('批次人工结论无效：' + item.itemKey, 'INVALID_FORMAL_REVIEW')
  }
  return normalized.sort((a, b) => a.itemKey.localeCompare(b.itemKey))
}

export function previewFindingPresentationBatch(store, { batchId = '', items = [], label = '' } = {}) {
  const normalized = normalizeItems(items)
  const before = normalized.map(item => ({ itemKey: item.itemKey, ...snapshotItem(store, item) }))
  const issues = before.filter(item => !item.ok).map(item => ({ itemKey: item.itemKey, reason: item.reason }))
  const id = clean(batchId, 120) || ('batch-' + sha({ items: normalized }).slice(0, 16))
  const fingerprint = sha(stable({ batchId: id, items: normalized, before }))
  return {
    ok: issues.length === 0,
    ready: issues.length === 0,
    batchId: id, label: clean(label, 200), fingerprint,
    items: normalized.map((item, index) => ({
      ...item, before: before[index]?.ok ? {
        findingRevision: before[index].findingRevision, nameSeq: before[index].nameSeq,
        reviewSeq: before[index].reviewSeq, name: before[index].name, formalReview: before[index].formalReview,
      } : null, issue: before[index]?.ok ? '' : before[index]?.reason || 'unknown',
    })),
    issues, writes: 0,
  }
}

function batchRow(store, batchId) {
  return store.db.prepare('SELECT * FROM saker_finding_presentation_batches WHERE batch_id=?').get(String(batchId || '')) || null
}

function batchItems(store, batchId) {
  return store.db.prepare('SELECT * FROM saker_finding_batch_items WHERE batch_id=? ORDER BY item_key').all(String(batchId || ''))
    .map(row => ({
      ...row,
      before: parse(row.before_json, {}),
      after: parse(row.after_json, {}),
      conflict: Number(row.conflict) === 1,
    }))
}

function writeBatchRow(store, { batchId, label = '', status = 'preview', attempt = 0, fingerprint = '',
  inputHash = '', message = '' }) {
  const existing = batchRow(store, batchId)
  const at = nowIso()
  store.db.prepare(`INSERT INTO saker_finding_presentation_batches
    (batch_id,label,status,attempt,fingerprint,input_hash,message,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(batch_id) DO UPDATE SET label=CASE WHEN excluded.label<>'' THEN excluded.label ELSE label END,
      status=excluded.status,attempt=excluded.attempt,fingerprint=CASE WHEN excluded.fingerprint<>'' THEN excluded.fingerprint ELSE fingerprint END,
      input_hash=CASE WHEN excluded.input_hash<>'' THEN excluded.input_hash ELSE input_hash END,
      message=excluded.message,updated_at=excluded.updated_at`)
    .run(batchId, clean(label, 200), status, Number(attempt) || 0, fingerprint, inputHash, clean(message, 1000),
      existing?.created_at || at, at)
}

function insertUndo(store, { sessionId, findingId, targetTable, targetSeq, batchId, itemKey, reason }) {
  if (!Number.isSafeInteger(Number(targetSeq)) || Number(targetSeq) <= 0) return 0
  const result = store.db.prepare(`INSERT OR IGNORE INTO saker_finding_presentation_undos
    (session_id,finding_id,target_table,target_seq,batch_id,item_key,reason,created_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(sessionId, findingId, targetTable, Number(targetSeq),
    batchId, itemKey, clean(reason, 200), nowIso())
  return Number(result.changes) || 0
}

export function applyFindingPresentationBatch(store, {
  batchId = '', label = '', items = [], expectedFingerprint = '', stopAfter = 0,
} = {}) {
  const normalized = normalizeItems(items)
  const inputHash = sha(stable(normalized))
  const id = clean(batchId, 120) || ('batch-' + sha({ items: normalized }).slice(0, 16))
  const previous = batchRow(store, id)
  if (previous?.input_hash && previous.input_hash !== inputHash)
    throw conflict('同一批次标识对应了不同内容，请使用新的批次标识', 'BATCH_ID_CONFLICT')
  if (previous && ['applied', 'undone'].includes(previous.status)) {
    return { ok: true, idempotent: true, batchId: id, status: previous.status, attempt: Number(previous.attempt) || 0,
      items: batchItems(store, id), writes: 0 }
  }
  if (previous && ['partial', 'failed'].includes(previous.status))
    throw conflict('批次存在未恢复的半成品，请先按同一批次恢复', 'BATCH_RECOVERY_REQUIRED', { status: previous.status })
  const preview = previewFindingPresentationBatch(store, { batchId: id, items, label })
  if (!preview.ready) throw conflict('批次预览存在不可应用项', 'BATCH_NOT_READY', { issues: preview.issues })
  if (!(previous && previous.status === 'recovered') && expectedFingerprint
    && String(expectedFingerprint) !== preview.fingerprint)
    throw conflict('批次预览已过期，请重新预览', 'BATCH_STALE', { currentFingerprint: preview.fingerprint })
  const attempt = previous && previous.status === 'recovered' ? (Number(previous.attempt) || 0) + 1 : 1
  writeBatchRow(store, { batchId: id, label: preview.label, status: 'applying', attempt,
    fingerprint: preview.fingerprint, inputHash, message: '' })
  let processed = 0
  let writes = 0
  try {
    for (const item of preview.items) {
      const existing = store.db.prepare('SELECT * FROM saker_finding_batch_items WHERE batch_id=? AND item_key=?')
        .get(id, item.itemKey)
      if (existing && existing.state === 'applied' && Number(existing.attempt || attempt) === attempt) continue
      const before = snapshotItem(store, item)
      if (!before.ok) throw conflict('批次应用前发现不可用：' + item.itemKey, 'BATCH_NOT_READY', { itemKey: item.itemKey })
      const token = sha([id, attempt, item.itemKey]).slice(0, 16)
      let nameRevision = 0
      let reviewRevision = 0
      if (item.name) {
        const savedName = saveFindingName(store, {
          rootId: item.sessionId, sessionId: item.sessionId, findingId: item.findingId, roundId: item.roundId,
          requestId: `batch-${token}-name`, expectedFindingRevision: before.findingRevision,
          expectedNameRevision: before.nameSeq || undefined, name: item.name,
        }, 'batch-user')
        nameRevision = Number(savedName.nameRevision) || 0
        writes += savedName.idempotent ? 0 : 1
        store.db.prepare(`INSERT INTO saker_finding_batch_items
          (batch_id,item_key,session_id,finding_id,round_id,name_seq,review_seq,before_json,after_json,state,conflict,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(batch_id,item_key) DO UPDATE SET round_id=excluded.round_id,name_seq=excluded.name_seq,
            before_json=excluded.before_json,state=excluded.state,conflict=0,updated_at=excluded.updated_at`)
          .run(id, item.itemKey, item.sessionId, item.findingId, item.roundId, nameRevision, 0,
            JSON.stringify(before), '{}', 'applying', 0, nowIso())
      }
      if (item.review) {
        const current = readFinding(store, item.sessionId, item.findingId)
        const savedReview = saveFindingFormalReview(store, {
          rootId: item.sessionId, sessionId: item.sessionId, findingId: item.findingId, roundId: item.roundId,
          requestId: `batch-${token}-review`, expectedFindingRevision: String(current?.updated_at || before.findingRevision),
          expectedHeadSeq: before.reviewSeq || undefined, ...item.review,
        }, 'batch-user')
        reviewRevision = Number(savedReview.reviewRevision) || 0
        writes += savedReview.idempotent ? 0 : 1
      }
      const after = snapshotItem(store, item)
      store.db.prepare(`INSERT INTO saker_finding_batch_items
        (batch_id,item_key,session_id,finding_id,round_id,name_seq,review_seq,before_json,after_json,state,conflict,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(batch_id,item_key) DO UPDATE SET
          round_id=excluded.round_id,name_seq=excluded.name_seq,review_seq=excluded.review_seq,
          before_json=excluded.before_json,after_json=excluded.after_json,state=excluded.state,
          conflict=0,updated_at=excluded.updated_at`)
        .run(id, item.itemKey, item.sessionId, item.findingId, item.roundId, nameRevision, reviewRevision,
          JSON.stringify(before), JSON.stringify(after.ok ? after : {}), 'applied', 0, nowIso())
      processed += 1
      if (stopAfter > 0 && processed >= stopAfter) throw conflict('simulated mid-batch failure', 'BATCH_INJECTED_FAILURE')
    }
  } catch (error) {
    writeBatchRow(store, { batchId: id, label: preview.label, status: 'partial', attempt,
      fingerprint: preview.fingerprint, inputHash, message: String(error?.message || error) })
    throw error
  }
  writeBatchRow(store, { batchId: id, label: preview.label, status: 'applied', attempt,
    fingerprint: preview.fingerprint, inputHash, message: '' })
  return { ok: true, idempotent: false, batchId: id, status: 'applied', attempt,
    items: batchItems(store, id), writes }
}

export function recoverFindingPresentationBatch(store, { batchId = '' } = {}) {
  const id = clean(batchId, 120)
  const batch = batchRow(store, id)
  if (!batch) throw conflict('批次不存在', 'BATCH_NOT_FOUND')
  if (!['partial', 'failed'].includes(batch.status))
    return { ok: true, idempotent: true, batchId: id, status: batch.status, restored: 0, duplicates: 0 }
  let restored = 0
  let duplicates = 0
  for (const item of batchItems(store, id)) {
    if (!['applied', 'applying'].includes(item.state)) continue
    for (const [table, seq] of [['saker_finding_names', item.name_seq], ['saker_finding_formal_reviews', item.review_seq]]) {
      if (!Number(seq)) continue
      const inserted = insertUndo(store, { sessionId: item.session_id, findingId: item.finding_id,
        targetTable: table, targetSeq: seq, batchId: id, itemKey: item.item_key, reason: 'batch-recovery' })
      if (inserted) restored += 1
      else duplicates += 1
    }
    store.db.prepare('UPDATE saker_finding_batch_items SET state=?,updated_at=? WHERE batch_id=? AND item_key=?')
      .run('recovered', nowIso(), id, item.item_key)
  }
  writeBatchRow(store, { batchId: id, label: batch.label, status: 'recovered', attempt: Number(batch.attempt) || 0,
    fingerprint: batch.fingerprint, inputHash: batch.input_hash, message: 'recovered from partial batch' })
  return { ok: true, idempotent: false, batchId: id, status: 'recovered', restored, duplicates }
}

export function undoFindingPresentationBatch(store, { batchId = '' } = {}) {
  const id = clean(batchId, 120)
  const batch = batchRow(store, id)
  if (!batch) throw conflict('批次不存在', 'BATCH_NOT_FOUND')
  if (batch.status === 'undone')
    return { ok: true, idempotent: true, batchId: id, status: 'undone', restored: 0, conflicts: [] }
  if (batch.status !== 'applied' && batch.status !== 'conflict')
    throw conflict('只有已应用批次才能撤销', 'BATCH_STATE_INVALID', { status: batch.status })
  let restored = 0
  const conflicts = []
  for (const item of batchItems(store, id)) {
    if (!['applied', 'conflict'].includes(item.state)) continue
    const latest = latestSequences(store, item.session_id, item.finding_id)
    const nameConflict = Number(item.name_seq) > 0 && latest.latestNameSeq > Number(item.name_seq)
    const reviewConflict = Number(item.review_seq) > 0 && latest.latestReviewSeq > Number(item.review_seq)
    if (nameConflict || reviewConflict) {
      store.db.prepare('UPDATE saker_finding_batch_items SET conflict=1,state=?,updated_at=? WHERE batch_id=? AND item_key=?')
        .run('conflict', nowIso(), id, item.item_key)
      conflicts.push({ itemKey: item.item_key, sessionId: item.session_id, findingId: item.finding_id,
        nameConflict, reviewConflict, latestNameSeq: latest.latestNameSeq, latestReviewSeq: latest.latestReviewSeq })
      continue
    }
    if (item.name_seq) restored += insertUndo(store, { sessionId: item.session_id, findingId: item.finding_id,
      targetTable: 'saker_finding_names', targetSeq: item.name_seq, batchId: id, itemKey: item.item_key, reason: 'batch-undo' })
    if (item.review_seq) restored += insertUndo(store, { sessionId: item.session_id, findingId: item.finding_id,
      targetTable: 'saker_finding_formal_reviews', targetSeq: item.review_seq, batchId: id, itemKey: item.item_key, reason: 'batch-undo' })
    store.db.prepare('UPDATE saker_finding_batch_items SET state=?,conflict=0,updated_at=? WHERE batch_id=? AND item_key=?')
      .run('undone', nowIso(), id, item.item_key)
  }
  const status = conflicts.length ? 'conflict' : 'undone'
  writeBatchRow(store, { batchId: id, label: batch.label, status, attempt: Number(batch.attempt) || 0,
    fingerprint: batch.fingerprint, inputHash: batch.input_hash,
    message: conflicts.length ? 'later edits detected; review required' : '' })
  return { ok: true, idempotent: false, batchId: id, status, restored, conflicts }
}

export function resolveFindingPresentationBatchConflict(store, { batchId = '', itemKey = '', resolution = 'keep-later' } = {}) {
  const id = clean(batchId, 120)
  const key = clean(itemKey, 120)
  if (resolution !== 'keep-later')
    throw conflict('冲突处理不能自动覆盖后续窗口的合法修改，只能保留后续版本', 'BATCH_CONFLICT', { resolution })
  const row = store.db.prepare('SELECT * FROM saker_finding_batch_items WHERE batch_id=? AND item_key=?')
    .get(id, key)
  if (!row) throw conflict('批次项不存在', 'BATCH_NOT_FOUND')
  if (Number(row.conflict) !== 1 || row.state !== 'conflict')
    return { ok: true, idempotent: true, batchId: id, itemKey: key, status: batchRow(store, id)?.status || '' }
  if (Number(row.name_seq)) insertUndo(store, { sessionId: row.session_id, findingId: row.finding_id,
    targetTable: 'saker_finding_names', targetSeq: row.name_seq, batchId: id, itemKey: key, reason: 'batch-conflict-keep-later' })
  if (Number(row.review_seq)) insertUndo(store, { sessionId: row.session_id, findingId: row.finding_id,
    targetTable: 'saker_finding_formal_reviews', targetSeq: row.review_seq, batchId: id, itemKey: key, reason: 'batch-conflict-keep-later' })
  store.db.prepare('UPDATE saker_finding_batch_items SET conflict=0,state=?,updated_at=? WHERE batch_id=? AND item_key=?')
    .run('undone', nowIso(), id, key)
  const remaining = Number(store.db.prepare('SELECT COUNT(*) AS n FROM saker_finding_batch_items WHERE batch_id=? AND conflict=1')
    .get(id)?.n) || 0
  const batch = batchRow(store, id)
  const status = remaining ? 'conflict' : 'undone'
  if (batch) writeBatchRow(store, { batchId: id, label: batch.label, status, attempt: Number(batch.attempt) || 0,
    fingerprint: batch.fingerprint, inputHash: batch.input_hash, message: remaining ? 'remaining conflicts' : '' })
  return { ok: true, idempotent: false, batchId: id, itemKey: key, status, remainingConflicts: remaining }
}

export function readFindingPresentationBatch(store, batchId) {
  const batch = batchRow(store, batchId)
  if (!batch) return null
  return { ...batch, attempt: Number(batch.attempt) || 0, items: batchItems(store, batchId) }
}

export function listFindingPresentationBatches(store, { limit = 50 } = {}) {
  const size = Math.max(1, Math.min(200, Number(limit) || 50))
  return store.db.prepare('SELECT batch_id FROM saker_finding_presentation_batches ORDER BY created_at DESC LIMIT ?')
    .all(size).map(row => readFindingPresentationBatch(store, row.batch_id))
}
