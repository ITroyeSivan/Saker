import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { redactText } from './redaction.js';
import { computeKnowledgeConflictState } from './knowledge-conflicts.js';
import {
  applyKnowledgeWithdrawal, knowledgeLifecycle, lifecycleInput, mergeKnowledgeLifecycle,
  metadataWithdrawalOverride,
} from './knowledge-lifecycle.js';
import {
  KNOWLEDGE_PROJECTION_VERSION,
  compareKnowledgeRecords,
  normalizeKnowledgeEntryText,
  normalizeKnowledgeRecord,
  semanticHash,
} from './knowledge-records.js';
import {
  boundedJson,
  buildExcerpt,
  ftsExpression,
  normalizedSearchText,
  queryConcepts,
  scoreKnowledgeSection,
  versionApplicability,
} from './knowledge-retrieval.js';

export { normalizeKnowledgeEntryText } from './knowledge-records.js';

const nowIso = () => new Date().toISOString();
const KNOWLEDGE_STORE_SCHEMA_VERSION = 2;
const KNOWLEDGE_STORE_SCHEMA_KEY = 'knowledge_store_schema_version';
const HAN_BREAK = /(?<=[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])(?=[^\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])|(?<=[^\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])(?=[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff])/u;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS knowledge_index_meta (
 key TEXT PRIMARY KEY,
 value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS knowledge_documents (
 doc_id TEXT PRIMARY KEY,
 project_key TEXT NOT NULL,
 visibility TEXT NOT NULL,
 source_id TEXT NOT NULL,
 source_kind TEXT NOT NULL,
 source_label TEXT NOT NULL,
 source_url TEXT NOT NULL DEFAULT '',
 title TEXT NOT NULL,
 location TEXT NOT NULL DEFAULT '',
 digest TEXT NOT NULL,
 product TEXT NOT NULL DEFAULT '',
 version TEXT NOT NULL DEFAULT '',
 applicability TEXT NOT NULL DEFAULT 'unknown',
 source_date TEXT NOT NULL DEFAULT '',
 imported_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 status TEXT NOT NULL,
 revision INTEGER NOT NULL,
 metadata TEXT NOT NULL DEFAULT '{}',
 hidden INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_source
 ON knowledge_documents(project_key,visibility,source_id);
CREATE TABLE IF NOT EXISTS knowledge_sections (
 doc_id TEXT NOT NULL,
 section_id TEXT NOT NULL,
 position INTEGER NOT NULL,
 heading TEXT NOT NULL DEFAULT '',
 text TEXT NOT NULL,
 bytes INTEGER NOT NULL,
 PRIMARY KEY(doc_id,section_id)
);
CREATE TABLE IF NOT EXISTS knowledge_document_versions (
  scope TEXT NOT NULL,
  source_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  doc_id TEXT NOT NULL,
  project_key TEXT NOT NULL,
  visibility TEXT NOT NULL,
  title TEXT NOT NULL,
  digest TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  source_label TEXT NOT NULL,
  source_url TEXT NOT NULL DEFAULT '',
  product TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '',
  applicability TEXT NOT NULL DEFAULT 'unknown',
  source_date TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ready',
  metadata TEXT NOT NULL DEFAULT '{}',
  content_path TEXT NOT NULL,
  withdrawn INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY(scope,source_id,revision)
);
CREATE TABLE IF NOT EXISTS knowledge_section_versions (
  scope TEXT NOT NULL,
  source_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  section_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  heading TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY(scope,source_id,revision,section_id)
);
CREATE TABLE IF NOT EXISTS knowledge_package_imports (
  package_digest TEXT PRIMARY KEY,
  publisher TEXT NOT NULL DEFAULT '',
  package_version TEXT NOT NULL DEFAULT '',
  generated_at TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'public',
  status TEXT NOT NULL,
  counts TEXT NOT NULL DEFAULT '{}',
  imported_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS knowledge_package_scope_imports (
  project_key TEXT NOT NULL,
  visibility TEXT NOT NULL,
  package_digest TEXT NOT NULL,
  publisher TEXT NOT NULL DEFAULT '',
  package_version TEXT NOT NULL DEFAULT '',
  generated_at TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT 'public',
  status TEXT NOT NULL,
  counts TEXT NOT NULL DEFAULT '{}',
  imported_at TEXT NOT NULL,
  last_success_at TEXT NOT NULL DEFAULT '',
  last_attempt_at TEXT NOT NULL DEFAULT '',
  PRIMARY KEY(project_key, visibility, package_digest)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_package_scope_imports_time
 ON knowledge_package_scope_imports(project_key, visibility, imported_at DESC);
CREATE TABLE IF NOT EXISTS knowledge_document_events (
  doc_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  prior_seq INTEGER,
  prior_effective INTEGER,
  effective_after INTEGER,
  batch_id TEXT NOT NULL DEFAULT '',
  operation_id TEXT NOT NULL DEFAULT '',
  target_seq INTEGER,
  digest TEXT NOT NULL DEFAULT '',
  prior_digest TEXT NOT NULL DEFAULT '',
  semantic_hash TEXT NOT NULL DEFAULT '',
  snapshot_ref TEXT NOT NULL DEFAULT '',
  hidden INTEGER NOT NULL DEFAULT 0,
  physical_revision INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  PRIMARY KEY(doc_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_document_events_batch
 ON knowledge_document_events(batch_id, doc_id);
CREATE TABLE IF NOT EXISTS knowledge_document_heads (
  doc_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL DEFAULT 0,
  physical_revision INTEGER NOT NULL DEFAULT 0,
  effective_event INTEGER,
  digest TEXT NOT NULL DEFAULT '',
  semantic_hash TEXT NOT NULL DEFAULT '',
  schema_version INTEGER NOT NULL DEFAULT 0,
  hidden INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS knowledge_operation_receipts (
  project_key TEXT NOT NULL,
  visibility TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'committed',
  result TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_key, visibility, operation_id)
);
CREATE TABLE IF NOT EXISTS knowledge_package_batches (
  batch_id TEXT PRIMARY KEY,
  package_digest TEXT NOT NULL,
  project_key TEXT NOT NULL,
  visibility TEXT NOT NULL,
  scope TEXT NOT NULL,
  state TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  succeeded INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0,
  record TEXT NOT NULL DEFAULT '{}',
  snapshot_path TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_package_batches
 ON knowledge_package_batches(project_key,visibility,package_digest,created_at);
CREATE TABLE IF NOT EXISTS knowledge_batch_items (
 project_key TEXT NOT NULL,
 visibility TEXT NOT NULL,
 batch_id TEXT NOT NULL,
 source_id TEXT NOT NULL,
 doc_id TEXT NOT NULL DEFAULT '',
 import_seq INTEGER,
 prior_existed INTEGER NOT NULL DEFAULT 0,
 prior_hidden INTEGER NOT NULL DEFAULT 0,
 prior_digest TEXT NOT NULL DEFAULT '',
 prior_content_path TEXT NOT NULL DEFAULT '',
 prior_record TEXT NOT NULL DEFAULT '{}',
 post_digest TEXT NOT NULL DEFAULT '',
 post_revision INTEGER NOT NULL DEFAULT 0,
 semantic_hash TEXT NOT NULL DEFAULT '',
 state TEXT NOT NULL DEFAULT 'pending',
 last_operation_id TEXT NOT NULL DEFAULT '',
 result TEXT NOT NULL DEFAULT '{}',
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 PRIMARY KEY(project_key, visibility, batch_id, source_id)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_batch_items_batch
 ON knowledge_batch_items(project_key,visibility,batch_id,source_id);
CREATE TABLE IF NOT EXISTS knowledge_package_legacy_unresolved (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 package_digest TEXT NOT NULL,
 raw_scope TEXT NOT NULL DEFAULT '',
 raw_record TEXT NOT NULL DEFAULT '{}',
 reason TEXT NOT NULL,
 recorded_at TEXT NOT NULL
);
CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
 doc_id UNINDEXED,
 section_id UNINDEXED,
 title,
 heading,
 tokens,
 text,
 tokenize='unicode61'
);
`;
const MAX_SECTION_CHARS = 1400;
const MAX_CANDIDATES = 100;

export function knowledgeHome(options = {}) {
  if (options.home) return path.resolve(options.home);
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'), 'redteam-results', 'knowledge');
}
function open(options = {}) {
  const home = knowledgeHome(options);
  fs.mkdirSync(path.join(home, 'entries'), { recursive: true });
  const file = options.dbPath ? path.resolve(options.dbPath) : path.join(home, 'index-v1.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=5000;');
    db.exec('PRAGMA journal_mode=WAL;');
    db.exec('BEGIN IMMEDIATE');
    db.exec(SCHEMA);
    const storedSchema = db.prepare('SELECT value FROM knowledge_index_meta WHERE key=?')
      .get(KNOWLEDGE_STORE_SCHEMA_KEY)?.value;
    const storedVersion = storedSchema === undefined || storedSchema === null || storedSchema === ''
      ? 0 : Number(storedSchema);
    if (!Number.isSafeInteger(storedVersion) || storedVersion < 0) {
      throw Object.assign(new Error('资料库结构版本无法识别，已停止读取'), {
        code: 'knowledge_schema_invalid', storedVersion: storedSchema,
      });
    }
    if (storedVersion > KNOWLEDGE_STORE_SCHEMA_VERSION) {
      throw Object.assign(new Error('资料库已由更新版本升级，旧程序禁止写入'), {
        code: 'knowledge_schema_too_new', storedVersion,
        supportedVersion: KNOWLEDGE_STORE_SCHEMA_VERSION,
      });
    }
    const migrationMarker = db.prepare("SELECT value FROM knowledge_index_meta WHERE key='knowledge_scope_migration_v3'").get();
    if (storedVersion < KNOWLEDGE_STORE_SCHEMA_VERSION || migrationMarker?.value !== 'done') {
      ensureKnowledgeSchemaV2(db);
      migrateLegacyKnowledgeStores(db, options);
      db.prepare(`INSERT INTO knowledge_index_meta(key,value) VALUES(?,?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`)
        .run(KNOWLEDGE_STORE_SCHEMA_KEY, String(KNOWLEDGE_STORE_SCHEMA_VERSION));
    }
    cleanupUnreferencedKnowledgeFiles({ db, home, file });
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    try { db.close(); } catch { /* connection may already be closed */ }
    throw error;
  }
  return { db, home, file };
}

function cleanupUnreferencedKnowledgeFiles(handle) {
  const { db, home } = handle;
  const batchesDir = path.join(home, 'batches');
  if (fs.existsSync(batchesDir)) {
    for (const name of fs.readdirSync(batchesDir)) {
      if (!/^kpb-[a-z0-9-]+\.json$/.test(name)) continue;
      const batchId = name.slice(0, -5);
      const exists = db.prepare('SELECT 1 FROM knowledge_package_batches WHERE batch_id=? LIMIT 1').get(batchId);
      if (!exists) {
        try { fs.unlinkSync(path.join(batchesDir, name)); } catch { /* another cleanup may own it */ }
      }
    }
  }
  const references = new Set();
  for (const row of db.prepare('SELECT location AS value FROM knowledge_documents').all())
    if (row.value) references.add(path.resolve(String(row.value)));
  for (const row of db.prepare('SELECT content_path AS value FROM knowledge_document_versions').all())
    if (row.value) references.add(path.resolve(String(row.value)));
  for (const row of db.prepare('SELECT prior_content_path AS value FROM knowledge_batch_items').all())
    if (row.value) references.add(path.resolve(String(row.value)));
  const entriesDir = path.join(home, 'entries');
  if (fs.existsSync(entriesDir)) {
    for (const name of fs.readdirSync(entriesDir)) {
      if (!/^k-[a-f0-9]{32}-[a-f0-9]{16}\.txt(?:\.tmp-\d+)?$/.test(name)) continue;
      const file = path.resolve(path.join(entriesDir, name));
      if (!references.has(file)) {
        try { fs.unlinkSync(file); } catch { /* another cleanup may own it */ }
      }
    }
  }
  const objectsDir = path.join(home, 'objects');
  if (fs.existsSync(objectsDir)) {
    for (const name of fs.readdirSync(objectsDir)) {
      if (!/^[a-f0-9]{64}\.txt(?:\.tmp-\d+-[a-z0-9]+)?$/.test(name)) continue;
      const file = path.resolve(path.join(objectsDir, name));
      if (!references.has(file)) {
        try { fs.unlinkSync(file); } catch { /* another cleanup may own it */ }
      }
    }
  }
}

function ensureColumn(db, table, column, definition) {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all();
  if (!columns.some(item => item.name === column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function ensureKnowledgeSchemaV2(db) {
  ensureColumn(db, 'knowledge_document_events', 'prior_digest', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'knowledge_document_events', 'semantic_hash', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'knowledge_document_events', 'snapshot_ref', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'knowledge_document_heads', 'semantic_hash', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'knowledge_document_heads', 'schema_version', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn(db, 'knowledge_package_scope_imports', 'last_success_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, 'knowledge_package_scope_imports', 'last_attempt_at', "TEXT NOT NULL DEFAULT ''");
  db.exec(`UPDATE knowledge_package_scope_imports
    SET last_success_at=CASE WHEN last_success_at='' AND status='imported' THEN imported_at ELSE last_success_at END,
        last_attempt_at=CASE WHEN last_attempt_at='' THEN imported_at ELSE last_attempt_at END`);
}

function migrateLegacyKnowledgeStores(db, options = {}) {
  const marker = db.prepare("SELECT value FROM knowledge_index_meta WHERE key='knowledge_scope_migration_v3'").get();
  if (marker?.value === 'done') return;
  const legacyRows = db.prepare('SELECT * FROM knowledge_package_imports').all();
  const batches = db.prepare('SELECT * FROM knowledge_package_batches ORDER BY updated_at ASC, batch_id ASC').all();
  let reconstructed = 0;
  let conflicts = 0;
  const unresolved = [];
  const active = new Map();
  for (const batch of batches) {
    if (['in_progress', 'incomplete'].includes(batch.state)) {
      const key = [batch.project_key, batch.visibility, batch.package_digest].join('\0');
      if (active.has(key)) conflicts += 1;
      else active.set(key, batch.batch_id);
    }
    if (!['completed', 'needs_review', 'completed_with_exceptions', 'rolled_back', 'rollback_conflict'].includes(batch.state)) continue;
    let record = {};
    try { record = JSON.parse(batch.record || '{}'); } catch { record = {}; }
    const status = batch.state === 'rolled_back' ? 'rolled_back'
      : batch.state === 'rollback_conflict' ? 'rollback_conflict'
        : batch.state === 'incomplete' || batch.state === 'in_progress' ? 'incomplete' : 'imported';
    const existing = db.prepare(`SELECT * FROM knowledge_package_scope_imports
      WHERE project_key=? AND visibility=? AND package_digest=?`)
      .get(batch.project_key, batch.visibility, batch.package_digest);
    if (!existing) {
      db.prepare(`INSERT INTO knowledge_package_scope_imports
        (project_key,visibility,package_digest,publisher,package_version,generated_at,scope,status,counts,
         imported_at,last_success_at,last_attempt_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        batch.project_key, batch.visibility, batch.package_digest,
        String(record.publisher || ''), String(record.packageVersion || ''), '',
        batch.scope, status, JSON.stringify({ succeeded: Number(batch.succeeded) || 0, failed: Number(batch.failed) || 0 }),
        batch.updated_at || batch.created_at,
        status === 'imported' ? (batch.updated_at || batch.created_at) : '',
        batch.updated_at || batch.created_at,
      );
      reconstructed += 1;
    } else if (status === 'rolled_back' && batch.updated_at > String(existing.last_attempt_at || '')) {
      db.prepare(`UPDATE knowledge_package_scope_imports SET status=?,last_attempt_at=?,
        imported_at=CASE WHEN ?='imported' THEN ? ELSE imported_at END,
        last_success_at=CASE WHEN ?='imported' THEN ? ELSE last_success_at END
        WHERE project_key=? AND visibility=? AND package_digest=?`).run(
        status, batch.updated_at || nowIso(), status, batch.updated_at || nowIso(),
        status, batch.updated_at || nowIso(), batch.project_key, batch.visibility, batch.package_digest,
      );
    }
  }
  for (const legacy of legacyRows) {
    const rawScope = String(legacy.scope || 'public');
    const expectedProject = rawScope === 'public' || rawScope === '' ? '__public__' : rawScope;
    const expectedVisibility = expectedProject === '__public__' ? 'global' : 'project';
    const trusted = batches.some(batch => batch.package_digest === legacy.package_digest
      && batch.project_key === expectedProject && batch.visibility === expectedVisibility);
    if (!trusted) {
      unresolved.push({
        packageDigest: legacy.package_digest, rawScope,
        reason: '旧记录缺少可信项目批次与有效时间，已隔离待核',
      });
    }
  }
  for (const item of unresolved) {
    db.prepare(`INSERT INTO knowledge_package_legacy_unresolved
      (package_digest,raw_scope,raw_record,reason,recorded_at) SELECT ?,?,?,?,?
      WHERE NOT EXISTS (SELECT 1 FROM knowledge_package_legacy_unresolved
        WHERE package_digest=? AND raw_scope=? AND reason=?)`).run(
      item.packageDigest, item.rawScope, JSON.stringify(item), item.reason, nowIso(),
      item.packageDigest, item.rawScope, item.reason,
    );
  }
  if (!conflicts) {
    try {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_package_active
        ON knowledge_package_batches(project_key,visibility,package_digest)
        WHERE state IN ('in_progress','incomplete')`);
    } catch { conflicts += 1; }
  }
  const audit = {
    legacyRows: legacyRows.length,
    reconstructed,
    unresolved: unresolved.length,
    conflicts,
    scopeRows: Number(db.prepare('SELECT COUNT(*) AS count FROM knowledge_package_scope_imports').get()?.count) || 0,
    at: nowIso(),
  };
  if (typeof options.migrationFault === 'function') options.migrationFault('before-commit', audit);
  db.prepare(`INSERT INTO knowledge_index_meta(key,value) VALUES('knowledge_scope_migration_audit',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify(audit));
  db.prepare("INSERT INTO knowledge_index_meta(key,value) VALUES('knowledge_scope_migration_v2','done') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
  db.prepare("INSERT INTO knowledge_index_meta(key,value) VALUES('knowledge_scope_migration_v3','done') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
}
function close(handle) { try { handle.db.close(); } catch { /* already closed */ } }
function useHandle(options) {
  if (options.handle) return { handle: options.handle, owned: false };
  return { handle: open(options), owned: true };
}
export function withKnowledgeWriteTransaction(options, run) {
  const handle = open(options);
  handle.db.exec('BEGIN IMMEDIATE');
  try {
    const result = run(handle);
    handle.db.exec('COMMIT');
    return result;
  } catch (error) {
    try { handle.db.exec('ROLLBACK'); } catch { /* the transaction may already be closed */ }
    throw error;
  } finally {
    close(handle);
  }
}
function readMeta(db, key, fallback = '') {
  return db.prepare('SELECT value FROM knowledge_index_meta WHERE key=?').get(key)?.value ?? fallback;
}
function bumpRevision(db) {
  const next = Number(readMeta(db, 'index_revision', '0')) + 1;
  db.prepare("INSERT INTO knowledge_index_meta(key,value) VALUES('index_revision',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
    .run(String(next));
  return next;
}
function sha(value) { return createHash('sha256').update(value).digest('hex'); }
function safeSegment(value) { return sha(String(value)).slice(0, 24); }
function documentId(projectKey, visibility, sourceId) {
  return 'k-' + sha([projectKey, visibility, sourceId].join('\0')).slice(0, 32);
}
function contentPath(handle, docId, digest) {
  return path.join(handle.home, 'entries', docId + '-' + String(digest).slice(0, 16) + '.txt');
}
function rawKnowledgeRecord(row) {
  if (!row) return null;
  return {
    projectKey: row.project_key,
    visibility: row.visibility,
    sourceId: row.source_id,
    sourceKind: row.source_kind,
    sourceLabel: row.source_label,
    sourceUrl: row.source_url || '',
    title: row.title,
    product: row.product || '',
    version: row.version || '',
    sourceDate: row.source_date || '',
    status: row.status || 'ready',
    digest: row.digest,
    metadata: parsedMetadata(row),
    hidden: Number(row.hidden) === 1,
    applicability: row.applicability || 'unknown',
  };
}
function semanticHashForRow(row) {
  try { return semanticHash(rawKnowledgeRecord(row)); }
  catch { return String(row?.semantic_hash || ''); }
}
function semanticProjectionForRow(row) {
  try { return normalizeKnowledgeRecord(rawKnowledgeRecord(row)).projection; }
  catch {
    return {
      version: KNOWLEDGE_PROJECTION_VERSION,
      contentDigest: String(row?.digest || ''),
      identity: {
        projectKey: row?.project_key || '', visibility: row?.visibility || '',
        sourceId: row?.source_id || '', sourceKind: row?.source_kind || '',
        sourceLabel: row?.source_label || '', sourceUrl: row?.source_url || '',
        title: row?.title || '', product: row?.product || '', version: row?.version || '',
        sourceDate: row?.source_date || '', status: row?.status || 'ready',
        hidden: Number(row?.hidden) === 1,
      },
      declaration: {},
      extras: {},
      legacyUnverified: true,
    };
  }
}
function ensureDocumentHead(handle, docId, row) {
  const db = handle.db;
  const existing = db.prepare('SELECT * FROM knowledge_document_heads WHERE doc_id=?').get(docId);
  if (existing) return existing;
  const at = nowIso();
  const revision = Number(row?.revision) || 0;
  const digest = String(row?.digest || '');
  const hidden = row?.hidden === 1 || row?.hidden === true ? 1 : 0;
  const semantic = semanticHashForRow(row);
  db.prepare(`INSERT INTO knowledge_document_events
    (doc_id,seq,kind,prior_seq,prior_effective,effective_after,batch_id,operation_id,target_seq,digest,
     prior_digest,semantic_hash,snapshot_ref,hidden,physical_revision,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(docId, 1, 'baseline', null, null, 1, '', '', null, digest,
      '', semantic, '', hidden, revision, at);
  db.prepare(`INSERT INTO knowledge_document_heads
    (doc_id,seq,physical_revision,effective_event,digest,semantic_hash,schema_version,hidden,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)`)
    .run(docId, 1, revision, 1, digest, semantic, KNOWLEDGE_PROJECTION_VERSION, hidden, at);
  return db.prepare('SELECT * FROM knowledge_document_heads WHERE doc_id=?').get(docId);
}
function appendDocumentEvent(handle, input) {
  const db = handle.db;
  const row = db.prepare('SELECT * FROM knowledge_documents WHERE doc_id=?').get(input.docId);
  let head = db.prepare('SELECT * FROM knowledge_document_heads WHERE doc_id=?').get(input.docId);
  const at = nowIso();
  if (!head && input.noPrior) {
    const kind = String(input.kind || 'manual');
    const effectiveAfter = kind === 'undo'
      ? (input.effectiveAfter === null || input.effectiveAfter === undefined ? null : Number(input.effectiveAfter))
      : 1;
    db.prepare(`INSERT INTO knowledge_document_events
      (doc_id,seq,kind,prior_seq,prior_effective,effective_after,batch_id,operation_id,target_seq,digest,
       prior_digest,semantic_hash,snapshot_ref,hidden,physical_revision,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(input.docId, 1, kind, null, null, effectiveAfter, String(input.batchId || ''),
        String(input.operationId || ''), input.targetSeq === null || input.targetSeq === undefined
          ? null : Number(input.targetSeq), String(input.digest || ''), '',
        String(input.semanticHash || ''), String(input.snapshotRef || ''),
        input.hidden ? 1 : 0, Number(input.physicalRevision) || 0, at);
    db.prepare(`INSERT INTO knowledge_document_heads
      (doc_id,seq,physical_revision,effective_event,digest,semantic_hash,schema_version,hidden,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(input.docId, 1, Number(input.physicalRevision) || 0, effectiveAfter, String(input.digest || ''),
        String(input.semanticHash || ''), KNOWLEDGE_PROJECTION_VERSION, input.hidden ? 1 : 0, at);
    return { seq: 1, priorEffective: null, effectiveAfter };
  }
  if (!head) head = ensureDocumentHead(handle, input.docId, input.priorRow || row);
  const seq = Number(head.seq) + 1;
  const priorEffective = head.effective_event === null || head.effective_event === undefined
    ? null : Number(head.effective_event);
  const kind = String(input.kind || 'manual');
  const effectiveAfter = kind === 'undo'
    ? (input.effectiveAfter === null || input.effectiveAfter === undefined ? null : Number(input.effectiveAfter))
    : seq;
  db.prepare(`INSERT INTO knowledge_document_events
    (doc_id,seq,kind,prior_seq,prior_effective,effective_after,batch_id,operation_id,target_seq,digest,
     prior_digest,semantic_hash,snapshot_ref,hidden,physical_revision,created_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(input.docId, seq, kind, Number(head.seq), priorEffective, effectiveAfter,
      String(input.batchId || ''), String(input.operationId || ''),
      input.targetSeq === null || input.targetSeq === undefined ? null : Number(input.targetSeq),
      String(input.digest || ''), String(input.priorDigest ?? head.digest ?? ''),
      String(input.semanticHash || ''), String(input.snapshotRef || ''),
      input.hidden ? 1 : 0, Number(input.physicalRevision) || 0, at);
  db.prepare(`UPDATE knowledge_document_heads SET seq=?,physical_revision=?,effective_event=?,digest=?,
    semantic_hash=?,schema_version=?,hidden=?,updated_at=? WHERE doc_id=?`)
    .run(seq, Number(input.physicalRevision) || 0, effectiveAfter, String(input.digest || ''),
      String(input.semanticHash || ''), KNOWLEDGE_PROJECTION_VERSION,
      input.hidden ? 1 : 0, at, input.docId);
  return { seq, priorEffective, effectiveAfter };
}
export function knowledgeDocumentEventState(docId, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const doc = handle.db.prepare('SELECT * FROM knowledge_documents WHERE doc_id=?').get(String(docId || ''));
    if (!doc) return { docId: String(docId || ''), head: null, effective: null, importEvent: null, undone: false };
    const head = options.create === false
      ? handle.db.prepare('SELECT * FROM knowledge_document_heads WHERE doc_id=?').get(doc.doc_id) || null
      : ensureDocumentHead(handle, doc.doc_id, doc);
    if (!head) return { docId: doc.doc_id, head: null, effective: null, importEvent: null, undone: false };
    const effective = head.effective_event === null || head.effective_event === undefined ? null
      : handle.db.prepare('SELECT * FROM knowledge_document_events WHERE doc_id=? AND seq=?').get(doc.doc_id, head.effective_event) || null;
    return { docId: doc.doc_id, head, effective };
  } finally { if (owned) close(handle); }
}
export function knowledgeDocumentIdFor(projectKey, visibility, sourceId) {
  return documentId(String(projectKey || ''), visibility === 'global' ? 'global' : 'project', String(sourceId || ''));
}
export function knowledgeFindBatchImportEvent(docId, batchId, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const event = handle.db.prepare(`SELECT * FROM knowledge_document_events
      WHERE doc_id=? AND batch_id=? AND kind='import' ORDER BY seq DESC LIMIT 1`).get(String(docId || ''), String(batchId || ''));
    if (!event) return { event: null, undone: false };
    const undo = handle.db.prepare(`SELECT * FROM knowledge_document_events
      WHERE doc_id=? AND kind='undo' AND target_seq=? ORDER BY seq DESC LIMIT 1`).get(String(docId || ''), event.seq);
    return { event, undone: Boolean(undo) };
  } finally { if (owned) close(handle); }
}
const MIGRATION_SEMANTIC_KEYS = ['conditions', 'sources', 'verification', 'license'];
function normalizeSemanticValue(value) {
  if (value == null) return '';
  if (Array.isArray(value)) {
    return [...new Set(value.map(normalizeSemanticValue).filter(item => item !== ''))]
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
  }
  if (typeof value === 'object') {
    const normalized = {};
    for (const key of Object.keys(value).sort()) normalized[key] = normalizeSemanticValue(value[key]);
    return normalized;
  }
  return String(value).replace(/\r\n?/g, '\n').trim()
    .split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}
function semanticMetadataSignature(value) {
  let metadata = value;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = {}; }
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) metadata = {};
  const selected = {};
  for (const key of MIGRATION_SEMANTIC_KEYS) {
    if (metadata[key] !== undefined) selected[key] = normalizeSemanticValue(metadata[key]);
  }
  return JSON.stringify(selected);
}
function sameMigratableDocument(left, right) {
  return left && right
    && left.digest === right.digest
    && left.title === right.title
    && left.source_kind === right.source_kind
    && left.source_label === right.source_label
    && left.source_url === right.source_url
    && left.product === right.product
    && left.version === right.version
    && left.applicability === right.applicability
    && String(left.source_date || '') === String(right.source_date || '')
    && semanticMetadataSignature(left.metadata) === semanticMetadataSignature(right.metadata);
}
function uniqueMigratedIdentity(db, projectKey, visibility, sourceId, digest) {
  const base = String(sourceId || '');
  let candidate = base;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (attempt) candidate = base + '::legacy-' + String(digest).slice(0, 8) + '-' + (attempt + 1);
    const docId = documentId(projectKey, visibility, candidate);
    const byId = db.prepare('SELECT doc_id FROM knowledge_documents WHERE doc_id=?').get(docId);
    const bySource = db.prepare(`SELECT doc_id FROM knowledge_documents
      WHERE project_key=? AND visibility=? AND source_id=?`).get(projectKey, visibility, candidate);
    if (!byId && !bySource) return { docId, sourceId: candidate };
  }
  throw new Error('cannot allocate a unique legacy knowledge identity');
}
function rekeyIndexDocument(handle, row, next) {
  const oldDocId = row.doc_id;
  const newDocId = next.docId;
  if (!newDocId) throw new Error('knowledge document identity required');
  if (oldDocId === newDocId) {
    if (next.projectKey || next.sourceId || next.location !== undefined || next.updatedAt || next.metadata) {
      handle.db.prepare(`UPDATE knowledge_documents SET project_key=COALESCE(?,project_key),
        source_id=COALESCE(?,source_id),location=COALESCE(?,location),updated_at=COALESCE(?,updated_at),
        metadata=COALESCE(?,metadata) WHERE doc_id=?`)
        .run(next.projectKey || null, next.sourceId || null, next.location ?? null,
          next.updatedAt || null, next.metadata ?? null, oldDocId);
    }
    return;
  }
  const ftsRows = handle.db.prepare(`SELECT doc_id,section_id,title,heading,tokens,text
    FROM knowledge_fts WHERE doc_id=?`).all(oldDocId);
  handle.db.prepare('DELETE FROM knowledge_fts WHERE doc_id=?').run(oldDocId);
  handle.db.prepare('UPDATE knowledge_sections SET doc_id=? WHERE doc_id=?').run(newDocId, oldDocId);
  handle.db.prepare(`UPDATE knowledge_documents SET doc_id=?,project_key=COALESCE(?,project_key),
    source_id=COALESCE(?,source_id),location=COALESCE(?,location),updated_at=COALESCE(?,updated_at),
    metadata=COALESCE(?,metadata) WHERE doc_id=?`)
    .run(newDocId, next.projectKey || null, next.sourceId || null, next.location ?? null,
      next.updatedAt || null, next.metadata ?? null, oldDocId);
  for (const row of ftsRows) {
    handle.db.prepare(`INSERT INTO knowledge_fts(doc_id,section_id,title,heading,tokens,text)
      VALUES(?,?,?,?,?,?)`).run(newDocId, row.section_id, row.title, row.heading, row.tokens, row.text);
  }
}
function encode(value) { return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url'); }
function decode(value) {
  try {
    const parsed = JSON.parse(Buffer.from(String(value), 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}
function isHeading(line) { return /^\s{0,3}#{1,6}\s+\S/.test(line); }
export function chunkKnowledgeText(text, maximum = MAX_SECTION_CHARS) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\u0000/g, '').split('\n');
  let first = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---');
    if (end > 0) first = end + 1;
  }
  const chunks = [];
  let heading = '', body = [], chars = 0, start = 0;
  let fence = '';
  const flush = end => {
    const value = body.join('\n').trim();
    if (value) chunks.push({ heading: heading.slice(0, 240), text: value, startLine: start + 1, endLine: Math.max(start + 1, end) });
    body = []; chars = 0;
  };
  for (let index = first; index < lines.length; index += 1) {
    const line = lines[index];
    const fenceMarker = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]?.[0] || '';
    if (fenceMarker) {
      if (!fence) fence = fenceMarker;
      else if (fence === fenceMarker) fence = '';
    }
    const headingLine = !fence && !fenceMarker && isHeading(line);
    if (headingLine && body.length) {
      flush(index);
      heading = line.replace(/^\s*#+\s*/, '').trim();
      start = index;
    } else if (headingLine) {
      heading = line.replace(/^\s*#+\s*/, '').trim();
      start = index;
    }
    if (!body.length) start = index;
    body.push(line);
    chars += line.length + 1;
    if (chars >= maximum) flush(index + 1);
  }
  flush(lines.length);
  if (!chunks.length) chunks.push({ heading: '', text: '', startLine: 1, endLine: 1 });
  return chunks;
}
function searchTokens(value) {
  const tokens = [];
  for (const run of String(value || '').normalize('NFKC').toLowerCase().match(/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]+/gu) || []) {
    if (run.length === 1) tokens.push(run);
    else for (let index = 0; index < run.length - 1; index += 1) tokens.push(run.slice(index, index + 2));
  }
  for (const token of String(value || '').match(/[a-z0-9][a-z0-9_.:@+-]{1,}/gi) || []) tokens.push(token);
  return [...new Set(tokens)].slice(0, 96).join(' ');
}

export function indexKnowledgeEntry(input, options = {}) {
  if (!input || typeof input !== 'object') throw Object.assign(new Error('资料记录必须是对象'), {
    code: 'invalid_field', field: 'record',
  });
  const projectKey = String(input.projectKey || '').trim();
  const sourceId = String(input.sourceId || '').trim();
  if (!projectKey) throw Object.assign(new Error('缺少项目范围'), { code: 'invalid_field', field: 'projectKey' });
  if (!sourceId) throw Object.assign(new Error('缺少来源 ID'), { code: 'invalid_field', field: 'sourceId' });
  const visibility = input.visibility === 'global' ? 'global' : 'project';
  const docId = documentId(projectKey, visibility, sourceId);
  const { handle, owned } = useHandle(options);
  const inTransaction = options.inTransaction === true;
  let transactionStarted = false;
  let wroteContent = '';
  let temporaryPath = '';
  try {
    if (!inTransaction) {
      handle.db.exec('BEGIN IMMEDIATE');
      transactionStarted = true;
    }
    let existing = handle.db.prepare('SELECT * FROM knowledge_documents WHERE doc_id=?').get(docId);
    if (!existing) {
      const bySource = handle.db.prepare(`SELECT * FROM knowledge_documents
        WHERE project_key=? AND visibility=? AND source_id=? LIMIT 1`).get(projectKey, visibility, sourceId);
      if (bySource && bySource.doc_id !== docId) existing = bySource;
    }
    const needsRekey = !!existing && existing.doc_id !== docId;
    const definedPatch = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
    let effectiveInput = definedPatch;
    if (existing) {
      const priorSnapshot = knowledgeDocumentSnapshot(projectKey, existing.source_id, {
        ...options, handle, visibility,
      });
      const priorHidden = Number(existing.hidden) === 1;
      effectiveInput = {
        ...priorSnapshot,
        hidden: priorHidden,
        ...definedPatch,
        metadata: input.metadata !== undefined ? input.metadata : priorSnapshot.metadata,
        text: input.text !== undefined ? input.text : priorSnapshot.text,
      };
      if (input.metadata !== undefined && !Object.prototype.hasOwnProperty.call(definedPatch, 'withdrawn')) {
        const metadataWithdrawal = metadataWithdrawalOverride(input.metadata);
        if (metadataWithdrawal !== undefined) effectiveInput.withdrawn = metadataWithdrawal;
      }
    }
    const normalized = normalizeKnowledgeRecord(effectiveInput);
    const title = normalized.title;
    const text = normalized.text;
    if (!text.trim() && normalized.status !== 'empty') throw new Error('knowledge content is empty');
    const digest = normalized.contentDigest;
    const scope = String(effectiveInput.scope || (visibility === 'global' ? 'public' : projectKey));
    let metadata = JSON.parse(JSON.stringify(normalized.metadata || {}));
    metadata = applyKnowledgeWithdrawal(metadata, normalized.withdrawn);
    if (metadata.announcement && typeof metadata.announcement === 'object' && !Array.isArray(metadata.announcement)) {
      metadata.announcement = {
        ...metadata.announcement,
        source: normalized.sourceLabel,
        sourceUrl: normalized.sourceUrl,
        publishedAt: normalized.sourceDate || metadata.announcement.publishedAt || '',
        withdrawn: normalized.withdrawn,
        declaredApplicability: normalized.declaredApplicability,
        declaredConflict: normalized.declaredConflict === true,
      };
    }
    const metadataJson = JSON.stringify(metadata);
    const withdrawn = normalized.withdrawn ? 1 : 0;
    const applicability = withdrawn ? 'not-applicable' : normalized.declaredApplicability;
    const sourceKind = normalized.sourceKind;
    const sourceLabel = normalized.sourceLabel;
    const sourceUrl = normalized.sourceUrl;
    const product = normalized.product;
    const version = normalized.version;
    const sourceDate = normalized.sourceDate;
    const status = normalized.status;
    if (options.expectedRevision !== undefined && options.expectedRevision !== null) {
      const expected = Number(options.expectedRevision);
      const actual = Number(existing?.revision) || 0;
      if (Number.isSafeInteger(expected) && actual !== expected) {
        throw Object.assign(new Error('资料已被其他操作修改，请重新核对'), {
          code: 'revision_conflict', expectedRevision: expected, currentRevision: actual,
        });
      }
    }
    const incomingRecord = normalizeKnowledgeRecord({
      ...effectiveInput,
      metadata,
      text,
      hidden: false,
    });
    const comparison = existing && !needsRekey
      ? compareKnowledgeRecords(semanticProjectionForRow(existing), incomingRecord) : null;
    if (existing && existing.hidden === 0 && !needsRekey && comparison?.equivalent) {
      if (metadataJson !== existing.metadata) {
        handle.db.prepare('UPDATE knowledge_documents SET metadata=? WHERE doc_id=?').run(metadataJson, docId);
        existing = { ...existing, metadata: metadataJson };
      }
      const indexRevision = Number(readMeta(handle.db, 'index_revision', '0'));
      if (options.skipReconcile !== true) {
        reconcileKnowledgeConflicts(projectKey, {
          ...options, handle, visibility, inTransaction: true, bumpRevisionOnChange: true,
        });
      }
      if (options.eventKind !== 'undo') ensureDocumentHead(handle, docId, existing);
      if (transactionStarted) handle.db.exec('COMMIT');
      return { ...documentView(existing), reused: true, indexRevision: Number(readMeta(handle.db, 'index_revision', String(indexRevision))) };
    }
    const revision = (Number(existing?.revision) || 0) + 1;
    const at = nowIso();
    const contentFile = contentPath(handle, docId, digest);
    const temporary = contentFile + '.tmp-' + process.pid;
    temporaryPath = temporary;
    const existingContent = existing ? contentPath(handle, existing.doc_id, existing.digest) : '';
    fs.writeFileSync(temporary, text, 'utf8');
    fs.renameSync(temporary, contentFile);
    if (contentFile !== existingContent) wroteContent = contentFile;
    const staleContent = needsRekey ? contentPath(handle, existing.doc_id, existing.digest) : '';
    const sections = chunkKnowledgeText(text).map((section, index) => ({
      ...section,
      sectionId: sha([docId, digest, index, section.heading, section.text].join('\0')).slice(0, 24),
    }));
    if (needsRekey) {
      rekeyIndexDocument(handle, existing, {
        docId, projectKey, sourceId, location: existing.location,
        updatedAt: at, metadata: existing.metadata,
      });
    }
    handle.db.prepare(`INSERT INTO knowledge_documents
      (doc_id,project_key,visibility,source_id,source_kind,source_label,source_url,title,location,digest,
       product,version,applicability,source_date,imported_at,updated_at,status,revision,metadata,hidden)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0)
      ON CONFLICT(doc_id) DO UPDATE SET project_key=excluded.project_key,visibility=excluded.visibility,
      source_kind=excluded.source_kind,source_label=excluded.source_label,source_url=excluded.source_url,
      title=excluded.title,location=excluded.location,digest=excluded.digest,product=excluded.product,
      version=excluded.version,applicability=excluded.applicability,source_date=excluded.source_date,
      updated_at=excluded.updated_at,status=excluded.status,revision=excluded.revision,
      metadata=excluded.metadata,hidden=0`)
      .run(docId, projectKey, visibility, sourceId, sourceKind,
        sourceLabel, sourceUrl, title,
        String(input.location || contentFile), digest, product, version,
        applicability, sourceDate, existing?.imported_at || at, at,
        status, revision, metadataJson);
    handle.db.prepare('DELETE FROM knowledge_fts WHERE doc_id=?').run(docId);
    handle.db.prepare('DELETE FROM knowledge_sections WHERE doc_id=?').run(docId);
    for (let index = 0; index < sections.length; index += 1) {
      const section = sections[index];
      handle.db.prepare('INSERT INTO knowledge_sections(doc_id,section_id,position,heading,text,bytes) VALUES(?,?,?,?,?,?)')
        .run(docId, section.sectionId, index, section.heading, section.text, Buffer.byteLength(section.text, 'utf8'));
      handle.db.prepare('INSERT INTO knowledge_fts(doc_id,section_id,title,heading,tokens,text) VALUES(?,?,?,?,?,?)')
        .run(docId, section.sectionId, title, section.heading,
          searchTokens([title, section.heading, section.text].join('\n')), section.text);
    }
    const indexRevision = bumpRevision(handle.db);
    handle.db.prepare(`INSERT INTO knowledge_document_versions
      (scope,source_id,revision,doc_id,project_key,visibility,title,digest,source_kind,source_label,source_url,
       product,version,applicability,source_date,status,metadata,content_path,withdrawn,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(scope,source_id,revision) DO UPDATE SET doc_id=excluded.doc_id,project_key=excluded.project_key,
      visibility=excluded.visibility,title=excluded.title,digest=excluded.digest,source_kind=excluded.source_kind,
      source_label=excluded.source_label,source_url=excluded.source_url,product=excluded.product,version=excluded.version,
      applicability=excluded.applicability,source_date=excluded.source_date,status=excluded.status,metadata=excluded.metadata,
      content_path=excluded.content_path,withdrawn=excluded.withdrawn,created_at=excluded.created_at`)
      .run(scope, sourceId, revision, docId, projectKey, visibility, title, digest,
        sourceKind, sourceLabel,
        sourceUrl, product, version,
        applicability, sourceDate, status,
        metadataJson, contentFile, withdrawn, at);
    handle.db.prepare('DELETE FROM knowledge_section_versions WHERE scope=? AND source_id=? AND revision=?')
      .run(scope, sourceId, revision);
    for (let index = 0; index < sections.length; index += 1) {
      const section = sections[index];
      handle.db.prepare(`INSERT INTO knowledge_section_versions(scope,source_id,revision,section_id,position,heading,text,bytes)
        VALUES(?,?,?,?,?,?,?,?)`).run(scope, sourceId, revision, section.sectionId, index,
        section.heading, section.text, Buffer.byteLength(section.text, 'utf8'));
    }
    appendDocumentEvent(handle, {
      docId, kind: options.eventKind || (options.batchId ? 'import' : 'manual'),
      batchId: options.batchId || '', operationId: options.operationId || '',
      targetSeq: options.targetSeq, effectiveAfter: options.effectiveAfter,
      digest, priorDigest: existing?.digest || '', semanticHash: incomingRecord.semanticHash,
      snapshotRef: options.snapshotRef || '', hidden: false, physicalRevision: revision,
      noPrior: !existing, priorRow: existing || null,
    });
    if (options.skipReconcile !== true) {
      reconcileKnowledgeConflicts(projectKey, {
        ...options, handle, visibility, inTransaction: true, bumpRevisionOnChange: true,
      });
    }
    if (transactionStarted) handle.db.exec('COMMIT');
    const row = handle.db.prepare('SELECT * FROM knowledge_documents WHERE doc_id=?').get(docId);
    if (staleContent && staleContent !== contentFile) {
      try { fs.unlinkSync(staleContent); } catch { /* older content may already be absent */ }
    }
    return { ...documentView(row), sections: sections.length, indexRevision: Number(readMeta(handle.db, 'index_revision', String(indexRevision))) };
  } catch (error) {
    if (transactionStarted) {
      try { handle.db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    }
    if (wroteContent) {
      try {
        const referenced = handle.db.prepare('SELECT 1 FROM knowledge_document_versions WHERE content_path=? LIMIT 1').get(wroteContent);
        if (!referenced) fs.unlinkSync(wroteContent);
      } catch { /* staged content is safe to keep if ownership cannot be proven */ }
    }
    if (temporaryPath) {
      try { fs.unlinkSync(temporaryPath); } catch { /* already moved */ }
    }
    throw error;
  } finally { if (owned) close(handle); }
}

function documentView(row) {
  if (!row) return null;
  let metadata = {};
  try {
    const parsed = JSON.parse(row.metadata || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
  } catch { metadata = {}; }
  const sources = String(metadata.sources || '').trim();
  const sourceState = row.source_kind !== 'curation' ? 'source-indexed'
    : !sources ? 'source-missing'
      : /(?:^|\n)\s*(request|file|material|execution|source|asset):\S+/i.test(sources) ? 'source-reference'
        : 'source-unverified';
  const withdrawn = metadata.withdrawn === true || metadata.withdrawn === 'true'
    || metadata.announcement?.withdrawn === true;
  const lifecycle = knowledgeLifecycle(metadata);
  return {
    docId: row.doc_id, projectKey: row.project_key, visibility: row.visibility,
    sourceId: row.source_id, sourceKind: row.source_kind, sourceLabel: row.source_label,
    sourceUrl: row.source_url, title: row.title, location: row.location, digest: row.digest,
    excerpt: String(row.excerpt || ''),
    product: row.product || null, version: row.version || null,
    applicability: withdrawn ? 'not-applicable' : (row.applicability || 'unknown'), sourceDate: row.source_date || null,
    importedAt: row.imported_at, updatedAt: row.updated_at, status: row.status,
    revision: Number(row.revision) || 0, hidden: row.hidden === 1,
    scope: row.scope || (row.visibility === 'global' ? 'public' : row.project_key),
    withdrawn,
    readOnly: lifecycle.readOnly,
    lifecycle,
    announcement: metadata.announcement && typeof metadata.announcement === 'object' ? metadata.announcement : null,
    identifier: String(metadata.announcement?.identifier || row.source_id || ''),
    affectedScope: String(metadata.announcement?.affectedScope || ''),
    fixedVersion: String(metadata.announcement?.fixedVersion || ''),
    conditions: String(metadata.announcement?.conditions || metadata.conditions || ''),
    review: {
      verification: String(metadata.verification || ''),
      conditions: redactText(String(metadata.conditions || '')).slice(0, 2000),
      sources: redactText(sources).slice(0, 2000),
      sourceState,
      sourceStateLabel: ({ 'source-indexed': '已索引来源', 'source-missing': '未记录来源',
        'source-reference': '含可定位引用', 'source-unverified': '来源待核' })[sourceState],
    },
  };
}
function parsedMetadata(row) {
  try {
    const value = JSON.parse(row?.metadata || '{}');
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  } catch { return {}; }
}
export function reconcileKnowledgeConflicts(projectKey, options = {}) {
  const { handle, owned } = useHandle(options);
  const inTransaction = options.inTransaction === true || handle.db.isTransaction === true;
  const visibility = ['global', 'project'].includes(options.visibility) ? options.visibility : '';
  if (!inTransaction) handle.db.exec('BEGIN IMMEDIATE');
  try {
    const rows = handle.db.prepare(`SELECT * FROM knowledge_documents
      WHERE project_key=? AND hidden=0 AND status IN ('ready','empty')${visibility ? ' AND visibility=?' : ''}`)
      .all(projectKey, ...(visibility ? [visibility] : []));
    const models = rows.map(row => {
      const metadata = parsedMetadata(row);
      const announcement = metadata.announcement && typeof metadata.announcement === 'object' ? metadata.announcement : {};
      return {
        row, metadata, announcement, sourceId: row.source_id,
        identifier: announcement.identifier || row.source_id,
        product: row.product || '', version: row.version || '',
        conditions: announcement.conditions || metadata.conditions || '',
        channel: announcement.channel || announcement.distribution || metadata.channel || '',
        withdrawn: announcement.withdrawn === true || metadata.withdrawn === true,
        declaredConflict: announcement.declaredConflict === true,
        declaredApplicability: announcement.declaredApplicability
          || (row.applicability !== 'source-conflict' ? row.applicability : 'unknown'),
        applicability: row.applicability,
      };
    });
    const states = computeKnowledgeConflictState(models);
    let changed = 0;
    for (const model of models) {
      const next = states.get(model.sourceId);
      if (!next) continue;
      const nextAnnouncement = {
        ...model.announcement,
        sourceConflict: next.sourceConflict,
        declaredApplicability: next.declaredApplicability,
        conflictNote: next.note || '',
      };
      const nextMetadata = { ...model.metadata, announcement: nextAnnouncement };
      const nextMetadataJson = JSON.stringify(nextMetadata);
      if (model.row.applicability === next.applicability && model.row.metadata === nextMetadataJson) continue;
      handle.db.prepare('UPDATE knowledge_documents SET applicability=?,metadata=? WHERE doc_id=?')
        .run(next.applicability, nextMetadataJson, model.row.doc_id);
      changed += 1;
    }
    if (changed && (!inTransaction || options.bumpRevisionOnChange === true)) bumpRevision(handle.db);
    if (!inTransaction) handle.db.exec('COMMIT');
    return {
      changed, indexRevision: 'local:' + readMeta(handle.db, 'index_revision', '0'),
      conflicts: [...states.values()].filter(item => item.sourceConflict).map(item => ({
        applicability: item.applicability, conflictWith: item.conflictWith, note: item.note,
      })),
    };
  } catch (error) {
    if (!inTransaction) {
      try { handle.db.exec('ROLLBACK'); } catch { /* already closed */ }
    }
    throw error;
  } finally {
    if (owned) close(handle);
  }
}
export function listKnowledgeEntries(projectKey, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const offset = Math.max(0, Number(options.offset) || 0);
    const limit = Math.max(1, Math.min(100, Number(options.limit) || 30));
    const query = String(options.query || '').trim().toLowerCase();
    const visibility = ['global', 'project'].includes(options.visibility) ? options.visibility : '';
    const sourceKind = String(options.sourceKind || '');
    const excludedSourceKind = String(options.excludeSourceKind || '').trim();
    const clauses = ['hidden=0'];
    const values = [];
    if (visibility === 'global') clauses.push("visibility='global'");
    else if (visibility === 'project') { clauses.push('project_key=?'); values.push(projectKey); }
    else { clauses.push("(project_key=? OR visibility='global')"); values.push(projectKey); }
    if (sourceKind) { clauses.push('source_kind=?'); values.push(sourceKind); }
    if (excludedSourceKind) { clauses.push('source_kind<>?'); values.push(excludedSourceKind); }
    const identifier = "lower(CAST(CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.announcement.identifier') ELSE '' END AS TEXT))";
    const affectedScope = "lower(CAST(CASE WHEN json_valid(metadata) THEN json_extract(metadata,'$.announcement.affectedScope') ELSE '' END AS TEXT))";
    if (query) {
      clauses.push(`(lower(title) LIKE ? OR lower(location) LIKE ? OR lower(source_label) LIKE ?
        OR lower(source_id) LIKE ? OR ${identifier} LIKE ? OR ${affectedScope} LIKE ?
        OR lower(product) LIKE ? OR lower(version) LIKE ?
        OR EXISTS (SELECT 1 FROM knowledge_sections ks WHERE ks.doc_id=knowledge_documents.doc_id AND lower(ks.text) LIKE ?))`);
      const like = '%' + query + '%';
      values.push(like, like, like, like, like, like, like, like, like);
    }
    const orderValues = [];
    let order = 'ORDER BY updated_at DESC, doc_id';
    if (query) {
      order = `ORDER BY (${identifier}=?) DESC, updated_at DESC, doc_id`;
      orderValues.push(query);
    }
    const rows = handle.db.prepare(`SELECT knowledge_documents.*,
      (SELECT substr(trim(replace(ks.text, char(10), ' ')), 1, 220)
       FROM knowledge_sections ks
       WHERE ks.doc_id=knowledge_documents.doc_id
       ORDER BY ks.position LIMIT 1) AS excerpt
      FROM knowledge_documents
      WHERE ${clauses.join(' AND ')}
      ${order} LIMIT ? OFFSET ?`).all(...values, ...orderValues, limit + 1, offset);
    const total = Number(handle.db.prepare(
      `SELECT count(*) AS n FROM knowledge_documents WHERE ${clauses.join(' AND ')}`,
    ).get(...values)?.n) || 0;
    const more = rows.length > limit;
    return { offset, total, nextOffset: more ? offset + limit : null,
      rows: rows.slice(0, limit).map(documentView),
      indexRevision: 'local:' + readMeta(handle.db, 'index_revision', '0'),
      note: visibility === 'global' ? '只列出全局知识；正文只在打开时读取。'
        : visibility === 'project' ? '只列出当前项目资料；不混入公共公告。'
          : '只列出当前项目可见条目；正文只在模型或用户明确读取时返回。' };
  } finally { if (owned) close(handle); }
}
export function deleteKnowledgeEntry(projectKey, sourceId, options = {}) {
  const { handle, owned } = useHandle(options);
  const inTransaction = options.inTransaction === true;
  let transactionStarted = false;
  try {
    const visibility = options.visibility === 'global' || options.visibility === 'project' ? options.visibility : '';
    if (!inTransaction) {
      handle.db.exec('BEGIN IMMEDIATE');
      transactionStarted = true;
    }
    const row = handle.db.prepare(`SELECT * FROM knowledge_documents
      WHERE project_key=? AND source_id=? AND hidden=0${visibility ? ' AND visibility=?' : ''}`)
      .get(projectKey, String(sourceId || ''), ...(visibility ? [visibility] : []));
    if (!row) throw new Error('knowledge source not found in current project');
    if (options.expectedRevision !== undefined && options.expectedRevision !== null) {
      const expected = Number(options.expectedRevision);
      const actual = Number(row.revision) || 0;
      if (Number.isSafeInteger(expected) && actual !== expected) {
        throw Object.assign(new Error('资料已被其他操作修改，请重新核对'), {
          code: 'revision_conflict', expectedRevision: expected, currentRevision: actual,
        });
      }
    }
    if (options.expectedDigest && String(row.digest || '') !== String(options.expectedDigest)) {
      throw Object.assign(new Error('资料正文已变化，请重新核对'), {
        code: 'digest_conflict', expectedDigest: String(options.expectedDigest),
        currentDigest: String(row.digest || ''),
      });
    }
    ensureDocumentHead(handle, row.doc_id, row);
    handle.db.prepare('UPDATE knowledge_documents SET hidden=1,updated_at=? WHERE doc_id=?').run(nowIso(), row.doc_id);
    appendDocumentEvent(handle, {
      docId: row.doc_id, kind: options.eventKind || 'delete',
      batchId: options.batchId || '', operationId: options.operationId || '',
      targetSeq: options.targetSeq, effectiveAfter: options.effectiveAfter,
      digest: row.digest || '', hidden: true, priorDigest: row.digest || '',
      semanticHash: semanticHashForRow(row), snapshotRef: options.snapshotRef || '',
      physicalRevision: Number(row.revision) || 0,
    });
    reconcileKnowledgeConflicts(row.project_key, {
      ...options, handle, visibility: row.visibility, inTransaction: true, bumpRevisionOnChange: false,
    });
    const indexRevision = bumpRevision(handle.db);
    if (transactionStarted) handle.db.exec('COMMIT');
    return { hidden: true, sourceId, indexRevision };
  } catch (error) {
    if (transactionStarted) {
      try { handle.db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
    }
    throw error;
  } finally { if (owned) close(handle); }
}
export function knowledgeEntryIdentity(projectKey, sourceId, options = {}) {
  const handle = open(options);
  try {
    const visibility = options.visibility === 'global' || options.visibility === 'project' ? options.visibility : '';
    const row = handle.db.prepare(`SELECT * FROM knowledge_documents
      WHERE project_key=? AND source_id=? AND hidden=0${visibility ? ' AND visibility=?' : ''} LIMIT 1`)
      .get(projectKey, String(sourceId || ''), ...(visibility ? [visibility] : []));
    if (!row) return null;
    let metadata = {};
    try {
      const parsed = JSON.parse(row.metadata || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
    } catch { /* an unreadable metadata blob still identifies the document */ }
    return { ...documentView(row), metadata };
  } finally { close(handle); }
}
export function listKnowledgeScopeRecords(projectKey, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const visibility = options.visibility === 'global' || options.visibility === 'project'
      ? options.visibility : '';
    const rows = handle.db.prepare(`SELECT * FROM knowledge_documents
      WHERE project_key=?${visibility ? ' AND visibility=?' : ''}${options.includeHidden === false ? ' AND hidden=0' : ''}
      ORDER BY source_id`).all(projectKey, ...(visibility ? [visibility] : []));
    return rows.map(row => {
      const projection = semanticProjectionForRow(row);
      if (Number(row.hidden) === 1) {
        const lastEvent = handle.db.prepare(`SELECT kind FROM knowledge_document_events
          WHERE doc_id=? ORDER BY seq DESC LIMIT 1`).get(row.doc_id);
        const head = handle.db.prepare('SELECT effective_event FROM knowledge_document_heads WHERE doc_id=?')
          .get(row.doc_id);
        const effective = head && head.effective_event !== null && head.effective_event !== undefined
          ? handle.db.prepare('SELECT kind FROM knowledge_document_events WHERE doc_id=? AND seq=?')
            .get(row.doc_id, head.effective_event)
          : null;
        const reason = effective?.kind === 'delete' || (!effective && lastEvent?.kind !== 'undo')
          ? 'manual-delete'
          : lastEvent?.kind === 'undo' && !effective ? 'rollback'
            : lastEvent?.kind === 'delete' ? 'manual-delete' : 'hidden';
        Object.defineProperty(projection, 'hiddenReason', { value: reason, enumerable: false, configurable: true });
      }
      return projection;
    });
  } finally {
    if (owned) close(handle);
  }
}
export function knowledgeSchemaAudit(options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    let audit = {};
    try { audit = JSON.parse(readMeta(handle.db, 'knowledge_scope_migration_audit', '{}') || '{}'); }
    catch { audit = {}; }
    const unresolved = handle.db.prepare('SELECT COUNT(*) AS count FROM knowledge_package_legacy_unresolved').get();
    return { ...audit, unresolvedRows: Number(unresolved?.count) || 0 };
  } finally {
    if (owned) close(handle);
  }
}
export function knowledgeOperationReceipt(projectKey, visibility, operationId, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const row = handle.db.prepare(`SELECT * FROM knowledge_operation_receipts
      WHERE project_key=? AND visibility=? AND operation_id=?`)
      .get(String(projectKey || ''), String(visibility || ''), String(operationId || ''));
    if (!row) return null;
    let result = {};
    try { result = JSON.parse(row.result || '{}'); } catch { result = {}; }
    return {
      projectKey: row.project_key, visibility: row.visibility, operationId: row.operation_id,
      fingerprint: row.fingerprint, status: row.status, result, createdAt: row.created_at,
    };
  } finally {
    if (owned) close(handle);
  }
}
function candidateRows(handle, projectKey, concepts, filters = {}) {
  const expression = ftsExpression(concepts);
  const visibility = ['global', 'project'].includes(filters.visibility) ? filters.visibility : '';
  const visibilitySql = visibility === 'global' ? "d.visibility='global'"
    : visibility === 'project' ? 'd.project_key=?' : "(d.project_key=? OR d.visibility='global')";
  const visibilityValues = visibility === 'global' ? [] : [projectKey];
  const sourceKindSql = filters.sourceKind ? ' AND d.source_kind=?' : '';
  const sourceKindValues = filters.sourceKind ? [String(filters.sourceKind)] : [];
  if (expression) {
    try {
      return handle.db.prepare(`SELECT d.*,s.section_id,s.position,s.heading,s.text,s.bytes,bm25(knowledge_fts) AS rank
        FROM knowledge_fts JOIN knowledge_documents d ON d.doc_id=knowledge_fts.doc_id
        JOIN knowledge_sections s ON s.doc_id=knowledge_fts.doc_id AND s.section_id=knowledge_fts.section_id
        WHERE knowledge_fts MATCH ? AND d.hidden=0 AND d.status='ready' AND ${visibilitySql}${sourceKindSql}
        ORDER BY rank LIMIT ?`).all(expression, ...visibilityValues, ...sourceKindValues, MAX_CANDIDATES);
    } catch { /* malformed FTS input falls back to a bounded local scan */ }
  }
  return handle.db.prepare(`SELECT d.*,s.section_id,s.position,s.heading,s.text,s.bytes,0 AS rank
    FROM knowledge_documents d JOIN knowledge_sections s ON s.doc_id=d.doc_id
    WHERE d.hidden=0 AND d.status='ready' AND ${visibilitySql}${sourceKindSql}
    ORDER BY d.updated_at DESC LIMIT 500`).all(...visibilityValues, ...sourceKindValues);
}
export function searchKnowledgeIndex(projectKey, input = {}, options = {}) {
  const query = String(input.query || '').trim();
  const queryHash = sha(query).slice(0, 16);
  const concepts = queryConcepts(query);
  const strategy = options.strategy || 'knowledge-first';
  const cursor = decode(input.cursor);
  if (input.cursor && !cursor) throw new Error('knowledge cursor invalid');
  if (cursor && cursor.queryHash !== queryHash) throw new Error('knowledge cursor expired');
  const offset = Math.max(0, Number(cursor?.offset) || 0);
  const handle = open(options);
  try {
    const currentRevision = Number(readMeta(handle.db, 'index_revision', '0'));
    if (cursor && cursor.indexRevision !== currentRevision) throw new Error('knowledge index changed; search again');
    const rows = candidateRows(handle, projectKey, concepts.conceptual, {
      visibility: input.visibility, sourceKind: input.sourceKind,
    });
    const scored = [];
    const seen = new Set();
    for (const row of rows) {
      const scoredRow = scoreKnowledgeSection(row, concepts.conceptual, {
        cves: concepts.cves, paths: concepts.paths,
        product: input.product, version: input.version,
        phrase: concepts.phrase, requireAll: options.requireAll === true,
      });
      if (!scoredRow) continue;
      const key = [row.doc_id, row.heading, row.text].join('\0');
      if (seen.has(key)) continue;
      seen.add(key);
      scored.push({ row, ...scoredRow });
    }
    scored.sort((a, b) => b.coverage - a.coverage || b.exact - a.exact || b.phraseHit - a.phraseHit
      || b.titleHits - a.titleHits || b.headingHits - a.headingHits || b.score - a.score);
    const perDoc = new Map();
    const merged = [];
    for (const item of scored) {
      const count = perDoc.get(item.row.doc_id) || 0;
      if (count >= 2) continue;
      perDoc.set(item.row.doc_id, count + 1);
      merged.push(item);
    }
    const limit = Math.max(1, Math.min(5, Number(input.limit) || 5));
    const page = merged.slice(offset, offset + limit);
    const nextCursor = offset + page.length < merged.length
      ? encode({ queryHash, offset: offset + page.length, indexRevision: currentRevision }) : null;
    const sources = page.map(item => {
      const ref = encode({ kind: 'local', projectKey, scope: item.row.visibility === 'global' ? 'public' : item.row.project_key,
        sourceId: item.row.source_id, revision: Number(item.row.revision) || 0, docId: item.row.doc_id,
        sectionId: item.row.section_id, digest: item.row.digest, indexRevision: currentRevision,
        queryHash: sha(query).slice(0, 16) });
      let rowMetadata = {};
      try { rowMetadata = JSON.parse(item.row.metadata || '{}') || {}; } catch { rowMetadata = {}; }
      const withdrawn = rowMetadata.withdrawn === true || rowMetadata.withdrawn === 'true'
        || rowMetadata.announcement?.withdrawn === true;
      const lifecycle = knowledgeLifecycle(rowMetadata);
      return {
        ref, title: item.row.title, section: item.row.heading || '正文',
        excerpt: buildExcerpt(item.row.text, concepts.conceptual),
        sourceKind: 'local', sourceLabel: item.row.source_label,
        revision: item.row.digest, product: item.row.product || null,
        version: item.row.version || null, withdrawn,
        readOnly: lifecycle.readOnly,
        lifecycle,
        applicability: withdrawn ? 'not-applicable' : (item.applicability || 'unknown'),
        sourceDate: item.row.source_date || null, stale: item.row.metadata?.stale === true ? true : 'unknown',
      };
    });
    const payload = boundedJson({
      ok: true, status: sources.length ? 'hits' : 'no_match',
      query: query.length > 300 ? query.slice(0, 300) + '…' : query,
      queryHash, strategy, indexRevision: 'local:' + currentRevision,
      rows: sources, nextCursor, fallbackAvailable: true,
      note: '短结果只用于定位；读取正文按 8192 字节分段。',
    }, Number(input.maxBytes) || 3072);
    return payload;
  } finally { close(handle); }
}
export function knowledgeIndexStatus(projectKey, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const row = handle.db.prepare(`SELECT COUNT(*) AS documents,
      SUM(CASE WHEN visibility='global' AND source_kind='bundle' THEN 1 ELSE 0 END) AS bundle_count,
      SUM(CASE WHEN visibility='global' AND source_kind!='bundle' THEN 1 ELSE 0 END) AS public_count,
      SUM(CASE WHEN visibility='project' AND project_key=? THEN 1 ELSE 0 END) AS project_count
      FROM knowledge_documents
      WHERE hidden=0 AND status IN ('ready','empty') AND (project_key=? OR visibility='global')`).get(projectKey, projectKey);
    return { status: 'ready', documents: Number(row?.documents) || 0,
      bundleCount: Number(row?.bundle_count) || 0,
      publicCount: Number(row?.public_count) || 0,
      projectCount: Number(row?.project_count) || 0,
      indexRevision: 'local:' + readMeta(handle.db, 'index_revision', '0'),
      path: handle.file, note: '打开状态只做常数规模配置查询，不检索正文。' };
  } catch (error) {
    return { status: /no such|not a database|malformed/i.test(String(error.message)) ? 'index_corrupt' : 'index_unavailable',
      documents: 0, error: String(error.message) };
  } finally { if (owned) close(handle); }
}

export function knowledgeReadiness(options = {}) {
  const home = knowledgeHome(options)
  const file = options.dbPath ? path.resolve(options.dbPath) : path.join(home, 'index-v1.db')
  if (!fs.existsSync(file)) {
    return { status: 'empty', documents: 0, checkedAt: nowIso(), note: '本机尚无资料索引' }
  }
  let db = null
  try {
    db = new DatabaseSync(file, { readOnly: true })
    db.exec('PRAGMA busy_timeout=2000')
    const row = db.prepare(`SELECT COUNT(*) AS n FROM knowledge_documents
      WHERE hidden=0 AND status IN ('ready','empty')`).get()
    return { status: 'available', documents: Number(row?.n) || 0, checkedAt: nowIso(),
      note: '索引只读检查；正文在打开时按版本读取并核对' }
  } catch {
    return { status: 'unavailable', documents: null, checkedAt: nowIso(), note: '本地资料索引暂不可读' }
  } finally {
    try { db?.close() } catch { /* already closed */ }
  }
}

export function knowledgeDocumentSnapshot(projectKey, sourceId, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const visibility = ['global', 'project'].includes(options.visibility) ? options.visibility : '';
    const row = handle.db.prepare(`SELECT * FROM knowledge_documents
      WHERE project_key=? AND source_id=?${visibility ? ' AND visibility=?' : ''} LIMIT 1`)
      .get(projectKey, String(sourceId || ''), ...(visibility ? [visibility] : []));
    if (!row) return {
      existed: false, found: false, sourceId, projectKey, visibility: options.visibility || '',
    };
    let metadata = {};
    try {
      const parsed = JSON.parse(row.metadata || '{}');
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
    } catch { metadata = {}; }
    let text = '';
    const immutableContent = contentPath(handle, row.doc_id, row.digest);
    if (immutableContent && fs.existsSync(immutableContent)) text = fs.readFileSync(immutableContent, 'utf8');
    else if (row.location && fs.existsSync(row.location)) text = fs.readFileSync(row.location, 'utf8');
    else {
      text = handle.db.prepare('SELECT text FROM knowledge_sections WHERE doc_id=? ORDER BY position')
        .all(row.doc_id).map(section => section.text).join('\n');
    }
    const contentDigest = sha(Buffer.from(normalizeKnowledgeEntryText(text), 'utf8'));
    const contentVerified = !row.digest || contentDigest === row.digest;
    const hidden = Number(row.hidden) === 1;
    const withdrawn = metadata.withdrawn === true || metadata.withdrawn === 'true'
      || metadata.announcement?.withdrawn === true || metadata.announcement?.withdrawn === 'true';
    return {
      existed: !hidden, found: true, sourceId: row.source_id, projectKey: row.project_key, visibility: row.visibility,
      sourceKind: row.source_kind, sourceLabel: row.source_label, sourceUrl: row.source_url || '',
      title: row.title, product: row.product || '', version: row.version || '',
      applicability: row.applicability || 'unknown', sourceDate: row.source_date || '',
      status: row.status || 'ready', metadata, text, digest: row.digest,
      revision: Number(row.revision) || 0, hidden,
      withdrawn,
      contentVerified, contentDigest,
      semanticHash: semanticHashForRow(row),
    };
  } finally { if (owned) close(handle); }
}

export function saveKnowledgePackageBatch(batch, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const record = typeof batch.record === 'string' ? batch.record : JSON.stringify(batch.record || {});
    handle.db.prepare(`INSERT INTO knowledge_package_batches
      (batch_id,package_digest,project_key,visibility,scope,state,total,succeeded,failed,record,snapshot_path,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(batch_id) DO UPDATE SET package_digest=excluded.package_digest,project_key=excluded.project_key,
      visibility=excluded.visibility,scope=excluded.scope,state=excluded.state,total=excluded.total,
      succeeded=excluded.succeeded,failed=excluded.failed,record=excluded.record,
      snapshot_path=excluded.snapshot_path,updated_at=excluded.updated_at`)
      .run(batch.batchId, batch.packageDigest, batch.projectKey, batch.visibility, batch.scope,
        batch.state, Number(batch.total) || 0, Number(batch.succeeded) || 0, Number(batch.failed) || 0,
        record, batch.snapshotPath || '', batch.createdAt || nowIso(), batch.updatedAt || nowIso());
    const versionKey = `batch_version:${batch.projectKey}:${batch.visibility}`;
    const nextVersion = Number(readMeta(handle.db, versionKey, '0')) + 1;
    handle.db.prepare(`INSERT INTO knowledge_index_meta(key,value) VALUES(?,?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(versionKey, String(nextVersion));
    return batch;
  } finally { if (owned) close(handle); }
}

export function saveKnowledgeBatchItem(input = {}, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const priorRecord = typeof input.priorRecord === 'string'
      ? input.priorRecord : JSON.stringify(input.priorRecord || {});
    const result = typeof input.result === 'string' ? input.result : JSON.stringify(input.result || {});
    handle.db.prepare(`INSERT INTO knowledge_batch_items
      (project_key,visibility,batch_id,source_id,doc_id,import_seq,prior_existed,prior_hidden,prior_digest,
       prior_content_path,prior_record,post_digest,post_revision,semantic_hash,state,last_operation_id,result,
       created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(project_key,visibility,batch_id,source_id) DO UPDATE SET
        doc_id=excluded.doc_id,import_seq=COALESCE(excluded.import_seq,knowledge_batch_items.import_seq),
        prior_existed=excluded.prior_existed,prior_hidden=excluded.prior_hidden,
        prior_digest=excluded.prior_digest,prior_content_path=excluded.prior_content_path,
        prior_record=excluded.prior_record,post_digest=excluded.post_digest,post_revision=excluded.post_revision,
        semantic_hash=excluded.semantic_hash,state=excluded.state,
        last_operation_id=excluded.last_operation_id,result=excluded.result,updated_at=excluded.updated_at`)
      .run(String(input.projectKey || ''), String(input.visibility || 'global'), String(input.batchId || ''),
        String(input.sourceId || ''), String(input.docId || ''),
        input.importSeq === undefined || input.importSeq === null ? null : Number(input.importSeq),
        input.priorExisted ? 1 : 0, input.priorHidden ? 1 : 0, String(input.priorDigest || ''),
        String(input.priorContentPath || ''), priorRecord, String(input.postDigest || ''),
        Number(input.postRevision) || 0, String(input.semanticHash || ''), String(input.state || 'pending'),
        String(input.lastOperationId || ''), result, String(input.createdAt || nowIso()), String(input.updatedAt || nowIso()));
    return input;
  } finally { if (owned) close(handle); }
}

export function listKnowledgeBatchItems(batchId, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const clauses = ['batch_id=?'];
    const values = [String(batchId || '')];
    if (options.projectKey) { clauses.push('project_key=?'); values.push(String(options.projectKey)); }
    if (options.visibility) { clauses.push('visibility=?'); values.push(String(options.visibility)); }
    const rows = handle.db.prepare(`SELECT * FROM knowledge_batch_items
      WHERE ${clauses.join(' AND ')} ORDER BY source_id`).all(...values);
    return rows.map(row => {
      let priorRecord = {};
      let result = {};
      try { priorRecord = JSON.parse(row.prior_record || '{}'); } catch { priorRecord = {}; }
      try { result = JSON.parse(row.result || '{}'); } catch { result = {}; }
      return {
        projectKey: row.project_key, visibility: row.visibility, batchId: row.batch_id, sourceId: row.source_id,
        docId: row.doc_id, importSeq: row.import_seq === null ? null : Number(row.import_seq),
        priorExisted: row.prior_existed === 1, priorHidden: row.prior_hidden === 1,
        priorDigest: row.prior_digest || '', priorContentPath: row.prior_content_path || '',
        priorRecord, postDigest: row.post_digest || '', postRevision: Number(row.post_revision) || 0,
        semanticHash: row.semantic_hash || '', state: row.state || 'pending',
        lastOperationId: row.last_operation_id || '', result,
        createdAt: row.created_at, updatedAt: row.updated_at,
      };
    });
  } finally { if (owned) close(handle); }
}

export function knowledgeScopeHeads(projectKey, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const visibility = options.visibility === 'global' || options.visibility === 'project'
      ? options.visibility : '';
    const rows = handle.db.prepare(`SELECT d.doc_id,d.source_id,d.hidden,
      COALESCE(h.seq,0) AS seq,COALESCE(h.physical_revision,d.revision,0) AS physical_revision,
      h.effective_event,h.digest AS head_digest,d.digest AS doc_digest
      FROM knowledge_documents d LEFT JOIN knowledge_document_heads h ON h.doc_id=d.doc_id
      WHERE d.project_key=?${visibility ? ' AND d.visibility=?' : ''}
      ORDER BY d.visibility,d.source_id`).all(projectKey, ...(visibility ? [visibility] : []));
    return rows.map(row => ({
      docId: row.doc_id, sourceId: row.source_id, hidden: Number(row.hidden) === 1,
      seq: Number(row.seq) || 0, physicalRevision: Number(row.physical_revision) || 0,
      effectiveEvent: row.effective_event === null || row.effective_event === undefined
        ? null : Number(row.effective_event),
      digest: String(row.head_digest || row.doc_digest || ''),
    }));
  } finally { if (owned) close(handle); }
}

export function getKnowledgePackageBatch(batchId, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const row = handle.db.prepare('SELECT * FROM knowledge_package_batches WHERE batch_id=?').get(String(batchId || ''));
    if (!row) return null;
    let record = {};
    try { record = JSON.parse(row.record || '{}'); } catch { record = {}; }
    return {
      batchId: row.batch_id, packageDigest: row.package_digest, projectKey: row.project_key,
      visibility: row.visibility, scope: row.scope, state: row.state, total: Number(row.total) || 0,
      succeeded: Number(row.succeeded) || 0, failed: Number(row.failed) || 0, record,
      snapshotPath: row.snapshot_path || '', createdAt: row.created_at, updatedAt: row.updated_at,
      ...batchRuntimeMetrics(handle, row, record),
    };
  } finally { if (owned) close(handle); }
}

function batchRuntimeMetrics(handle, row, record) {
  const items = handle.db.prepare(`SELECT * FROM knowledge_batch_items
    WHERE project_key=? AND visibility=? AND batch_id=?`).all(row.project_key, row.visibility, row.batch_id);
  const succeeded = Array.isArray(record.succeededSourceIds) && record.succeededSourceIds.length
    ? record.succeededSourceIds
    : items.filter(item => item.state === 'imported' || item.import_seq !== null).map(item => item.source_id);
  let currentVisible = 0;
  let packageConsistent = 0;
  for (const sourceId of succeeded) {
    const docId = documentId(row.project_key, row.visibility, sourceId);
    const doc = handle.db.prepare('SELECT doc_id,hidden,digest,revision FROM knowledge_documents WHERE doc_id=?').get(docId);
    if (!doc || Number(doc.hidden) === 1) continue;
    currentVisible += 1;
    const head = handle.db.prepare('SELECT effective_event FROM knowledge_document_heads WHERE doc_id=?').get(docId);
    if (!head || head.effective_event === null || head.effective_event === undefined) continue;
    const event = handle.db.prepare('SELECT * FROM knowledge_document_events WHERE doc_id=? AND seq=?')
      .get(docId, head.effective_event);
    if (event && event.kind === 'import' && event.batch_id === row.batch_id && event.digest === doc.digest) {
      packageConsistent += 1;
    }
  }
  const exceptions = Array.isArray(record.exceptions) ? record.exceptions : [];
  const keptExceptions = Array.isArray(record.keptExceptions) ? record.keptExceptions : [];
  const conflicts = Array.isArray(record.conflicts) ? record.conflicts : [];
  const failedItems = Array.isArray(record.failedItems) ? record.failedItems : [];
  const historicalWritten = succeeded.length;
  const needsReview = row.state === 'rolled_back' ? 0
    : row.state === 'rollback_conflict'
      ? Math.max(conflicts.length, exceptions.length)
      : Math.max(exceptions.length, Math.max(0, historicalWritten - packageConsistent - keptExceptions.length));
  return {
    historicalWritten,
    currentVisible,
    packageConsistent,
    needsReview,
    unprocessed: Math.max(0, Number(record.unprocessed ?? (Number(row.total) - historicalWritten - failedItems.length)) || 0),
    exceptions,
    attempts: Array.isArray(record.attempts) ? record.attempts : [],
    keptExceptions,
  };
}

function batchRowView(row, handle = null) {
  let record = {};
  try { record = JSON.parse(row.record || '{}'); } catch { record = {}; }
  return {
    batchId: row.batch_id, packageDigest: row.package_digest, projectKey: row.project_key,
    visibility: row.visibility, scope: row.scope, state: row.state, total: Number(row.total) || 0,
    succeeded: Number(row.succeeded) || 0, failed: Number(row.failed) || 0,
    publisher: record.publisher || '', packageVersion: record.packageVersion || '',
    failedItems: record.failedItems || [], conflicts: record.conflicts || [],
    createdAt: row.created_at, updatedAt: row.updated_at,
    ...(handle ? batchRuntimeMetrics(handle, row, record) : {}),
  };
}
export function listKnowledgePackageBatches(projectKey, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const visibility = ['global', 'project'].includes(options.visibility) ? options.visibility : '';
    const limit = Math.max(1, Math.min(50, Number(options.limit) || 20));
    const rows = handle.db.prepare(`SELECT * FROM knowledge_package_batches
      WHERE project_key=?${visibility ? ' AND visibility=?' : ''}
      ORDER BY created_at DESC, batch_id DESC LIMIT ?`).all(projectKey, ...(visibility ? [visibility] : []), limit);
    return rows.map(row => batchRowView(row, handle));
  } finally { if (owned) close(handle); }
}
function batchListVersion(handle, projectKey, visibility) {
  const row = handle.db.prepare(`SELECT COUNT(*) AS total
    FROM knowledge_package_batches WHERE project_key=? AND visibility=?`).get(projectKey, visibility);
  return `${Number(row?.total) || 0}:${readMeta(handle.db, `batch_version:${projectKey}:${visibility}`, '0')}`;
}
function decodeBatchCursor(cursor) {
  if (!cursor) return null;
  try {
    const decoded = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    return decoded && typeof decoded === 'object' ? decoded : null;
  } catch { return null; }
}
function encodeBatchCursor(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}
export function listKnowledgePackageBatchesPage(projectKey, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const visibility = ['global', 'project'].includes(options.visibility) ? options.visibility : 'global';
    const limit = Math.max(1, Math.min(50, Number(options.limit) || 20));
    const version = batchListVersion(handle, projectKey, visibility);
    const state = String(options.state || '');
    const cursor = decodeBatchCursor(options.cursor);
    if (options.cursor && !cursor) throw Object.assign(new Error('批次游标无效，请从首屏刷新'), { code: 'stale_cursor' });
    if (cursor && (cursor.projectKey !== projectKey || cursor.visibility !== visibility
      || (cursor.state || '') !== state || cursor.version !== version)) {
      throw Object.assign(new Error('批次列表已变化，请从首屏刷新'), { code: 'stale_cursor' });
    }
    const clauses = ['project_key=?', 'visibility=?'];
    const values = [projectKey, visibility];
    if (state) { clauses.push('state=?'); values.push(state); }
    if (cursor) {
      clauses.push('(created_at < ? OR (created_at = ? AND batch_id < ?))');
      values.push(cursor.createdAt, cursor.createdAt, cursor.batchId);
    }
    const rows = handle.db.prepare(`SELECT * FROM knowledge_package_batches
      WHERE ${clauses.join(' AND ')}
      ORDER BY created_at DESC, batch_id DESC LIMIT ?`).all(...values, limit + 1);
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit).map(row => batchRowView(row, handle));
    const last = page[page.length - 1];
    const nextCursor = hasMore && last
      ? encodeBatchCursor({ projectKey, visibility, state, version, createdAt: last.createdAt, batchId: last.batchId })
      : null;
    return { rows: page, nextCursor, version };
  } finally { if (owned) close(handle); }
}
export function findResumableKnowledgePackageBatch(projectKey, packageDigest, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const visibility = ['global', 'project'].includes(options.visibility) ? options.visibility : 'global';
    const rows = handle.db.prepare(`SELECT * FROM knowledge_package_batches
      WHERE project_key=? AND visibility=? AND package_digest=? AND state IN ('in_progress','incomplete')
      ORDER BY created_at ASC, batch_id ASC`).all(projectKey, visibility, String(packageDigest || ''));
    return rows.map(row => batchRowView(row, handle));
  } finally { if (owned) close(handle); }
}
export function listKnowledgePackageImports(options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const visibility = ['global', 'project'].includes(options.visibility) ? options.visibility : '';
    const clauses = [];
    const values = [];
    if (visibility) { clauses.push('visibility=?'); values.push(visibility); }
    if (visibility === 'project' && options.projectKey) { clauses.push('project_key=?'); values.push(String(options.projectKey)); }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    return handle.db.prepare(`SELECT * FROM knowledge_package_scope_imports
      ${where} ORDER BY imported_at DESC, project_key, package_digest LIMIT ?`)
      .all(...values, Math.max(1, Math.min(50, Number(options.limit) || 5)))
      .map(row => ({
        packageDigest: row.package_digest, publisher: row.publisher, packageVersion: row.package_version,
        generatedAt: row.generated_at, scope: row.scope, status: row.status,
        projectKey: row.project_key, visibility: row.visibility,
        counts: (() => { try { return JSON.parse(row.counts || '{}'); } catch { return {}; } })(),
        importedAt: row.last_success_at || (row.status === 'imported' ? row.imported_at : ''),
        lastSuccessAt: row.last_success_at || '',
        lastAttemptAt: row.last_attempt_at || row.imported_at || '',
      }));
  } finally { if (owned) close(handle); }
}
export function recordKnowledgePackageImport(input = {}, options = {}) {
  const { handle, owned } = useHandle(options);
  try {
    const at = nowIso();
    const scope = String(input.scope || options.scope || 'public');
    const visibility = ['global', 'project'].includes(input.visibility || options.visibility)
      ? (input.visibility || options.visibility) : (scope === 'public' ? 'global' : 'project');
    const projectKey = String(input.projectKey || options.projectKey || (visibility === 'global' ? '__public__' : scope));
    const status = String(input.status || 'imported');
    const successAt = status === 'imported' ? String(input.at || at) : '';
    handle.db.prepare(`INSERT INTO knowledge_package_scope_imports
      (project_key,visibility,package_digest,publisher,package_version,generated_at,scope,status,counts,imported_at,
       last_success_at,last_attempt_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project_key,visibility,package_digest) DO UPDATE SET publisher=excluded.publisher,
      package_version=excluded.package_version,generated_at=excluded.generated_at,scope=excluded.scope,
      status=excluded.status,counts=excluded.counts,
      imported_at=CASE WHEN excluded.status='imported' THEN excluded.imported_at ELSE knowledge_package_scope_imports.imported_at END,
      last_success_at=CASE WHEN excluded.status='imported' THEN excluded.last_success_at ELSE knowledge_package_scope_imports.last_success_at END,
      last_attempt_at=excluded.last_attempt_at`)
      .run(projectKey, visibility, String(input.packageDigest || ''), String(input.publisher || ''),
        String(input.packageVersion || ''), String(input.generatedAt || ''), scope,
        status, JSON.stringify(input.counts || {}), successAt,
        successAt, at);
    return { ...input, importedAt: at };
  } finally { if (owned) close(handle); }
}
export function findKnowledgeDuplicate(projectKey, { title = '', text = '', product = '', version = '' } = {}, options = {}) {
  const handle = open(options);
  try {
    const digest = sha(Buffer.from(String(text || ''), 'utf8'));
    const exactRow = handle.db.prepare(`SELECT * FROM knowledge_documents
      WHERE hidden=0 AND digest=? AND (project_key=? OR visibility='global') LIMIT 1`).get(digest, projectKey);
    if (exactRow) return { kind: 'exact', entry: documentView(exactRow) };
    const titleKey = String(title || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
    if (!titleKey) return null;
    const rows = handle.db.prepare(`SELECT * FROM knowledge_documents
      WHERE hidden=0 AND (project_key=? OR visibility='global')
      ORDER BY updated_at DESC LIMIT 200`).all(projectKey);
    for (const row of rows) {
      const key = String(row.title || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
      if (key !== titleKey) continue;
      if (product && row.product && normalizedSearchText(row.product) !== normalizedSearchText(product)) continue;
      if (version && row.version && versionApplicability(row.version, version) === 'excluded') continue;
      return { kind: 'similar', entry: documentView(row) };
    }
    return null;
  } finally { close(handle); }
}
export function readKnowledgeIndexRef(ref, input = {}, options = {}) {
  const decoded = typeof ref === 'string' ? decode(ref) : ref;
  if (!decoded || decoded.kind !== 'local') throw Object.assign(new Error('knowledge ref invalid'), { code: 'ref_invalid' });
  const expectedProject = String(options.projectKey || input.projectKey || decoded.projectKey || '');
  const handle = open(options);
  try {
    const currentRevision = Number(readMeta(handle.db, 'index_revision', '0'));
    const current = handle.db.prepare(`SELECT d.*,s.section_id,s.position,s.heading,s.text,s.bytes
      FROM knowledge_documents d JOIN knowledge_sections s ON s.doc_id=d.doc_id
      WHERE d.doc_id=? AND s.section_id=? AND d.hidden=0`).get(decoded.docId, decoded.sectionId);
    const scope = String(decoded.scope || (current?.visibility === 'global' ? 'public' : current?.project_key || decoded.projectKey || ''));
    if (scope !== 'public' && expectedProject && scope !== expectedProject)
      throw Object.assign(new Error('knowledge ref belongs to another project'), { code: 'ref_forbidden' });
    let row = current && current.digest === decoded.digest
      && (!decoded.indexRevision || decoded.indexRevision === currentRevision) ? current : null;
    let historical = false;
    if (!row && decoded.sourceId && Number.isInteger(Number(decoded.revision))) {
      const version = handle.db.prepare(`SELECT * FROM knowledge_document_versions
        WHERE scope=? AND source_id=? AND revision=? AND digest=?`).get(scope, String(decoded.sourceId),
        Number(decoded.revision), String(decoded.digest || ''));
      if (version) {
        const section = handle.db.prepare(`SELECT * FROM knowledge_section_versions
          WHERE scope=? AND source_id=? AND revision=? AND section_id=?`).get(scope, String(decoded.sourceId),
          Number(decoded.revision), String(decoded.sectionId || ''));
        if (section) {
          row = {
            ...version, doc_id: version.doc_id, source_id: version.source_id,
            section_id: section.section_id, position: section.position,
            heading: section.heading, text: section.text, bytes: section.bytes,
            hidden: 0, location: version.content_path,
          };
          historical = true;
        }
      }
    }
    if (!row) {
      if (decoded.indexRevision !== currentRevision)
        throw Object.assign(new Error('引用版本缺失；保留已保存的来源与摘要'), { code: 'ref_expired' });
      throw Object.assign(new Error('knowledge source changed or removed'), { code: 'ref_expired' });
    }
    const cursor = input.cursor ? decode(input.cursor) : null;
    if (input.cursor && !cursor) throw new Error('knowledge read cursor invalid');
    if (cursor && (cursor.docId !== decoded.docId || cursor.sectionId !== decoded.sectionId || cursor.digest !== decoded.digest))
      throw Object.assign(new Error('knowledge read cursor expired'), { code: 'cursor_expired' });
    const maximum = Math.max(1, Math.min(8192, Number(input.maxBytes) || 8192));
    const bytes = Buffer.from(row.text, 'utf8');
    const rawOffset = Number(cursor?.offset ?? 0);
    if (cursor && (!Number.isInteger(rawOffset) || rawOffset < 0 || rawOffset > bytes.length))
      throw Object.assign(new Error('knowledge read cursor expired'), { code: 'cursor_expired' });
    const offset = rawOffset;
    let end = Math.min(bytes.length, offset + maximum);
    while (end > offset && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end -= 1;
    if (end === offset && offset < bytes.length)
      throw Object.assign(new Error('字节预算不足以读取一个完整字符；请增大 maxBytes 后重试'), {
        code: 'knowledge-budget-too-small', offset, sectionBytes: bytes.length, maxBytes: maximum,
      });
    const page = bytes.subarray(offset, end);
    const nextCursor = end < bytes.length ? encode({ docId: decoded.docId, sectionId: decoded.sectionId,
      digest: decoded.digest, offset: end }) : null;
    return {
      ok: true, status: 'read', ref: typeof ref === 'string' ? ref : encode(decoded),
      title: row.title, section: row.heading || '正文', text: page.toString('utf8'),
      sourceKind: 'local', sourceLabel: row.source_label, revision: row.digest,
      product: row.product || null, version: row.version || null,
      applicability: row.applicability || 'unknown', sourceDate: row.source_date || null,
      sourceId: row.source_id || decoded.sourceId || '', documentRevision: Number(row.revision) || Number(decoded.revision) || 0,
      withdrawn: Number(row.withdrawn) === 1 || (() => {
        try { return JSON.parse(row.metadata || '{}').withdrawn === true; } catch { return false; }
      })(),
      announcement: (() => {
        try {
          const metadata = JSON.parse(row.metadata || '{}');
          return metadata.announcement && typeof metadata.announcement === 'object' ? metadata.announcement : null;
        } catch { return null; }
      })(),
      historical, currentAvailable: !!current && current.digest !== row.digest,
      offset, nextCursor, complete: end >= bytes.length, sectionBytes: bytes.length,
      bytes: page.length,
    };
  } finally { close(handle); }
}

export function readKnowledgeSource(projectKey, sourceId, input = {}, options = {}) {
  const handle = open(options);
  try {
    const source = String(sourceId || '');
    const candidates = handle.db.prepare(`SELECT doc_id,digest,title,source_label,metadata,source_id,product,version,applicability,source_date,revision FROM knowledge_documents d
      WHERE d.source_id=? AND d.hidden=0 AND d.status IN ('ready','empty') AND (d.project_key=? OR d.visibility='global')
      ORDER BY CASE WHEN d.project_key=? THEN 0 ELSE 1 END, updated_at DESC, doc_id LIMIT 20`).all(source, projectKey, projectKey);
    if (!candidates.length) throw Object.assign(new Error('knowledge source not found'), { code: 'source_not_found' });
    const requestedDocId = String(input.docId || '').trim();
    const doc = requestedDocId
      ? candidates.find(row => row.doc_id === requestedDocId)
      : candidates[0];
    if (!doc) throw Object.assign(new Error('knowledge source not found'), { code: 'source_not_found' });
    if (!requestedDocId && new Set(candidates.map(row => [row.doc_id, row.digest, row.revision].join('\0'))).size > 1)
      throw Object.assign(new Error('同一来源标识存在多份正文；请使用带 docId 或 ref 的引用打开'), {
        code: 'source_ambiguous', sourceId: source,
        candidates: candidates.map(row => ({ docId: row.doc_id, digest: row.digest, revision: Number(row.revision) || 0, title: row.title })),
      });
    const sections = handle.db.prepare(`SELECT section_id,position,heading,text,bytes FROM knowledge_sections
      WHERE doc_id=? ORDER BY position`).all(doc.doc_id);
    if (!sections.length) throw Object.assign(new Error('knowledge source has no readable section'), { code: 'source_empty' });
    const cursor = input.cursor ? decode(input.cursor) : null;
    if (input.cursor && (!cursor || cursor.kind !== 'source' || cursor.projectKey !== projectKey || cursor.sourceId !== source
      || cursor.docId !== doc.doc_id || cursor.digest !== doc.digest))
      throw Object.assign(new Error('knowledge read cursor expired'), { code: 'cursor_expired' });
    const requestedSectionId = String(input.sectionId || '').trim();
    const requestedSectionIndex = requestedSectionId ? sections.findIndex(section => section.section_id === requestedSectionId) : -1;
    const sectionIndex = requestedSectionIndex >= 0
      ? requestedSectionIndex
      : Math.max(0, Math.min(sections.length - 1, Number(cursor?.sectionIndex) || 0));
    const section = sections[sectionIndex];
    if (cursor && cursor.sectionId !== section.section_id)
      throw Object.assign(new Error('knowledge read cursor expired'), { code: 'cursor_expired' });
    const bytes = Buffer.from(section.text, 'utf8');
    const offset = Math.max(0, Number(cursor?.offset) || 0);
    const maximum = Math.max(1, Math.min(8192, Number(input.maxBytes) || 8192));
    let end = Math.min(bytes.length, offset + maximum);
    while (end > offset && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end -= 1;
    if (end === offset && offset < bytes.length)
      throw Object.assign(new Error('字节预算不足以读取一个完整字符；请增大 maxBytes 后重试'), {
        code: 'knowledge-budget-too-small', offset, sectionBytes: bytes.length, maxBytes: maximum,
      });
    let nextCursor = null;
    if (end < bytes.length) nextCursor = encode({ kind: 'source', projectKey, sourceId: source, docId: doc.doc_id,
      digest: doc.digest, sectionId: section.section_id, sectionIndex, offset: end });
    else if (sectionIndex + 1 < sections.length) nextCursor = encode({ kind: 'source', projectKey, sourceId: source,
      docId: doc.doc_id, digest: doc.digest, sectionId: sections[sectionIndex + 1].section_id,
      sectionIndex: sectionIndex + 1, offset: 0 });
    const page = bytes.subarray(offset, end);
    const metadata = (() => { try { return JSON.parse(doc.metadata || '{}') || {}; } catch { return {}; } })();
    const lifecycle = knowledgeLifecycle(metadata);
    return {
      ok: true, status: 'read', title: doc.title, section: section.heading || '正文', text: page.toString('utf8'),
      sourceKind: 'local', sourceLabel: doc.source_label, revision: doc.digest,
      sourceId: doc.source_id, documentRevision: Number(doc.revision) || 0,
      withdrawn: metadata.withdrawn === true || metadata.withdrawn === 'true' || metadata.announcement?.withdrawn === true,
      readOnly: lifecycle.readOnly,
      lifecycle,
      announcement: (() => { try {
        return metadata.announcement && typeof metadata.announcement === 'object' ? metadata.announcement : null;
      } catch { return null; } })(),
      product: doc.product || null, version: doc.version || null,
      applicability: doc.applicability || 'unknown', sourceDate: doc.source_date || null,
      offset, bytes: page.length, complete: !nextCursor, sectionBytes: bytes.length,
      sectionIndex, sectionCount: sections.length, nextCursor,
    };
  } finally { close(handle); }
}

export function updateKnowledgeLifecycle(projectKey, sourceId, patch = {}, options = {}) {
  const key = String(projectKey || '')
  const id = String(sourceId || '').trim()
  if (!id) throw Object.assign(new Error('缺少来源 ID'), { code: 'invalid_field', field: 'sourceId' })
  const visibility = options.visibility === 'global' ? 'global' : 'project'
  const handle = open(options)
  try {
    const row = handle.db.prepare(`SELECT * FROM knowledge_documents
      WHERE project_key=? AND source_id=? AND visibility=? AND hidden=0 LIMIT 1`).get(key, id, visibility)
    if (!row) throw Object.assign(new Error('knowledge source not found'), { code: 'source_not_found' })
    if (options.expectedRevision !== undefined && Number(options.expectedRevision) !== Number(row.revision)) {
      throw Object.assign(new Error('资料已被其他操作修改，请重新核对'), {
        code: 'revision_conflict', expectedRevision: Number(options.expectedRevision), currentRevision: Number(row.revision),
      })
    }
    let metadata = {}
    try {
      const parsed = JSON.parse(row.metadata || '{}')
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed
    } catch { metadata = {} }
    const before = lifecycleInput({
      ...(metadata.lifecycle && typeof metadata.lifecycle === 'object' ? metadata.lifecycle : {}),
      withdrawn: metadata.withdrawn === true || metadata.announcement?.withdrawn === true,
    })
    const incoming = lifecycleInput(patch)
    const merged = { ...before }
    for (const field of ['effectiveDate', 'supersedes', 'supersededBy', 'correctionNote', 'insufficient', 'readOnly', 'withdrawn']) {
      if (Object.prototype.hasOwnProperty.call(patch, field)) merged[field] = incoming[field]
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'effectiveDate') && patch.effectiveDate && !merged.effectiveDate) {
      throw Object.assign(new Error('生效日期格式无效：' + String(patch.effectiveDate).slice(0, 80)),
        { code: 'invalid_field', field: 'effectiveDate' })
    }
    metadata = mergeKnowledgeLifecycle(metadata, merged)
    const snapshot = knowledgeDocumentSnapshot(key, row.source_id, { ...options, visibility })
    const saved = indexKnowledgeEntry({
      ...snapshot,
      projectKey: key,
      visibility,
      sourceId: row.source_id,
      metadata,
    }, { ...options, visibility })
    if (options.supersedesChanged !== false) {
      if (before.supersedes && before.supersedes !== merged.supersedes) {
        const prior = handle.db.prepare(`SELECT * FROM knowledge_documents
          WHERE hidden=0 AND project_key=? AND source_id=? AND visibility=? LIMIT 1`)
          .get(key, before.supersedes, visibility)
        if (prior) {
          let priorMeta = {}
          try { priorMeta = JSON.parse(prior.metadata || '{}') || {} } catch { priorMeta = {} }
          const lifecycle = lifecycleInput(priorMeta.lifecycle)
          if (lifecycle.supersededBy === row.source_id) {
            lifecycle.supersededBy = ''
            priorMeta.lifecycle = lifecycle
            handle.db.prepare('UPDATE knowledge_documents SET metadata=?,updated_at=? WHERE doc_id=?')
              .run(JSON.stringify(priorMeta), nowIso(), prior.doc_id)
          }
        }
      }
      if (merged.supersedes) {
        const target = handle.db.prepare(`SELECT * FROM knowledge_documents
          WHERE hidden=0 AND project_key=? AND source_id=? AND visibility=? LIMIT 1`)
          .get(key, merged.supersedes, visibility)
        if (target && target.doc_id !== row.doc_id) {
          let targetMeta = {}
          try { targetMeta = JSON.parse(target.metadata || '{}') || {} } catch { targetMeta = {} }
          const lifecycle = lifecycleInput(targetMeta.lifecycle)
          lifecycle.supersededBy = row.source_id
          targetMeta.lifecycle = lifecycle
          handle.db.prepare('UPDATE knowledge_documents SET metadata=?,updated_at=? WHERE doc_id=?')
            .run(JSON.stringify(targetMeta), nowIso(), target.doc_id)
        }
      }
    }
    const current = knowledgeDocumentSnapshot(key, row.source_id, { ...options, visibility })
    return {
      ok: true,
      source: { ...saved, lifecycle: knowledgeLifecycle(metadata) },
      revision: saved.revision,
      lifecycle: knowledgeLifecycle(metadata),
      current: { ...current, lifecycle: knowledgeLifecycle(metadata) },
    }
  } finally { close(handle) }
}

export function importLegacyCompetitionKnowledge(store, sessionId, options = {}) {
  const sourceSessionId = String(options.sourceSessionId || sessionId);
  const destinationProjectKey = String(options.destinationProjectKey || sessionId);
  const rows = store.db.prepare(`SELECT record FROM competition_knowledge k
    WHERE session_id=? AND COALESCE(json_extract(record,'$.hidden'),0)=0
    AND revision=(SELECT MAX(k2.revision) FROM competition_knowledge k2
      WHERE k2.session_id=k.session_id AND k2.source_id=k.source_id
      AND COALESCE(json_extract(k2.record,'$.hidden'),0)=0)`).all(sourceSessionId);
  let imported = 0, failed = 0;
  for (const row of rows) {
    try {
      const record = JSON.parse(row.record);
      if (!record?.text) continue;
      const originalSourceId = String(record.sourceId || '').trim();
      if (!originalSourceId) { failed += 1; continue; }
      const projectedSourceId = originalSourceId + '::legacy-root-' + sha(sourceSessionId).slice(0, 12);
      indexKnowledgeEntry({
        projectKey: destinationProjectKey, sourceId: projectedSourceId, sourceKind: 'local',
        sourceLabel: record.title || '旧比赛资料', title: record.title || originalSourceId,
        location: record.path || '', text: record.text, product: record.product,
        version: record.version, applicability: record.applicability || 'unknown',
        sourceDate: record.sourceDate, metadata: {
          legacy: true, legacyRootSessionId: sourceSessionId, legacySourceId: originalSourceId,
          revision: record.revision,
        },
      }, options);
      imported += 1;
    } catch { failed += 1; /* bad legacy rows remain isolated and visible to the caller */ }
  }
  return { imported, failed };
}

export function migrateKnowledgeProject(sourceSessionId, destinationProjectKey, options = {}) {
  const source = String(sourceSessionId || '');
  const destination = String(destinationProjectKey || '');
  if (!source || !destination || source === destination) return { updated: 0, merged: 0, conflicts: 0 };
  const handle = open(options);
  const contentToRemove = [];
  const contentToMove = [];
  try {
    const rows = handle.db.prepare('SELECT * FROM knowledge_documents WHERE project_key=?').all(source);
    if (!rows.length) return { updated: 0, merged: 0, conflicts: 0 };
    let updated = 0, merged = 0, conflicts = 0;
    handle.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) {
        const existing = handle.db.prepare(`SELECT * FROM knowledge_documents
          WHERE project_key=? AND visibility=? AND source_id=? LIMIT 1`).get(destination, row.visibility, row.source_id);
        if (existing && existing.hidden === 0 && sameMigratableDocument(existing, row)) {
          handle.db.prepare('DELETE FROM knowledge_fts WHERE doc_id=?').run(row.doc_id);
          handle.db.prepare('DELETE FROM knowledge_sections WHERE doc_id=?').run(row.doc_id);
          handle.db.prepare('DELETE FROM knowledge_documents WHERE doc_id=?').run(row.doc_id);
          contentToRemove.push(contentPath(handle, row.doc_id, row.digest));
          merged += 1;
        } else {
          const identity = uniqueMigratedIdentity(handle.db, destination, row.visibility, row.source_id, row.digest);
          let metadata = {};
          try {
            const parsed = JSON.parse(row.metadata || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
          } catch { /* preserve a readable conflict marker even if old metadata is corrupt */ }
          metadata.migrationSourceRoot = source;
          metadata.migrationOriginalSourceId = row.source_id;
          metadata.migratedAt = nowIso();
          if (existing) {
            metadata.migrationConflict = {
              originalSourceId: row.source_id,
              collidingDocId: existing.doc_id,
              collidingDigest: existing.digest,
              sourceDigest: row.digest,
              detectedAt: nowIso(),
            };
            conflicts += 1;
          }
          const oldPath = contentPath(handle, row.doc_id, row.digest);
          const newPath = contentPath(handle, identity.docId, row.digest);
          const hasOldContent = (() => { try { return fs.existsSync(oldPath); } catch { return false; } })();
          rekeyIndexDocument(handle, row, {
            docId: identity.docId,
            projectKey: destination,
            sourceId: identity.sourceId,
            location: row.location,
            updatedAt: nowIso(),
            metadata: JSON.stringify(metadata),
          });
          if (hasOldContent && oldPath !== newPath) contentToMove.push({
            oldPath, newPath, docId: identity.docId, previousLocation: row.location,
          });
          updated += 1;
        }
      }
      if (updated || merged) bumpRevision(handle.db);
      handle.db.exec('COMMIT');
    } catch (error) { handle.db.exec('ROLLBACK'); throw error; }
    for (const file of contentToRemove) {
      try { fs.unlinkSync(file); } catch { /* already absent */ }
    }
    for (const file of contentToMove) {
      let moved = false;
      try {
        if (fs.existsSync(file.newPath)) moved = true;
        else {
          fs.renameSync(file.oldPath, file.newPath);
          moved = true;
        }
      } catch { moved = false; }
      if (moved && (!file.previousLocation || file.previousLocation === file.oldPath)) {
        try {
          handle.db.prepare('UPDATE knowledge_documents SET location=? WHERE doc_id=?')
            .run(file.newPath, file.docId);
        } catch { /* content remains indexed in sections even if the mirror path is stale */ }
      }
    }
    return { updated, merged, conflicts };
  } finally { close(handle); }
}
