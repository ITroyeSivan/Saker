// List/search metadata for execution receipts. The receipt JSON remains the
// source of truth for originals; this index deliberately excludes response
// bodies so list queries can filter and page without touching them.
export const EXECUTION_RECEIPT_INDEX_VERSION = 2

const MAX_SAFE_INTEGER = '9007199254740991'
const INDEX_COLUMNS = `session_id,id,receipt_rowid,completed_at,request_wire,endpoint,status_value,identity,source,outcome,
 captured_bytes,response_bytes,request_id,request_revision,request_basis,project_run_id,project_check_id,
 receipt_check_version,receipt_check,receipt_check_reason,
 has_request,has_response_head,has_response_body,has_request_digest,has_response_digest`

function safeByteExpression(alias, field) {
  const value = `json_extract(${alias}.record,'$.${field}')`
  return `CASE WHEN json_type(${alias}.record,'$.${field}') IN ('integer','real')
    AND ${value} BETWEEN 0 AND ${MAX_SAFE_INTEGER}
    AND ${value}=CAST(${value} AS INTEGER) THEN CAST(${value} AS INTEGER) ELSE NULL END`
}

function safeScalarExpression(alias, field) {
  const value = `json_extract(${alias}.record,'$.${field}')`
  return `CASE
    WHEN json_type(${alias}.record,'$.${field}') IN ('integer','real')
      AND ${value} BETWEEN -${MAX_SAFE_INTEGER} AND ${MAX_SAFE_INTEGER}
      AND ${value}=CAST(${value} AS INTEGER) THEN CAST(${value} AS INTEGER)
    WHEN json_type(${alias}.record,'$.${field}')='text' THEN CAST(${value} AS TEXT)
    ELSE NULL END`
}

function valuesFor(alias) {
  return [
    `${alias}.session_id`,
    `${alias}.id`,
    `${alias}.rowid`,
    `COALESCE(CAST(json_extract(${alias}.record,'$.completedAt') AS TEXT),CAST(json_extract(${alias}.record,'$.startedAt') AS TEXT),'')`,
    `COALESCE(CAST(json_extract(${alias}.record,'$.request') AS TEXT),'')`,
    `COALESCE(CAST(json_extract(${alias}.record,'$.endpoint') AS TEXT),'')`,
    safeScalarExpression(alias, 'status'),
    `COALESCE(CAST(json_extract(${alias}.record,'$.identity.name') AS TEXT),CAST(json_extract(${alias}.record,'$.identityRef') AS TEXT),'')`,
    `COALESCE(CAST(json_extract(${alias}.record,'$.source') AS TEXT),'')`,
    `COALESCE(CAST(json_extract(${alias}.record,'$.outcome') AS TEXT),'')`,
    safeByteExpression(alias, 'capturedBytes'),
    safeByteExpression(alias, 'responseBytes'),
    `COALESCE(CAST(json_extract(${alias}.record,'$.requestId') AS TEXT),'')`,
    `COALESCE(CAST(json_extract(${alias}.record,'$.requestRevision') AS TEXT),'')`,
    `COALESCE(CAST(json_extract(${alias}.record,'$.requestBasis') AS TEXT),'')`,
    safeScalarExpression(alias, 'projectRunId'),
    safeScalarExpression(alias, 'projectCheckId'),
    safeScalarExpression(alias, 'receiptCheckVersion'),
    `COALESCE(CAST(json_extract(${alias}.record,'$.receiptCheck') AS TEXT),'')`,
    `COALESCE(CAST(json_extract(${alias}.record,'$.receiptCheckReason') AS TEXT),'')`,
    `CASE WHEN typeof(json_extract(${alias}.record,'$.request'))='text' THEN 1 ELSE 0 END`,
    `CASE WHEN typeof(json_extract(${alias}.record,'$.responseHead'))='text' THEN 1 ELSE 0 END`,
    `CASE WHEN typeof(json_extract(${alias}.record,'$.responseBodyBase64'))='text' THEN 1 ELSE 0 END`,
    `CASE WHEN typeof(json_extract(${alias}.record,'$.requestSha256'))='text'
      AND length(trim(json_extract(${alias}.record,'$.requestSha256')))>0 THEN 1 ELSE 0 END`,
    `CASE WHEN typeof(json_extract(${alias}.record,'$.responseSha256'))='text'
      AND length(trim(json_extract(${alias}.record,'$.responseSha256')))>0 THEN 1 ELSE 0 END`,
  ].join(',\n ')
}

function triggerDefinitions(ifNotExists = false) {
  const guard = ifNotExists ? 'IF NOT EXISTS ' : ''
  const upsert = alias => `INSERT OR REPLACE INTO execution_receipt_index(${INDEX_COLUMNS})
 VALUES (${valuesFor(alias)});`
  return `
CREATE TRIGGER ${guard}execution_receipts_index_insert_v2
AFTER INSERT ON execution_receipts
WHEN json_valid(NEW.record)
BEGIN
 ${upsert('NEW')}
END;

CREATE TRIGGER ${guard}execution_receipts_index_update_v2
AFTER UPDATE ON execution_receipts
WHEN json_valid(NEW.record)
BEGIN
 ${upsert('NEW')}
END;

CREATE TRIGGER ${guard}execution_receipts_index_update_invalid_v2
AFTER UPDATE ON execution_receipts
WHEN NOT json_valid(NEW.record)
BEGIN
 DELETE FROM execution_receipt_index WHERE session_id=OLD.session_id AND id=OLD.id;
END;

CREATE TRIGGER ${guard}execution_receipts_index_delete_v2
AFTER DELETE ON execution_receipts
BEGIN
 DELETE FROM execution_receipt_index WHERE session_id=OLD.session_id AND id=OLD.id;
END;`
}

const DROP_TRIGGER_SQL = `
DROP TRIGGER IF EXISTS execution_receipts_index_insert;
DROP TRIGGER IF EXISTS execution_receipts_index_update;
DROP TRIGGER IF EXISTS execution_receipts_index_update_invalid;
DROP TRIGGER IF EXISTS execution_receipts_index_delete;
DROP TRIGGER IF EXISTS execution_receipts_index_insert_v2;
DROP TRIGGER IF EXISTS execution_receipts_index_update_v2;
DROP TRIGGER IF EXISTS execution_receipts_index_update_invalid_v2;
DROP TRIGGER IF EXISTS execution_receipts_index_delete_v2;`

const REBUILD_SQL = `
DELETE FROM execution_receipt_index;
INSERT INTO execution_receipt_index(${INDEX_COLUMNS})
SELECT
 ${valuesFor('r')}
FROM execution_receipts r
WHERE json_valid(r.record);`

export const EXECUTION_RECEIPT_INDEX_SCHEMA = `
CREATE TABLE IF NOT EXISTS execution_receipt_index (
 session_id TEXT NOT NULL,
 id TEXT NOT NULL,
 receipt_rowid INTEGER NOT NULL,
 completed_at TEXT NOT NULL DEFAULT '',
 request_wire TEXT NOT NULL DEFAULT '',
 endpoint TEXT NOT NULL DEFAULT '',
 status_value,
 identity TEXT NOT NULL DEFAULT '',
 source TEXT NOT NULL DEFAULT '',
 outcome TEXT NOT NULL DEFAULT '',
 captured_bytes,
 response_bytes,
 request_id TEXT NOT NULL DEFAULT '',
 request_revision TEXT NOT NULL DEFAULT '',
 request_basis TEXT NOT NULL DEFAULT '',
 project_run_id,
 project_check_id,
 receipt_check_version INTEGER,
 receipt_check TEXT NOT NULL DEFAULT '',
 receipt_check_reason TEXT NOT NULL DEFAULT '',
 has_request INTEGER NOT NULL DEFAULT 0,
 has_response_head INTEGER NOT NULL DEFAULT 0,
 has_response_body INTEGER NOT NULL DEFAULT 0,
 has_request_digest INTEGER NOT NULL DEFAULT 0,
 has_response_digest INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(session_id,id)
);
CREATE INDEX IF NOT EXISTS idx_execution_receipt_index_session_order
 ON execution_receipt_index(session_id,receipt_rowid DESC);
CREATE TABLE IF NOT EXISTS execution_receipt_index_meta (
 key TEXT PRIMARY KEY,
 value INTEGER NOT NULL
);`

export function migrateExecutionReceiptIndex(db, options = {}) {
  const inTransaction = options?.inTransaction === true
  if (!inTransaction) db.exec('BEGIN IMMEDIATE')
  try {
    let from = 0
    try {
      from = Number(db.prepare("SELECT value FROM execution_receipt_index_meta WHERE key='version'").get()?.value || 0)
    } catch { from = 0 }
    if (from >= EXECUTION_RECEIPT_INDEX_VERSION) {
      db.exec(triggerDefinitions(true))
      if (!inTransaction) db.exec('COMMIT')
      return { from, to: from, rebuilt: false }
    }
    db.exec(DROP_TRIGGER_SQL)
    db.exec(triggerDefinitions(false))
    db.exec(REBUILD_SQL)
    db.prepare(`INSERT INTO execution_receipt_index_meta(key,value) VALUES('version',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(EXECUTION_RECEIPT_INDEX_VERSION)
    if (!inTransaction) db.exec('COMMIT')
    return { from, to: EXECUTION_RECEIPT_INDEX_VERSION, rebuilt: true }
  } catch (error) {
    if (!inTransaction) {
      try { db.exec('ROLLBACK') } catch { /* preserve the original migration error */ }
    }
    throw error
  }
}
