import './test-home-isolation.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { openStore } from '../plugins/dsh-redteam-results/lib/store.js';
import { settingsView, saveTaskSettings, readSettingsRequest, recordKnowledgeAccess } from '../plugins/dsh-redteam-results/lib/task-settings.js';
import { referenceSearchForSession, referenceReadForSession, dispatch } from '../plugins/dsh-redteam-results/lib/index.js';
import { chooseTaskMode, startTaskPolicy, readTaskPolicy } from '../plugins/dsh-redteam-results/lib/task-policy.js';
import { pauseRootForNativeStop } from '../plugins/dsh-redteam-results/lib/native-stop.js';
import { hostWorkerLimitInfo } from '../plugins/dsh-redteam-results/lib/site-workers.js';
import { captureTaskCost, taskCostOverview } from '../plugins/dsh-redteam-results/lib/task-cost.js';
import { saveChatDefaults, chatDefaults } from '../plugins/dsh-redteam-results/lib/chat-setup.js';
import { writeSceneContext, setCompetitionKnowledge } from '../plugins/dsh-redteam-results/lib/scene-context.js';
import { sakerNoticeSource, isHumanUserMessage } from '../plugins/dsh-redteam-results/lib/task-policy.js';

const host = { maxWorkers: 8, modelAdmission: true, tokens: true };
let failed = 0;
async function test(name, work) {
  try { await work(); console.log('ok   ' + name); }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + (error.stack || error)); }
}
function save(store, id, patch, requestId) {
  const view = settingsView(store, id, { host });
  return saveTaskSettings(store, id, {
    requestId: requestId || ('req-' + Math.random().toString(36).slice(2)),
    expected: { settingsRevision: view.settingsRevision, sceneRevision: view.sceneRevision, roundId: view.roundId },
    patch,
  }, host);
}
function desktopCtx(sessionId, { agentStatus = 'idle', cancel, hostWorkers = 8 } = {}) {
  const session = { id: sessionId, header: { agentPreset: 'pentest' }, mode: 'pentest' };
  const agent = { status: agentStatus, session, followup() {}, cancel: cancel || (() => {}) };
  const ctx = {
    sessions: { get: id => id === sessionId ? session : null },
    agents: { get: id => id === sessionId ? agent : null },
    tools: { guard() {}, register() {} },
    logger: { warn() {} }, on() {}, effect() {}, systemPrompt: { section() {} }, get() {},
  };
  if (hostWorkers !== null) ctx.subagents = { config: { maxActiveSubagents: { get: () => hostWorkers } } };
  return { ctx, agent, session };
}

await test('R1 fresh knowledge is available but unset, explicit off blocks reads and preserves strategy', async () => {
  const store = openStore(':memory:');
  try {
    let view = settingsView(store, 'r1', { host });
    assert.equal(view.effective.knowledge.available, true);
    assert.equal(view.effective.knowledge.enabled, false);
    assert.equal(view.effective.knowledge.state, 'unset');
    assert.equal(view.effective.knowledge.needsConfirmation, true);
    const blocked = await referenceSearchForSession({}, store, 'r1', { query: 'needle' });
    assert.equal(blocked.code, 'knowledge_disabled');
    const blockedRead = await referenceReadForSession({}, store, 'r1', { ref: 'k:1' });
    assert.equal(blockedRead.code, 'knowledge_disabled');
    assert.equal(settingsView(store, 'r1', { host }).effective.knowledge.read.model.status, 'blocked');

    let saved = save(store, 'r1', { knowledge: { enabled: true, strategy: 'knowledge-first' } }, 'r1-on');
    assert.equal(saved.settingsView.effective.knowledge.enabled, true);
    assert.equal(saved.settingsView.effective.knowledge.state, 'on');
    assert.equal(saved.settingsView.effective.knowledge.explicit, true);
    saved = save(store, 'r1', { knowledge: { enabled: false } }, 'r1-off');
    assert.equal(saved.settingsView.effective.knowledge.enabled, false);
    assert.equal(saved.settingsView.effective.knowledge.state, 'off');
    assert.equal(saved.settingsView.effective.knowledge.strategy, 'knowledge-first');
    saved = save(store, 'r1', { reporting: 'notable' }, 'r1-unrelated');
    assert.equal(saved.settingsView.effective.knowledge.enabled, false);
    assert.equal(saved.settingsView.effective.knowledge.state, 'off');
    assert.equal(saved.settingsView.effective.knowledge.strategy, 'knowledge-first');

    save(store, 'r1-host', { knowledge: { enabled: true } }, 'r1-host-on');
    const denied = settingsView(store, 'r1-host', { host: { ...host, knowledgeAllowed: false } });
    assert.equal(denied.effective.knowledge.enabled, false);
    assert.equal(denied.effective.knowledge.globalAllowed, false);
    assert.match(denied.effective.knowledge.warning, /全局限制/);
    const mismatch = settingsView(store, 'r1-host', { host: { ...host, knowledgeAllowed: false } });
    assert.equal(mismatch.effective.knowledge.enabled, false);
  } finally { store.close(); }
});

await test('R1 legacy defaults, explicit legacy off, corruption and competition scene are distinguished', () => {
  const store = openStore(':memory:');
  try {
    const insert = store.db.prepare(`INSERT INTO task_settings_meta
      (session_id,root_session_id,revision,round_sequence,knowledge_revision,knowledge_enabled,reference_strategy,schema_version,updated_at)
      VALUES(?,?,0,0,?,?,?,1,?)`);
    const at = new Date().toISOString();
    insert.run('legacy-default', 'legacy-default', 0, 0, 'web-first', at);
    insert.run('legacy-on', 'legacy-on', 1, 1, 'web-first', at);
    insert.run('legacy-off', 'legacy-off', 1, 0, 'web-first', at);
    insert.run('corrupt-meta', 'corrupt-meta', 1, 2, 'web-first', at);
    for (const [id, state, enabled, confirmation] of [
      ['legacy-default', 'legacy-default', false, true],
      ['legacy-on', 'legacy-on', false, true],
      ['legacy-off', 'legacy-off', false, false],
      ['corrupt-meta', 'corrupt', false, true],
    ]) {
      const knowledge = settingsView(store, id, { host }).effective.knowledge;
      assert.equal(knowledge.state, state, id);
      assert.equal(knowledge.enabled, enabled, id);
      assert.equal(knowledge.needsConfirmation, confirmation, id);
    }
    assert.equal(settingsView(store, 'corrupt-meta', { host }).effective.knowledge.corrupt, true);

    const scene = writeSceneContext(store, 'legacy-comp', 'competition', { presetId: 'ctf-solver' });
    store.db.prepare(`UPDATE task_settings_meta SET knowledge_revision=0, knowledge_enabled=0,
      knowledge_state='', knowledge_source='', knowledge_schema_version=0 WHERE session_id=?`).run('legacy-comp');
    const sceneRow = store.db.prepare('SELECT record FROM scene_contexts WHERE session_id=?').get('legacy-comp');
    store.db.prepare('UPDATE scene_contexts SET record=? WHERE session_id=?')
      .run(JSON.stringify({ ...JSON.parse(sceneRow.record), knowledgeEnabled: true }), 'legacy-comp');
    let comp = settingsView(store, 'legacy-comp', { host, sceneId: 'competition' }).effective.knowledge;
    assert.equal(comp.state, 'legacy-competition');
    assert.equal(comp.enabled, false);
    assert.equal(comp.strategy, 'knowledge-only');
    const enabledScene = setCompetitionKnowledge(store, 'legacy-comp', true, { expectedRevision: 1 });
    assert.equal(enabledScene.knowledgeEnabled, true);
    comp = settingsView(store, 'legacy-comp', { host, sceneId: 'competition' }).effective.knowledge;
    assert.equal(comp.state, 'on');
    assert.equal(comp.enabled, true);
  } finally { store.close(); }
});

await test('R2 missing or zero host capacity is not permission and explicit zero survives mode switching', async () => {
  const store = openStore(':memory:');
  try {
    assert.equal(hostWorkerLimitInfo({}).known, false);
    assert.equal(hostWorkerLimitInfo({}).limit, 0);
    assert.equal(hostWorkerLimitInfo({ get: name => name === 'subagents' ? { config: { maxActiveSubagents: { get: () => 0 } } } : undefined }).limit, 0);
    const viewed = settingsView(store, 'w', { host: {} });
    assert.equal(viewed.capabilities.workersKnown, false);
    assert.equal(viewed.capabilities.limits.workers, 0);
    assert.equal(viewed.capabilities.supports.workers, false);

    chooseTaskMode(store, 'zero-draft', 'regular', { workers: 0, interaction: 'auto' });
    let result = save(store, 'zero-draft', { executionMode: 'collaborative' }, 'zero-draft-mode');
    assert.equal(result.settingsView.effective.workers, 0);
    chooseTaskMode(store, 'zero-task', 'regular', { workers: 0, interaction: 'auto' });
    startTaskPolicy(store, 'zero-task', { mode: 'regular', budget: { toolCalls: 5, workers: 0 } });
    result = save(store, 'zero-task', { executionMode: 'collaborative' }, 'zero-task-mode');
    assert.equal(readTaskPolicy(store, 'zero-task').workerLimit, 0);
    assert.equal(readTaskPolicy(store, 'zero-task').executionMode, 'collaborative');

    const unknown = desktopCtx('unknown-host', { hostWorkers: null });
    await assert.rejects(dispatch(unknown.ctx, store, 'task.start', {
      sessionId: 'unknown-host', policy: { mode: 'regular', budget: { workers: 1, toolCalls: 2 } },
    }), /未读取到/);
    assert.equal(readTaskPolicy(store, 'unknown-host'), null);
    const zeroHost = desktopCtx('zero-host', { hostWorkers: 0 });
    await assert.rejects(dispatch(zeroHost.ctx, store, 'task.start', {
      sessionId: 'zero-host', policy: { mode: 'regular', budget: { workers: 1, toolCalls: 2 } },
    }), /上限为 0/);
  } finally { store.close(); }
});

await test('R2 stop first reports stopping, failure stays unconfirmed, and idle confirmation persists', async () => {
  const store = openStore(':memory:');
  try {
    let rejectCancel;
    const cancelPromise = new Promise((resolve, reject) => { rejectCancel = reject; });
    const fx = desktopCtx('stop-state', { agentStatus: 'running', cancel: () => cancelPromise });
    chooseTaskMode(store, 'stop-state', 'regular', { workers: 0, interaction: 'auto' });
    startTaskPolicy(store, 'stop-state', { mode: 'regular', budget: { toolCalls: 5, workers: 0 } });
    const first = await dispatch(fx.ctx, store, 'task.cancel', { sessionId: 'stop-state' });
    assert.equal(first.stopState.requested, true);
    assert.equal(first.stopState.state, 'stopping');
    assert.equal(first.stopState.source, 'desktop-user-stop');
    rejectCancel(new Error('cancel denied'));
    await Promise.resolve(); await Promise.resolve();
    const failedStop = await dispatch(fx.ctx, store, 'task.status', { sessionId: 'stop-state' });
    assert.equal(failedStop.stopState.state, 'unconfirmed');
    assert.equal(failedStop.stopState.label, '停止待确认');
    fx.agent.status = 'idle';
    const confirmed = await dispatch(fx.ctx, store, 'task.status', { sessionId: 'stop-state' });
    assert.equal(confirmed.stopState.state, 'stopped');
    assert.equal(confirmed.stopState.label, '已停止');
    assert(Number(readTaskPolicy(store, 'stop-state').stopConfirmedAt) > 0);

    chooseTaskMode(store, 'official-stop', 'regular', { workers: 0, interaction: 'auto' });
    startTaskPolicy(store, 'official-stop', { mode: 'regular', budget: { toolCalls: 5, workers: 0 } });
    const paused = pauseRootForNativeStop(store, 'official-stop');
    assert.equal(paused.stopRequest.source, 'host-user-stop');
    const official = await dispatch(desktopCtx('official-stop').ctx, store, 'task.status', { sessionId: 'official-stop' });
    assert.equal(official.stopState.source, 'host-user-stop');
    assert.equal(official.stopState.sourceLabel, '官方停止');
  } finally { store.close(); }
});

await test('R4 defaults merge by field and lost setting responses re-read current state without retrying', () => {
  const store = openStore(':memory:');
  try {
    saveChatDefaults(store, { workers: 0, interaction: 'auto', reporting: 'end', explain: false,
      executionMode: 'normal', content: [] });
    saveChatDefaults(store, { reporting: 'step' });
    let defaults = chatDefaults(store);
    assert.equal(defaults.workers, 0);
    assert.equal(defaults.interaction, 'auto');
    assert.equal(defaults.reporting, 'step');
    assert.deepEqual(defaults.content, []);
    saveChatDefaults(store, { workerModel: { provider: 'fixture', model: 'fixture-model' } });
    saveChatDefaults(store, { explain: true });
    defaults = chatDefaults(store);
    assert.deepEqual(defaults.workerModel, { provider: 'fixture', model: 'fixture-model' });
    assert.equal(defaults.content.length, 0);

    let view = settingsView(store, 'readback', { host });
    const first = saveTaskSettings(store, 'readback', { requestId: 'lost-a',
      expected: { settingsRevision: view.settingsRevision, sceneRevision: view.sceneRevision, roundId: view.roundId },
      patch: { reporting: 'notable' } }, host);
    view = settingsView(store, 'readback', { host });
    saveTaskSettings(store, 'readback', { requestId: 'lost-b',
      expected: { settingsRevision: view.settingsRevision, sceneRevision: view.sceneRevision, roundId: view.roundId },
      patch: { reporting: 'step' } }, host);
    const recovered = readSettingsRequest(store, 'readback', 'lost-a', host);
    assert.equal(recovered.settingsView.effective.reporting, 'step');
    assert.equal(recovered.committedSettingsView.effective.reporting, 'notable');
    assert.equal(recovered.currentMatchesSaved, false);
    assert.equal(first.settingsView.effective.reporting, 'notable');
    const pruned = readSettingsRequest(store, 'readback', 'trimmed-away', host);
    assert.equal(pruned.status, 'pruned');
    assert.equal(pruned.retryAllowed, false);
    assert.match(pruned.message, /待核对/);
  } finally { store.close(); }
});

await test('R5 current-round and session cost are separate, duplicate events dedupe, and unknown billing stays unknown', async () => {
  const store = openStore(':memory:');
  try {
    chooseTaskMode(store, 'cost', 'regular', { workers: 0 });
    startTaskPolicy(store, 'cost', { mode: 'regular', budget: { toolCalls: 10, workers: 0 } });
    const startedAt = readTaskPolicy(store, 'cost').startedAt;
    const insert = store.db.prepare('INSERT INTO task_cost_events(session_id,seq,at,kind,record) VALUES(?,?,?,?,?)');
    const message = (tokens, turn = 1) => JSON.stringify({ inputTokens: Math.floor(tokens * 0.7),
      outputTokens: tokens - Math.floor(tokens * 0.7), cacheReadTokens: 0, cacheWriteTokens: 0,
      totalTokens: tokens, callState: 'returned', turn, text: 'fixture' });
    insert.run('cost', 1, startedAt - 2000, 'assistant/message', message(15, 0));
    insert.run('cost', 2, startedAt - 1000, 'assistant/message', message(15, 0));
    insert.run('cost', 3, startedAt + 1000, 'assistant/message', message(7, 1));
    const replay = { seq: 3, time: startedAt + 1000, type: 'assistant/message', data: {
      usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
      message: { id: 'm3', content: [{ type: 'text', text: 'fixture' }] },
    } };
    captureTaskCost(store, { id: 'cost' }, replay);
    captureTaskCost(store, { id: 'cost' }, replay);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_cost_events WHERE session_id=? AND seq=3').get('cost').n, 1);
    assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM task_cost_events WHERE session_id=? AND seq=?').get('cost', 3).n, 1);

    captureTaskCost(store, { id: 'cost' }, { seq: 10, time: startedAt + 1500, type: 'tool/call',
      data: { callId: 'mcp-1', name: 'mcp_call', arguments: '{"server":"burp"}' } });
    captureTaskCost(store, { id: 'cost' }, { seq: 11, time: startedAt + 1501, type: 'tool/result',
      data: { message: { toolCallId: 'mcp-1', name: 'mcp_call', content: [{ type: 'text', text: 'ok' }] } } });
    recordKnowledgeAccess(store, 'cost', { channel: 'model', kind: 'search', outcome: 'returned' });

    const sessionCost = taskCostOverview({}, store, 'cost');
    const roundCost = taskCostOverview({}, store, 'cost', startedAt);
    assert.equal(roundCost.modelCalls, 1);
    assert.equal(roundCost.totalTokens, 7);
    assert.equal(sessionCost.modelCalls, 3);
    assert.equal(sessionCost.totalTokens, 37);
    assert.equal(sessionCost.billing.status, 'unknown');
    assert.equal(sessionCost.usageBreakdown.providerInclusionVerified, false);
    assert.equal(sessionCost.toolUsage.mcpServers[0].server, 'burp');
    assert.equal(sessionCost.toolUsage.mcpServers[0].status, 'unknown');

    const usage = await dispatch(desktopCtx('cost').ctx, store, 'usage.get', { sessionId: 'cost' });
    assert.equal(usage.costBasis, 'current-round-and-session');
    assert.equal(usage.roundCost.modelCalls, 1);
    assert.equal(usage.roundCost.totalTokens, 7);
    assert.equal(usage.sessionCost.modelCalls, 3);
    assert.equal(usage.sessionCost.totalTokens, 37);
    assert.equal(usage.layers.knowledge.referenced, null);
    assert.equal(usage.layers.knowledge.called >= 1, true);
    assert.equal(usage.layers.tools.referenced, null);
    assert.equal(usage.layers.mcp.status, 'unknown');
    assert.equal(usage.layers.mcp.servers[0].server, 'burp');
    assert.equal(usage.layers.mcp.servers[0].status, 'unknown');
  } finally { store.close(); }
});

await test('R6 programmatic continuations are non-human notices and source files no longer forge user messages', () => {
  const notice = sakerNoticeSource('自动继续');
  assert.equal(notice.kind, 'Saker 任务状态');
  assert.equal(notice.form, 'notice');
  assert.equal(isHumanUserMessage({ id: 'saker-auto-1', source: notice }), false);
  assert.equal(isHumanUserMessage({ id: 'saker-user-1', source: { kind: 'user' } }), false);
  assert.equal(isHumanUserMessage({ id: 'human-1', source: { kind: 'user' } }), true);
  const indexSource = fs.readFileSync(new URL('../plugins/dsh-redteam-results/lib/index.js', import.meta.url), 'utf8');
  const policySource = fs.readFileSync(new URL('../plugins/dsh-redteam-results/lib/task-policy.js', import.meta.url), 'utf8');
  assert(!/source:\s*\{\s*kind:\s*['"]user['"]\s*\}/.test(indexSource));
  assert(!/source:\s*\{\s*kind:\s*['"]user['"]\s*\}/.test(policySource));
  assert(indexSource.includes('sakerNoticeSource('));
  assert(policySource.includes('sakerNoticeSource('));
});

console.log(failed ? `\n${failed} R1-R6 checks failed` : '\nR1-R6 settings integrity checks passed');
process.exitCode = failed ? 1 : 0;
