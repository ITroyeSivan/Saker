import assert from 'node:assert/strict';
import { setupFixture, insertExecutionReceipt, newReceiptUuid } from './lib/planner-worker-fixtures.mjs';
import { buildPlannerSnapshot, createPlannedTask, leasePlannerTask, readPlannerTask } from '../plugins/dsh-redteam-results/lib/planner.js';
import { createWorkerReceipt, validateWorkerReceipt, reconcileWorkerReceipt, receiptEvidenceGain, parseWorkerReceiptSummary } from '../plugins/dsh-redteam-results/lib/worker-receipts.js';

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name); }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + error.stack); }
}
function leased(sessionId = 'single-site-spa') {
  const setup = setupFixture(sessionId);
  const planned = createPlannedTask(setup.store, setup.id);
  const lease = leasePlannerTask(setup.store, setup.id, planned.task.taskId, { workerId: 'worker-1', leaseId: 'lease-1' });
  return { ...setup, task: lease.task };
}
function receipt(task, id, overrides = {}) {
  return createWorkerReceipt({
    taskId: task.taskId, targetId: task.targetId, directionId: task.directionId, moduleId: task.moduleId,
    taskRevision: task.taskRevision, goalRevision: task.goalRevision,
    status: 'succeeded', observations: ['observed concrete difference'], receiptIds: [id],
    workerId: 'worker-1', parentSession: task.sessionId || 'single-site-spa',
    sessionId: task.sessionId || 'single-site-spa', ...overrides,
  });
}

await test('valid receipt is bound to task, target, direction, module and execution receipt', () => {
  const { store, id, task } = leased();
  const rid = newReceiptUuid();
  insertExecutionReceipt(store, 'worker-1', rid);
  const value = createWorkerReceipt({ ...receipt(task, rid), parentSession: id, sessionId: id });
  assert.equal(validateWorkerReceipt(value, task).ok, true);
  const gain = receiptEvidenceGain(value, []);
  assert.equal(gain.newEvidence, 1);
  assert.equal(gain.newCoverage, 1);
  const result = reconcileWorkerReceipt(store, value);
  assert.equal(result.stale, false);
  assert.equal(result.task.status, 'succeeded');
  assert.equal(result.task.taskRevision, task.taskRevision + 1);
  assert.equal(result.receipt.receiptIds[0], rid);
  assert.equal(result.coverage.state, 'covered');
  assert.equal(readPlannerTask(store, id, task.taskId).workerId, 'worker-1');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM worker_receipts WHERE session_id=?').get(id).n, 1);
  store.close();
});

await test('missing fields, missing evidence and unknown receipt IDs settle with gap', () => {
  const { store, id, task } = leased('evidence-gap');
  const bad = createWorkerReceipt({ taskId: task.taskId, targetId: task.targetId, directionId: '', moduleId: task.moduleId,
    taskRevision: task.taskRevision, goalRevision: task.goalRevision, status: 'succeeded',
    observations: ['x'], receiptIds: [], workerId: 'worker-1', parentSession: id, sessionId: id });
  assert.equal(validateWorkerReceipt(bad, task).ok, false);
  const unknown = createWorkerReceipt({ ...bad, directionId: task.directionId, receiptIds: ['execution-unknown'] });
  const result = reconcileWorkerReceipt(store, unknown);
  assert.equal(result.task.status, 'settled-with-gap');
  assert.match(result.receipt.validationReasons.join(','), /execution-receipt-not-found/);
  const noEvidence = createWorkerReceipt({ ...receipt(task, ''), receiptIds: [], evidenceRefs: [],
    parentSession: id, sessionId: id });
  assert.equal(validateWorkerReceipt(noEvidence, task).ok, false);
  store.close();
});

await test('transport failure can never become a negative vulnerability conclusion', () => {
  const { store, id, task } = leased('worker-failure');
  const rid = newReceiptUuid();
  insertExecutionReceipt(store, 'worker-1', rid);
  const value = createWorkerReceipt({
    ...receipt(task, rid), status: 'refuted', negativeResult: true,
    blocker: { code: 'ECONNREFUSED', message: 'network timeout', scope: 'worker' },
    observations: ['connection refused'], parentSession: id, sessionId: id,
  });
  assert.match(validateWorkerReceipt(value, task).reasons.join(','), /transport-error-not-negative/);
  const result = reconcileWorkerReceipt(store, value);
  assert.notEqual(result.task.status, 'refuted');
  assert.equal(result.task.status, 'blocked');
  assert.equal(result.receipt.negativeResult, false);
  assert.match(result.receipt.validationReasons.join(','), /transport-error-not-negative/);
  store.close();
});

await test('a target-blocked receipt rotates only the target and leaves the long task active', () => {
  const { store, id, task } = leased('two-site-rotation');
  const rid = newReceiptUuid();
  insertExecutionReceipt(store, 'worker-1', rid);
  const value = createWorkerReceipt({
    ...receipt(task, rid), status: 'blocked', observations: ['login required'],
    blocker: { code: 'target-login-required', message: 'login required', scope: 'target' },
    parentSession: id, sessionId: id,
  });
  const result = reconcileWorkerReceipt(store, value);
  assert.equal(result.task.status, 'blocked');
  assert.equal(result.target.state, 'blocked');
  const snapshot = buildPlannerSnapshot(store, id);
  assert.equal(snapshot.stopped, false);
  assert.equal(snapshot.targets.find(item => item.targetId === task.targetId).state, 'blocked');
  assert(snapshot.targets.some(item => item.state === 'queued'));
  assert.equal(snapshot.policy.blocker, undefined);
  store.close();
});

await test('prose summaries become settled-with-gap, never verified success', () => {
  const { store, id, task } = leased('single-site-spa');
  const prose = parseWorkerReceiptSummary('I checked the page and it looks vulnerable.', task,
    { parentId: id, childId: 'worker-1' });
  assert.equal(prose.status, 'settled-with-gap');
  assert.equal(prose.blocker.code, 'structured-receipt-missing');
  const result = reconcileWorkerReceipt(store, prose);
  assert.equal(result.task.status, 'settled-with-gap');
  store.close();
});

await test('model-managed receipt can feed a newly discovered target into Planner without changing goalRevision', () => {
  const { store, id, task } = leased('single-site-spa');
  const policyRow = store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(id);
  const policy = JSON.parse(policyRow.record);
  store.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?')
    .run(JSON.stringify({ ...policy, scopeAuthority: 'model' }), id);
  const goalRevision = policy.goalRevision;
  const rid = newReceiptUuid();
  insertExecutionReceipt(store, 'worker-1', rid);
  const value = createWorkerReceipt({
    ...receipt(task, rid),
    suggestedNext: { nextTargets: ['https://new-discovery.example.test'] },
    parentSession: id, sessionId: id,
  });
  const result = reconcileWorkerReceipt(store, value);
  assert.equal(result.task.status, 'succeeded');
  assert.equal(result.policy.goalRevision, goalRevision);
  assert(result.policy.scope.include.some(term => term.includes('new-discovery.example.test')));
  const snapshot = buildPlannerSnapshot(store, id);
  assert(snapshot.targets.some(target => target.target.includes('new-discovery.example.test')));
  store.close();
});

console.log(failed ? 'failed ' + failed : 'all passed');
process.exitCode = failed ? 1 : 0;
