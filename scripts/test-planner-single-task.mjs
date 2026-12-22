import assert from 'node:assert/strict';
import { setupFixture, fixture } from './lib/planner-worker-fixtures.mjs';
import { buildPlannerSnapshot, proposeTypedTask, validateTypedTask, createPlannedTask, readPlannerTask, savePlannerTask, plannerComplete, markTargetState } from '../plugins/dsh-redteam-results/lib/planner.js';
import { updateTaskFromChat, updateTaskProgress, ensureModelManagedTarget, readTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js';
import { workerAllowedTask } from '../plugins/dsh-redteam-results/lib/site-workers.js';

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name); }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + error.stack); }
}

await test('single-site planner returns exactly one complete TypedTask without new budget or time caps', () => {
  const { store, id, fx } = setupFixture('single-site-spa');
  const snapshot = buildPlannerSnapshot(store, id);
  const task = proposeTypedTask(snapshot);
  assert(task && task.taskId);
  assert.equal(task.moduleId, fx.expectedFirstModule);
  assert.equal(task.budget, null);
  assert(task.expectedSignal.trim().length > 0);
  assert(task.falsifier.trim().length > 0);
  assert(task.evidenceRequired.length > 0);
  const validation = validateTypedTask(task, snapshot);
  assert.equal(validation.ok, true, validation.reasons.join(','));
  const first = createPlannedTask(store, id);
  assert.equal(first.planned, true);
  const second = createPlannedTask(store, id);
  assert.equal(second.planned, false);
  assert.equal(second.reason, 'no-task');
  assert.equal(snapshot.receipts.length <= 100, true);
  store.close();
});

await test('planner prefers finding evidence gaps before new exploration', () => {
  const { store, id } = setupFixture('evidence-gap');
  const snapshot = buildPlannerSnapshot(store, id);
  assert(snapshot.findings.length > 0);
  assert(snapshot.findings[0].gaps.length > 0);
  const task = proposeTypedTask(snapshot);
  assert.equal(task.moduleId, 'evidence-review');
  assert.match(task.directionId, /^evidence-gap:/);
  assert.match(task.objective, /补齐发现/);
  store.close();
});

await test('missing taskId, directionId or moduleId cannot be validated or admitted', () => {
  const { store, id } = setupFixture('single-site-spa');
  const snapshot = buildPlannerSnapshot(store, id);
  const task = proposeTypedTask(snapshot);
  for (const field of ['taskId', 'targetId', 'directionId', 'moduleId']) {
    const broken = { ...task, [field]: '' };
    const result = validateTypedTask(broken, snapshot);
    assert.equal(result.ok, false);
    assert(result.reasons.includes(field + '-missing'), JSON.stringify(result.reasons));
    const allowed = workerAllowedTask(broken, snapshot.policy);
    assert.equal(allowed.ok, false);
  }
  store.close();
});

await test('duplicate keys are skipped instead of repeating the same task', () => {
  const { store, id, fx } = setupFixture('duplicate-task');
  const initial = buildPlannerSnapshot(store, id);
  const first = proposeTypedTask(initial);
  assert.equal(first.moduleId, fx.expectedNotModule);
  for (let index = 0; index < 2; index += 1) {
    const duplicate = { ...first, taskId: 'task-duplicate-' + index, status: 'succeeded',
      taskRevision: 2, createdAt: new Date(Date.now() - 1000 - index).toISOString() };
    savePlannerTask(store, { ...duplicate, sessionId: id });
  }
  const snapshot = buildPlannerSnapshot(store, id);
  assert(snapshot.duplicateCounts[first.duplicateKey] >= 2);
  const next = proposeTypedTask(snapshot);
  assert(next && next.moduleId);
  assert.notEqual(next.moduleId, fx.expectedNotModule);
  assert.notEqual(next.duplicateKey, first.duplicateKey);
  store.close();
});

await test('human steering changes goalRevision and makes the old plan stale', () => {
  const { store, id, fx } = setupFixture('human-steering');
  const first = createPlannedTask(store, id);
  assert.equal(first.planned, true);
  updateTaskFromChat(store, id, { target: fx.newTarget }, 'desktop-user');
  const snapshot = buildPlannerSnapshot(store, id);
  assert(snapshot.goalRevision > first.task.goalRevision);
  assert.equal(readPlannerTask(store, id, first.task.taskId).status, 'cancelled');
  const next = proposeTypedTask(snapshot);
  assert(next && next.goalRevision === snapshot.goalRevision);
  assert.notEqual(next.taskId, first.task.taskId);
  store.close();
});

await test('stop makes all pending planner work non-runnable', () => {
  const { store, id } = setupFixture('stop-race');
  const first = createPlannedTask(store, id);
  assert.equal(first.planned, true);
  updateTaskProgress(store, id, { cancelled: true });
  const snapshot = buildPlannerSnapshot(store, id);
  assert.equal(snapshot.stopped, true);
  assert.equal(proposeTypedTask(snapshot), null);
  assert.equal(createPlannedTask(store, id).planned, false);
  assert.equal(workerAllowedTask(first.task, snapshot.policy).ok, false);
  store.close();
});

await test('all targets blocked never completes the task; planner rotates recovery strategies', () => {
  const { store, id } = setupFixture('single-site-spa');
  const snapshot = buildPlannerSnapshot(store, id);
  const target = snapshot.targets[0];
  markTargetState(store, id, target.targetId, 'blocked', 'fixture blocked');
  const blocked = buildPlannerSnapshot(store, id);
  assert.equal(blocked.allTargetsBlocked, true);
  assert.equal(blocked.stopped, false);
  const first = proposeTypedTask(blocked);
  assert.equal(first.recovery, true);
  assert.equal(first.status, 'planned');
  assert.equal(first.budget, null);
  assert.equal(validateTypedTask(first, blocked).ok, true);
  savePlannerTask(store, { ...first, sessionId: id, status: 'blocked', taskRevision: 2 });
  const next = proposeTypedTask(buildPlannerSnapshot(store, id));
  assert.equal(next.recovery, true);
  assert.notEqual(next.directionId, first.directionId);
  assert.notEqual(next.moduleId, first.moduleId);
  assert.equal(plannerComplete(blocked), false);
});

await test('model-managed scope expands automatically without advancing goalRevision', () => {
  const { store, id } = setupFixture('single-site-spa');
  const initial = readTaskPolicy(store, id);
  store.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?')
    .run(JSON.stringify({ ...initial, scopeAuthority: 'model' }), id);
  const before = readTaskPolicy(store, id);
  assert.equal(before.scopeAuthority, 'model');
  const outside = { ...proposeTypedTask(buildPlannerSnapshot(store, id)),
    target: 'https://fresh-discovery.example.test' };
  assert.equal(workerAllowedTask(outside, before).ok, true);
  const expanded = ensureModelManagedTarget(store, id, 'https://new-target.example.test', 'fixture');
  assert.equal(expanded.goalRevision, before.goalRevision);
  const snapshot = buildPlannerSnapshot(store, id);
  assert(snapshot.targets.some(target => target.target.includes('new-target.example.test')));
  markTargetState(store, id, snapshot.targets[0].targetId, 'blocked', 'fixture blocked');
  const next = proposeTypedTask(buildPlannerSnapshot(store, id));
  assert(next && next.taskId);
  assert.equal(workerAllowedTask(next, readTaskPolicy(store, id)).ok, true);
});

await test('explicit user-scoped policy is not silently expanded', () => {
  const { store, id } = setupFixture('single-site-spa');
  const policy = readTaskPolicy(store, id);
  store.db.prepare('UPDATE task_policy SET record=? WHERE session_id=?')
    .run(JSON.stringify({ ...policy, scopeAuthority: 'user' }), id);
  const target = 'https://outside.example.test';
  const after = ensureModelManagedTarget(store, id, target, 'fixture');
  assert.equal(after.scopeAuthority, 'user');
  assert.equal(after.target.includes('outside.example.test'), false);
  const task = proposeTypedTask(buildPlannerSnapshot(store, id));
  task.target = target;
  assert.match(workerAllowedTask(task, after).reasons.join(','), /target-outside-policy/);
  store.close();
});

console.log(failed ? 'failed ' + failed : 'all passed');
process.exitCode = failed ? 1 : 0;
