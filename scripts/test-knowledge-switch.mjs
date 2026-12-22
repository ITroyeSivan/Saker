import './test-home-isolation.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js';
import { settingsView, saveTaskSettings } from '../plugins/dsh-redteam-results/lib/task-settings.js';
import { importKnowledgeText } from '../plugins/dsh-redteam-results/lib/competition-knowledge.js';
import { listKnowledgeEntries } from '../plugins/dsh-redteam-results/lib/knowledge-index.js';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-knowledge-switch-'));
process.env.DSH_HOME = home;
const store = openStore(path.join(home, 'redteam-results', 'results.db'));
const host = { maxWorkers: 8, modelAdmission: true, tokens: true };
const view = () => settingsView(store, 'sess', { host });
const save = (requestId, patch) => {
  const current = view();
  return saveTaskSettings(store, 'sess', {
    requestId,
    expected: {
      settingsRevision: current.settingsRevision,
      sceneRevision: current.sceneRevision,
      roundId: current.roundId,
    },
    patch,
  }, host);
};

try {
  assert.equal(view().effective.knowledge.enabled, false, 'an unset knowledge preference must not authorize automatic reads');
  assert.equal(view().effective.knowledge.available, true, 'the library is available even while permission is unset');
  assert.equal(view().effective.knowledge.state, 'unset');
  assert.equal(view().effective.knowledge.needsConfirmation, true);
  assert.equal(view().effective.knowledge.strategy, 'web-first');
  assert.equal(fs.existsSync(path.join(home, 'redteam-results', 'knowledge', 'index-v1.db')), false,
    'reading settings does not create or open the knowledge index');

  let result = save('enable', { knowledge: { enabled: true, strategy: 'knowledge-only' } });
  assert.equal(result.settingsView.effective.knowledge.enabled, true);
  assert.equal(result.settingsView.effective.knowledge.state, 'on');
  assert.equal(result.settingsView.effective.knowledge.strategy, 'knowledge-only');
  assert.equal(view().effective.knowledge.revision, 1);

  result = save('disable', { knowledge: { enabled: false } });
  assert.equal(result.settingsView.effective.knowledge.enabled, false,
    'an explicit off switch must disable automatic knowledge reads');
  assert.equal(result.settingsView.effective.knowledge.state, 'off');
  assert.equal(result.settingsView.effective.knowledge.strategy, 'knowledge-only',
    'turning the switch off retains the last strategy for later re-enable');
  assert.equal(view().effective.knowledge.revision, 2);

  assert.throws(() => save('bad-strategy', { knowledge: { strategy: 'model-decides' } }), /策略/);
  assert.throws(() => save('unknown', { knowledge: { directory: 'C:/secret' } }), /不支持/);

  const attempts = store.db.prepare('SELECT count(*) AS n FROM task_settings_requests').get().n;
  assert.equal(attempts, 2, 'invalid knowledge changes roll back without creating request rows');
  const created = await importKnowledgeText(store, '', {
    sourceId: 'note-global-1', title: '全局笔记', text: '证据优先\n需要保留原始请求',
    visibility: 'global', sourceKind: 'manual', projectKey: '__public__',
  });
  assert.equal(created.sourceId, 'note-global-1');
  assert.equal(listKnowledgeEntries('__public__', { visibility: 'global' }).rows.length, 1);
  assert.equal(listKnowledgeEntries('__public__', { visibility: 'global', query: '原始请求' }).rows.length, 1);
  await importKnowledgeText(store, '', {
    sourceId: 'note-global-1', title: '全局笔记（修订）', text: '证据优先\n需要保留原始请求和响应',
    visibility: 'global', sourceKind: 'manual', projectKey: '__public__',
  });
  const revised = listKnowledgeEntries('__public__', { visibility: 'global' }).rows[0];
  assert.equal(revised.title, '全局笔记（修订）');
  assert.equal(revised.sourceKind, 'manual');
  assert.match(revised.excerpt, /证据优先/);
  assert.match(revised.excerpt, /原始请求和响应/);
  console.log('ok   knowledge permission is explicit, off stays off, strategy survives and the library remains searchable');
} finally {
  store.close();
  fs.rmSync(home, { recursive: true, force: true });
}
