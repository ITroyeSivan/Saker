import assert from 'node:assert/strict';
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js';
import { chooseTaskMode, chosenTaskOptions, startTaskPolicy, readTaskPolicy, setTaskBudget, updateTaskFromChat, updateTaskProgress, taskExecutionGuard } from '../plugins/dsh-redteam-results/lib/task-policy.js';
import { createPlannedTask, leasePlannerTask, readPlannerTask, listPlannerTasks, buildPlannerSnapshot, setTaskExecutionMode } from '../plugins/dsh-redteam-results/lib/planner.js';
import { reconcileWorkerReceipt, createWorkerReceipt } from '../plugins/dsh-redteam-results/lib/worker-receipts.js';
import { reconcileOrphanedSiteWorkers, siteWorkerRows } from '../plugins/dsh-redteam-results/lib/site-workers.js';
import { createSiteWorkers, plannerTaskToWorkerInput, workerAllowedTask } from '../plugins/dsh-redteam-results/lib/site-workers.js';
import { saveChatDefaults, chatDefaults } from '../plugins/dsh-redteam-results/lib/chat-setup.js';
import { saveTaskContext } from '../plugins/dsh-redteam-results/lib/task-context.js';
import { fixture, setupFixture, insertExecutionReceipt, newReceiptUuid } from './lib/planner-worker-fixtures.mjs';

let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name); }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + error.stack); }
}

await test('ordinary is the default; collaborative defaults to one worker and fixed internal planner', () => {
  const store = openStore(':memory:');
  chooseTaskMode(store, 'normal-choice', 'regular', { interaction: 'auto' });
  assert.equal(chosenTaskOptions(store, 'normal-choice').executionMode, 'normal');
  assert.equal(chosenTaskOptions(store, 'normal-choice').workers, 2);
  chooseTaskMode(store, 'collab-choice', 'regular', { interaction: 'auto', executionMode: 'collaborative' });
  const choice = chosenTaskOptions(store, 'collab-choice');
  assert.equal(choice.executionMode, 'collaborative');
  assert.equal(choice.plannerMode, 'internal-deterministic');
  assert.equal(choice.workers, 1);
  const policy = startTaskPolicy(store, 'collab-choice', { mode: 'regular', target: 'https://spa.example.test', budget: { workers: 1 } });
  assert.equal(policy.executionMode, 'collaborative');
  assert.equal(policy.plannerMode, 'internal-deterministic');
  assert.equal(policy.workerLimit, 1);
  assert.equal(policy.activeTaskId, null);
  assert.equal(policy.goalRevision, 1);
  assert.equal(policy.plannerRevision, 0);
  assert.equal(policy.workerRevision, 0);
  assert.equal(policy.roleVisibility, 'summary-only');
  saveChatDefaults(store, { interaction: 'auto', reporting: 'end', workers: 1, executionMode: 'collaborative' });
  assert.equal(chatDefaults(store).executionMode, 'collaborative');
  assert.equal(chatDefaults(store).plannerMode, 'internal-deterministic');
  assert.equal(chatDefaults(store).roleVisibility, 'summary-only');
  store.close();
});

await test('user target, budget and stop changes advance goalRevision and stale old tasks', () => {
  const { store, id, policy } = setupFixture('single-site-spa');
  const planned = createPlannedTask(store, id);
  assert.equal(planned.planned, true);
  const before = readTaskPolicy(store, id);
  updateTaskFromChat(store, id, { target: 'https://second.example.test' }, 'desktop-user');
  const afterTarget = readTaskPolicy(store, id);
  assert(afterTarget.goalRevision > before.goalRevision);
  const snapshot = buildPlannerSnapshot(store, id);
  assert.equal(readPlannerTask(store, id, planned.task.taskId).status, 'cancelled');
  assert.equal(snapshot.goalRevision, afterTarget.goalRevision);
  const afterBudget = (() => {
    setTaskBudget(store, id, { toolCalls: 20 }, 'desktop-user');
    return readTaskPolicy(store, id);
  })();
  assert(afterBudget.goalRevision >= afterTarget.goalRevision);
  updateTaskProgress(store, id, { cancelled: true });
  const cancelled = readTaskPolicy(store, id);
  assert(cancelled.goalRevision >= afterBudget.goalRevision);
  assert.equal(cancelled.activeTaskId, null);
  assert.equal(buildPlannerSnapshot(store, id).plannerMode, 'internal-deterministic');
  store.close();
});

await test('collaborative main session cannot dispatch target operations; reading and platform search remain available', () => {
  const { store, id } = setupFixture('single-site-spa');
  assert.match(taskExecutionGuard(store, id, 'pwsh', Date.now(), { args: { command: 'curl https://spa.example.test' } }),
    /planner_supervisor_readonly/);
  assert.match(taskExecutionGuard(store, id, 'redteam_execution', Date.now(),
    { args: { action: 'direct', url: 'https://spa.example.test' } }), /planner_supervisor_readonly/);
  assert.match(taskExecutionGuard(store, id, 'web_fetch', Date.now(),
    { args: { url: 'https://spa.example.test' } }), /planner_supervisor_readonly/);
  assert.match(taskExecutionGuard(store, id, 'run_code', Date.now(), { args: { code: 'fetch(...)' } }),
    /planner_supervisor_readonly/);
  assert.equal(taskExecutionGuard(store, id, 'web_search', Date.now(), { args: { query: 'fixture' } }), undefined);
  assert.equal(taskExecutionGuard(store, id, 'saker_material', Date.now(), { args: { action: 'list' } }), undefined);
  store.close();
});

await test('lease is compare-and-set and stale or duplicate receipts never update coverage', () => {
  const { store, id } = setupFixture('stale-worker');
  const planned = createPlannedTask(store, id);
  const leased = leasePlannerTask(store, id, planned.task.taskId, { workerId: 'worker-stale', leaseId: 'lease-stale' });
  assert.equal(leased.task.status, 'leased');
  assert.equal(leased.task.taskRevision, 2);
  const stale = createWorkerReceipt({
    taskId: leased.task.taskId, targetId: leased.task.targetId, directionId: leased.task.directionId,
    moduleId: leased.task.moduleId, taskRevision: 0, goalRevision: leased.task.goalRevision,
    status: 'succeeded', observations: ['stale'], receiptIds: ['execution-stale'], workerId: 'worker-stale',
    parentSession: id, sessionId: id,
  });
  const staleResult = reconcileWorkerReceipt(store, stale);
  assert.equal(staleResult.stale, true);
  assert.equal(staleResult.archived, true);
  assert.equal(readPlannerTask(store, id, planned.task.taskId).status, 'leased');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM planner_coverage WHERE session_id=?').get(id).n, 0);
  const receiptId = newReceiptUuid();
  insertExecutionReceipt(store, id, receiptId);
  const valid = createWorkerReceipt({
    taskId: leased.task.taskId, targetId: leased.task.targetId, directionId: leased.task.directionId,
    moduleId: leased.task.moduleId, taskRevision: leased.task.taskRevision, goalRevision: leased.task.goalRevision,
    status: 'succeeded', observations: ['fresh evidence'], receiptIds: [receiptId], workerId: 'worker-stale',
    parentSession: id, sessionId: id,
  });
  const result = reconcileWorkerReceipt(store, valid);
  assert.equal(result.stale, false);
  assert.equal(result.task.status, 'succeeded');
  assert.equal(result.task.taskRevision, 3);
  assert.equal(result.evidenceGain.newEvidence, 1);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM planner_coverage WHERE session_id=?').get(id).n, 1);
  store.close();
});

await test('user stop cancels open tasks and late receipts remain stale', () => {
  const { store, id } = setupFixture('stop-race');
  const planned = createPlannedTask(store, id);
  const leased = leasePlannerTask(store, id, planned.task.taskId, { workerId: 'worker-stop', leaseId: 'lease-stop' });
  updateTaskProgress(store, id, { cancelled: true });
  assert.equal(readPlannerTask(store, id, planned.task.taskId).status, 'cancelled');
  const receiptId = newReceiptUuid();
  insertExecutionReceipt(store, id, receiptId);
  const late = reconcileWorkerReceipt(store, createWorkerReceipt({
    taskId: leased.task.taskId, targetId: leased.task.targetId, directionId: leased.task.directionId,
    moduleId: leased.task.moduleId, taskRevision: leased.task.taskRevision, goalRevision: leased.task.goalRevision,
    status: 'succeeded', observations: ['late'], receiptIds: [receiptId], workerId: 'worker-stop',
    parentSession: id, sessionId: id,
  }));
  assert.equal(late.stale, true);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM planner_coverage WHERE session_id=?').get(id).n, 0);
  const snapshot = buildPlannerSnapshot(store, id);
  assert.equal(snapshot.plannerProgress, '已停止');
  assert.equal(snapshot.evidenceProgress.receipts, 0);
  assert.equal(snapshot.evidenceProgress.archivedReceipts, 1);
  store.close();
});

await test('desktop restart marks typed orphan cleanup-unconfirmed and does not replay it', () => {
  const { store, id } = setupFixture('two-site-rotation');
  const planned = createPlannedTask(store, id);
  const leased = leasePlannerTask(store, id, planned.task.taskId, { workerId: 'worker-orphan', leaseId: 'lease-orphan' });
  store.db.prepare('INSERT INTO site_workers(parent_session,child_id,site,work_key,record) VALUES(?,?,?,?,?)').run(
    id, 'worker-orphan', leased.task.target, 'work-orphan', JSON.stringify({
      parentId: id, childId: 'worker-orphan', site: leased.task.target, focus: 'regular', question: leased.task.objective,
      state: 'running', createdAt: Date.now(), runnerPid: process.pid + 1, taskId: leased.task.taskId,
      targetId: leased.task.targetId, directionId: leased.task.directionId, moduleId: leased.task.moduleId,
      taskRevision: leased.task.taskRevision, goalRevision: leased.task.goalRevision, leaseId: leased.task.leaseId,
    }),
  );
  const result = reconcileOrphanedSiteWorkers(store, id, () => false);
  assert.equal(result.changed, 1);
  const row = siteWorkerRows(store, id)[0];
  assert.equal(row.state, 'cleanup-failed');
  assert.equal(row.cleanupState, 'cleanup-unconfirmed');
  assert.match(row.error, /no automatic replay/);
  assert.equal(readPlannerTask(store, id, leased.task.taskId).status, 'settled-with-gap');
  assert.equal(listPlannerTasks(store, id).filter(task => task.status === 'running').length, 0);
  store.close();
});

await test('execution mode can switch without creating a new chat and invalidates active plan', () => {
  const store = openStore(':memory:');
  chooseTaskMode(store, 'mode-switch', 'regular', { interaction: 'auto' });
  const initial = startTaskPolicy(store, 'mode-switch', { mode: 'regular', target: 'https://spa.example.test', budget: { workers: 1 } });
  assert.equal(initial.executionMode, 'normal');
  const collaborative = setTaskExecutionMode(store, 'mode-switch', 'collaborative', 'desktop-user');
  assert.equal(collaborative.executionMode, 'collaborative');
  assert.equal(collaborative.policy.plannerMode, 'internal-deterministic');
  assert.equal(collaborative.policy.workerLimit, 1);
  assert(collaborative.policy.goalRevision > initial.goalRevision);
  assert.throws(() => setTaskExecutionMode(store, 'mode-switch', 'collaborative', 'model'), /用户/);
  store.close();
});

await test('typed worker runtime rejects free delegation and settles a bound receipt', async () => {
  const store = openStore(':memory:');
  const live = new Map(), hooks = new Map();
  const ctx = {
    agents: { get: id => live.get(id) },
    logger: { warn() {} },
    on(name, fn) { const list = hooks.get(name) || []; list.push(fn); hooks.set(name, list); },
    subagents: {
      config: { maxActiveSubagents: { get: () => 8 } },
      async listDescendants(id) { return [...live.values()].filter(agent => agent.session.header.parentSession === id).map(agent => ({ kind: 'child', id: agent.session.id })); },
      async startActivation(spec) {
        const child = { session: { id: spec.childId, header: { parentSession: spec.request.parent.session.id, agentPreset: 'pentest', cwd: 'C:/fixture' }, events: [] }, inbox: { hasPending: false } };
        live.set(spec.childId, child);
        return { childId: spec.childId, messageId: 'accepted', result: new Promise(() => {}), dispose: () => { live.delete(spec.childId); } };
      },
      async sendMessage() { return 'message'; },
      async drainChildren(parent, ids) { for (const id of ids) { const child = live.get(id); live.delete(id); if (child) for (const hook of hooks.get('agent/disposed') || []) await hook({ agent: child }); } },
    },
  };
  const manager = createSiteWorkers(ctx, () => store);
  const parentId = 'typed-runtime';
  const parent = { session: { id: parentId, header: { agentPreset: 'pentest', cwd: 'C:/fixture' } },
    ctx: { tools: { getAll: () => ['read', 'pwsh', 'redteam_execution', 'send_message'].map(name => ({ name })) } } };
  live.set(parentId, parent);
  chooseTaskMode(store, parentId, 'regular', { interaction: 'auto', executionMode: 'collaborative', workers: 1 });
  saveTaskContext(store, parentId, { assets: [{ id: 'typed-target', url: 'https://typed.example.test', inScope: true, reachable: true }] });
  startTaskPolicy(store, parentId, { mode: 'regular', target: 'https://typed.example.test', budget: { workers: 1 } });
  const planned = createPlannedTask(store, parentId);
  assert.equal(planned.planned, true);
  assert.equal(workerAllowedTask(planned.task, readTaskPolicy(store, parentId)).ok, true);
  const converted = plannerTaskToWorkerInput(planned.task);
  assert.equal(converted.typedTask.taskId, planned.task.taskId);
  await assert.rejects(manager.delegate(parent, { site: 'https://typed.example.test', question: 'free delegation',
    reason: 'legacy', need: 'independent-site-research' }, new AbortController().signal), /planner_typed_task_required/);
  const started = await manager.startTypedWorker(parent, planned.task, new AbortController().signal);
  const row = siteWorkerRows(store, parentId).find(item => item.childId === started.childId);
  assert(row && row.taskId === planned.task.taskId);
  assert.equal(row.allowedTools.includes('redteam_finding_update'), false);
  assert.equal(row.allowedTools.includes('redteam_task'), false);
  assert.equal(row.allowedTools.includes('send_message'), false);
  assert.equal(row.allowedTools.includes('update_goal'), false);
  assert.equal(row.allowedTools.includes('pwsh'), true);
  assert.equal(readPlannerTask(store, parentId, planned.task.taskId).status, 'leased');
  const rid = newReceiptUuid();
  insertExecutionReceipt(store, started.childId, rid);
  const settled = manager.settleTypedWorker(parent, started.childId, {
    taskId: planned.task.taskId, targetId: planned.task.targetId, directionId: planned.task.directionId,
    moduleId: planned.task.moduleId, taskRevision: row.taskRevision, goalRevision: row.goalRevision,
    status: 'succeeded', observations: ['bounded worker completed'], receiptIds: [rid],
  });
  assert.equal(settled.stale, false);
  assert.equal(settled.task.status, 'succeeded');
  assert.equal(readPlannerTask(store, parentId, planned.task.taskId).status, 'succeeded');
  await manager.dispose();
  store.close();
});

console.log(failed ? 'failed ' + failed : 'all passed');
process.exitCode = failed ? 1 : 0;
