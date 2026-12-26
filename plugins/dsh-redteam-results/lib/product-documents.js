import { createHash, randomUUID } from 'node:crypto'

const DOC_STATUSES = ['active', 'needs_check', 'archived', 'withdrawn']
const FIELD_NAMES = ['title', 'body', 'status', 'effectiveDate', 'supersedes', 'sourceRefs', 'pendingItems']
const MAX_BODY = 500000
const MAX_ARRAY = 200
const nowIso = () => new Date().toISOString()
const sha = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')

export const PRODUCT_DOCUMENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS saker_product_documents (
 project_key TEXT NOT NULL,
 doc_id TEXT NOT NULL,
 title TEXT NOT NULL DEFAULT '',
 body TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'active',
 effective_date TEXT NOT NULL DEFAULT '',
 supersedes TEXT NOT NULL DEFAULT '',
 source_refs TEXT NOT NULL DEFAULT '[]',
 pending_items TEXT NOT NULL DEFAULT '[]',
 changes TEXT NOT NULL DEFAULT '[]',
 revision INTEGER NOT NULL DEFAULT 0,
 parent_revision INTEGER NOT NULL DEFAULT 0,
 digest TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 PRIMARY KEY(project_key,doc_id)
);
CREATE TABLE IF NOT EXISTS saker_product_document_versions (
 project_key TEXT NOT NULL,
 doc_id TEXT NOT NULL,
 revision INTEGER NOT NULL,
 parent_revision INTEGER NOT NULL DEFAULT 0,
 record TEXT NOT NULL,
 changed_fields TEXT NOT NULL DEFAULT '[]',
 request_id TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL,
 PRIMARY KEY(project_key,doc_id,revision)
);
CREATE TABLE IF NOT EXISTS saker_product_document_requests (
 project_key TEXT NOT NULL,
 request_id TEXT NOT NULL,
 doc_id TEXT NOT NULL,
 action TEXT NOT NULL,
 payload_digest TEXT NOT NULL,
 status TEXT NOT NULL,
 result_revision INTEGER NOT NULL DEFAULT 0,
 result_digest TEXT NOT NULL DEFAULT '',
 result TEXT NOT NULL DEFAULT '{}',
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 PRIMARY KEY(project_key,request_id)
);
CREATE TABLE IF NOT EXISTS saker_product_document_access (
 project_key TEXT NOT NULL,
 doc_id TEXT NOT NULL,
 can_view INTEGER NOT NULL DEFAULT 1,
 can_edit INTEGER NOT NULL DEFAULT 1,
 updated_at TEXT NOT NULL,
 PRIMARY KEY(project_key,doc_id)
);
CREATE INDEX IF NOT EXISTS idx_product_docs_project_updated
 ON saker_product_documents(project_key,updated_at DESC,doc_id);
CREATE INDEX IF NOT EXISTS idx_product_doc_requests_doc
 ON saker_product_document_requests(project_key,doc_id,updated_at);
`

const error = (message, code, extras = {}) => Object.assign(new Error(message), { code, ...extras })
const cleanText = (value, label, max, required = false) => {
  const result = typeof value === 'string' ? value.trim() : ''
  if (required && !result) throw error(label + '不能为空', 'invalid_field', { field: label })
  if (result.length > max) throw error(label + '超过允许长度 ' + max, 'field_too_long', { field: label, limit: max })
  return result
}
const validDate = value => {
  const raw = String(value || '').trim()
  if (!raw) return ''
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const parsed = new Date(raw + 'T00:00:00.000Z')
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === raw) return raw
  } else if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) {
    const parsed = new Date(raw)
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString()
  }
  throw error('生效日期格式无效：' + raw.slice(0, 80), 'invalid_field', { field: 'effectiveDate' })
}
function normalizeSourceRefs(value) {
  if (!Array.isArray(value)) throw error('来源引用必须是数组', 'invalid_field', { field: 'sourceRefs' })
  return value.slice(0, MAX_ARRAY).map((item, index) => {
    if (typeof item === 'string') return { label: cleanText(item, '来源引用', 500, true) }
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw error('来源引用格式无效', 'invalid_field', { field: 'sourceRefs' })
    return {
      label: cleanText(item.label || item.title || item.sourceId || '', '来源引用', 500, true),
      sourceId: cleanText(item.sourceId || '', 'sourceId', 240),
      revision: Number.isFinite(Number(item.revision)) ? Number(item.revision) : null,
      date: validDate(item.date || ''),
      note: cleanText(item.note || '', '来源备注', 1000),
    }
  })
}
function normalizePendingItems(value) {
  if (!Array.isArray(value)) throw error('待核事项必须是数组', 'invalid_field', { field: 'pendingItems' })
  return value.slice(0, MAX_ARRAY).map((item, index) => {
    if (typeof item === 'string') return { id: 'item-' + (index + 1), text: cleanText(item, '待核事项', 2000, true), resolved: false, resolvedAt: '', note: '' }
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw error('待核事项格式无效', 'invalid_field', { field: 'pendingItems' })
    return {
      id: cleanText(item.id || ('item-' + (index + 1)), '待核编号', 120, true),
      text: cleanText(item.text || item.label || '', '待核事项', 2000, true),
      resolved: item.resolved === true,
      resolvedAt: item.resolved === true ? (validDate(item.resolvedAt || '') || nowIso()) : '',
      note: cleanText(item.note || '', '待核备注', 1000),
    }
  })
}
function normalizeChangeNotes(value) {
  const rows = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(/\r?\n/) : [])
  return rows.map(item => String(item || '').trim()).filter(Boolean).slice(0, 50).map(item => item.slice(0, 2000))
}
function parseArray(text) {
  try {
    const value = JSON.parse(text || '[]')
    return Array.isArray(value) ? value : []
  } catch { return [] }
}
function parseRecord(row) {
  if (!row) return null
  return {
    docId: row.doc_id,
    projectKey: row.project_key,
    title: row.title || '',
    body: row.body || '',
    status: DOC_STATUSES.includes(row.status) ? row.status : 'active',
    effectiveDate: row.effective_date || '',
    supersedes: row.supersedes || '',
    sourceRefs: parseArray(row.source_refs),
    pendingItems: parseArray(row.pending_items),
    changes: parseArray(row.changes),
    revision: Number(row.revision) || 0,
    parentRevision: Number(row.parent_revision) || 0,
    digest: row.digest || '',
    createdAt: row.created_at || '',
    updatedAt: row.updated_at || '',
  }
}
function accessOf(store, projectKey, docId) {
  const row = store.db.prepare('SELECT can_view,can_edit FROM saker_product_document_access WHERE project_key=? AND doc_id=?')
    .get(projectKey, docId)
  return { canView: row ? row.can_view === 1 : true, canEdit: row ? row.can_edit === 1 : true }
}
function assertAccess(access, action) {
  if (action === 'view' && !access.canView) throw error('当前没有查看该文档的权限', 'access_denied')
  if (action === 'edit' && !access.canEdit) throw error('当前文档只读，不能修改', 'read_only')
  if (action === 'edit' && !access.canView) throw error('当前没有查看或编辑该文档的权限', 'access_denied')
}
function statusLabel(status) {
  return ({ active: '当前可用', needs_check: '待核', archived: '已归档', withdrawn: '已撤回' })[status] || '状态未知'
}
function renderDocument(doc) {
  const lines = [
    '# ' + doc.title,
    '',
    '- 状态：' + statusLabel(doc.status),
    '- 版本：v' + doc.revision,
    '- 生效日期：' + (doc.effectiveDate || '未填写'),
    '- 被取代自：' + (doc.supersedes || '无'),
    '- 文档摘要：' + doc.digest,
    '',
  ]
  if (doc.body) lines.push('## 正文', '', doc.body, '')
  if (doc.sourceRefs.length) {
    lines.push('## 来源引用', '')
    for (const ref of doc.sourceRefs) {
      lines.push('- ' + ref.label + (ref.sourceId ? '（' + ref.sourceId + (ref.revision != null ? ' v' + ref.revision : '') + '）' : '') +
        (ref.date ? ' · ' + ref.date : '') + (ref.note ? ' · ' + ref.note : ''))
    }
    lines.push('')
  }
  if (doc.pendingItems.length) {
    lines.push('## 待核事项', '')
    for (const item of doc.pendingItems) {
      lines.push('- [' + (item.resolved ? 'x' : ' ') + '] ' + item.text +
        (item.resolved ? ' · 已解决 ' + (item.resolvedAt || '') : '') + (item.note ? ' · ' + item.note : ''))
    }
    lines.push('')
  }
  if (doc.changes.length) {
    lines.push('## 版本变化', '')
    for (const change of [...doc.changes].reverse()) {
      lines.push('- v' + change.revision + ' · ' + (change.at || '') + '：' + (change.summary || '更新文档'))
      for (const note of change.notes || []) lines.push('  - ' + note)
    }
    lines.push('')
  }
  return lines.join('\n')
}
export function productDocumentView(doc, access = null) {
  if (!doc) return null
  const actualAccess = access || { canView: true, canEdit: true }
  return {
    ...doc,
    statusLabel: statusLabel(doc.status),
    pendingOpen: doc.pendingItems.filter(item => !item.resolved).length,
    pendingCount: doc.pendingItems.length,
    canView: actualAccess.canView,
    canEdit: actualAccess.canEdit,
    preview: renderDocument(doc),
  }
}
function canonicalDigest(record) {
  return sha(JSON.stringify({
    title: record.title,
    body: record.body,
    status: record.status,
    effectiveDate: record.effectiveDate,
    supersedes: record.supersedes,
    sourceRefs: record.sourceRefs,
    pendingItems: record.pendingItems,
    changes: record.changes,
  }))
}
function readRow(store, projectKey, docId) {
  return parseRecord(store.db.prepare('SELECT * FROM saker_product_documents WHERE project_key=? AND doc_id=?').get(projectKey, docId))
}
function writeVersion(store, projectKey, row, changedFields, requestId, at) {
  store.db.prepare(`INSERT INTO saker_product_document_versions
    (project_key,doc_id,revision,parent_revision,record,changed_fields,request_id,created_at)
    VALUES(?,?,?,?,?,?,?,?)`).run(
    projectKey, row.docId, row.revision, row.parentRevision, JSON.stringify(row),
    JSON.stringify(changedFields), requestId || '', at,
  )
}
function storeCurrent(store, row) {
  store.db.prepare(`INSERT INTO saker_product_documents
    (project_key,doc_id,title,body,status,effective_date,supersedes,source_refs,pending_items,changes,
     revision,parent_revision,digest,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(project_key,doc_id) DO UPDATE SET
      title=excluded.title,body=excluded.body,status=excluded.status,effective_date=excluded.effective_date,
      supersedes=excluded.supersedes,source_refs=excluded.source_refs,pending_items=excluded.pending_items,
      changes=excluded.changes,revision=excluded.revision,parent_revision=excluded.parent_revision,
      digest=excluded.digest,updated_at=excluded.updated_at`).run(
    row.projectKey, row.docId, row.title, row.body, row.status, row.effectiveDate, row.supersedes,
    JSON.stringify(row.sourceRefs), JSON.stringify(row.pendingItems), JSON.stringify(row.changes),
    row.revision, row.parentRevision, row.digest, row.createdAt, row.updatedAt,
  )
}
function requestArrives(store, projectKey, requestId) {
  const row = store.db.prepare('SELECT * FROM saker_product_document_requests WHERE project_key=? AND request_id=?')
    .get(projectKey, requestId)
  if (!row) return null
  let result = {}
  try { result = JSON.parse(row.result || '{}') } catch { result = {} }
  return { ...result, requestId: row.request_id, docId: row.doc_id, action: row.action,
    payloadDigest: row.payload_digest, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at }
}
function recordRequest(store, projectKey, requestId, docId, action, payloadDigest, result, at) {
  store.db.prepare(`INSERT INTO saker_product_document_requests
    (project_key,request_id,doc_id,action,payload_digest,status,result_revision,result_digest,result,created_at,updated_at)
    VALUES(?,?,?,?,?,'completed',?,?,?,?,?)
    ON CONFLICT(project_key,request_id) DO UPDATE SET
      status='completed',result_revision=excluded.result_revision,result_digest=excluded.result_digest,
      result=excluded.result,updated_at=excluded.updated_at`).run(
    projectKey, requestId, docId, action, payloadDigest,
    Number(result.revision) || 0, String(result.digest || ''), JSON.stringify(result), at, at,
  )
}
function validateRequestId(value) {
  const id = String(value || '').trim()
  if (!/^[A-Za-z0-9._:-]{4,160}$/.test(id)) throw error('requestId 无效', 'invalid_request_id')
  return id
}
function applyPatch(current, patch) {
  const next = { ...current }
  const fields = []
  for (const field of FIELD_NAMES) {
    if (!(field in patch)) continue
    let value
    if (field === 'title') value = cleanText(patch.title, '标题', 240, true)
    else if (field === 'body') value = cleanText(patch.body, '正文', MAX_BODY)
    else if (field === 'status') {
      value = patch.status
      if (!DOC_STATUSES.includes(value)) throw error('状态无效', 'invalid_field', { field: 'status' })
    } else if (field === 'effectiveDate') value = validDate(patch.effectiveDate)
    else if (field === 'supersedes') value = cleanText(patch.supersedes, '被取代来源', 300)
    else if (field === 'sourceRefs') value = normalizeSourceRefs(patch.sourceRefs)
    else if (field === 'pendingItems') value = normalizePendingItems(patch.pendingItems)
    if (JSON.stringify(value) !== JSON.stringify(current[field])) {
      next[field] = value
      fields.push(field)
    }
  }
  return { next, fields }
}
function lineage(store, projectKey, docId, baseRevision, currentRevision) {
  if (!Number.isInteger(baseRevision) || baseRevision < 0 || baseRevision > currentRevision) return null
  if (baseRevision === currentRevision) return []
  const rows = store.db.prepare(`SELECT revision,parent_revision,changed_fields FROM saker_product_document_versions
    WHERE project_key=? AND doc_id=? AND revision>? AND revision<=? ORDER BY revision`).all(projectKey, docId, baseRevision, currentRevision)
  let expected = baseRevision
  const changed = new Set()
  for (const row of rows) {
    if (Number(row.parent_revision) !== expected || Number(row.revision) !== expected + 1) return null
    for (const field of parseArray(row.changed_fields)) changed.add(field)
    expected = Number(row.revision)
  }
  if (expected !== currentRevision) return null
  return [...changed]
}

export function listProductDocuments(store, projectKey, { query = '', offset = 0, limit = 30 } = {}) {
  const key = String(projectKey || '')
  const q = String(query || '').trim().toLowerCase()
  const take = Math.max(1, Math.min(100, Number(limit) || 30))
  const skip = Math.max(0, Number(offset) || 0)
  const where = ['project_key=?']
  const params = [key]
  if (q) {
    where.push("(lower(title) LIKE ? OR lower(body) LIKE ? OR lower(supersedes) LIKE ?)")
    const like = '%' + q + '%'
    params.push(like, like, like)
  }
  const total = Number(store.db.prepare(`SELECT COUNT(*) AS n FROM saker_product_documents WHERE ${where.join(' AND ')}`).get(...params)?.n) || 0
  const rows = store.db.prepare(`SELECT * FROM saker_product_documents WHERE ${where.join(' AND ')}
    ORDER BY updated_at DESC, doc_id ASC LIMIT ? OFFSET ?`).all(...params, take, skip).map(parseRecord)
  return {
    ok: true, total, offset: skip, nextOffset: skip + rows.length < total ? skip + rows.length : null,
    rows: rows.map(row => {
      const view = productDocumentView(row, accessOf(store, key, row.docId))
      return { ...view, preview: undefined, body: undefined }
    }),
  }
}

export function readProductDocument(store, projectKey, docId, { revision = null } = {}) {
  const key = String(projectKey || ''), id = String(docId || '')
  let row = null
  if (revision !== null && revision !== undefined) {
    const version = store.db.prepare('SELECT record FROM saker_product_document_versions WHERE project_key=? AND doc_id=? AND revision=?')
      .get(key, id, Number(revision))
    if (version) {
      try { row = JSON.parse(version.record) } catch { row = null }
    }
  } else {
    row = readRow(store, key, id)
  }
  if (!row) throw error('交接文档不存在', 'document_not_found')
  const access = accessOf(store, key, id)
  assertAccess(access, 'view')
  return { ok: true, document: productDocumentView(row, access), currentRevision: Number(readRow(store, key, id)?.revision || 0) }
}

export function createProductDocument(store, projectKey, input = {}) {
  const key = String(projectKey || '')
  if (!key) throw error('缺少项目范围', 'invalid_field', { field: 'projectKey' })
  const requestId = validateRequestId(input.requestId)
  const docId = cleanText(input.docId || ('handoff-' + randomUUID()), '文档编号', 160, true)
  const title = cleanText(input.title, '标题', 240, true)
  const body = cleanText(input.body, '正文', MAX_BODY)
  const status = DOC_STATUSES.includes(input.status) ? input.status : 'active'
  const effectiveDate = validDate(input.effectiveDate || '')
  const supersedes = cleanText(input.supersedes || '', '被取代来源', 300)
  const sourceRefs = input.sourceRefs === undefined ? [] : normalizeSourceRefs(input.sourceRefs)
  const pendingItems = input.pendingItems === undefined ? [] : normalizePendingItems(input.pendingItems)
  const changeNotes = normalizeChangeNotes(input.changeNotes)
  const payloadDigest = sha(JSON.stringify({ docId, title, body, status, effectiveDate, supersedes, sourceRefs, pendingItems, changeNotes }))
  const own = !store.db.isTransaction
  if (own) store.db.exec('BEGIN IMMEDIATE')
  try {
    const prior = requestArrives(store, key, requestId)
    if (prior) {
      if (prior.action !== 'create' || prior.docId !== docId || prior.payloadDigest !== payloadDigest)
        throw error('同一 requestId 已用于不同内容', 'request_conflict')
      if (own) store.db.exec('COMMIT')
      return { ...prior, idempotent: true }
    }
    if (readRow(store, key, docId)) throw error('文档编号已存在', 'document_exists')
    const at = nowIso()
    const record = {
      docId, projectKey: key, title, body, status, effectiveDate, supersedes, sourceRefs, pendingItems,
      changes: [{ revision: 1, at, summary: cleanText(input.changeSummary || '创建交接文档', '变化说明', 1000), fields: ['title', 'body', 'status', 'effectiveDate', 'supersedes', 'sourceRefs', 'pendingItems'], notes: changeNotes }],
      revision: 1, parentRevision: 0, createdAt: at, updatedAt: at,
    }
    record.digest = canonicalDigest(record)
    storeCurrent(store, record)
    writeVersion(store, key, record, ['title', 'body', 'status', 'effectiveDate', 'supersedes', 'sourceRefs', 'pendingItems'], requestId, at)
    const result = { ok: true, changed: true, idempotent: false, docId, revision: record.revision, digest: record.digest, title, changedFields: ['title', 'body', 'status', 'effectiveDate', 'supersedes', 'sourceRefs', 'pendingItems'], at }
    recordRequest(store, key, requestId, docId, 'create', payloadDigest, result, at)
    if (own) store.db.exec('COMMIT')
    return { ...result, document: productDocumentView(record, accessOf(store, key, docId)) }
  } catch (failure) {
    if (own) try { store.db.exec('ROLLBACK') } catch { /* closed */ }
    throw failure
  }
}

export function saveProductDocument(store, projectKey, docId, input = {}) {
  const key = String(projectKey || ''), id = String(docId || '')
  const requestId = validateRequestId(input.requestId)
  const baseRevision = Number(input.baseRevision)
  if (!Number.isInteger(baseRevision) || baseRevision < 0) throw error('baseRevision 无效', 'invalid_field', { field: 'baseRevision' })
  const patch = {}
  for (const field of FIELD_NAMES) if (field in input) patch[field] = input[field]
  if (!Object.keys(patch).length) throw error('没有可保存的改动', 'empty_patch')
  const changeNotes = normalizeChangeNotes(input.changeNotes)
  const payloadDigest = sha(JSON.stringify({ docId: id, baseRevision, patch, changeNotes, changeSummary: String(input.changeSummary || '') }))
  const own = !store.db.isTransaction
  if (own) store.db.exec('BEGIN IMMEDIATE')
  try {
    const prior = requestArrives(store, key, requestId)
    if (prior) {
      if (prior.action !== 'save' || prior.docId !== id || prior.payloadDigest !== payloadDigest)
        throw error('同一 requestId 已用于不同内容', 'request_conflict')
      if (own) store.db.exec('COMMIT')
      return { ...prior, idempotent: true }
    }
    const current = readRow(store, key, id)
    if (!current) throw error('交接文档不存在', 'document_not_found')
    const access = accessOf(store, key, id)
    assertAccess(access, 'edit')
    if (current.status === 'withdrawn') throw error('已撤回文档不能修改', 'document_withdrawn')
    let merged = current
    if (baseRevision !== current.revision) {
      const changedSince = lineage(store, key, id, baseRevision, current.revision)
      if (changedSince === null) throw error('文档已在其他窗口更新，请重新打开后核对', 'revision_conflict', { currentRevision: current.revision, currentDigest: current.digest })
      const conflicts = Object.keys(patch).filter(field => changedSince.includes(field))
      if (conflicts.length)
        throw error('文档字段已在其他窗口更新：' + conflicts.join('、'), 'revision_conflict', { currentRevision: current.revision, currentDigest: current.digest, conflictFields: conflicts })
    }
    const { next, fields } = applyPatch(merged, patch)
    if (!fields.length) {
      const at = nowIso()
      const result = { ok: true, changed: false, idempotent: false, docId: id, revision: current.revision, digest: current.digest, title: current.title, changedFields: [], at }
      recordRequest(store, key, requestId, id, 'save', payloadDigest, result, at)
      if (own) store.db.exec('COMMIT')
      return { ...result, document: productDocumentView(current, access) }
    }
    const at = nowIso()
    const summary = cleanText(input.changeSummary || '', '变化说明', 1000) || ('更新字段：' + fields.join('、'))
    const revision = current.revision + 1
    const record = {
      ...next, revision, parentRevision: current.revision, updatedAt: at, createdAt: current.createdAt,
      projectKey: key, docId: id,
      changes: [...current.changes, { revision, at, summary, fields, notes: changeNotes }].slice(-100),
    }
    record.digest = canonicalDigest(record)
    storeCurrent(store, record)
    writeVersion(store, key, record, fields, requestId, at)
    const result = { ok: true, changed: true, idempotent: false, docId: id, revision, digest: record.digest, title: record.title, changedFields: fields, at }
    recordRequest(store, key, requestId, id, 'save', payloadDigest, result, at)
    if (own) store.db.exec('COMMIT')
    return { ...result, document: productDocumentView(record, access) }
  } catch (failure) {
    if (own) try { store.db.exec('ROLLBACK') } catch { /* closed */ }
    throw failure
  }
}

export function reconcileProductDocumentRequest(store, projectKey, requestId) {
  const key = String(projectKey || ''), id = validateRequestId(requestId)
  const found = requestArrives(store, key, id)
  if (!found) return { ok: true, found: false }
  return { ok: true, found: true, request: found }
}

export function setProductDocumentAccess(store, projectKey, docId, { canView, canEdit, requestId } = {}) {
  const key = String(projectKey || ''), id = String(docId || '')
  if (!readRow(store, key, id)) throw error('交接文档不存在', 'document_not_found')
  const prev = accessOf(store, key, id)
  const next = { canView: canView === undefined ? prev.canView : canView === true, canEdit: canEdit === undefined ? prev.canEdit : canEdit === true }
  store.db.prepare(`INSERT INTO saker_product_document_access(project_key,doc_id,can_view,can_edit,updated_at)
    VALUES(?,?,?,?,?) ON CONFLICT(project_key,doc_id) DO UPDATE SET
      can_view=excluded.can_view,can_edit=excluded.can_edit,updated_at=excluded.updated_at`)
    .run(key, id, next.canView ? 1 : 0, next.canEdit ? 1 : 0, nowIso())
  return { ok: true, docId: id, ...next, requestId: requestId || '' }
}

export function previewProductDocument(store, projectKey, docId, { revision = null, expectedDigest = '' } = {}) {
  const key = String(projectKey || ''), id = String(docId || '')
  const current = readRow(store, key, id)
  if (!current) throw error('交接文档不存在', 'document_not_found')
  const access = accessOf(store, key, id)
  assertAccess(access, 'view')
  if (current.status === 'withdrawn') throw error('文档已撤回，不能预览或交付', 'document_withdrawn')
  const wanted = revision === null || revision === undefined ? current.revision : Number(revision)
  let record = current
  if (wanted !== current.revision) {
    const version = store.db.prepare('SELECT record FROM saker_product_document_versions WHERE project_key=? AND doc_id=? AND revision=?')
      .get(key, id, wanted)
    if (!version) throw error('请求的文档版本不存在', 'version_not_found')
    try { record = JSON.parse(version.record) } catch { throw error('文档版本损坏', 'version_corrupt') }
  }
  if (expectedDigest && String(expectedDigest) !== String(record.digest || ''))
    throw error('预览已过期：文档版本已变化，请重新读取后再交付', 'stale_preview', {
      expectedDigest: String(expectedDigest), currentRevision: current.revision, currentDigest: current.digest,
    })
  if (record.revision !== current.revision)
    throw error('旧版本不能直接交付，请使用当前版本重新预览', 'stale_preview', {
      currentRevision: current.revision, currentDigest: current.digest,
    })
  return {
    ok: true,
    document: productDocumentView(record, access),
    preview: renderDocument(record),
    snapshot: { docId: id, revision: record.revision, digest: record.digest },
    currentRevision: current.revision,
    currentDigest: current.digest,
  }
}

export function exportProductDocument(store, projectKey, docId, { expectedDigest = '' } = {}) {
  const key = String(projectKey || ''), id = String(docId || '')
  const current = readRow(store, key, id)
  if (!current) throw error('交接文档不存在', 'document_not_found')
  const access = accessOf(store, key, id)
  assertAccess(access, 'view')
  if (current.status === 'withdrawn') throw error('文档已撤回，不能下载', 'document_withdrawn')
  if (expectedDigest && String(expectedDigest) !== String(current.digest || ''))
    throw error('当前文档已变化；旧预览已失效，请重新预览后再下载', 'stale_preview', {
      expectedDigest: String(expectedDigest), currentRevision: current.revision, currentDigest: current.digest,
    })
  const safeName = String(current.title || 'handoff').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 80)
  return {
    ok: true, docId: id, revision: current.revision, digest: current.digest,
    filename: safeName + '-v' + current.revision + '.md', mime: 'text/markdown;charset=utf-8',
    text: renderDocument(current), snapshot: { docId: id, revision: current.revision, digest: current.digest },
  }
}

export function productDocumentSchemaVersion() {
  return 1
}
