// Deterministic worker receipt validation and reconciliation. A worker report
// is a proposal only; this module decides whether it can update task/coverage
// state and never lets a model promote a finding by prose alone.
import { createHash, randomUUID } from 'node:crypto';
import { writeTaskPolicy, taskEvent, taskTransaction } from './task-policy-record.js';
import {
  readPlannerTask, savePlannerTask, listPlannerCoverage, recordCoverageCell,
  markTargetState, TERMINAL_TASK_STATUSES, OPEN_TASK_STATUSES,
} from './planner.js';
import { ensureModelManagedTarget } from './task-policy.js';

export const WORKER_RECEIPT_SCHEMA = '';
export const RECEIPT_STATUSES = Object.freeze(['succeeded', 'blocked', 'failed', 'refuted', 'settled-with-gap']);
const TRANSPORT_WORDS = /(?:timeout|timed?\s*out|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|transport|network error|TLS|SSL|连接超时|连接被重置|无法连接|网络错误|代理失败|socket hang up)/i;
const TARGET_BLOCK_WORDS = /(?:target[-_ ]?blocked|login|auth(?:entication)?|401|403|waf|ratelimit|rate[-_ ]limit|captcha|access[-_ ]denied|登录|验证码|限流|拦截|拒绝访问)/i;
const nowIso = () => new Date().toISOString();
const text = (value, max = 4000) => typeof value === 'string' ? value.trim().slice(0, max) : '';
const arrayOfText = (value, maxItems = 100, maxLength = 2000) => {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (const item of list) {
    const valueText = typeof item === 'string' ? item.trim() : (item && typeof item === 'object' ? JSON.stringify(item) : '');
    if (!valueText) continue;
    if (!out.includes(valueText.slice(0, maxLength))) out.push(valueText.slice(0, maxLength));
    if (out.length >= maxItems) break;
  }
  return out;
};
const clone = value => value && typeof value === 'object' ? structuredClone(value) : value;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function suggestedTargets(receipt) {
  const raw = receipt?.suggestedNext;
  if (!raw) return [];
  const values = [];
  const collect = value => {
    if (typeof value === 'string') { values.push(value); return; }
    if (Array.isArray(value)) { value.forEach(collect); return; }
    if (!value || typeof value !== 'object') return;
    for (const key of ['target', 'targets', 'url', 'urls', 'nextTarget', 'nextTargets', 'newTargets']) {
      if (value[key] !== undefined) collect(value[key]);
    }
  };
  collect(raw);
  const out = new Set();
  for (const value of values) {
    for (const textValue of [value, ...(String(value).match(/https?:\/\/[^\s"'`<>]+/gi) || [])]) {
      const candidate = String(textValue || '').trim().replace(/[),.;，。；]+$/u, '');
      if (!candidate || candidate.length > 1000) continue;
      if (/^(?:https?:\/\/|[a-z0-9-]+\.)/i.test(candidate)) out.add(candidate);
      if (out.size >= 20) return [...out];
    }
  }
  return [...out];
}

function blockerOf(value) {
  if (!value) return null;
  if (typeof value === 'string') return { code: 'worker-blocked', message: value.slice(0, 1000) };
  if (typeof value !== 'object' || Array.isArray(value)) return { code: 'worker-blocked', message: String(value).slice(0, 1000) };
  return { ...clone(value), code: text(value.code || value.type || 'worker-blocked', 120),
    message: text(value.message || value.reason || value.detail || '', 1000) };
}
function receiptStatus(input) {
  if (RECEIPT_STATUSES.includes(input.status)) return input.status;
  if (input.blocker) return 'blocked';
  if (input.negativeResult === true) return 'refuted';
  return 'succeeded';
}
export function createWorkerReceipt(input = {}) {
  const status = receiptStatus(input);
  return {
    receiptId: text(input.receiptId, 160) || 'receipt-' + randomUUID(),
    taskId: text(input.taskId, 160),
    targetId: text(input.targetId, 240),
    directionId: text(input.directionId, 400),
    moduleId: text(input.moduleId, 160),
    status,
    observations: arrayOfText(input.observations, 100, 4000),
    receiptIds: arrayOfText(input.receiptIds, 100, 200),
    evidenceRefs: arrayOfText(input.evidenceRefs, 100, 500),
    evidenceGain: input.evidenceGain && typeof input.evidenceGain === 'object' ? clone(input.evidenceGain) : null,
    negativeResult: input.negativeResult === true,
    blocker: blockerOf(input.blocker),
    suggestedNext: input.suggestedNext === undefined ? null : (typeof input.suggestedNext === 'string' ? input.suggestedNext.slice(0, 1000) : clone(input.suggestedNext)),
    taskRevision: Number.isSafeInteger(input.taskRevision) ? input.taskRevision : null,
    goalRevision: Number.isSafeInteger(input.goalRevision) ? input.goalRevision : null,
    leaseId: text(input.leaseId, 160),
    workerId: text(input.workerId, 160),
    sessionId: text(input.sessionId, 160),
    parentSession: text(input.parentSession, 160),
    createdAt: text(input.createdAt, 60) || nowIso(),
  };
}
function transportFailure(receipt) {
  const haystack = [
    receipt.blocker?.code, receipt.blocker?.message, receipt.blocker?.kind,
    ...(receipt.observations || []),
  ].filter(Boolean).join('\n');
  return TRANSPORT_WORDS.test(haystack);
}
function targetBlocked(receipt) {
  const haystack = [receipt.blocker?.code, receipt.blocker?.message, receipt.blocker?.kind].filter(Boolean).join(' ');
  if (!haystack) return false;
  return receipt.blocker?.scope === 'target' || TARGET_BLOCK_WORDS.test(haystack);
}
function validIdList(receipt) {
  return (receipt.receiptIds || []).length > 0 || (receipt.evidenceRefs || []).length > 0;
}
export function validateWorkerReceipt(receipt, task) {
  const reasons = [];
  if (!receipt || typeof receipt !== 'object') return { ok: false, reasons: ['receipt-missing'] };
  if (!task || typeof task !== 'object') return { ok: false, reasons: ['task-missing'] };
  if (!receipt.receiptId) reasons.push('receipt-id-missing');
  for (const field of ['taskId', 'targetId', 'directionId', 'moduleId']) {
    if (!receipt[field] || receipt[field] !== task[field]) reasons.push(`${field}-mismatch`);
  }
  if (Number(receipt.taskRevision) !== Number(task.taskRevision)) reasons.push('task-revision-mismatch');
  if (receipt.goalRevision !== null && task.goalRevision !== undefined && Number(receipt.goalRevision) !== Number(task.goalRevision)) reasons.push('goal-revision-mismatch');
  if (!RECEIPT_STATUSES.includes(receipt.status)) reasons.push('receipt-status-invalid');
  if (['succeeded', 'refuted', 'blocked'].includes(receipt.status) && !validIdList(receipt)) reasons.push('receipt-evidence-missing');
  if ((receipt.negativeResult === true || receipt.status === 'refuted') && transportFailure(receipt)) reasons.push('transport-error-not-negative');
  if (receipt.status === 'refuted' && !receipt.observations?.length) reasons.push('refutation-observation-missing');
  return { ok: reasons.length === 0, reasons };
}
export function receiptEvidenceGain(receipt, previousCoverage = []) {
  const coverage = Array.isArray(previousCoverage) ? previousCoverage : [];
  const priorIds = new Set();
  for (const cell of coverage) {
    for (const id of [...(cell.evidenceRefs || []), ...(cell.receiptIds || [])]) priorIds.add(String(id));
  }
  const ids = [...new Set([...(receipt.receiptIds || []), ...(receipt.evidenceRefs || [])].map(String))];
  const newEvidence = ids.filter(id => !priorIds.has(id)).length;
  const cellKey = `${receipt.targetId}|${receipt.directionId}|${receipt.moduleId}`;
  const coveredBefore = coverage.some(cell => `${cell.targetId}|${cell.directionId}|${cell.moduleId}` === cellKey
    && ['covered', 'supported', 'refuted'].includes(cell.state));
  return { newEvidence, newCoverage: coveredBefore ? 0 : 1, duplicate: newEvidence === 0, evidenceIds: ids };
}
function receiptExists(store, receipt, id) {
  const sessions = [...new Set([receipt.workerId, receipt.parentSession, receipt.sessionId].filter(Boolean))];
  if (!sessions.length) return false;
  const tables = ['execution_receipts', 'browser_receipts', 'effect_verifications', 'interaction_records'];
  for (const table of tables) {
    try {
      for (const sessionId of sessions) {
        if (store.db.prepare(`SELECT 1 FROM ${table} WHERE session_id=? AND id=?`).get(sessionId, id)) return true;
      }
    } catch { /* optional table */ }
  }
  return false;
}
function validateStoredReceipt(store, receipt, task) {
  const base = validateWorkerReceipt(receipt, task);
  const reasons = [...base.reasons];
  for (const id of receipt.receiptIds || []) {
    if (!receiptExists(store, receipt, id)) reasons.push('execution-receipt-not-found');
  }
  return { ok: reasons.length === 0, reasons: [...new Set(reasons)] };
}
export function saveWorkerReceipt(store, receipt) {
  const sessionId = receipt.sessionId || receipt.parentSession || '';
  if (!sessionId) throw new Error('worker receipt parent session required');
  const existing = store.db.prepare('SELECT record FROM worker_receipts WHERE session_id=? AND task_id=? AND receipt_id=?')
    .get(sessionId, receipt.taskId, receipt.receiptId);
  if (existing) {
    const old = JSON.parse(existing.record);
    if (digest(old) !== digest(receipt)) throw new Error('worker receipt id conflict');
    return old;
  }
  store.db.prepare('INSERT INTO worker_receipts(session_id,task_id,receipt_id,task_revision,record,created_at) VALUES(?,?,?,?,?,?)')
    .run(sessionId, receipt.taskId, receipt.receiptId, Number(receipt.taskRevision || 0), JSON.stringify(receipt), receipt.createdAt || nowIso());
  return receipt;
}
export function reconcileWorkerReceipt(store, input) {
  return taskTransaction(store, () => {
    const receipt = createWorkerReceipt(input);
    const sessionId = receipt.parentSession || receipt.sessionId;
    if (!sessionId) throw new Error('worker receipt parent session required');
    receipt.sessionId = sessionId;
    const task = readPlannerTask(store, sessionId, receipt.taskId);
    const policyRow = store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(sessionId);
    const policy = policyRow ? JSON.parse(policyRow.record) : null;
    const stale = !task || !policy
      || !OPEN_TASK_STATUSES.includes(task.status)
      || policy.cancelled === true
      || Number(receipt.taskRevision) !== Number(task.taskRevision)
      || (receipt.goalRevision !== null && Number(receipt.goalRevision) !== Number(policy.goalRevision || 1));
    if (stale) {
      const archived = { ...receipt, stale: true, archivedAt: nowIso(), validationReasons: ['stale-task-or-revision'] };
      try { saveWorkerReceipt(store, { ...archived, sessionId }); } catch { /* duplicate stale arrival */ }
      return { stale: true, archived: true, task: task || null, receipt: archived, evidenceGain: { newEvidence: 0, newCoverage: 0, duplicate: true, evidenceIds: [] } };
    }
    const validation = validateStoredReceipt(store, receipt, task);
    let status = receipt.status;
    const reasons = [...validation.reasons];
    if (!validation.ok) status = 'settled-with-gap';
    const transportNegative = (receipt.status === 'refuted' || receipt.negativeResult) && transportFailure(receipt);
    if (transportNegative) {
      status = 'blocked';
      reasons.push('transport-error-not-negative');
    }
    const previousCoverage = listPlannerCoverage(store, sessionId);
    const gain = receiptEvidenceGain(receipt, previousCoverage);
    if (status === 'succeeded' && gain.newEvidence === 0 && !receipt.negativeResult) {
      status = 'settled-with-gap';
      reasons.push('no-new-evidence');
    }
    const effective = { ...receipt, status, negativeResult: transportNegative ? false : receipt.negativeResult,
      validationReasons: [...new Set(reasons)],
      evidenceGain: gain, stale: false, settledAt: nowIso() };
    saveWorkerReceipt(store, { ...effective, sessionId });
    const newRevision = Number(task.taskRevision || 1) + 1;
    const nextTask = {
      ...task, status, taskRevision: newRevision, revision: newRevision,
      settlementDigest: digest({ receiptId: effective.receiptId, status, gain, taskRevision: task.taskRevision }),
      settledAt: effective.settledAt, workerId: effective.workerId || task.workerId || '',
      evidenceGain: gain, validationReasons: effective.validationReasons,
      suggestedNext: effective.suggestedNext, updatedAt: nowIso(),
    };
    const cas = store.db.prepare('UPDATE planner_tasks SET revision=?,status=?,record=?,updated_at=? WHERE session_id=? AND task_id=? AND revision=?')
      .run(nextTask.revision, nextTask.status, JSON.stringify({ ...nextTask, sessionId }), nextTask.updatedAt,
        sessionId, task.taskId, Number(task.taskRevision || 1));
    if (!cas.changes) {
      const archived = { ...effective, stale: true, archivedAt: nowIso(), validationReasons: ['cas-conflict'] };
      return { stale: true, archived: true, task, receipt: archived, evidenceGain: gain };
    }
    const latestPolicy = JSON.parse(store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(sessionId).record);
    const nextPolicy = writeTaskPolicy(store, sessionId, {
      ...latestPolicy,
      ...(latestPolicy.activeTaskId === task.taskId ? { activeTaskId: null } : {}),
      workerRevision: Number(latestPolicy.workerRevision || 0) + 1,
      taskRevision: newRevision,
    }, 'worker/task-settled', { taskId: task.taskId, status, taskRevision: newRevision,
      receiptId: effective.receiptId, evidenceGain: gain });
    taskEvent(store, sessionId, nextPolicy.policyRev, 'evidence/reconciled',
      { taskId: task.taskId, receiptId: effective.receiptId, status, evidenceGain: gain,
        validationReasons: effective.validationReasons });
    if (nextPolicy.scopeAuthority === 'model') {
      for (const target of suggestedTargets(effective))
        ensureModelManagedTarget(store, sessionId, target, 'worker-receipt:' + effective.receiptId);
    }
    const coverageState = status === 'succeeded' ? 'covered' : status === 'refuted' ? 'refuted' : status === 'blocked' ? 'blocked' : status === 'failed' ? 'failed' : 'gap';
    const coverage = recordCoverageCell(store, sessionId, {
      targetId: task.targetId, directionId: task.directionId, moduleId: task.moduleId,
      state: coverageState, evidenceCount: gain.newEvidence,
      lastTaskId: task.taskId, evidenceRefs: [...(effective.receiptIds || []), ...(effective.evidenceRefs || [])],
    });
    let target = null;
    if (targetBlocked(effective)) {
      target = markTargetState(store, sessionId, task.targetId, 'blocked',
        effective.blocker?.message || effective.blocker?.code || 'target-blocked');
      const nextTarget = store.db.prepare('SELECT target_id FROM planner_targets WHERE session_id=? AND target_id<>? AND state NOT IN (?,?) ORDER BY rowid LIMIT 1')
        .get(sessionId, task.targetId, 'blocked', 'exhausted');
      taskEvent(store, sessionId, nextPolicy.policyRev, 'target/rotated', {
        targetId: task.targetId, nextTargetId: nextTarget?.target_id || '', reason: effective.blocker?.code || 'target-blocked',
      });
      if (!nextTarget) taskEvent(store, sessionId, nextPolicy.policyRev, 'target/exhausted', { targetId: task.targetId, reason: 'all-targets-blocked' });
    }
    const resolvedPolicy = (() => { try { const row = store.db.prepare('SELECT record FROM task_policy WHERE session_id=?').get(sessionId); return row ? JSON.parse(row.record) : nextPolicy; } catch { return nextPolicy; } })();
    return { stale: false, archived: false, task: nextTask, receipt: effective, policy: resolvedPolicy,
      coverage, target, evidenceGain: gain };
  });
}
export function parseWorkerReceiptSummary(summary, task, row = {}) {
  const textValue = String(summary || '').trim();
  const candidates = [];
  if (textValue) {
    const fenced = [...textValue.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)].map(match => match[1]);
    candidates.push(...fenced, textValue);
    const first = textValue.indexOf('{');
    const last = textValue.lastIndexOf('}');
    if (first >= 0 && last > first) candidates.push(textValue.slice(first, last + 1));
  }
  let parsed = null;
  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object' && typeof value.taskId === 'string') { parsed = value; break; }
    } catch { /* a prose report is settled-with-gap, never success evidence */ }
  }
  const rows = rowsFromText(textValue);
  if (parsed) {
    return createWorkerReceipt({
      ...parsed, taskId: parsed.taskId || task.taskId, targetId: parsed.targetId || task.targetId,
      directionId: parsed.directionId || task.directionId, moduleId: parsed.moduleId || task.moduleId,
      taskRevision: parsed.taskRevision ?? task.taskRevision, goalRevision: parsed.goalRevision ?? task.goalRevision,
      workerId: row.childId || row.workerId || '', parentSession: row.parentId || row.parentSession || '',
      sessionId: row.parentId || row.parentSession || '', receiptIds: [...(parsed.receiptIds || []), ...rows].filter(Boolean),
    });
  }
  return createWorkerReceipt({
    taskId: task.taskId, targetId: task.targetId, directionId: task.directionId, moduleId: task.moduleId,
    taskRevision: task.taskRevision, goalRevision: task.goalRevision,
    workerId: row.childId || row.workerId || '', parentSession: row.parentId || row.parentSession || '',
    sessionId: row.parentId || row.parentSession || '',
    status: 'settled-with-gap', observations: textValue ? [textValue] : [],
    receiptIds: rows, blocker: { code: 'structured-receipt-missing', message: 'Worker 未返回结构化 WorkerReceipt JSON' },
  });
}
function rowsFromText(value) {
  return [...new Set([...String(value || '').matchAll(/\b(?:execution|browser|effect|interaction)-[a-f0-9-]{36}\b/gi)].map(match => match[0]))];
}
