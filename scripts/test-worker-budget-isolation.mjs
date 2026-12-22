import assert from 'node:assert/strict';
import { setupFixture, insertExecutionReceipt, newReceiptUuid } from './lib/planner-worker-fixtures.mjs';
import { buildPlannerSnapshot, createPlannedTask, leasePlannerTask, proposeTypedTask } from '../plugins/dsh-redteam-results/lib/planner.js';
import { createWorkerReceipt, reconcileWorkerReceipt } from '../plugins/dsh-redteam-results/lib/worker-receipts.js';
import { modelBudgetOverview } from '../plugins/dsh-redteam-results/lib/model-budget.js';
import { readTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js';

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name); }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + error.stack); }
}
function call(id, root, sessionId, purpose) {
  const record = { id, root, round: root.round, sessionId, provider: 'fixture', model: 'fixture',
    purpose, state: 'settled', reservedTokens: null, at: Date.now(),
    usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 15 } };
  return record;
}

await test('collaboration adds no token, time, tool-call or target deadline caps', () => {
  const { store, id, policy } = setupFixture('single-site-spa');
  assert.equal(policy.budget.toolCalls, null);
  assert.equal(policy.budget.minutes, null);
  assert.equal(policy.budget.deadline, null);
  assert.equal(policy.budget.modelCalls, null);
  assert.equal(policy.budget.tokens, null);
  const planned = createPlannedTask(store, id);
  assert.equal(planned.planned, true);
  assert.equal(planned.task.budget, null);
  const snapshot = buildPlannerSnapshot(store, id);
  assert.equal(snapshot.perTargetDeadline, undefined);
  assert.equal(readTaskPolicy(store, id).budget.deadline, null);
  store.close();
});

await test('planner and worker model calls are accounted separately without sharing a reset', () => {
  const { store, id, policy } = setupFixture('single-site-spa');
  store.db.prepare('INSERT INTO site_workers(parent_session,child_id,site,work_key,record) VALUES(?,?,?,?,?)')
    .run(id, 'worker-account', 'https://spa.example.test', 'worker-account', JSON.stringify({ state: 'running' }));
  const parentCall = call('m-parent', { round: policy.startedAt }, id, 'conversation');
  parentCall.root = id; parentCall.round = policy.startedAt;
  const workerCall = call('m-worker', { round: policy.startedAt }, 'worker-account', 'conversation');
  workerCall.root = id; workerCall.round = policy.startedAt;
  const plannerCall = call('m-planner', { round: policy.startedAt }, id, 'planner');
  plannerCall.root = id; plannerCall.round = policy.startedAt;
  const insert = store.db.prepare('INSERT INTO task_model_calls(id,root_session,round_at,session_id,state,record) VALUES(?,?,?,?,?,?)');
  insert.run(parentCall.id, id, policy.startedAt, id, 'settled', JSON.stringify(parentCall));
  insert.run(workerCall.id, id, policy.startedAt, 'worker-account', 'settled', JSON.stringify(workerCall));
  insert.run(plannerCall.id, id, policy.startedAt, id, 'settled', JSON.stringify(plannerCall));
  const overview = modelBudgetOverview(store, id);
  assert.equal(overview.chargedCalls, 3);
  assert.equal(overview.plannerCalls, 1);
  assert.equal(overview.workerCalls, 1);
  assert.equal(overview.limits.modelCalls, null);
  assert.equal(overview.limits.tokens, null);
  assert.equal(typeof overview.noGainSteps, 'number');
  assert.equal(typeof overview.repeatedTaskCount, 'number');
  store.close();
});

await test('a failed worker task is not automatically replayed; planner changes module', () => {
  const { store, id } = setupFixture('worker-failure');
  const first = createPlannedTask(store, id);
  const lease = leasePlannerTask(store, id, first.task.taskId, { workerId: 'worker-fail', leaseId: 'lease-fail' });
  const failed = reconcileWorkerReceipt(store, createWorkerReceipt({
    taskId: lease.task.taskId, targetId: lease.task.targetId, directionId: lease.task.directionId,
    moduleId: lease.task.moduleId, taskRevision: lease.task.taskRevision, goalRevision: lease.task.goalRevision,
    status: 'failed', observations: ['worker crashed'], blocker: { code: 'worker-crash', message: 'worker crashed', scope: 'worker' },
    workerId: 'worker-fail', parentSession: id, sessionId: id,
  }));
  assert.equal(failed.task.status, 'failed');
  const snapshot = buildPlannerSnapshot(store, id);
  const next = proposeTypedTask(snapshot);
  assert(next && next.taskId);
  assert.notEqual(next.taskId, first.task.taskId);
  assert.notEqual(next.moduleId, first.task.moduleId);
  store.close();
});

await test('transport failure permits at most one new attempt of the same task key', () => {
  const { store, id } = setupFixture('worker-failure');
  const first = createPlannedTask(store, id);
  const lease = leasePlannerTask(store, id, first.task.taskId, { workerId: 'worker-net', leaseId: 'lease-net' });
  const rid = newReceiptUuid();
  insertExecutionReceipt(store, 'worker-net', rid);
  const result = reconcileWorkerReceipt(store, createWorkerReceipt({
    taskId: lease.task.taskId, targetId: lease.task.targetId, directionId: lease.task.directionId,
    moduleId: lease.task.moduleId, taskRevision: lease.task.taskRevision, goalRevision: lease.task.goalRevision,
    status: 'refuted', negativeResult: true, observations: ['ECONNREFUSED timeout'],
    blocker: { code: 'ECONNREFUSED', message: 'transport timeout', scope: 'worker' },
    receiptIds: [rid], workerId: 'worker-net', parentSession: id, sessionId: id,
  }));
  assert(result.receipt.validationReasons.includes('transport-error-not-negative'));
  const next = proposeTypedTask(buildPlannerSnapshot(store, id));
  assert(next && next.moduleId === first.task.moduleId);
  assert.notEqual(next.taskId, first.task.taskId);
  store.close();
});

console.log(failed ? 'failed ' + failed : 'all passed');
process.exitCode = failed ? 1 : 0;
