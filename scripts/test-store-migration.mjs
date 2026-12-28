import './test-home-isolation.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { applyColumnMigration, openStore, SCHEMA_VERSION } from '../plugins/dsh-redteam-results/lib/store.js';
import { startTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js';

let failed = 0;
function test(label, fn) { try { fn(); console.log('ok ' + label); } catch (error) { failed++; console.log('FAIL ' + label + ': ' + error.stack); } }
const capture = fn => { try { fn(); return null } catch (error) { return error } };

await test('only a duplicate column may be ignored; every other failure propagates', () => {
  assert.equal(applyColumnMigration({ exec: () => {} }, 'findings', 'impact'), 'added');
  assert.equal(applyColumnMigration({ exec: () => { throw new Error('duplicate column name: impact') } }, 'findings', 'impact'), 'existing');
  const locked = capture(() => applyColumnMigration({ exec: () => { throw new Error('database is locked') } }, 'findings', 'impact'));
  assert(locked, 'a locked database must not be swallowed as "column exists"');
  assert.match(locked.message, /findings/);
  assert.match(locked.message, /impact/);
  assert.match(locked.message, /database is locked/);
  const full = capture(() => applyColumnMigration({ exec: () => { throw new Error('database or disk is full') } }, 'findings', 'cwe'));
  assert.match(full.message, /disk is full/);
});

await test('re-opening an existing store adds nothing and stamps the schema version', () => {
  const home = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'saker-store-migration-'));
  const file = path.join(home, 'redteam-results', 'results.db');
  try {
    const first = openStore(file);
    try {
      assert.equal(first.schemaVersion, SCHEMA_VERSION);
      // 新库的表结构已含全部列，所以逐列 ALTER 全部命中"已存在"，一个也不该新增。
      assert.equal(first.migration.added, 0, 'a fresh database must not need any ALTER');
      assert(first.migration.existing > 0, 'the migration loop must still run over every legacy column');
      assert.equal(Object.values(first.db.prepare('PRAGMA user_version').get())[0], SCHEMA_VERSION);
    } finally { first.close(); }
    const second = openStore(file);
    try {
      assert.equal(second.migration.added, 0, 'a second open must not re-add anything');
      assert(second.migration.existing > 0);
      assert.equal(Object.values(second.db.prepare('PRAGMA user_version').get())[0], SCHEMA_VERSION);
      assert.equal(Object.values(second.db.prepare('SELECT COUNT(*) AS n FROM findings').get())[0], 0);
    } finally { second.close(); }
  } finally {
    // SQLite 关库后 WAL/SHM 可能还被短暂持有，直接删会偶发 EPERM。
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

await test('a legacy database missing a column is upgraded and the column becomes usable', () => {
  const home = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'saker-store-legacy-'));
  const file = path.join(home, 'redteam-results', 'results.db');
  try {
    const created = openStore(file);
    try {
      // A real pre-trigger build has no attribution triggers to block the legacy
      // column drop; remove them before simulating that old table shape.
      created.db.exec(`DROP TRIGGER IF EXISTS saker_round_finding_insert;
        DROP TRIGGER IF EXISTS saker_round_finding_update;`);
      created.db.exec('ALTER TABLE findings DROP COLUMN impact');
      created.db.exec('PRAGMA user_version = 10');
    }
    finally { created?.close?.(); }
    let upgraded;
    try {
      upgraded = openStore(file);
      assert.equal(upgraded.migration.added, 1, 'exactly the missing column must be added');
      const columns = upgraded.db.prepare('PRAGMA table_info(findings)').all().map(row => row.name);
      assert(columns.includes('impact'), 'the legacy column must be present again');
    } finally { upgraded?.close?.(); }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

await test('a failed legacy migration rolls back DDL, data, and user_version atomically', () => {
  const home = fs.mkdtempSync(path.join(process.env.TEMP ?? os.tmpdir(), 'saker-store-migration-atomic-'));
  const file = path.join(home, 'redteam-results', 'results.db');
  try {
    let store = openStore(file);
    try {
      startTaskPolicy(store, 'legacy-fault', {
        mode: 'regular',
        target: 'https://example.invalid/a',
        budget: { workers: 0 },
      }, 2000);
      for (const row of store.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all()) {
        store.db.exec(`DROP TRIGGER "${String(row.name).replaceAll('"', '""')}"`);
      }
      store.db.exec('ALTER TABLE saker_round_objects DROP COLUMN sort_at');
      const record = {
        assetId: 'a', entryId: 'legacy-fault', endpoint: 'https://example.invalid/a',
        methodVersion: 'v1', authContext: 'fixture', requestRevision: 'r1',
        asset: 'example.invalid', check: 'legacy check', status: 'not-tested', executed: false,
        evidenceIds: [], roundId: 'legacy-fault:2000',
      };
      store.db.prepare('INSERT INTO checked_items(session_id,context_key,record,updated_at) VALUES(?,?,?,?)')
        .run('legacy-fault', 'fault-key', JSON.stringify(record), '2026-01-01T00:00:00.000Z');
      store.db.exec('DELETE FROM checked_legacy_migrations');
      store.db.exec('PRAGMA user_version = 13');
      store.db.exec(`CREATE TRIGGER injected_checked_migration_failure
        BEFORE INSERT ON checked_round_items
        WHEN NEW.context_key='fault-key'
        BEGIN SELECT RAISE(ABORT,'injected failure'); END`);
    } finally {
      store.close();
    }

    let failure = null;
    try {
      const reopened = openStore(file);
      reopened.close();
    } catch (error) {
      failure = error;
    }
    assert(failure, 'the injected migration failure must propagate');
    assert.match(String(failure.message), /injected failure/);

    const raw = new DatabaseSync(file, { readOnly: true });
    try {
      assert.equal(Number(raw.prepare('PRAGMA user_version').get().user_version), 13,
        'failed migration must not stamp a newer user_version');
      assert.equal(Number(raw.prepare('SELECT COUNT(*) AS n FROM checked_legacy_migrations').get().n), 0);
      assert.equal(Number(raw.prepare('SELECT COUNT(*) AS n FROM checked_round_items').get().n), 0);
      const columns = raw.prepare('PRAGMA table_info(saker_round_objects)').all().map(row => row.name);
      assert.equal(columns.includes('sort_at'), false,
        'failed migration must roll back additive DDL such as saker_round_objects.sort_at');
    } finally {
      raw.close();
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});

console.log('Fixture verification only: an isolated SQLite file, no host and no model call.');
process.exitCode = failed ? 1 : 0;
