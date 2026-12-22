import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openStore, registerFinding } from '../../plugins/dsh-redteam-results/lib/store.js';
import { saveTaskContext } from '../../plugins/dsh-redteam-results/lib/task-context.js';
import { chooseTaskMode, startTaskPolicy } from '../../plugins/dsh-redteam-results/lib/task-policy.js';

const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
export function fixture(name) {
  return JSON.parse(readFileSync(join(root, 'scripts', 'fixtures', 'planner-worker', name + '.json'), 'utf8'));
}
export function setupFixture(name, { finding = true, target } = {}) {
  const fx = fixture(name);
  const store = openStore(':memory:');
  const id = 'planner-' + String(name).replace(/[^a-z0-9]+/gi, '-');
  const choice = { interaction: 'auto', executionMode: fx.executionMode || 'collaborative' };
  if (Number.isInteger(fx.workerLimit)) choice.workers = fx.workerLimit;
  chooseTaskMode(store, id, 'regular', choice);
  saveTaskContext(store, id, { assets: fx.assets || [] });
  const policy = startTaskPolicy(store, id, {
    mode: 'regular', target: target ?? fx.target, question: fx.name,
    budget: { workers: Number.isInteger(fx.workerLimit) ? fx.workerLimit : 1 },
  });
  if (finding && fx.finding) registerFinding(store, id, 'pentest', fx.finding);
  return { fx, store, id, policy };
}
export function insertExecutionReceipt(store, sessionId, id) {
  const record = { id, sessionId, source: 'host-http-execution', outcome: 'response', status: 200,
    endpoint: 'https://fixture.example.test/', request: 'GET / HTTP/1.1', responseBodyBase64: '' };
  store.db.prepare('INSERT OR REPLACE INTO execution_receipts(session_id,id,record) VALUES(?,?,?)')
    .run(sessionId, id, JSON.stringify(record));
  return id;
}
export function newReceiptUuid() {
  return 'execution-' + '11111111-1111-4111-8111-' + String(Math.floor(Math.random() * 1e12)).padStart(12, '0');
}
