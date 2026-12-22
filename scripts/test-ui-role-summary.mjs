import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setupFixture } from './lib/planner-worker-fixtures.mjs';
import { buildPlannerSnapshot, plannerRoleSummary, createPlannedTask } from '../plugins/dsh-redteam-results/lib/planner.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(root, 'src', 'client', 'index.js'), 'utf8');
let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name); }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + error.stack); }
}

await test('execution mode control sits beside session mode slots and uses user-facing names only', () => {
  assert(source.includes("conversation.input.left"));
  assert(source.includes("id:'saker-execution-mode'"));
  assert(source.includes("conversation.hero.options"));
  assert(source.includes("function ExecutionModeChip"));
  assert(source.includes("'执行模式'"));
  assert(source.includes("['normal','普通']"));
  assert(source.includes("['collaborative','协作']"));
  assert(source.includes("task.execution-mode"));
});

await test('summary strip exposes only planning, executing and review states', () => {
  const start = source.indexOf('function RoleProgressStrip');
  const end = source.indexOf('function ActiveTaskCard', start);
  const block = source.slice(start, end);
  assert.match(block, /planner\.status\|\|'规划中'/);
  assert(source.includes('function RoleDetailPanel'));
  assert(source.includes("data-saker-role-card':'active-task'"));
  assert(source.includes("data-saker-role-card':'workers'"));
  assert(source.includes("data-saker-role-card':'evidence-progress'"));
  assert(source.includes("data-saker-role-card':'target-rotation'"));
  assert(!source.includes('等待 Planner'));
});

await test('role detail is read-only and never becomes a second child-chat entry', () => {
  const start = source.indexOf('function RoleDetailPanel');
  const end = source.indexOf('function ChatSetup', start);
  const block = source.slice(start, end);
  assert.ok(block.length > 0);
  assert(!block.includes('WorkerFindings'));
  assert(!block.includes('onClick'));
  assert(!block.includes('worker.childId'));
  assert(!block.includes('api('));
  assert(!/['"`](?:Supervisor|Reconciler|Planner|Worker)['"`]/.test(block));
});

await test('server summary contains active target, next step, evidence and rotation without child chat raw text', () => {
  const { store, id } = setupFixture('two-site-rotation');
  const planned = createPlannedTask(store, id);
  assert.equal(planned.planned, true);
  const summary = plannerRoleSummary(store, id);
  assert.equal(summary.executionMode, 'collaborative');
  assert.equal(summary.roleVisibility, 'summary-only');
  assert.match(summary.summary, /当前目标/);
  assert(summary.activeTask && summary.activeTask.objective);
  assert(summary.evidenceProgress && Number.isInteger(summary.evidenceProgress.receipts));
  assert(Array.isArray(summary.targetRotation.targets));
  assert.equal(JSON.stringify(summary).includes('childId'), false);
  assert.equal(JSON.stringify(summary).includes('session.v4.jsonl'), false);
  store.close();
});

console.log(failed ? 'failed ' + failed : 'all passed');
process.exitCode = failed ? 1 : 0;
