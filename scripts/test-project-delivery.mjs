// W06：项目结果统计、导出与页面 RPC 使用同一事实；导出不访问目标、表格按文本。
import './test-home-isolation.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js';
import { startTaskPolicy, readTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js';
import { createProjectRun, transitionProjectRun, defineProjectChecks, recordProjectCheck, upsertProjectSource, readProjectRun, listProjectChecks, beginProjectAction, finishProjectAction } from '../plugins/dsh-redteam-results/lib/project-store.js';
import { setProjectRunState } from '../plugins/dsh-redteam-results/lib/project-runtime.js';
import { buildProjectDeliveryFiles, zipProjectDelivery, projectCounts } from '../plugins/dsh-redteam-results/lib/project-delivery.js';
import { dispatch } from '../plugins/dsh-redteam-results/lib/index.js';
import { writeTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy-record.js';
import { recordObservedProjectCheck, registerVerifiedProjectFinding } from './lib/project-test-fixtures.mjs';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'saker-project-delivery-'));
process.env.DSH_HOME = home;
const store = openStore(path.join(home, 'redteam-results', 'results.db'));
let failed = 0;
const test = async (name, work) => { try { await work(); console.log('ok   ' + name); } catch (error) { failed++; console.log('FAIL ' + name + ': ' + (error.stack || error.message)); } };

const ctx = {
  sessions: { get: id => ({ id, header: { agentPreset: 'pentest' } }) },
  agents: { get: () => ({ status: 'idle', followup: () => {} }) },
  tools: { guard: () => {} },
  get: () => null,
};

function prepare(sid) {
  startTaskPolicy(store, sid, { scenario: 'project', question: '按文档测试人事系统', budget: { minutes: 30 } });
  const run = createProjectRun(store, sid, { question: '按文档测试人事系统' });
  const running = transitionProjectRun(store, sid, run.runId, 'running', run.controlRev);
  const checks = defineProjectChecks(store, sid, run.runId, [
    { requirement: '员工只能查看自己的资料', sourceLocation: '表1 第2行' },
    { requirement: '普通员工不能审批', sourceLocation: '表1 第3行' },
    { requirement: '公式列检查', sourceLocation: '工作表1 第3行' },
    { requirement: '尚未开始的项目', sourceLocation: '第5段' },
  ]);
  const finding = registerVerifiedProjectFinding(store, sid);
  recordProjectCheck(store, sid, run.runId, checks[0].checkId, { executionState: 'ended', verdict: 'issue', checkedContent: '员工 B 读取到员工 A 的电话', findingRefs: [finding.id] });
  recordProjectCheck(store, sid, run.runId, checks[1].checkId, { executionState: 'ended', verdict: 'blocked', gaps: '缺少审批人账号' });
  recordProjectCheck(store, sid, run.runId, checks[2].checkId, { executionState: 'ended', verdict: 'not_found', checkedContent: '=SUM(A1:A2) 计算结果与页面一致', gaps: '只检查了只读路径' });
  const source = upsertProjectSource(store, sid, {
    sourceId: 'doc-1', sourceRevision: 'rev-1', displayName: '测试要求.xlsx', kind: 'xlsx', parseState: 'ready',
    sections: [{ sectionId: 'sheet-1-row-1', text: '员工只能查看自己的资料' }],
  });
  const frozen = {
    ...running,
    sourceSnapshot: [{ sourceId: source.sourceId, sourceRevision: source.sourceRevision, displayName: source.displayName }],
  };
  store.db.prepare('UPDATE project_runs SET record=? WHERE session_id=? AND run_id=?').run(JSON.stringify(frozen), sid, run.runId);
  return { run: frozen, checks: listProjectChecks(store, sid, run.runId) };
}

try {
  await test('统计把已结束、发现问题、缺条件、部分完成和未开始分开', () => {
    const { run, checks } = prepare('pd-count');
    const counts = projectCounts(checks);
    assert.equal(counts.total, 4);
    assert.equal(counts.ended, 3);
    assert.equal(counts.issue, 1);
    assert.equal(counts.blocked, 1);
    assert.equal(counts.notFound, 0, '部分完成不计作完整的未发现问题');
    assert.equal(counts.partial, 1, 'not_found 带缺口应计为部分完成');
    assert.equal(counts.pending, 1);
    assert.equal(counts.checked, 1, '缺条件和部分完成不计作已经完成检查');
  });

  await test('导出包含要求、结果、说明与来源，未执行不写成通过', () => {
    const { run } = prepare('pd-export');
    const bundle = buildProjectDeliveryFiles(store, 'pd-export', run.runId);
    const report = bundle.files['delivery/project-report.md'];
    assert(report.includes('员工只能查看自己的资料'));
    assert(report.includes('发现问题'));
    assert(report.includes('缺少条件'));
    assert(report.includes('未开始'));
    assert.match(report, /公式列检查[^\n]*→ 部分完成/);
    assert(report.includes('只检查了只读路径'), '已检查内容不能遮掉尚未完成的缺口');
    assert(report.includes('=SUM(A1:A2) 计算结果与页面一致'));
    assert(!report.includes('尚未开始的项目（来源：第5段）→ 未发现问题'), '未执行不能写成未发现问题');
    const sources = bundle.files['delivery/project-sources.md'];
    assert(sources.includes('测试要求.xlsx'));
    assert(sources.includes('rev-1'));
  });

  await test('确认导出只打包预览时的不可变文件集，不重新读取已变化的材料', () => {
    const { run, checks } = prepare('pd-immutable');
    const first = buildProjectDeliveryFiles(store, 'pd-immutable', run.runId);
    const archiveFirst = zipProjectDelivery(store, 'pd-immutable', run.runId, first).archive;
    assert(!first.files['delivery/project-report.md'].includes('MUTATED_AFTER_PREVIEW'));
    recordProjectCheck(store, 'pd-immutable', run.runId, checks[0].checkId, {
      executionState: 'ended', verdict: 'issue', checkedContent: 'MUTATED_AFTER_PREVIEW',
    });
    const second = buildProjectDeliveryFiles(store, 'pd-immutable', run.runId);
    assert(second.files['delivery/project-report.md'].includes('MUTATED_AFTER_PREVIEW'));
    const archiveAgain = zipProjectDelivery(store, 'pd-immutable', run.runId, first).archive;
    assert.deepEqual(archiveAgain, archiveFirst);
  });

  await test('导出表格按文本，公式前缀不会在 Excel 中执行', () => {
    const { run } = prepare('pd-tsv');
    const bundle = buildProjectDeliveryFiles(store, 'pd-tsv', run.runId);
    const tsv = bundle.files['delivery/project-checks.tsv'];
    assert(tsv.includes("'=SUM(A1:A2)"), '以 = 开头的说明必须加文本前缀');
    assert(!tsv.includes('\t=SUM(A1:A2)'), '不能让 Excel 直接当公式');
    const zip = zipProjectDelivery(store, 'pd-tsv', run.runId);
    assert.equal(zip.archive.subarray(0, 4).toString('latin1'), 'PK\u0003\u0004');
  });

  await test('project.status / project.export 与导出读取同一事实', async () => {
    const { run } = prepare('pd-rpc');
    const status = await dispatch(ctx, store, 'project.status', { sessionId: 'pd-rpc' });
    assert.equal(status.ok, true);
    assert.equal(status.run.runId, run.runId);
    assert.equal(status.counts.total, 4);
    const detail = await dispatch(ctx, store, 'project.check-detail', { sessionId: 'pd-rpc', checkId: status.checks[0].checkId });
    assert.equal(detail.ok, true);
    assert.equal(detail.check.verdict, 'issue');
    const exported = await dispatch(ctx, store, 'project.export', { sessionId: 'pd-rpc' });
    assert.equal(exported.ok, true);
    assert.equal(exported.counts.total, status.counts.total);
    assert.equal(exported.counts.issue, status.counts.issue);
    assert(Buffer.from(exported.archive, 'base64').subarray(0, 4).toString('latin1') === 'PK\u0003\u0004');
    const taskStatus = await dispatch(ctx, store, 'task.status', { sessionId: 'pd-rpc' });
    assert.equal(taskStatus.ok, true, taskStatus.error);
    assert.equal(taskStatus.policy.scenario, 'project', 'task.status 必须向项目面板透传 scenario');
  });

  await test('project.export previews scope and rejects a stale confirmation before writing the archive', async () => {
    const { run, checks } = prepare('pd-preview');
    const preview = await dispatch(ctx, store, 'project.export', {
      sessionId: 'pd-preview', runId: run.runId, preview: true,
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.archive, null);
    assert.match(preview.snapshot, /^[a-f0-9]{64}$/);
    assert(preview.fileIndex.length > 0);
    const downloaded = await dispatch(ctx, store, 'project.export', {
      sessionId: 'pd-preview', runId: run.runId, expectedSnapshot: preview.snapshot,
    });
    assert.equal(downloaded.ok, true);
    assert.equal(Buffer.from(downloaded.archive, 'base64').subarray(0, 4).toString('latin1'), 'PK\u0003\u0004');
    defineProjectChecks(store, 'pd-preview', run.runId, [
      { checkId: 'new-after-preview', requirement: 'changed after preview' },
    ]);
    await assert.rejects(dispatch(ctx, store, 'project.export', {
      sessionId: 'pd-preview', runId: run.runId, expectedSnapshot: preview.snapshot,
    }), /项目导出内容已变化/);
  });

  await test('后续成功动作不再沿用旧原生失败，停止运行不再显示正在执行', async () => {
    const sid = 'pd-view-state';
    startTaskPolicy(store, sid, { scenario: 'project', question: '视图状态', budget: { minutes: 10 } });
    const created = createProjectRun(store, sid, { question: '视图状态' });
    const run = transitionProjectRun(store, sid, created.runId, 'running', created.controlRev);
    const [check] = defineProjectChecks(store, sid, run.runId, [{ checkId: 'recovered', requirement: '先失败后成功' }]);

    const failed = beginProjectAction(store, sid, run.runId, check.checkId, {});
    finishProjectAction(store, sid, run.runId, failed.action.actionId, { executionState: 'failed', error: '第一次读取失败' });
    const completed = beginProjectAction(store, sid, run.runId, check.checkId, {});
    finishProjectAction(store, sid, run.runId, completed.action.actionId, { executionState: 'completed', evidenceRef: 'evidence-after-failure' });
    recordProjectCheck(store, sid, run.runId, check.checkId, {
      executionState: 'ended', verdict: 'blocked', gaps: '原生工具执行失败；程序已保存原始结果，需处理后再判断。',
    });

    const recovered = await dispatch(ctx, store, 'project.status', { sessionId: sid });
    assert.equal(recovered.checks[0].displayResult, '待核对');
    assert.equal(recovered.checks[0].viewVerdict, 'needs_check');
    assert.equal(recovered.counts.blocked, 0);
    assert.equal(recovered.counts.unverified, 1);
    assert.match(recovered.checks[0].displayNotes, /历史失败动作 1 项已保留/);

    const [remaining] = defineProjectChecks(store, sid, run.runId, [{ checkId: 'interrupted', requirement: '停止中的检查' }]);
    beginProjectAction(store, sid, run.runId, remaining.checkId, {});
    setProjectRunState(store, sid, run.runId, 'cancelled', readProjectRun(store, sid, run.runId).controlRev, {
      blocker: { code: 'cancelled', reason: '用户停止' },
    });
    const stopped = await dispatch(ctx, store, 'project.status', { sessionId: sid });
    const interrupted = stopped.checks.find(item => item.checkId === 'interrupted');
    assert.equal(interrupted.displayResult, '已停止');
    assert.equal(interrupted.viewExecutionState, 'paused');
    assert.equal(stopped.counts.inProgress, 0);
    assert.equal(stopped.counts.interrupted, 1);

    const exported = buildProjectDeliveryFiles(store, sid, run.runId);
    const report = exported.files['delivery/project-report.md'];
    assert.match(report, /先失败后成功[^\n]*→ 待核对/);
    assert.match(report, /历史失败动作 1 项已保留/);
    assert.match(report, /停止中的检查[^\n]*→ 已停止/);
  });

  await test('project.start 幂等，pause / resume / stop 状态一致', async () => {
    const started = await dispatch(ctx, store, 'project.start', { sessionId: 'pd-start', policy: { question: '按文档测试', allowTargetNetwork: false, budget: { minutes: 30 } } });
    assert.equal(started.ok, true);
    assert.equal(started.existing, false);
    const again = await dispatch(ctx, store, 'project.start', { sessionId: 'pd-start', policy: { question: '另一个窗口再次开始' } });
    assert.equal(again.existing, true);
    assert.equal(again.run.runId, started.run.runId);
    const running = transitionProjectRun(store, 'pd-start', started.run.runId, 'running', started.run.controlRev);
    const paused = await dispatch(ctx, store, 'project.pause', { sessionId: 'pd-start', runId: running.runId });
    assert.equal(paused.run.state, 'paused');
    const resumed = await dispatch(ctx, store, 'project.resume', { sessionId: 'pd-start', runId: running.runId });
    assert.equal(resumed.run.state, 'preparing');
    const runningAgain = transitionProjectRun(store, 'pd-start', running.runId, 'running', resumed.run.controlRev);
    const spent = readTaskPolicy(store, 'pd-start');
    writeTaskPolicy(store, 'pd-start', { ...spent, used: { ...spent.used, toolCalls: 9 } });
    const stopped = await dispatch(ctx, store, 'project.stop', { sessionId: 'pd-start', runId: runningAgain.runId });
    assert.equal(stopped.run.state, 'cancelled');
    assert.equal(readProjectRun(store, 'pd-start', runningAgain.runId).state, 'cancelled');
    const stoppedStatus = await dispatch(ctx, store, 'project.status', { sessionId: 'pd-start' });
    assert.equal(stoppedStatus.configured, true, '停止后页面仍可查看已保存的项目');
    assert.equal(stoppedStatus.run.runId, runningAgain.runId);
    const restarted = await dispatch(ctx, store, 'project.start', { sessionId: 'pd-start', policy: { question: '第二轮按文档测试', allowTargetNetwork: false, budget: { minutes: 30 } } });
    assert.equal(restarted.ok, true, restarted.error);
    assert.equal(restarted.existing, false, '结束后的再次开始必须建立新运行');
    assert.notEqual(restarted.run.runId, stopped.run.runId);
    assert.equal(readProjectRun(store, 'pd-start', runningAgain.runId).state, 'cancelled', '旧运行必须保留');
    assert.equal(readTaskPolicy(store, 'pd-start').question, '第二轮按文档测试');
    const newPolicy = readTaskPolicy(store, 'pd-start');
    assert(newPolicy.startedAt > spent.startedAt, '新 run 使用新的计量轮次');
    assert(newPolicy.policyRev > spent.policyRev, '新轮次修订号继续递增');
    assert.equal(newPolicy.used.toolCalls, 0, '新 run 不继承旧轮已耗用额度');
    assert.equal(newPolicy.cancelled, false);
    assert.equal(newPolicy.projectRunId, restarted.run.runId);
    const archived = store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?').get('pd-start', spent.startedAt);
    assert.equal(JSON.parse(archived.record).used.toolCalls, 9, '旧用量留在旧轮次，不被擦除');
    const historical = await dispatch(ctx, store, 'project.status', { sessionId: 'pd-start', runId: runningAgain.runId });
    assert.equal(historical.run.runId, runningAgain.runId, '明确指定历史运行时不能返回另一个活动运行');
  });

  await test('项目导出遮蔽合成凭据并保留业务内容', async () => {
    const sid = 'pd-redact';
    startTaskPolicy(store, sid, { scenario: 'project', question: '导出脱敏', budget: { minutes: 10 } });
    const created = createProjectRun(store, sid, { question: '导出脱敏' });
    const run = transitionProjectRun(store, sid, created.runId, 'running', created.controlRev);
    const [check] = defineProjectChecks(store, sid, run.runId, [{ checkId: 'redact', requirement: '检查合成凭据展示' }]);
    recordObservedProjectCheck(store, sid, run.runId, check.checkId, {
      executionState: 'ended', verdict: 'not_found',
      checkedContent: 'password=SYNTHETIC_PASSWORD access_token=SYNTHETIC_TOKEN business=VISIBLE_BUSINESS_VALUE',
    });
    const files = buildProjectDeliveryFiles(store, sid, run.runId).files;
    const combined = Object.values(files).join('\n');
    assert(!combined.includes('SYNTHETIC_PASSWORD'));
    assert(!combined.includes('SYNTHETIC_TOKEN'));
    assert(combined.includes('VISIBLE_BUSINESS_VALUE'));
  });

  await test('历史导出严格使用所选运行快照并带离线动作材料', async () => {
    const { run } = prepare('pd-snapshot');
    const [extra] = defineProjectChecks(store, 'pd-snapshot', run.runId, [{ checkId: 'snapshot-action', requirement: '快照动作证据' }]);
    recordObservedProjectCheck(store, 'pd-snapshot', run.runId, extra.checkId, {
      executionState: 'ended', verdict: 'not_found', checkedContent: '动作实际返回合成响应',
    }, { body: 'SAKER_SNAPSHOT_EVIDENCE' });
    upsertProjectSource(store, 'pd-snapshot', {
      sourceId: 'doc-1', sourceRevision: 'rev-2', displayName: '新版本要求.xlsx', kind: 'xlsx', parseState: 'ready',
      sections: [{ sectionId: 'sheet-1-row-1', text: '不应进入旧运行导出' }],
    });
    const bundle = buildProjectDeliveryFiles(store, 'pd-snapshot', run.runId);
    assert(!bundle.files['delivery/project-sources.md'].includes('新版本要求.xlsx'));
    assert(bundle.files['delivery/sources/doc-1-rev-1.md'].includes('员工只能查看自己的资料'));
    const actionFiles = Object.keys(bundle.files).filter(file => file.startsWith('delivery/evidence/actions/'));
    assert(actionFiles.length >= 1, JSON.stringify(Object.keys(bundle.files)));
    assert(actionFiles.some(file => bundle.files[file].includes('SAKER_SNAPSHOT_EVIDENCE')));
    const manifest = JSON.parse(bundle.files['delivery/manifest.json']);
    assert.equal(manifest.sourceSnapshot[0].sourceRevision, 'rev-1');
  });

  await test('project.status returns a bounded 50-item page for a 10000-check run', async () => {
    const sid = 'pd-scale'
    startTaskPolicy(store, sid, { scenario: 'project', question: 'scale', budget: { minutes: 30 } })
    const run = createProjectRun(store, sid, { question: 'scale' })
    const at = new Date().toISOString()
    store.db.exec('BEGIN IMMEDIATE')
    try {
      const insert = store.db.prepare('INSERT INTO project_checks(session_id,run_id,check_id,check_revision,record,updated_at) VALUES(?,?,?,?,?,?)')
      for (let index = 0; index < 10000; index += 1) {
        const checkId = 'scale-' + index
        insert.run(sid, run.runId, checkId, 1, JSON.stringify({ sessionId: sid, runId: run.runId, checkId, checkRevision: 1,
          requirement: 'Requirement ' + index, order: index, executionState: 'pending', verdict: '', checkedContent: '', gaps: '',
          findingRefs: [], actionRefs: [], evidenceRefs: [], createdAt: at, updatedAt: at }), at)
      }
      store.db.exec('COMMIT')
    } catch (error) { store.db.exec('ROLLBACK'); throw error }
    const page = await dispatch(ctx, store, 'project.status', { sessionId: sid, runId: run.runId, checkOffset: 0, checkLimit: 50 })
    assert.equal(page.ok, true)
    assert.equal(page.checks.length, 50)
    assert.equal(page.checkTotal, 10000)
    assert.equal(page.nextCheckOffset, 50)
    assert.equal(page.counts.total, 10000)
  })
} finally {
  store.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
}

console.log(failed ? failed + ' failed' : 'all passed');
if (failed) process.exitCode = 1;
