import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, registerFinding, SCHEMA_VERSION } from '../plugins/dsh-redteam-results/lib/store.js';
import { startTaskPolicy, updateTaskProgress, archiveTaskRound, pauseTaskPolicy, resumeTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js';
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js';
import { testTempRoot } from './lib/test-temp-root.mjs';

const root = testTempRoot(import.meta.url)
const home = fs.mkdtempSync(path.join(root, 'round-backfill-'))
const file = path.join(home, 'redteam-results', 'results.db')
let failed = 0
try {
  const first = openStore(file);
  startTaskPolicy(first, 'legacy-round', { mode: 'regular', target: 'https://legacy-round.test', budget: { workers: 0 } });
  saveTaskContext(first, 'legacy-round', {
    assets: [{ id: 'legacy-asset', url: 'https://legacy-round.test/a' }], requests: [], checks: [], methods: [],
  });
  registerFinding(first, 'legacy-round', 'pentest', { title: 'legacy finding', target: 'https://legacy-round.test', status: 'pending' });
  first.db.prepare('DELETE FROM saker_round_objects').run();
  const archivedAt = Date.now() - 60_000
  first.db.prepare('INSERT INTO task_rounds(session_id,started_at,record) VALUES(?,?,?)')
    .run('archived-only', archivedAt, JSON.stringify({
      target: 'https://archived-only.test/', primaryTarget: 'https://archived-only.test/',
      projectKey: 'legacy-project', startedAt: archivedAt, endedAt: archivedAt + 10_000, source: 'desktop-user',
    }))
  registerFinding(first, 'archived-only', 'pentest', {
    title: 'archived-only finding', target: 'https://archived-only.test', status: 'pending',
  })
  const archivedIso = new Date(archivedAt + 1_000).toISOString()
  first.db.prepare('UPDATE findings SET created_at=?,updated_at=? WHERE session_id=? AND id=?')
    .run(archivedIso, archivedIso, 'archived-only', 'pentest-1')
  first.db.exec('PRAGMA user_version = 10');
  first.close();

  const reopened = openStore(file);
  const mappings = reopened.db.prepare('SELECT object_kind,object_id FROM saker_round_objects WHERE root_id=? ORDER BY object_kind,object_id')
    .all('legacy-round').map(row => [row.object_kind, row.object_id]);
  assert.deepEqual(mappings, [['asset', 'legacy-asset'], ['finding', 'pentest-1']]);
  assert.equal(reopened.db.prepare("SELECT project_key FROM saker_round_scopes WHERE root_id='archived-only' AND started_at=?")
    .get(archivedAt)?.project_key, 'legacy-project')
  assert.equal(reopened.db.prepare("SELECT COUNT(*) AS n FROM saker_round_objects WHERE root_id='archived-only' AND object_kind='finding'")
    .get().n, 1)
  const count = reopened.db.prepare('SELECT COUNT(*) AS n FROM saker_round_objects').get().n;
  reopened.close();

  const second = openStore(file);
  try {
    assert.equal(second.db.prepare('SELECT COUNT(*) AS n FROM saker_round_objects').get().n, count,
      're-running the attribution migration must not add duplicate mappings');
    assert.equal(Object.values(second.db.prepare('PRAGMA user_version').get())[0], SCHEMA_VERSION);
  } finally { second.close(); }

  const repairFile = path.join(home, 'schema11', 'results.db')
  const schema11 = openStore(repairFile)
  for (const trigger of ['saker_round_material_insert', 'saker_round_material_update',
    'saker_round_finding_insert', 'saker_round_finding_update'])
    schema11.db.exec(`DROP TRIGGER IF EXISTS ${trigger}`)
  schema11.db.exec('DROP TABLE IF EXISTS saker_schema_migrations')
  for (const column of ['binding_source', 'label_source', 'binding_revision', 'label_revision',
    'binding_command_id', 'label_command_id', 'snapshot_revision'])
    schema11.db.exec(`ALTER TABLE saker_round_scopes DROP COLUMN ${column}`)
  for (const column of ['sort_at', 'display_status', 'display_mode', 'display_severity',
    'search_text', 'primary_text'])
    schema11.db.exec(`ALTER TABLE saker_round_objects DROP COLUMN ${column}`)
  const insertScope = (rootId, startedAt, row) => schema11.db.prepare(`INSERT INTO saker_round_scopes(
    root_id,started_at,generation,project_key,target_key,target_id,environment_id,host_session_id,
    label,state,source,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    rootId, startedAt, row.generation || 1, row.projectKey || '', row.targetKey || '', row.targetId || '',
    row.environmentId || '', rootId, row.label || '', row.state || 'archived', row.source || 'current-policy',
    Date.now(),
  )
  startTaskPolicy(schema11, 'same-url-current', {
    mode: 'regular', target: 'https://same-url.test', projectKey: 'project-b', budget: { workers: 0 },
  }, 2_000)
  schema11.db.prepare('INSERT INTO task_rounds(session_id,started_at,record) VALUES(?,?,?)')
    .run('same-url-current', 1_000, JSON.stringify({
      target: 'https://same-url.test/', primaryTarget: 'https://same-url.test/',
      startedAt: 1_000, endedAt: 1_500, source: 'desktop-user',
    }))
  insertScope('same-url-current', 1_000, {
    projectKey: 'project-b', targetKey: 'https://same-url.test', targetId: 'https://same-url.test',
    label: 'https://same-url.test/', state: 'archived', source: 'current-policy',
  })

  startTaskPolicy(schema11, 'snapshot-root', {
    mode: 'regular', target: 'https://snapshot.test', question: 'snapshot', budget: { workers: 0 },
  }, 2_100)
  schema11.db.prepare('INSERT INTO task_rounds(session_id,started_at,record) VALUES(?,?,?)')
    .run('snapshot-root', 1_100, JSON.stringify({
      target: 'https://snapshot.test/', primaryTarget: 'https://snapshot.test/',
      projectKey: 'recorded-project', targetId: 'recorded-target-a', environmentId: 'qa',
      targetLabel: '记录目标 A', startedAt: 1_100, endedAt: 1_600, source: 'desktop-user',
    }))
  insertScope('snapshot-root', 1_100, {
    projectKey: 'project-b', targetKey: 'https://snapshot-authorized.test', targetId: 'https://snapshot.test',
    label: 'https://snapshot.test/', state: 'archived', source: 'current-policy',
  })

  startTaskPolicy(schema11, 'manual-root', {
    mode: 'regular', target: 'https://manual.test', projectKey: 'project-b', budget: { workers: 0 },
  }, 2_200)
  insertScope('manual-root', 2_200, {
    projectKey: 'project-corrected', targetKey: 'https://manual.test', targetId: 'manual-target',
    environmentId: 'prod', label: '人工绑定目标', state: 'current', source: 'manual-binding',
  })

  schema11.db.prepare('INSERT INTO task_rounds(session_id,started_at,record) VALUES(?,?,?)')
    .run('alias-root', 1_200, JSON.stringify({
      target: 'https://alias.test/', primaryTarget: 'https://alias.test/', projectKey: 'alias-project',
      startedAt: 1_200, endedAt: 1_700, source: 'desktop-user',
    }))
  insertScope('alias-root', 1_200, {
    projectKey: 'project-b', targetKey: 'https://alias.test', targetId: 'https://alias.test',
    label: '人工历史名称', state: 'archived', source: 'manual-alias',
  })

  startTaskPolicy(schema11, 'command-root', {
    mode: 'regular', target: 'https://command.test', projectKey: 'project-b', budget: { workers: 0 },
  }, 3_100)
  insertScope('command-root', 3_100, {
    projectKey: 'project-b', targetKey: 'https://command.test', targetId: 'https://command.test',
    label: 'https://command.test/', state: 'current', source: 'current-policy',
  })
  const commandRoundId = 'command-root:3100'
  schema11.db.prepare(`INSERT INTO saker_command_records(
    command_id,context_hash,kind,payload_hash,status,phase,result,error,owner_pid,owner_runtime,expires_at,created_at,updated_at
  ) VALUES(?,?,?,?,?,?,?,'',0,'',0,?,?)`).run(
    'cmd-bind-recover', 'context-bind', 'directory.round.bind', 'payload-bind', 'completed', 'settled',
    JSON.stringify({ rootId: 'command-root', roundId: commandRoundId, projectKey: 'command-project',
      targetId: 'command-target', targetKey: 'https://command.test', environmentId: 'staging',
      label: 'https://command.test/' }), Date.now() - 2_000, Date.now() - 2_000,
  )
  schema11.db.prepare(`INSERT INTO saker_command_records(
    command_id,context_hash,kind,payload_hash,status,phase,result,error,owner_pid,owner_runtime,expires_at,created_at,updated_at
  ) VALUES(?,?,?,?,?,?,?,'',0,'',0,?,?)`).run(
    'cmd-rename-recover', 'context-rename', 'directory.round.rename', 'payload-rename', 'completed', 'settled',
    JSON.stringify({ rootId: 'command-root', roundId: commandRoundId, label: '命令恢复名称' }),
    Date.now() - 1_000, Date.now() - 1_000,
  )
  schema11.db.exec('PRAGMA user_version = 11')
  schema11.close()

  const repaired = openStore(repairFile)
  try {
    assert.equal(repaired.db.prepare("SELECT project_key FROM saker_round_scopes WHERE root_id='same-url-current' AND started_at=1000")
      .get().project_key, '', 'same URL without recorded project must stay unfiled after schema 11 repair')
    const snapshot = repaired.db.prepare("SELECT project_key,target_key,target_id,environment_id,label,binding_source,label_source FROM saker_round_scopes WHERE root_id='snapshot-root' AND started_at=1100").get()
    assert.equal(snapshot.project_key, 'recorded-project')
    assert.equal(snapshot.target_key, 'https://snapshot-authorized.test',
      'repair must preserve the existing target scope used for authorization')
    assert.equal(snapshot.target_id, 'recorded-target-a')
    assert.equal(snapshot.environment_id, 'qa')
    assert.equal(snapshot.label, '记录目标 A')
    const manual = repaired.db.prepare("SELECT project_key,target_id,environment_id,label,source,binding_source FROM saker_round_scopes WHERE root_id='manual-root' AND started_at=2200").get()
    assert.equal(manual.project_key, 'project-corrected')
    assert.equal(manual.target_id, 'manual-target')
    assert.equal(manual.environment_id, 'prod')
    assert.equal(manual.label, '人工绑定目标')
    assert.equal(manual.binding_source, 'manual')
    const alias = repaired.db.prepare("SELECT project_key,label,source,label_source FROM saker_round_scopes WHERE root_id='alias-root' AND started_at=1200").get()
    assert.equal(alias.project_key, 'alias-project')
    assert.equal(alias.label, '人工历史名称')
    assert.equal(alias.label_source, 'manual')
    const commandScope = repaired.db.prepare("SELECT project_key,target_id,environment_id,label,source,binding_source,label_source,binding_command_id,label_command_id FROM saker_round_scopes WHERE root_id='command-root' AND started_at=3100").get()
    assert.equal(commandScope.project_key, 'command-project')
    assert.equal(commandScope.target_id, 'command-target')
    assert.equal(commandScope.environment_id, 'staging')
    assert.equal(commandScope.label, '命令恢复名称')
    assert.equal(commandScope.binding_command_id, 'cmd-bind-recover')
    assert.equal(commandScope.label_command_id, 'cmd-rename-recover')

    pauseTaskPolicy(repaired, 'manual-root', { code: 'needs-user', reason: 'fixture', evidence: 'fixture' }, 'fixture')
    resumeTaskPolicy(repaired, 'manual-root', 'fixture resolved', 'desktop-user')
    let afterState = repaired.db.prepare("SELECT project_key,target_id,environment_id,label,source FROM saker_round_scopes WHERE root_id='manual-root' AND started_at=2200").get()
    assert.equal(afterState.project_key, 'project-corrected')
    assert.equal(afterState.target_id, 'manual-target')
    assert.equal(afterState.environment_id, 'prod')
    assert.equal(afterState.label, '人工绑定目标')
    updateTaskProgress(repaired, 'manual-root', { cancelled: true })
    archiveTaskRound(repaired, 'manual-root', 'desktop-user', 2_300)
    afterState = repaired.db.prepare("SELECT project_key,target_id,environment_id,label,source FROM saker_round_scopes WHERE root_id='manual-root' AND started_at=2200").get()
    assert.equal(afterState.project_key, 'project-corrected')
    assert.equal(afterState.label, '人工绑定目标')
  } finally { repaired.close() }

  const repairedAgain = openStore(repairFile)
  try {
    assert.equal(repairedAgain.db.prepare("SELECT project_key FROM saker_round_scopes WHERE root_id='same-url-current' AND started_at=1000")
      .get().project_key, '')
    assert.equal(repairedAgain.db.prepare("SELECT label FROM saker_round_scopes WHERE root_id='manual-root' AND started_at=2200")
      .get().label, '人工绑定目标')
    assert.equal(Object.values(repairedAgain.db.prepare('PRAGMA user_version').get())[0], SCHEMA_VERSION)
  } finally { repairedAgain.close() }

  const failureFile = path.join(home, 'repair-failure', 'results.db')
  const failureSeed = openStore(failureFile)
  for (const trigger of ['saker_round_material_insert', 'saker_round_material_update',
    'saker_round_finding_insert', 'saker_round_finding_update'])
    failureSeed.db.exec(`DROP TRIGGER IF EXISTS ${trigger}`)
  failureSeed.db.exec('DROP TABLE IF EXISTS saker_schema_migrations')
  for (const column of ['binding_source', 'label_source', 'binding_revision', 'label_revision',
    'binding_command_id', 'label_command_id', 'snapshot_revision'])
    failureSeed.db.exec(`ALTER TABLE saker_round_scopes DROP COLUMN ${column}`)
  for (const column of ['sort_at', 'display_status', 'display_mode', 'display_severity',
    'search_text', 'primary_text'])
    failureSeed.db.exec(`ALTER TABLE saker_round_objects DROP COLUMN ${column}`)
  startTaskPolicy(failureSeed, 'failure-root', {
    mode: 'regular', target: 'https://failure.test', projectKey: 'project-b', budget: { workers: 0 },
  }, 3_000)
  failureSeed.db.prepare('INSERT INTO task_rounds(session_id,started_at,record) VALUES(?,?,?)')
    .run('failure-root', 2_900, JSON.stringify({
      target: 'https://failure.test/', primaryTarget: 'https://failure.test/',
      projectKey: 'failure-project', startedAt: 2_900, endedAt: 2_950,
    }))
  failureSeed.db.prepare(`INSERT INTO saker_round_scopes(
    root_id,started_at,generation,project_key,target_key,target_id,environment_id,host_session_id,
    label,state,source,updated_at
  ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    'failure-root', 2_900, 1, 'wrong-project', 'https://failure.test', 'https://failure.test',
    '', 'failure-root', 'wrong', 'archived', 'current-policy', Date.now(),
  )
  failureSeed.db.exec(`CREATE TRIGGER fail_scope_repair BEFORE UPDATE ON saker_round_scopes
    BEGIN SELECT RAISE(ABORT,'simulated scope repair failure'); END;`);
  failureSeed.db.exec('PRAGMA user_version = 11')
  failureSeed.close()
  let failedOpen = false
  try { openStore(failureFile) } catch (error) { failedOpen = /simulated scope repair failure/.test(String(error?.message || error)) }
  assert.equal(failedOpen, true, 'failed repair must surface instead of being swallowed')
  const failedVersion = new DatabaseSync(failureFile)
  try {
    assert.equal(Object.values(failedVersion.prepare('PRAGMA user_version').get())[0], 11,
      'a failed migration must leave the old schema version in place')
    failedVersion.exec('DROP TRIGGER fail_scope_repair')
  } finally { failedVersion.close() }
  const recovered = openStore(failureFile)
  try {
    assert.equal(Object.values(recovered.db.prepare('PRAGMA user_version').get())[0], SCHEMA_VERSION)
    assert.equal(recovered.db.prepare("SELECT project_key FROM saker_round_scopes WHERE root_id='failure-root' AND started_at=2900")
      .get().project_key, 'failure-project')
    assert.equal(recovered.db.prepare("SELECT COUNT(*) AS n FROM saker_schema_migrations WHERE migration_id='round_scope_repair_v1'").get().n, 1)
  } finally { recovered.close() }
  console.log('ok legacy round attribution backfill is confirmed-only and idempotent');
} catch (error) {
  failed += 1;
  console.log('FAIL legacy round attribution backfill: ' + (error.stack || error));
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}
process.exitCode = failed ? 1 : 0
