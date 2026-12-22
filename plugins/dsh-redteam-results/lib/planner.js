// Deterministic Planner / Reconciler state for the internal single-task role
// architecture. This module never calls a model and never mutates global goals.
import { createHash, randomUUID } from 'node:crypto';
import { readTaskContext } from './task-context.js';
import { writeTaskPolicy, bumpSettingsRevision, taskEvent, taskTransaction } from './task-policy-record.js';
import { normalizeTaskScope, taskScopeAllowsAsset, isLocalToolingUrl } from './task-scope.js';

export const PLANNER_TASK_STATUSES = Object.freeze([
  'queued', 'planned', 'leased', 'running', 'settling',
  'succeeded', 'blocked', 'failed', 'refuted', 'settled-with-gap', 'cancelled',
]);
export const PLANNER_WORKER_SCHEMA = `
CREATE TABLE IF NOT EXISTS planner_tasks (
 session_id TEXT NOT NULL, task_id TEXT NOT NULL, revision INTEGER NOT NULL,
 status TEXT NOT NULL, record TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id, task_id)
);
CREATE INDEX IF NOT EXISTS idx_planner_tasks_session_status ON planner_tasks(session_id, status);
CREATE TABLE IF NOT EXISTS worker_receipts (
 session_id TEXT NOT NULL, task_id TEXT NOT NULL, receipt_id TEXT NOT NULL,
 task_revision INTEGER NOT NULL, record TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(session_id, task_id, receipt_id)
);
CREATE INDEX IF NOT EXISTS idx_worker_receipts_task ON worker_receipts(session_id, task_id, created_at);
CREATE TABLE IF NOT EXISTS planner_coverage (
 session_id TEXT NOT NULL, target_id TEXT NOT NULL, direction_id TEXT NOT NULL, module_id TEXT NOT NULL,
 state TEXT NOT NULL, evidence_count INTEGER NOT NULL DEFAULT 0, last_task_id TEXT NOT NULL DEFAULT '',
 record TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id, target_id, direction_id, module_id)
);
CREATE TABLE IF NOT EXISTS planner_targets (
 session_id TEXT NOT NULL, target_id TEXT NOT NULL, target TEXT NOT NULL DEFAULT '',
 state TEXT NOT NULL DEFAULT 'queued', reason TEXT NOT NULL DEFAULT '',
 attempts INTEGER NOT NULL DEFAULT 0, record TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id, target_id)
);
CREATE TABLE IF NOT EXISTS planner_state (
 session_id TEXT PRIMARY KEY, record TEXT NOT NULL, updated_at TEXT NOT NULL
);
`;
export const TERMINAL_TASK_STATUSES = Object.freeze(['succeeded', 'blocked', 'failed', 'refuted', 'settled-with-gap', 'cancelled']);
export const OPEN_TASK_STATUSES = Object.freeze(['queued', 'planned', 'leased', 'running', 'settling']);
export const HIGH_VALUE_MODULES = Object.freeze([
  'js-analysis', 'api-schema-analysis', 'identity-compare', 'api-contract-test', 'injection-test',
]);
export const LAST_RESORT_MODULES = Object.freeze(['surface-discovery', 'asset-discovery', 'subdomain-discovery']);
export const RECOVERY_MODULES = Object.freeze([
  'asset-discovery', 'subdomain-discovery', 'surface-discovery', 'targeted-verify',
  'api-schema-analysis', 'identity-compare', 'injection-test', 'api-contract-test',
]);
const RECOVERY_MODULE_SET = new Set(RECOVERY_MODULES);
export const MODULE_SPECS = Object.freeze({
  'evidence-review': {
    kind: 'evidence-review',
    objective: '补齐当前发现缺失的证据链并独立复核。',
    expectedSignal: '新增回执或复核结果关闭至少一个证据缺口，并能绑定到原发现。',
    falsifier: '复核后缺口未减少，或新增材料仍无法绑定到原发现。',
    evidenceRequired: ['execution_receipt', 'request_response', 'control_or_impact', 'independent_review'],
  },
  'js-analysis': {
    kind: 'mechanism',
    objective: '分析当前目标的 JS 入口、接口调用、参数来源和隐藏路由。',
    expectedSignal: '得到可重放的接口、参数、认证条件或隐藏入口线索。',
    falsifier: '分析结果仍只有静态文件名或无法对应真实请求。',
    evidenceRequired: ['source_reference', 'request_or_route', 'parameter_or_auth_fact'],
  },
  'api-schema-analysis': {
    kind: 'mechanism',
    objective: '还原当前目标的 API 资源、方法、参数类型、对象关系与鉴权边界。',
    expectedSignal: '形成可复用的 API 契约和对象/身份边界清单。',
    falsifier: '只能猜测路由名，无法提出可实测的请求或对象差异。',
    evidenceRequired: ['request_response', 'schema_fact', 'object_identity'],
  },
  'identity-compare': {
    kind: 'mechanism',
    objective: '比较匿名、低权限和对象所有者在同一入口上的响应与对象差异。',
    expectedSignal: '得到同端点、同对象、不同身份的受控差异或明确拒绝对照。',
    falsifier: '缺少有效身份对照，或响应差异无法排除缓存、软 404 与共享对象。',
    evidenceRequired: ['normal_control', 'probe_receipt', 'identity_binding', 'object_evidence'],
  },
  'api-contract-test': {
    kind: 'mechanism',
    objective: '核对 API 参数、对象归属、批量读取、写入和权限边界是否与契约一致。',
    expectedSignal: '出现可复现的契约违背、越权对象读取/写入或批量影响证据。',
    falsifier: '所有差异都可由正常业务规则或输入校验解释。',
    evidenceRequired: ['request_response', 'normal_control', 'impact_evidence'],
  },
  'injection-test': {
    kind: 'mechanism',
    objective: '在已确认输入点和可控参数上验证注入、文件边界或服务端执行机理。',
    expectedSignal: '出现与正常输入不同的可重复执行、读取、写入或回连证据。',
    falsifier: '只有版本命中、错误页、WAF 拦截或不可重复的抖动。',
    evidenceRequired: ['controlled_payload_or_input', 'normal_control', 'execution_or_oob_evidence'],
  },
  'targeted-verify': {
    kind: 'verification',
    objective: '针对已有研究方向执行最小可证伪验证并补齐正常对照。',
    expectedSignal: '方向得到支持或反证，且结果绑定到原始请求/回执。',
    falsifier: '验证无法产生新信息，或结果不能与研究方向对应。',
    evidenceRequired: ['normal_control', 'probe_receipt', 'direction_binding'],
  },
  'surface-discovery': {
    kind: 'information-collection',
    objective: '梳理当前目标的入口、路由、参数和身份边界，为高价值机制验证提供输入。',
    expectedSignal: '形成可核对的入口/参数/身份清单，并能指出下一项具体验证。',
    falsifier: '只得到重复域名/标题命中，没有新增可验证入口。',
    evidenceRequired: ['entry_inventory', 'route_or_request', 'identity_or_parameter_fact'],
  },
  'asset-discovery': {
    kind: 'information-collection',
    objective: '在授权范围内发现尚未登记的新资产或入口。',
    expectedSignal: '发现可在当前授权范围核验的新资产，并登记来源。',
    falsifier: '返回的只是已登记资产、研究站点或重复根域。',
    evidenceRequired: ['authorized_source', 'new_asset_or_entry'],
  },
  'subdomain-discovery': {
    kind: 'information-collection',
    objective: '在授权根域下发现新的子域入口并筛选可达资产。',
    expectedSignal: '新增可确认归属的子域及其可达性依据。',
    falsifier: '只有历史结果、通配解析噪声或无法确认归属的子域。',
    evidenceRequired: ['dns_or_source_receipt', 'reachability_or_route', 'scope_binding'],
  },
});

const nowIso = () => new Date().toISOString();
const hash = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex');
const safeText = (value, max = 4000) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const safeJson = value => { try { return value ? JSON.parse(value) : null; } catch { return null; } };
const integer = value => Number.isSafeInteger(value) && value >= 0;

function parsePolicyRow(store, sessionId) {
  const row = store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(sessionId);
  return row ? safeJson(row.record) : null;
}
function normalizePolicy(policy) {
  if (!policy || typeof policy !== 'object') return null;
  return {
    ...policy,
    executionMode: policy.executionMode || (policy.plannerMode === 'internal-deterministic' ? 'collaborative' : 'normal'),
    plannerMode: policy.plannerMode || (policy.executionMode === 'collaborative' ? 'internal-deterministic' : 'off'),
    goalRevision: Number.isSafeInteger(policy.goalRevision) ? policy.goalRevision : 1,
    plannerRevision: Number.isSafeInteger(policy.plannerRevision) ? policy.plannerRevision : 0,
    workerRevision: Number.isSafeInteger(policy.workerRevision) ? policy.workerRevision : 0,
    taskRevision: Number.isSafeInteger(policy.taskRevision) ? policy.taskRevision : 0,
    roleVisibility: policy.roleVisibility || 'summary-only',
  };
}
function policyStopped(policy, now = Date.now()) {
  if (!policy) return true;
  if (policy.cancelled || policy.blocker || policy.modelBudgetBlock) return true;
  if (policy.flow?.phase === 'done') return true;
  if (policy.budget?.deadline !== null && policy.budget?.deadline !== undefined && now >= policy.budget.deadline) return true;
  if (policy.budget?.toolCalls !== null && policy.budget?.toolCalls !== undefined && Number(policy.used?.toolCalls || 0) >= policy.budget.toolCalls) return true;
  return false;
}
function targetIdentity(target) {
  return 'target-' + hash(String(target || '').trim().toLowerCase()).slice(0, 16);
}
function targetKey(target) {
  const raw = String(target || '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    if (!['http:', 'https:'].includes(url.protocol)) return raw.toLowerCase();
    url.hash = '';
    if (url.pathname === '/') url.pathname = '';
    return url.href.replace(/\/$/, '').toLowerCase();
  } catch {
    return raw.toLowerCase().replace(/\/+$/, '');
  }
}
function targetCandidates(policy, context) {
  const raw = [];
  const seen = new Set();
  const add = item => {
    const key = targetKey(item?.target);
    if (!key || seen.has(key) || isLocalToolingUrl(item.target)) return;
    seen.add(key);
    raw.push(item);
  };
  for (const asset of context?.assets || []) {
    if (!asset || asset.inScope === false) continue;
    if (policy && asset.inScope !== true && !taskScopeAllowsAsset(policy, { url: asset.url, host: (() => { try { return new URL(asset.url).hostname; } catch { return ''; } })() })) continue;
    const target = safeText(asset.url || asset.target, 1000);
    if (!target) continue;
    add({ targetId: String(asset.id || targetIdentity(target)), target, label: target, source: 'asset' });
  }
  // Keep authorized scope roots (for example *.example.edu.cn) as discoverable
  // targets even when every concrete asset under that scope is currently
  // blocked. They let the long-lived task switch to new-entry discovery rather
  // than stopping at the first WAF/login wall.
  const terms = [...(policy?.scope?.include || []),
    ...(Array.isArray(policy?.scopeTerms?.include) ? policy.scopeTerms.include.map(item => item.raw || item) : [])];
  for (const value of terms) {
    const target = safeText(value, 1000);
    if (!target || target.includes('$')
      || /^(?:api\.github\.com|github\.com|raw\.githubusercontent\.com|dailycve\.com)/i.test(target.replace(/^https?:\/\//, '').replace(/[\/:].*$/, ''))) continue;
    add({ targetId: targetIdentity(target), target, label: target, source: 'scope-root' });
  }
  if (!raw.length) {
    const targetLines = String(policy?.target || policy?.primaryTarget || '').split(/\r?\n/).map(item => item.trim()).filter(Boolean);
    for (const target of targetLines) {
      if (target.includes('$') || !/^(?:https?:\/\/|[a-z0-9-]+\.)/i.test(target)) continue;
      add({ targetId: targetIdentity(target), target, label: target, source: 'policy-target' });
    }
  }
  return raw.filter(item => {
    const idSeen = seen.has('id:' + item.targetId);
    seen.add('id:' + item.targetId);
    return !idSeen;
  });
}
export function listPlannerTasks(store, sessionId, limit = 100) {
  return store.db.prepare('SELECT record FROM planner_tasks WHERE session_id=? ORDER BY updated_at DESC, rowid DESC LIMIT ?')
    .all(sessionId, Math.max(1, Math.min(500, Number(limit) || 100)))
    .map(row => safeJson(row.record)).filter(Boolean);
}
export function readPlannerTask(store, sessionId, taskId) {
  const row = store.db.prepare('SELECT record FROM planner_tasks WHERE session_id=? AND task_id=?').get(sessionId, String(taskId || ''));
  return row ? safeJson(row.record) : null;
}
export function listWorkerReceipts(store, sessionId, limit = 100) {
  return store.db.prepare('SELECT record FROM worker_receipts WHERE session_id=? ORDER BY created_at DESC, rowid DESC LIMIT ?')
    .all(sessionId, Math.max(1, Math.min(500, Number(limit) || 100)))
    .map(row => safeJson(row.record)).filter(Boolean);
}
export function listPlannerCoverage(store, sessionId) {
  return store.db.prepare('SELECT * FROM planner_coverage WHERE session_id=? ORDER BY updated_at DESC').all(sessionId)
    .map(row => ({ ...safeJson(row.record), sessionId: row.session_id, targetId: row.target_id,
      directionId: row.direction_id, moduleId: row.module_id, state: row.state,
      evidenceCount: Number(row.evidence_count || 0), lastTaskId: row.last_task_id || '', updatedAt: row.updated_at }))
    .filter(row => row.targetId);
}
export function listPlannerTargets(store, sessionId) {
  return store.db.prepare('SELECT record FROM planner_targets WHERE session_id=? ORDER BY rowid').all(sessionId)
    .map(row => safeJson(row.record)).filter(Boolean);
}
function ensurePlannerState(store, sessionId, policy) {
  const row = store.db.prepare('SELECT record FROM planner_state WHERE session_id=?').get(sessionId);
  const state = row ? safeJson(row.record) : null;
  if (!state) {
    const next = { sessionId, goalRevision: policy.goalRevision, createdAt: nowIso(), updatedAt: nowIso() };
    store.db.prepare('INSERT INTO planner_state(session_id,record,updated_at) VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE SET record=excluded.record,updated_at=excluded.updated_at')
      .run(sessionId, JSON.stringify(next), next.updatedAt);
    return next;
  }
  if (Number(state.goalRevision || 0) !== policy.goalRevision) {
    for (const task of listPlannerTasks(store, sessionId, 500)) {
      if (!OPEN_TASK_STATUSES.includes(task.status)) continue;
      const stale = { ...task, status: 'cancelled', staleReason: 'goal-revision-changed', updatedAt: nowIso(), revision: Number(task.revision || 1) + 1 };
      store.db.prepare('INSERT INTO planner_tasks(session_id,task_id,revision,status,record,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(session_id,task_id) DO UPDATE SET revision=excluded.revision,status=excluded.status,record=excluded.record,updated_at=excluded.updated_at')
        .run(sessionId, stale.taskId, stale.revision, stale.status, JSON.stringify(stale), stale.updatedAt);
    }
    const next = { ...state, goalRevision: policy.goalRevision, updatedAt: nowIso() };
    store.db.prepare('UPDATE planner_state SET record=?,updated_at=? WHERE session_id=?').run(JSON.stringify(next), next.updatedAt, sessionId);
    return next;
  }
  return state;
}
function syncTargets(store, sessionId, derived, persisted) {
  const byId = new Map((persisted || []).map(row => [row.targetId, row]));
  const out = [];
  for (const item of derived) {
    const previous = byId.get(item.targetId);
    const terminal = ['blocked', 'exhausted'].includes(previous?.state);
    const record = previous ? { ...previous, target: item.target, label: item.label, updatedAt: nowIso() }
      : { ...item, state: 'queued', reason: '', attempts: 0, blockedReason: '', lastTaskId: '', createdAt: nowIso(), updatedAt: nowIso() };
    out.push(record);
    store.db.prepare('INSERT INTO planner_targets(session_id,target_id,target,state,reason,attempts,record,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(session_id,target_id) DO UPDATE SET target=excluded.target,state=excluded.state,reason=excluded.reason,attempts=excluded.attempts,record=excluded.record,updated_at=excluded.updated_at')
      .run(sessionId, record.targetId, record.target, record.state, record.reason || '', Number(record.attempts || 0), JSON.stringify(record), record.updatedAt);
  }
  return out;
}
function findingGaps(row) {
  const gaps = [];
  if (row.status !== 'verified') gaps.push('result-not-verified');
  let reproduction = null;
  try { reproduction = row.reproduction ? JSON.parse(row.reproduction) : null; } catch { gaps.push('complete-reproduction-missing'); }
  if (!reproduction) gaps.push('complete-reproduction-missing');
  else if (!reproduction.verification || reproduction.verification.status !== 'verified') gaps.push('reproduction-not-executed');
  if (!String(row.second_rating || '').trim()) gaps.push('independent-review-missing');
  if (!String(row.evidence || '').trim() || !String(row.impact || '').trim()) gaps.push('impact-or-evidence-reference-missing');
  if (!String(row.request_pkt || '').trim() || !String(row.response_pkt || '').trim()) gaps.push('request-response-evidence-missing');
  if (!String(row.proof_kind || '').trim() || ['fingerprint', 'interaction'].includes(row.proof_kind)) gaps.push('impact-proof-kind-missing');
  return gaps;
}
function findingTargetId(finding, targets) {
  const raw = String(finding.target || '').trim();
  if (!raw) return targets[0]?.targetId || '';
  const normalized = (() => { try { return new URL(raw).origin; } catch { return raw.toLowerCase(); } })();
  return targets.find(item => {
    const target = String(item.target || '').toLowerCase();
    try { return new URL(target).origin === normalized; } catch { return target === normalized || target.includes(normalized); }
  })?.targetId || targets[0]?.targetId || '';
}
export function buildPlannerSnapshot(store, sessionId) {
  const policy = normalizePolicy(parsePolicyRow(store, sessionId));
  const context = readTaskContext(store, sessionId) || { assets: [], requests: [], checks: [] };
  const persistedTargets = policy ? listPlannerTargets(store, sessionId) : [];
  let targets = [];
  if (policy) {
    ensurePlannerState(store, sessionId, policy);
    targets = syncTargets(store, sessionId, targetCandidates(policy, context), persistedTargets);
  }
  const tasks = listPlannerTasks(store, sessionId, 200);
  const receipts = listWorkerReceipts(store, sessionId, 200);
  const activeReceipts = receipts.filter(receipt => receipt.stale !== true);
  const coverage = listPlannerCoverage(store, sessionId);
  const activeTask = tasks.find(task => OPEN_TASK_STATUSES.includes(task.status)) || null;
  const findings = store.db.prepare('SELECT * FROM findings WHERE session_id=? ORDER BY seq DESC').all(sessionId).map(row => ({
    ...row, evidenceRefs: safeJson(row.evidence_refs) || [], gaps: findingGaps(row),
    targetId: findingTargetId(row, targets),
  }));
  const research = (() => {
    try {
      return store.db.prepare('SELECT record FROM research_hypotheses WHERE session_id=? ORDER BY rowid DESC LIMIT 100').all(sessionId)
        .map(row => safeJson(row.record)).filter(item => item && ['active', 'supported'].includes(item.state))
        .map(item => ({ ...item, targetId: targets.find(target => {
          try { return new URL(item.binding?.endpoint || '').origin === new URL(target.target || '').origin; } catch { return false; }
        })?.targetId || targets[0]?.targetId || '' }));
    } catch { return []; }
  })();
  const targetsWithState = targets.map(target => ({
    ...target,
    state: target.state || 'queued',
    blocked: ['blocked', 'exhausted'].includes(target.state),
  }));
  const runnable = targetsWithState.filter(target => !target.blocked);
  const currentTargetId = activeTask?.targetId && targetsWithState.some(target => target.targetId === activeTask.targetId)
    ? activeTask.targetId : (runnable[0]?.targetId || targetsWithState[0]?.targetId || '');
  const duplicateCounts = {};
  for (const task of tasks) if (task.duplicateKey) duplicateCounts[task.duplicateKey] = (duplicateCounts[task.duplicateKey] || 0) + 1;
  const allBlocked = targetsWithState.length > 0 && targetsWithState.every(target => target.state === 'blocked');
  const allExhausted = targetsWithState.length > 0 && targetsWithState.every(target => ['blocked', 'exhausted'].includes(target.state));
  const noGainSteps = activeReceipts.filter(receipt => !receipt.evidenceGain?.newEvidence || receipt.status === 'settled-with-gap').length;
  const repeatedTaskCount = Object.values(duplicateCounts).filter(count => count > 1).reduce((sum, count) => sum + count - 1, 0);
  const evidenceProgress = {
    receipts: activeReceipts.length,
    successful: activeReceipts.filter(receipt => receipt.status === 'succeeded').length,
    blocked: activeReceipts.filter(receipt => receipt.status === 'blocked').length,
    failed: activeReceipts.filter(receipt => ['failed', 'settled-with-gap'].includes(receipt.status)).length,
    archivedReceipts: receipts.length - activeReceipts.length,
    covered: coverage.filter(cell => ['covered', 'supported'].includes(cell.state)).length,
    gaps: findings.reduce((sum, finding) => sum + finding.gaps.length, 0),
    confirmed: findings.filter(finding => finding.status === 'verified').length,
    review: findings.filter(finding => String(finding.second_rating || '').trim()).length,
  };
  const snapshot = {
    sessionId, generatedAt: nowIso(), policy,
    goalRevision: policy?.goalRevision ?? 0, plannerRevision: policy?.plannerRevision ?? 0,
    workerRevision: policy?.workerRevision ?? 0, taskRevision: policy?.taskRevision ?? 0,
    plannerMode: policy?.plannerMode || 'off',
    executionMode: policy?.executionMode || 'normal',
    roleVisibility: policy?.roleVisibility || 'summary-only',
    configured: !!policy, stopped: policy ? policyStopped(policy) : true,
    stoppedReason: policy ? (policy.cancelled ? 'cancelled' : policy.blocker?.code || policy.modelBudgetBlock?.code || '') : 'task_policy_missing',
    targets: targetsWithState, currentTargetId, currentTarget: targetsWithState.find(item => item.targetId === currentTargetId) || null,
    activeTask, tasks, receipts, coverage, findings, research, duplicateCounts,
    evidenceProgress, noGainSteps, repeatedTaskCount,
    allTargetsBlocked: allBlocked, allTargetsTerminal: allExhausted,
    complete: allExhausted && !activeTask,
    blockedReason: allBlocked ? 'all-targets-blocked' : '',
  };
  snapshot.plannerProgress = visibleProgress(snapshot);
  return snapshot;
}
function visibleProgress(snapshot) {
  if (snapshot?.stopped) return '已停止';
  if (snapshot.activeTask) {
    if (snapshot.activeTask.status === 'settling') return '等待复核';
    return '执行中';
  }
  return '规划中';
}
export function deriveSiteDecision(snapshot) {
  const active = snapshot?.activeTask;
  if (active && OPEN_TASK_STATUSES.includes(active.status)) {
    if (['leased', 'running', 'settling'].includes(active.status)) return { action: 'wait', targetId: active.targetId, taskId: active.taskId, reason: active.status };
  }
  const targets = snapshot?.targets || [];
  const current = snapshot?.currentTarget;
  if (current && current.blocked) {
    const next = targets.find(item => !item.blocked);
    if (next) return { action: 'rotate', targetId: current.targetId, nextTargetId: next.targetId, reason: current.reason || current.state };
  }
  if (targets.length && targets.every(item => item.blocked))
    return { action: 'recover', targetId: current?.targetId || targets[0]?.targetId || '', reason: 'rotate-strategy-and-target' };
  if (!targets.length) return { action: 'blocked', targetId: '', reason: 'no-target' };
  return { action: 'continue', targetId: current?.targetId || targets.find(item => !item.blocked)?.targetId || '' };
}
function targetForTask(snapshot, targetId, allowBlocked = false) {
  return (snapshot.targets || []).find(item => item.targetId === targetId && (allowBlocked || !item.blocked)) || null;
}
function buildTask(snapshot, target, moduleId, directionId, objective, duplicateKey, extra = {}) {
  const spec = MODULE_SPECS[moduleId] || MODULE_SPECS['surface-discovery'];
  return {
    taskId: extra.taskId || 'task-' + randomUUID(),
    targetId: target.targetId,
    target: target.target,
    directionId: directionId || `${target.targetId}:${moduleId}`,
    moduleId,
    kind: extra.kind || spec.kind,
    objective: safeText(objective || spec.objective, 2000),
    preconditions: extra.preconditions || ['target in current task scope', 'no other active TypedTask'],
    expectedSignal: safeText(extra.expectedSignal || spec.expectedSignal, 1000),
    falsifier: safeText(extra.falsifier || spec.falsifier, 1000),
    evidenceRequired: [...(extra.evidenceRequired || spec.evidenceRequired)],
    budget: null,
    stopConditions: ['evidence-reconciled', 'target-blocked-or-rotated'],
    nextOnSuccess: extra.nextOnSuccess || 'reconcile-and-plan-next',
    nextOnFailure: extra.nextOnFailure || 'change-strategy-or-rotate-target',
    goalRevision: snapshot.goalRevision,
    plannerRevision: Number(snapshot.plannerRevision || 0) + 1,
    taskRevision: 1,
    status: 'planned',
    duplicateKey: duplicateKey || hash([target.targetId, moduleId, directionId || '']),
    ...(extra.recovery === true ? { recovery: true, strategy: extra.strategy || moduleId, cycle: extra.cycle || 1 } : {}),
    createdAt: nowIso(), updatedAt: nowIso(),
  };
}
export function rejectDuplicateTask(task, snapshot) {
  if (!task?.duplicateKey) return false;
  const count = Number(snapshot?.duplicateCounts?.[task.duplicateKey] || 0);
  if (count >= 2) return true;
  if (snapshot?.activeTask?.duplicateKey === task.duplicateKey && snapshot.activeTask.taskId !== task.taskId) return true;
  return (snapshot?.tasks || []).some(previous => previous.taskId !== task.taskId
    && previous.duplicateKey === task.duplicateKey
    && ['failed', 'blocked', 'settled-with-gap'].includes(previous.status)
    && !(previous.validationReasons || []).includes('transport-error-not-negative'));
}
export function validateTypedTask(task, snapshot) {
  const reasons = [];
  if (!task || typeof task !== 'object' || Array.isArray(task)) return { ok: false, reasons: ['task-missing'] };
  for (const field of ['taskId', 'targetId', 'directionId', 'moduleId']) {
    if (typeof task[field] !== 'string' || !task[field].trim()) reasons.push(`${field}-missing`);
  }
  if (!snapshot) return { ok: false, reasons: [...reasons, 'snapshot-missing'] };
  if (Number(task.goalRevision) !== Number(snapshot.goalRevision)) reasons.push('goal-revision-stale');
  if (!Number.isSafeInteger(Number(task.plannerRevision)) || Number(task.plannerRevision) < 1) reasons.push('planner-revision-missing');
  if (!Number.isSafeInteger(Number(task.taskRevision)) || Number(task.taskRevision) < 1) reasons.push('task-revision-missing');
  if (!snapshot.configured) reasons.push('task-not-configured');
  if (snapshot.stopped) reasons.push('task-stopped');
  if (snapshot.activeTask && snapshot.activeTask.taskId !== task.taskId) reasons.push('active-task-already-exists');
  const recovery = task.recovery === true && RECOVERY_MODULE_SET.has(task.moduleId);
  const target = targetForTask(snapshot, task.targetId, recovery);
  if (!target) reasons.push('target-not-runnable');
  if (!Object.prototype.hasOwnProperty.call(MODULE_SPECS, task.moduleId)) reasons.push('module-not-supported');
  if (typeof task.expectedSignal !== 'string' || !task.expectedSignal.trim()) reasons.push('expected-signal-missing');
  if (!Array.isArray(task.evidenceRequired) || !task.evidenceRequired.length) reasons.push('evidence-required-missing');
  if (rejectDuplicateTask(task, snapshot)) reasons.push('duplicate-task');
  try {
    if (snapshot.policy?.scopeAuthority !== 'model' && target && snapshot.policy
      && !taskScopeAllowsAsset(snapshot.policy, { url: target.target, host: (() => { try { return new URL(target.target).hostname; } catch { return target.target; } })() })) {
      if (!normalizeTaskScope({ target: snapshot.policy.target || snapshot.policy.scope?.include || [] }).target) reasons.push('target-outside-scope');
    }
  } catch { /* non-URL scoped terms are checked by the worker admission guard */ }
  return { ok: reasons.length === 0, reasons };
}
export function proposeTypedTask(snapshot) {
  if (!snapshot?.configured || snapshot.stopped) return null;
  if (snapshot.activeTask && OPEN_TASK_STATUSES.includes(snapshot.activeTask.status)) return null;
  const targets = (snapshot.targets || []).filter(target => !target.blocked);
  if (!targets.length && !(snapshot.targets || []).length) return { kind: 'blocked', reason: 'no-target' };
  const orderedTargets = [targetForTask(snapshot, snapshot.currentTargetId), ...targets].filter(Boolean)
    .filter((target, index, array) => array.findIndex(item => item.targetId === target.targetId) === index);
  // 1. Existing finding evidence gaps.
  for (const finding of snapshot.findings || []) {
    if (!finding.gaps?.length) continue;
    const target = orderedTargets.find(item => item.targetId === finding.targetId);
    if (!target) continue;
    const task = buildTask(snapshot, target, 'evidence-review', `evidence-gap:${finding.id}`,
      `补齐发现 ${finding.id} 的证据缺口：${finding.gaps.join(', ')}`, hash(['evidence-gap', finding.id, finding.updated_at || '']),
      { kind: 'evidence-gap', nextOnSuccess: 'recheck-finding-gate', nextOnFailure: 'rotate-target-or-review' });
    if (!rejectDuplicateTask(task, snapshot)) return task;
  }
  // 2. Existing active research directions.
  for (const direction of snapshot.research || []) {
    const target = orderedTargets.find(item => item.targetId === direction.targetId);
    if (!target) continue;
    const task = buildTask(snapshot, target, 'targeted-verify', `research:${direction.id}`,
      `继续已有研究方向：${direction.title || direction.id}。${direction.nextInformation || ''}`, hash(['research', direction.id, direction.binding?.requestRevision || '']),
      { kind: 'research-direction' });
    if (!rejectDuplicateTask(task, snapshot)) return task;
  }
  // 3. High-value uncovered mechanisms, then last-resort information collection.
  const coverageKeys = new Set((snapshot.coverage || []).filter(cell => ['covered', 'supported', 'refuted'].includes(cell.state))
    .map(cell => `${cell.targetId}|${cell.moduleId}|${cell.directionId}`));
  for (const target of orderedTargets) {
    const concreteOrigin = /^https?:\/\//i.test(target.target) && !target.target.includes('*');
    const modules = concreteOrigin
      ? [...HIGH_VALUE_MODULES, ...LAST_RESORT_MODULES]
      : [...LAST_RESORT_MODULES];
    for (const moduleId of modules) {
      const directionId = `${target.targetId}:${moduleId}`;
      if (coverageKeys.has(`${target.targetId}|${moduleId}|${directionId}`)) continue;
      const task = buildTask(snapshot, target, moduleId, directionId,
        `${MODULE_SPECS[moduleId].objective} 目标：${target.target}`,
        hash([target.targetId, moduleId, directionId]));
      if (!rejectDuplicateTask(task, snapshot)) return task;
    }
  }
  // All candidates for runnable targets were already attempted; rotate the
  // current target instead of stopping the whole long-lived task.
  if (orderedTargets.length > 1) {
    const current = orderedTargets[0];
    const next = orderedTargets[1];
    if (current && next) {
      const rotation = buildTask(snapshot, next, 'surface-discovery', `${next.targetId}:rotation`,
        `当前目标 ${current.target} 的已知任务已覆盖或重复，切换到下一个目标 ${next.target}，继续寻找新入口并验证。`,
        hash(['rotation', next.targetId]));
      if (!rejectDuplicateTask(rotation, snapshot)) return rotation;
    }
  }
  // Never end the long-lived task because every known target is blocked or
  // fully covered. Rotate strategies on the best current target (including a
  // blocked one for new-entry discovery). Duplicate keys include the cycle so
  // each pass is a deliberate new attempt, not a tight replay of the old task.
  const recoveryTargets = orderedTargets.length
    ? orderedTargets
    : (snapshot.targets || []).filter(target => target.blocked);
  const target = recoveryTargets[0] || snapshot.currentTarget;
  if (!target) return { kind: 'blocked', reason: 'no-target' };
  const done = (snapshot.tasks || []).filter(task => task.recovery === true);
  const attempt = done.length;
  const moduleId = RECOVERY_MODULES[attempt % RECOVERY_MODULES.length];
  const cycle = Math.floor(attempt / RECOVERY_MODULES.length) + 1;
  const directionId = `recovery:${moduleId}:cycle-${cycle}:${target.targetId}`;
  const spec = MODULE_SPECS[moduleId];
  return buildTask(snapshot, target, moduleId, directionId,
    `换策略第 ${cycle} 轮（${moduleId}）：当前目标 ${target.target} 没有可直接继续的新路径或处于受阻状态。${spec.objective}`,
    hash(['recovery', target.targetId, moduleId, cycle]),
    { recovery: true, strategy: moduleId, cycle, nextOnSuccess: 'reconcile-and-plan-next',
      nextOnFailure: 'rotate-strategy-and-target' });
}
export function plannerComplete(snapshot) {
  return snapshot?.configured === false || snapshot?.stopped === true
    || (Array.isArray(snapshot?.targets) && snapshot.targets.length === 0);
}
export function savePlannerTask(store, task) {
  const record = { ...task, updatedAt: nowIso() };
  store.db.prepare('INSERT INTO planner_tasks(session_id,task_id,revision,status,record,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(session_id,task_id) DO UPDATE SET revision=excluded.revision,status=excluded.status,record=excluded.record,updated_at=excluded.updated_at')
    .run(task.sessionId || '', task.taskId, Number(task.taskRevision || record.revision || 1), record.status, JSON.stringify(record), record.updatedAt);
  return record;
}
export function createPlannedTask(store, sessionId, options = {}) {
  return taskTransaction(store, () => {
    const snapshot = buildPlannerSnapshot(store, sessionId);
    if (!snapshot.configured || snapshot.plannerMode !== 'internal-deterministic' && !options.force) {
      return { planned: false, reason: snapshot.plannerMode === 'off' ? 'execution-mode-normal' : 'task-not-configured', snapshot };
    }
    const proposed = proposeTypedTask(snapshot);
    if (!proposed || proposed.kind === 'complete' || proposed.kind === 'blocked') {
      return { planned: false, reason: proposed?.reason || 'no-task', snapshot };
    }
    const task = { ...proposed, sessionId };
    const validation = validateTypedTask(task, snapshot);
    if (!validation.ok) {
      const policy = normalizePolicy(parsePolicyRow(store, sessionId));
      if (policy) {
        const next = writeTaskPolicy(store, sessionId, { ...policy, plannerRevision: Number(policy.plannerRevision || 0) + 1 },
          'planner/task-rejected', { task, reasons: validation.reasons, goalRevision: snapshot.goalRevision });
        if (next) taskEvent(store, sessionId, next.policyRev, 'planner/task-rejected', { task, reasons: validation.reasons });
      }
      return { planned: false, reason: 'invalid-task', reasons: validation.reasons, snapshot };
    }
    const saved = savePlannerTask(store, task);
    const policy = normalizePolicy(parsePolicyRow(store, sessionId));
    const next = writeTaskPolicy(store, sessionId, {
      ...policy, activeTaskId: saved.taskId, plannerRevision: saved.plannerRevision,
      taskRevision: saved.taskRevision,
    }, 'planner/task-proposed', { taskId: saved.taskId, targetId: saved.targetId,
      directionId: saved.directionId, moduleId: saved.moduleId, taskRevision: saved.taskRevision });
    return { planned: true, task: saved, policy: next, snapshot: buildPlannerSnapshot(store, sessionId) };
  });
}
export function leasePlannerTask(store, sessionId, taskId, lease = {}) {
  return taskTransaction(store, () => {
    const task = readPlannerTask(store, sessionId, taskId);
    const policy = normalizePolicy(parsePolicyRow(store, sessionId));
    if (!task || !policy) throw new Error('planner task or policy missing');
    if (!['planned', 'queued'].includes(task.status)) throw Object.assign(new Error('planner task is not leasable'), { code: 'planner-task-not-leasable' });
    if (policy.activeTaskId !== task.taskId || policy.goalRevision !== task.goalRevision) throw Object.assign(new Error('planner task stale'), { code: 'planner-task-stale' });
    const revision = Number(task.taskRevision || 1) + 1;
    const next = { ...task, status: 'leased', taskRevision: revision, revision,
      leaseId: lease.leaseId || 'lease-' + randomUUID(), leaseRevision: Number(lease.leaseRevision || 1),
      workerId: lease.workerId || '', leaseExpiresAt: lease.expiresAt || null,
      heartbeatAt: lease.heartbeatAt || Date.now(), updatedAt: nowIso() };
    savePlannerTask(store, { ...next, sessionId });
    const nextPolicy = writeTaskPolicy(store, sessionId, {
      ...policy, activeTaskId: next.taskId, workerRevision: Number(policy.workerRevision || 0) + 1,
      taskRevision: revision,
    }, 'worker/task-leased', { taskId: task.taskId, workerId: next.workerId, leaseId: next.leaseId,
      taskRevision: revision, goalRevision: task.goalRevision });
    taskEvent(store, sessionId, nextPolicy.policyRev, 'worker/task-leased', { taskId: task.taskId, workerId: next.workerId,
      leaseId: next.leaseId, taskRevision: revision });
    return { task: next, policy: nextPolicy };
  });
}
export function markTargetState(store, sessionId, targetId, state, reason = '') {
  return taskTransaction(store, () => {
    const row = store.db.prepare('SELECT record FROM planner_targets WHERE session_id=? AND target_id=?').get(sessionId, targetId);
    const target = row ? safeJson(row.record) : null;
    if (!target) return null;
    const next = { ...target, state, reason: safeText(reason, 1000), updatedAt: nowIso(),
      attempts: Number(target.attempts || 0) + (state === 'blocked' || state === 'exhausted' ? 1 : 0) };
    store.db.prepare('UPDATE planner_targets SET state=?,reason=?,attempts=?,record=?,updated_at=? WHERE session_id=? AND target_id=?')
      .run(next.state, next.reason, next.attempts, JSON.stringify(next), next.updatedAt, sessionId, targetId);
    return next;
  });
}
export function rotateTarget(store, sessionId, reason = 'target-rotated', state = 'blocked') {
  return taskTransaction(store, () => {
    const snapshot = buildPlannerSnapshot(store, sessionId);
    const current = snapshot.activeTask?.targetId
      ? snapshot.targets.find(item => item.targetId === snapshot.activeTask.targetId)
      : snapshot.currentTarget;
    if (!current) return { rotated: false, reason: 'no-current-target' };
    const updated = markTargetState(store, sessionId, current.targetId, state, reason);
    const open = snapshot.activeTask && OPEN_TASK_STATUSES.includes(snapshot.activeTask.status) ? snapshot.activeTask : null;
    if (open) {
      const stale = { ...open, status: 'cancelled', staleReason: reason, taskRevision: Number(open.taskRevision || 1) + 1, updatedAt: nowIso() };
      savePlannerTask(store, { ...stale, sessionId });
    }
    const policy = normalizePolicy(parsePolicyRow(store, sessionId));
    const nextPolicy = policy ? writeTaskPolicy(store, sessionId, {
      ...policy, activeTaskId: null, plannerRevision: Number(policy.plannerRevision || 0) + 1,
    }, 'target/rotated', { targetId: current.targetId, reason, state,
      nextTargetId: snapshot.targets.find(item => item.targetId !== current.targetId && !item.blocked)?.targetId || '' }) : null;
    if (nextPolicy) taskEvent(store, sessionId, nextPolicy.policyRev, 'target/exhausted', { targetId: current.targetId, reason, state });
    return { rotated: true, target: updated, staleTaskId: open?.taskId || null, nextTargetId: snapshot.targets.find(item => item.targetId !== current.targetId && !item.blocked)?.targetId || '' };
  });
}
export function invalidatePlannerForGoalChange(store, sessionId, reason = 'goal-changed') {
  return taskTransaction(store, () => {
    const tasks = listPlannerTasks(store, sessionId, 500);
    let stale = 0;
    for (const task of tasks) {
      if (!OPEN_TASK_STATUSES.includes(task.status)) continue;
      savePlannerTask(store, { ...task, sessionId, status: 'cancelled', staleReason: reason,
        taskRevision: Number(task.taskRevision || 1) + 1, updatedAt: nowIso() });
      stale += 1;
    }
    const policy = normalizePolicy(parsePolicyRow(store, sessionId));
    if (policy) writeTaskPolicy(store, sessionId, { ...policy, activeTaskId: null }, 'planner/task-rejected',
      { reason, stale });
    return { stale };
  });
}
export function markPlannerTaskStatus(store, sessionId, taskId, status, patch = {}) {
  return taskTransaction(store, () => {
    const task = readPlannerTask(store, sessionId, taskId);
    if (!task) throw new Error('planner task missing');
    const next = { ...task, ...patch, status, taskRevision: Number(patch.taskRevision ?? task.taskRevision ?? 1), updatedAt: nowIso() };
    const saved = savePlannerTask(store, { ...next, sessionId });
    const policy = normalizePolicy(parsePolicyRow(store, sessionId));
    if (policy && TERMINAL_TASK_STATUSES.includes(status) && policy.activeTaskId === taskId) {
      writeTaskPolicy(store, sessionId, { ...policy, activeTaskId: null, taskRevision: saved.taskRevision,
        workerRevision: Number(policy.workerRevision || 0) + 1 }, 'worker/task-settled',
      { taskId, status, taskRevision: saved.taskRevision });
    }
    return saved;
  });
}
export function recordCoverageCell(store, sessionId, { targetId, directionId, moduleId, state, evidenceCount = 0, lastTaskId = '', evidenceRefs = [] }) {
  return taskTransaction(store, () => {
    const key = `${sessionId}|${targetId}|${directionId}|${moduleId}`;
    const priorRow = store.db.prepare('SELECT record FROM planner_coverage WHERE session_id=? AND target_id=? AND direction_id=? AND module_id=?')
      .get(sessionId, targetId, directionId, moduleId);
    const prior = priorRow ? safeJson(priorRow.record) : null;
    const next = { ...prior, key, sessionId, targetId, directionId, moduleId, state,
      evidenceCount: Math.max(Number(prior?.evidenceCount || 0), Number(evidenceCount || 0)),
      lastTaskId: lastTaskId || prior?.lastTaskId || '', evidenceRefs: [...new Set([...(prior?.evidenceRefs || []), ...(evidenceRefs || [])])].slice(-50),
      updatedAt: nowIso() };
    store.db.prepare('INSERT INTO planner_coverage(session_id,target_id,direction_id,module_id,state,evidence_count,last_task_id,record,updated_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id,target_id,direction_id,module_id) DO UPDATE SET state=excluded.state,evidence_count=excluded.evidence_count,last_task_id=excluded.last_task_id,record=excluded.record,updated_at=excluded.updated_at')
      .run(sessionId, targetId, directionId, moduleId, next.state, next.evidenceCount, next.lastTaskId, JSON.stringify(next), next.updatedAt);
    return next;
  });
}
export function plannerRoleSummary(store, sessionId, defaults = {}) {
  const snapshot = buildPlannerSnapshot(store, sessionId);
  const active = snapshot.activeTask;
  const nextLabel = snapshot.stopped ? '已停止；保留现有证据，只有手动重新开始或继续后才派发新任务'
    : active?.nextOnSuccess === 'recheck-finding-gate' ? '复核发现证据并补齐缺口'
    : active ? '核对回执并规划下一项验证'
      : snapshot.allTargetsBlocked ? '全部目标受阻，自动换目标或换策略继续' : '规划下一项验证或扩展新目标';
  return {
    executionMode: !snapshot.configured && defaults.executionMode ? defaults.executionMode : (snapshot.executionMode || 'normal'),
    plannerMode: snapshot.plannerMode || 'off',
    roleVisibility: snapshot.roleVisibility || 'summary-only',
    status: snapshot.plannerProgress || '规划中',
    planner: { mode: snapshot.plannerMode || 'off', revision: snapshot.plannerRevision, goalRevision: snapshot.goalRevision },
    workers: { active: active ? 1 : 0, revision: snapshot.workerRevision, visible: snapshot.roleVisibility === 'summary-only' ? 'summary' : 'detail' },
    activeTask: active && {
      taskId: active.taskId, targetId: active.targetId, target: active.target,
      directionId: active.directionId, moduleId: active.moduleId, objective: active.objective,
      status: active.status, expectedSignal: active.expectedSignal, evidenceRequired: active.evidenceRequired,
      nextStep: active.nextOnSuccess,
    },
    taskQueue: snapshot.tasks.slice(0, 12).map(task => ({ taskId: task.taskId, status: task.status, targetId: task.targetId,
      moduleId: task.moduleId, objective: task.objective, taskRevision: task.taskRevision })),
    evidenceProgress: snapshot.evidenceProgress,
    targetRotation: { currentTargetId: snapshot.currentTargetId,
      currentTarget: snapshot.currentTarget?.target || '', targets: snapshot.targets.map(target => ({
        targetId: target.targetId, target: target.target, state: target.state, reason: target.reason || '', attempts: target.attempts || 0,
      })) },
    currentTarget: snapshot.currentTarget?.target || '',
    currentWork: active?.objective || '',
    nextStep: nextLabel,
    summary: `${snapshot.currentTarget?.target ? '当前目标：' + snapshot.currentTarget.target : '当前目标：未登记'} · ${snapshot.plannerProgress} · 证据 ${snapshot.evidenceProgress.receipts} 条`,
  };
}
export function setTaskExecutionMode(store, sessionId, executionMode, source = 'desktop-user', options = {}) {
  if (source !== 'desktop-user') throw new Error('执行模式需要用户切换');
  const mode = normalizeTaskExecutionMode(executionMode);
  const policy = normalizePolicy(parsePolicyRow(store, sessionId));
  const capacityKnown = options.hostWorkerKnown !== false;
  const capacity = !capacityKnown ? 0 : Number.isInteger(options.hostWorkerLimit)
    ? Math.max(0, Math.min(16, options.hostWorkerLimit))
    : (options.hostWorkerKnown === true ? 0 : 1);
  if (!policy) {
    const row = store.db.prepare('SELECT record FROM task_flow_choice WHERE session_id=?').get(sessionId);
    const choice = row ? safeJson(row.record) : {};
    const previousWorkers = choice?.workers !== undefined ? Number(choice.workers)
      : (options.preserveZeroWorkers === true ? 0 : Number.NaN);
    const collaborativeWorkers = Number.isFinite(previousWorkers) && previousWorkers === 0
      ? 0 : (mode === 'collaborative' ? Math.min(1, capacity) : previousWorkers);
    const next = { ...(choice || {}), executionMode: mode,
      plannerMode: mode === 'collaborative' ? 'internal-deterministic' : 'off',
      ...(mode === 'collaborative' && Number.isFinite(collaborativeWorkers) ? { workers: collaborativeWorkers } : {}) };
    taskTransaction(store, () => {
      store.db.prepare('INSERT INTO task_flow_choice(session_id,record) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET record=excluded.record')
        .run(sessionId, JSON.stringify(next));
      bumpSettingsRevision(store, sessionId);
    });
    return { executionMode: mode, plannerMode: next.plannerMode, choice: next };
  }
  if (policy.parentSession) throw new Error('子任务不能切换执行模式');
  if (policy.executionMode === mode) return { executionMode: mode, plannerMode: policy.plannerMode, policy };
  const active = listPlannerTasks(store, sessionId, 100).find(task => OPEN_TASK_STATUSES.includes(task.status));
  if (active) invalidatePlannerForGoalChange(store, sessionId, 'execution-mode-changed');
  const latest = normalizePolicy(parsePolicyRow(store, sessionId)) || policy;
  const priorWorkers = Number(latest.workerLimit ?? latest.budget?.workers ?? 0);
  const collaborativeWorkers = priorWorkers === 0 ? 0
    : (mode === 'collaborative' ? Math.min(1, capacity) : priorWorkers);
  const nextPolicy = writeTaskPolicy(store, sessionId, {
    ...latest, executionMode: mode, plannerMode: mode === 'collaborative' ? 'internal-deterministic' : 'off',
    ...(mode === 'collaborative' && capacityKnown ? {
      workerLimit: collaborativeWorkers,
      budget: { ...(latest.budget || {}), workers: collaborativeWorkers },
    } : {}),
  }, 'task-execution-mode-updated', { source: 'desktop-user', executionMode: mode, goalChanged: true });
  return { executionMode: mode, plannerMode: nextPolicy.plannerMode, policy: nextPolicy };
}
function normalizeTaskExecutionMode(value) {
  const raw = String(value || 'normal').trim();
  if (raw === 'collaborative' || raw === 'internal-deterministic' || raw === 'plan') return 'collaborative';
  if (raw === 'normal' || raw === 'off' || raw === 'single' || raw === '') return 'normal';
  throw new Error('invalid execution mode');
}
