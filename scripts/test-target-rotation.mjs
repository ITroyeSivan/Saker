import assert from 'node:assert/strict';
import { setupFixture, insertExecutionReceipt, newReceiptUuid } from './lib/planner-worker-fixtures.mjs';
import { buildPlannerSnapshot, createPlannedTask, leasePlannerTask, proposeTypedTask, rotateTarget, markTargetState } from '../plugins/dsh-redteam-results/lib/planner.js';
import { createWorkerReceipt, reconcileWorkerReceipt } from '../plugins/dsh-redteam-results/lib/worker-receipts.js';
import { readTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js';

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name); }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + error.stack); }
}

await test('A login-blocked receipt automatically makes Planner choose B without global goal block', () => {
  const { store, id } = setupFixture('two-site-rotation');
  const first = createPlannedTask(store, id);
  assert.equal(first.planned, true);
  const targetA = first.task.targetId;
  const lease = leasePlannerTask(store, id, first.task.taskId, { workerId: 'worker-a', leaseId: 'lease-a' });
  const rid = newReceiptUuid();
  insertExecutionReceipt(store, 'worker-a', rid);
  const result = reconcileWorkerReceipt(store, createWorkerReceipt({
    taskId: lease.task.taskId, targetId: lease.task.targetId, directionId: lease.task.directionId,
    moduleId: lease.task.moduleId, taskRevision: lease.task.taskRevision, goalRevision: lease.task.goalRevision,
    status: 'blocked', observations: ['target redirected to login'], receiptIds: [rid],
    blocker: { code: 'login-required', message: 'login required', scope: 'target' },
    workerId: 'worker-a', parentSession: id, sessionId: id,
  }));
  assert.equal(result.target.state, 'blocked');
  const snapshot = buildPlannerSnapshot(store, id);
  assert.equal(snapshot.stopped, false);
  assert.equal(readTaskPolicy(store, id).blocker, undefined);
  assert.equal(snapshot.policy.cancelled, false);
  const next = proposeTypedTask(snapshot);
  assert(next && next.taskId);
  assert.notEqual(next.targetId, targetA);
  assert.equal(next.targetId, 'target-b');
  assert.equal(next.status, 'planned');
  assert.equal(next.budget, null);
  store.close();
});

await test('explicit rotateTarget records target/exhausted and continues to the next queued target', () => {
  const { store, id } = setupFixture('two-site-rotation');
  const first = createPlannedTask(store, id);
  const rotated = rotateTarget(store, id, 'operator chose next target', 'exhausted');
  assert.equal(rotated.rotated, true);
  assert.equal(rotated.target.state, 'exhausted');
  const events = store.db.prepare("SELECT kind FROM task_policy_events WHERE session_id=? AND kind IN ('target/rotated','target/exhausted')").all(id);
  assert(events.some(event => event.kind === 'target/rotated'));
  assert(events.some(event => event.kind === 'target/exhausted'));
  const snapshot = buildPlannerSnapshot(store, id);
  const next = proposeTypedTask(snapshot);
  assert(next && next.targetId === 'target-b');
  assert.equal(readTaskPolicy(store, id).cancelled, false);
  store.close();
});

await test('all targets blocked rotates into a recovery task and keeps the task running', () => {
  const { store, id } = setupFixture('two-site-rotation');
  for (const target of buildPlannerSnapshot(store, id).targets) markTargetState(store, id, target.targetId, 'blocked', 'fixture');
  const snapshot = buildPlannerSnapshot(store, id);
  assert.equal(snapshot.stopped, false);
  assert.equal(snapshot.allTargetsBlocked, true);
  const decision = proposeTypedTask(snapshot);
  assert.equal(decision.recovery, true);
  assert.equal(decision.status, 'planned');
  assert(decision.taskId);
  assert.equal(decision.budget, null);
  store.close();
});

console.log(failed ? 'failed ' + failed : 'all passed');
process.exitCode = failed ? 1 : 0;
