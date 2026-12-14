import { randomUUID } from 'node:crypto'

export const CATALOG_CASE_SCHEMA = `
CREATE TABLE IF NOT EXISTS saker_catalog_cases (
 id TEXT PRIMARY KEY,
 owner_key TEXT NOT NULL,
 module_id TEXT NOT NULL,
 name TEXT NOT NULL,
 input_json TEXT NOT NULL,
 result_json TEXT NOT NULL,
 rule_version TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_saker_catalog_cases_owner
 ON saker_catalog_cases(owner_key,module_id,updated_at DESC);
`

function parse(value, fallback) {
  try { return JSON.parse(value) } catch { return fallback }
}

function rowView(row, currentRuleVersion = '') {
  if (!row) return null
  return {
    id: row.id,
    ownerKey: row.owner_key,
    moduleId: row.module_id,
    name: row.name,
    input: parse(row.input_json, null),
    result: parse(row.result_json, null),
    ruleVersion: row.rule_version,
    revision: Number(row.revision) || 1,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    stale: Boolean(currentRuleVersion && row.rule_version !== currentRuleVersion),
  }
}

export function saveCatalogCase(store, input = {}) {
  const ownerKey = String(input.ownerKey || 'personal')
  const moduleId = String(input.moduleId || '')
  const name = String(input.name || '').trim()
  const ruleVersion = String(input.ruleVersion || '')
  if (!moduleId) throw Object.assign(new Error('moduleId required'), { code: 'MISSING_PREREQUISITE' })
  if (!name) throw Object.assign(new Error('样例名称不能为空'), { code: 'INVALID_DEFINITION' })
  const id = String(input.id || 'catalog-case-' + randomUUID())
  const existing = store.db.prepare('SELECT * FROM saker_catalog_cases WHERE id=? AND owner_key=?').get(id, ownerKey)
  if (existing && input.expectedRevision !== undefined && input.expectedRevision !== null
    && Number(input.expectedRevision) !== Number(existing.revision))
    throw Object.assign(new Error('样例已被更新，请重新读取后再保存'), { code: 'REVISION_CONFLICT' })
  const at = Date.now()
  const revision = existing ? Number(existing.revision) + 1 : 1
  const createdAt = existing ? Number(existing.created_at) : at
  if (existing) {
    store.db.prepare(`UPDATE saker_catalog_cases SET module_id=?,name=?,input_json=?,result_json=?,rule_version=?,revision=?,updated_at=?
      WHERE id=? AND owner_key=?`)
      .run(moduleId, name, JSON.stringify(input.input ?? null), JSON.stringify(input.result ?? null),
        ruleVersion, revision, at, id, ownerKey)
  } else {
    store.db.prepare(`INSERT INTO saker_catalog_cases(id,owner_key,module_id,name,input_json,result_json,rule_version,revision,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(id, ownerKey, moduleId, name, JSON.stringify(input.input ?? null), JSON.stringify(input.result ?? null),
        ruleVersion, revision, createdAt, at)
  }
  return rowView(store.db.prepare('SELECT * FROM saker_catalog_cases WHERE id=? AND owner_key=?').get(id, ownerKey))
}

export function listCatalogCases(store, input = {}) {
  const ownerKey = String(input.ownerKey || 'personal')
  const moduleId = String(input.moduleId || '')
  const rows = moduleId
    ? store.db.prepare('SELECT * FROM saker_catalog_cases WHERE owner_key=? AND module_id=? ORDER BY updated_at DESC').all(ownerKey, moduleId)
    : store.db.prepare('SELECT * FROM saker_catalog_cases WHERE owner_key=? ORDER BY updated_at DESC').all(ownerKey)
  return rows.map(row => rowView(row, input.currentRuleVersion || ''))
}

export function readCatalogCase(store, input = {}) {
  const ownerKey = String(input.ownerKey || 'personal')
  const id = String(input.id || '')
  if (!id) throw Object.assign(new Error('样例 id 不能为空'), { code: 'MISSING_PREREQUISITE' })
  const row = store.db.prepare('SELECT * FROM saker_catalog_cases WHERE id=? AND owner_key=?').get(id, ownerKey)
  if (!row) throw Object.assign(new Error('样例不存在'), { code: 'MISSING_PREREQUISITE' })
  return rowView(row, input.currentRuleVersion || '')
}

export function deleteCatalogCase(store, input = {}) {
  const ownerKey = String(input.ownerKey || 'personal')
  const id = String(input.id || '')
  if (!id) throw Object.assign(new Error('样例 id 不能为空'), { code: 'MISSING_PREREQUISITE' })
  const result = store.db.prepare('DELETE FROM saker_catalog_cases WHERE id=? AND owner_key=?').run(id, ownerKey)
  if (!result.changes) throw Object.assign(new Error('样例不存在'), { code: 'MISSING_PREREQUISITE' })
  return { deleted: true, id }
}
