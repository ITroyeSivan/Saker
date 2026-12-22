// Native Desktop workers. Persist progress, release live children after work.
import { createHash, randomUUID } from 'node:crypto';
import { writeTaskPolicy, ownedPurposeTasks, childAllowedTools } from './task-policy-record.js';
import { readTaskContext, saveTaskContext } from './task-context.js';
import { copyExecutionReceipts } from './execution-receipts.js';
import { resolveHostRuntime, createSubagentRunTracker, startHostActivation, releaseHostChild } from './host-bridge.js';
import { startTaskPolicy, taskPolicyStatus, readTaskPolicy, archiveTaskRound, effectivePolicy, ensureModelManagedTarget } from './task-policy.js';
import { normalizeTaskFlow } from './task-flow.js';
import { copySiteMaterials } from './business-materials.js';
import { parseRowRecord } from './row-record.js';
import { MAX_SITE_WORKERS } from './interaction.js';
import { reserveWorkerSlot, releaseWorkerSlot } from './worker-admission.js';
import { normalizeTaskScope, taskTermAllowsUrl, taskTermInPolicy, taskScopeAllowsAsset, taskScopeSummary, isLocalToolingUrl } from './task-scope.js';
import { readPlannerTask, leasePlannerTask, buildPlannerSnapshot, validateTypedTask, markPlannerTaskStatus, OPEN_TASK_STATUSES } from './planner.js';
import { reconcileWorkerReceipt, parseWorkerReceiptSummary, createWorkerReceipt } from './worker-receipts.js';
export const SITE_WORKER_SCHEMA = `CREATE TABLE IF NOT EXISTS site_workers (
 parent_session TEXT NOT NULL, child_id TEXT PRIMARY KEY, site TEXT NOT NULL,
 work_key TEXT NOT NULL DEFAULT '', record TEXT NOT NULL,
 UNIQUE(parent_session,site,work_key));`;
const activeStates = new Set(['starting', 'running', 'idle', 'closing', 'cleanup-failed']);
const liveOccupiedStates = new Set(['starting', 'running', 'idle', 'closing']);
const INTERNAL_CAPABILITIES = new Set(['recorded-http-execution', 'recorded-project-execution']);
import { workKey, claimWork, completeWork, releaseWork } from './work-lease.js';
const text = (value, label, max = 1000) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(label + ' must be bounded nonempty text');
  return value.trim();
};
const utf8Prefix = (value, maxBytes) => {
  const source = String(value || '');
  if (Buffer.byteLength(source, 'utf8') <= maxBytes) return source;
  let output = '';
  for (const character of source) {
    if (Buffer.byteLength(output + character, 'utf8') > maxBytes) break;
    output += character;
  }
  return output;
};
const workerScope = value => {
  const normalized = normalizeTaskScope({ target: value })
  if (normalized.terms.include.length !== 1) throw new Error('worker scope requires one URL, domain, wildcard, IP or CIDR')
  return normalized.target
};
const localPathTarget = value => {
  const text = String(value || '').trim()
  return /^file:/i.test(text) || /^[a-z]:[\\/]/i.test(text) || /^\\\\/.test(text)
    || /^\.{0,2}[\\/]/.test(text)
}
const typedId = (value, label, max = 240) => {
  const result = typeof value === 'string' ? value.trim() : '';
  if (!result || result.length > max) throw new Error('typed task ' + label + ' is required');
  return result;
};
/** Convert the immutable Planner task into the existing host worker input. */
export function plannerTaskToWorkerInput(task) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) throw new Error('typed task required');
  for (const [field, max] of [['taskId', 160], ['targetId', 240], ['directionId', 400], ['moduleId', 160]]) typedId(task[field], field, max);
  const target = typeof task.target === 'string' && task.target.trim()
    ? task.target.trim() : (task.targetUrl || task.site || '').trim();
  if (!target) throw new Error('typed task target is required');
  return {
    site: target,
    question: typeof task.objective === 'string' && task.objective.trim() ? task.objective.trim() : task.moduleId,
    reason: `Planner task ${task.taskId}: ${task.moduleId}/${task.directionId}`,
    need: 'independent-site-research',
    typedTask: task,
  };
}
/** Pure admission rule for one Planner-produced task under the current policy. */
export function workerAllowedTask(task, policy) {
  const reasons = [];
  if (!task || typeof task !== 'object' || Array.isArray(task)) return { ok: false, allowed: false, reasons: ['task-missing'] };
  for (const [field, max] of [['taskId', 160], ['targetId', 240], ['directionId', 400], ['moduleId', 160]]) {
    if (typeof task[field] !== 'string' || !task[field].trim() || task[field].length > max) reasons.push(field + '-missing');
  }
  if (!policy) reasons.push('task-policy-missing');
  else {
    if (policy.plannerMode !== 'internal-deterministic') reasons.push('planner-mode-off');
    if (policy.cancelled || policy.blocker || policy.modelBudgetBlock) reasons.push('task-stopped');
    if (Number(task.goalRevision) !== Number(policy.goalRevision)) reasons.push('goal-revision-stale');
    if (policy.activeTaskId && policy.activeTaskId !== task.taskId) reasons.push('another-task-active');
    const target = typeof task.target === 'string' ? task.target : (task.targetUrl || '');
    if (!target) reasons.push('target-missing');
    else if (isLocalToolingUrl(target)) reasons.push('target-is-local-tooling');
    else if (policy.scopeAuthority !== 'model'
      && !taskTermInPolicy(policy, target)
      && !taskScopeAllowsAsset(policy, { url: target, host: (() => { try { return new URL(target).hostname; } catch { return target; } })() })) {
      reasons.push('target-outside-policy');
    }
  }
  if (!Array.isArray(task.evidenceRequired) || !task.evidenceRequired.length) reasons.push('evidence-required-missing');
  if (typeof task.expectedSignal !== 'string' || !task.expectedSignal.trim()) reasons.push('expected-signal-missing');
  return { ok: reasons.length === 0, allowed: reasons.length === 0, reasons };
}
function lastAssistantText(agent) {
  try {
    const read = index => agent?.session?.eventAt ? agent.session.eventAt(index) : agent?.session?.events?.[index]
    const length = Number.isSafeInteger(agent?.session?.seq) ? agent.session.seq : (agent?.session?.events?.length || 0)
    for (let index = length - 1; index >= 0; index--) {
      const event = read(index)
      if (event?.type !== 'assistant/message') continue
      const text = event.data?.message?.content?.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
      if (text) return text.slice(0, 4000)
    }
  } catch { /* corrupted/partial child log remains unknown */ }
  return ''
}
export function siteWorkerRows(store, parentId) {
  return store.db.prepare('SELECT record FROM site_workers WHERE parent_session=? ORDER BY rowid').all(parentId)
    .map(row => parseRowRecord(row, { table: 'site_workers', key: 'parent_session', id: parentId }));
}
export function siteWorkerParent(store, childId) {
  return store.db.prepare('SELECT parent_session FROM site_workers WHERE child_id=?').get(childId)?.parent_session;
}
/** Host truth for continuable child capacity; never advertise more than the host can keep active. */
export function hostWorkerLimitInfo(ctx) {
  try {
    const subagents = ctx?.get?.('subagents') ?? ctx?.subagents;
    const getter = subagents?.config?.maxActiveSubagents;
    const value = typeof getter?.get === 'function' ? getter.get() : undefined;
    if (value === undefined || value === null)
      return { known: false, limit: 0, raw: null, reason: '宿主未返回子代理上限' };
    if (!Number.isInteger(value) || value < 0)
      return { known: false, limit: 0, raw: value, reason: '宿主返回的子代理上限无效' };
    if (value === 0)
      return { known: true, limit: 0, raw: 0, reason: '宿主上限为 0，未确认前不新增代理' };
    return { known: true, limit: Math.min(MAX_SITE_WORKERS, value), raw: value, reason: '' };
  } catch {
    return { known: false, limit: 0, raw: null, reason: '宿主子代理上限读取失败' };
  }
}
export function hostWorkerLimit(ctx) {
  return hostWorkerLimitInfo(ctx).limit;
}
function save(store, row) {
  store.db.prepare('INSERT INTO site_workers(parent_session,child_id,site,work_key,record) VALUES(?,?,?,?,?) ON CONFLICT(child_id) DO UPDATE SET site=excluded.site,work_key=excluded.work_key,record=excluded.record')
    .run(row.parentId, row.childId, row.site, row.workKey || '', JSON.stringify(row));
}
export function siteWorkerView(store, parentId) {
  const rows = [...siteWorkerRows(store, parentId), ...ownedPurposeTasks(store, parentId).map(row => ({
    childId: row.childId, site: row.target, question: row.question, focus: row.purpose || 'review',
    state: row.activationState || 'cleanup-failed', error: row.cleanupError || undefined,
    purposeTask: row.purposeTask === true,
  }))];
  return { active: rows.filter(row => row.state !== 'released').length,
    workers: rows.filter(row => row.state !== 'released').concat(rows.filter(row => row.state === 'released').slice(-8)).map(({ childId, site, question, focus, assistPurpose, state, report, error,
      taskId, targetId, directionId, moduleId, taskRevision, goalRevision, leaseId, cleanupState, typedSettled, receiptId }) => ({ childId, site, question, focus, assistPurpose, state,
      ...(taskId === undefined ? {} : { taskId }), ...(targetId === undefined ? {} : { targetId }),
      ...(directionId === undefined ? {} : { directionId }), ...(moduleId === undefined ? {} : { moduleId }),
      ...(taskRevision === undefined ? {} : { taskRevision }), ...(goalRevision === undefined ? {} : { goalRevision }),
      ...(leaseId === undefined ? {} : { leaseId }), ...(cleanupState === undefined ? {} : { cleanupState }),
      ...(typedSettled === undefined ? {} : { typedSettled }), ...(receiptId === undefined ? {} : { receiptId }),
      ...(report === undefined ? {} : { report }), ...(error === undefined ? {} : { error }) })), more: Math.max(0, rows.filter(row => row.state === 'released').length - 8) };
}

/**
 * A desktop restart loses in-memory Host agents. Keep the durable worker rows
 * honest: an active/starting row whose child agent is no longer running must
 * become cleanup-unconfirmed, not stay "running" forever. Queued roles have no
 * site_workers row and are intentionally left to the user's explicit resume.
 */
export function reconcileOrphanedSiteWorkers(store, parentId, isLive = () => false) {
  let changed = 0
  for (const row of siteWorkerRows(store, parentId)) {
    if (!activeStates.has(row.state) || row.state === 'cleanup-failed') continue
    if (isLive(row.childId)) continue
    row.state = 'cleanup-failed'
    row.error = 'Desktop restarted while the child Host agent was not running; cleanup unconfirmed, outcome unknown, no automatic replay'
    row.cleanupState = 'cleanup-unconfirmed'
    row.restartRecoveredAt = Date.now()
    if (row.taskId && !row.typedSettled && OPEN_TASK_STATUSES.includes(readPlannerTask(store, parentId, row.taskId)?.status || '')) {
      try {
        const task = readPlannerTask(store, parentId, row.taskId)
        const receipt = createWorkerReceipt({
          taskId: task.taskId, targetId: task.targetId, directionId: task.directionId, moduleId: task.moduleId,
          taskRevision: row.taskRevision, goalRevision: row.goalRevision, workerId: row.childId,
          parentSession: parentId, sessionId: parentId, leaseId: row.leaseId,
          status: 'settled-with-gap', observations: [row.error],
          blocker: { code: 'cleanup-unconfirmed', message: row.error, scope: 'worker' },
        })
        const reconciled = reconcileWorkerReceipt(store, receipt)
        row.typedSettled = true
        row.receiptId = reconciled.receipt?.receiptId || row.receiptId
      } catch { /* preserve the durable orphan row; index will pause the root task */ }
    }
    save(store, row)
    changed += 1
  }
  return { changed }
}
export function createSiteWorkers(ctx, getStore) {
  const service = key => ctx[key] || ctx.get?.(key), parents = new Map(), locks = new Set(), closing = new Map(), reportTimers = new Map();
  const toolDefinitions = (tools, agent) => {
    if (!tools) return null;
    if (typeof tools.schemas === 'function') return tools.schemas(agent);
    if (typeof tools.getAll === 'function') return tools.getAll(agent);
    return null;
  };
  const toolsOf = agent => {
    const hostTools = ctx.tools || ctx.get?.('tools');
    if (hostTools && (typeof hostTools.schemas === 'function' || typeof hostTools.getAll === 'function')) return hostTools;
    const scopedTools = agent?.ctx?.tools || agent?.ctx?.get?.('tools');
    if (scopedTools && (typeof scopedTools.schemas === 'function' || typeof scopedTools.getAll === 'function')) return scopedTools;
    return hostTools || scopedTools;
  };
  const childToolScopes = new Map();
  const childScopeFailures = new Map();
  const activations = new Map();
  const runTracker = createSubagentRunTracker(ctx);
  let settledHandler = null;
  function settleTypedRow(row, explicitReceipt) {
    if (!row?.taskId || row.typedSettled) return null;
    const store = getStore();
    const task = readPlannerTask(store, row.parentId, row.taskId);
    if (!task) return null;
    let receipt;
    if (explicitReceipt) {
      receipt = createWorkerReceipt({
        ...explicitReceipt,
        taskId: explicitReceipt.taskId || task.taskId,
        targetId: explicitReceipt.targetId || task.targetId,
        directionId: explicitReceipt.directionId || task.directionId,
        moduleId: explicitReceipt.moduleId || task.moduleId,
        taskRevision: explicitReceipt.taskRevision ?? task.taskRevision,
        goalRevision: explicitReceipt.goalRevision ?? task.goalRevision,
        workerId: explicitReceipt.workerId || row.childId,
        parentSession: row.parentId, sessionId: row.parentId,
        leaseId: explicitReceipt.leaseId || row.leaseId || '',
      });
    } else {
      receipt = parseWorkerReceiptSummary(row.report?.summary || '', task, row);
      receipt = createWorkerReceipt({ ...receipt, parentSession: row.parentId, sessionId: row.parentId,
        workerId: row.childId, leaseId: row.leaseId || receipt.leaseId || '' });
    }
    const result = reconcileWorkerReceipt(store, receipt);
    if (!result.stale) {
      row.typedSettled = true;
      row.receiptId = result.receipt?.receiptId || row.receiptId;
      row.settlementDigest = result.task?.settlementDigest || row.settlementDigest;
      row.settledAt = result.receipt?.settledAt || Date.now();
      row.settledState = result.task?.status || result.receipt?.status || '';
      try { save(store, row); } catch { /* released row will still be durable from cleanup */ }
    }
    return result;
  }
  const notifySettled = (row, state) => {
    try { settleTypedRow(row); }
    catch (error) { ctx.logger?.warn?.('typed worker settle: %s', error?.message || error); }
    try { settledHandler?.(row, state); }
    catch (error) { ctx.logger?.warn?.('worker settle: %s', error?.message || error); }
  };
  const runtime = () => {
    const subagents = service('subagents'), agents = service('agents');
    if (!subagents?.listDescendants || !agents?.get)
      throw new Error('Desktop native lifecycle controls unavailable; use the main agent');
    return { ...resolveHostRuntime({ subagents, agents }), api: 'activation' };
  };
  const parentIdOf = agent => {
    if (!agent?.session?.id || agent.session.header?.parentSession || siteWorkerParent(getStore(), agent.session.id)) throw new Error('only the main agent may manage workers');
    return String(agent.session.id);
  };
  async function reconcile(agent, signal) {
    const parentId = parentIdOf(agent), { subagents, agents } = runtime(), store = getStore();
    const descendants = await subagents.listDescendants(parentId, signal);
    if (descendants.some(row => row.kind === 'diagnostic')) throw new Error('worker inventory uncertain; no new delegation admitted');
    const live = descendants.filter(row => agents.get(row.id));
    for (const row of siteWorkerRows(store, parentId)) {
      if (agents.get(row.childId)) {
        if (row.state === 'released') { row.state = 'running'; save(store, row); }
        continue;
      }
      if (!activeStates.has(row.state) || row.state === 'cleanup-failed') continue;
      if (row.state !== 'starting' || row.runnerPid !== process.pid || descendants.some(child => child.id === row.childId)) await cleanup(agent, row.childId, 'confirm native settlement');
    }
    // Cleanup-unconfirmed rows remain visible and durable, but they no longer
    // have a Host child or an active worker reservation; do not let one failed
    // cleanup permanently block the Planner's next distinct TypedTask.
    const retained = siteWorkerRows(store, parentId).filter(row => liveOccupiedStates.has(row.state));
    const purpose = ownedPurposeTasks(store, parentId).filter(row => row.activationState !== 'released');
    return { count: new Set([...live.map(row => row.id), ...retained.map(row => row.childId), ...purpose.map(row => row.childId)]).size };
  }
  async function cleanup(agent, childId, reason = 'task ended') {
    const parentId = parentIdOf(agent), store = getStore();
    const rows = siteWorkerRows(store, parentId).filter(row => !childId || row.childId === childId);
    if (childId && !rows.length) throw new Error('worker not owned by this task');
    if (!rows.length) return siteWorkerView(store, parentId);
    const { subagents, agents, shape } = runtime();
    for (const row of rows) {
      clearTimeout(reportTimers.get(row.childId)); reportTimers.delete(row.childId);
      if (closing.has(row.childId)) { await closing.get(row.childId); continue; }
      if (!liveOccupiedStates.has(row.state) && !agents.get(row.childId)) continue;
      row.state = 'closing'; row.reason = text(reason, 'reason'); save(store, row);
      const release = (async () => { try {
        if (row.startupRollbackUncertain && row.runnerPid === process.pid) throw new Error('startup rollback was uncertain; restart Desktop before releasing this reservation');
        if (!row.report) {
          const childAgent = agents.get(row.childId);
          const summary = childAgent ? lastAssistantText(childAgent) : '';
          if (summary) row.report = { state: 'completed', summary, at: Date.now(), source: 'child-session-final-message' };
        }
        await releaseHostChild({ subagents, agents, shape }, {
          activation: activations.get(row.childId), childId: row.childId, parent: agent,
        });
        const latest = siteWorkerRows(store, parentId).find(item => item.childId === row.childId);
        if (latest.report) row.report = latest.report;
        row.state = 'released'; row.releasedAt = Date.now(); delete row.error;
        activations.delete(row.childId);
        if (row.workKey) { try { releaseWork(store, row.workKey, { worker: row.childId, generation: row.generation }); } catch { /* 租约可能已被接手 */ } }
        notifySettled(row, 'released');
      } catch (error) { row.state = 'cleanup-failed'; row.error = String(error.message || error); notifySettled(row, 'cleanup-failed'); }
      finally { save(store, row); releaseWorkerSlot(store, parentId, row.childId); } })();
      closing.set(row.childId, release);
      try { await release; } finally { closing.delete(row.childId); }
    }
    return siteWorkerView(store, parentId);
  }
  async function delegate(agent, input, signal) {
    const parentId = parentIdOf(agent);
    if (locks.has(parentId)) throw new Error('delegation already in progress');
    locks.add(parentId);
    const childId = randomUUID();
    try {
      const { subagents, agents, shape } = runtime(), store = getStore(), state = taskPolicyStatus(store, parentId);
      if (!state.configured || state.stopped) throw new Error('an active bounded task is required');
      const typedTask = input?.typedTask || null;
      const collaborative = state.policy.plannerMode === 'internal-deterministic';
      if (collaborative || typedTask) {
        if (!typedTask) throw new Error('planner_typed_task_required：协作执行只接受 Planner 产生的 TypedTask');
        const allowed = workerAllowedTask(typedTask, state.policy);
        if (!allowed.ok) throw new Error('typed_task_rejected：' + allowed.reasons.join('；'));
        const stored = readPlannerTask(store, parentId, typedTask.taskId);
        if (!stored || stored.status !== 'planned' || Number(stored.taskRevision) !== Number(typedTask.taskRevision)
          || Number(stored.goalRevision) !== Number(state.policy.goalRevision))
          throw new Error('typed_task_stale：Planner 任务不是当前 Goal 的待执行版本');
      }
      const focus = input.focus ?? state.policy.mode;
      if (!['regular', 'nday', '0day'].includes(focus)) throw new Error('invalid worker focus')
      const materialOnly = !input.site || String(input.site).trim() === 'task-materials'
      let site = materialOnly ? 'task-materials' : workerScope(input.site)
      const question = text(input.question, 'question', 4000), reason = text(input.reason, 'necessity', 2000);
      const roleInfo = input.role && typeof input.role === 'object' && !Array.isArray(input.role)
        ? {
            roleId: String(input.role.roleId || '').slice(0, 160),
            roleVersion: Number(input.role.roleVersion) || 0,
            title: String(input.role.title || '').slice(0, 160),
            objective: String(input.role.objective || '').slice(0, 4000),
            responsibilities: String(input.role.responsibilities || '').slice(0, 6000),
            deliverable: String(input.role.deliverable || '').slice(0, 3000),
            capabilities: Array.isArray(input.role.capabilities)
              ? input.role.capabilities.map(value => String(value).slice(0, 300)).slice(0, 32) : [],
            logicalParent: String(input.role.logicalParent || '').slice(0, 200),
            depth: Math.max(1, Math.min(2, Number(input.role.depth) || 1)),
            workId: String(input.role.workId || '').slice(0, 160),
            delegationRequestId: String(input.role.delegationRequestId || '').slice(0, 200),
            handoffContext: String(input.role.handoffContext || '').slice(0, 4000),
          }
        : null;
      if (!['large-site-materials', 'independent-site-research'].includes(input.need)) throw new Error('specific delegation need required');
      const context = readTaskContext(store, parentId) || { assets: [], requests: [], checks: [] };
      const scopeManaged = state.policy.scopeAuthority === 'model';
      if (!materialOnly && scopeManaged && !taskTermInPolicy(state.policy, site)) {
        const expanded = ensureModelManagedTarget(store, parentId, site, 'worker-scope-admission');
        if (expanded) state.policy = expanded;
      }
      const effective = effectivePolicy(store, state.policy);
      const selectedAssetIds = Array.isArray(input.assetIds) ? [...new Set(input.assetIds.map(String).filter(Boolean))].slice(0, 50) : []
      let selectedAssets = selectedAssetIds.length
        ? (context?.assets || []).filter(asset => selectedAssetIds.includes(asset.id))
        : (context?.assets || [])
      if (selectedAssetIds.length && selectedAssets.length !== selectedAssetIds.length)
        throw new Error('selected worker assets are missing from the task context')
      const scopedSelectedAssets = scopeManaged ? selectedAssets : selectedAssets.filter(asset => taskScopeAllowsAsset(effective, asset))
      if (selectedAssetIds.length && scopedSelectedAssets.length !== selectedAssets.length)
        throw new Error('selected worker assets are outside the current task scope')
      selectedAssets = scopedSelectedAssets
      if (!materialOnly && !scopeManaged && !taskTermInPolicy(state.policy, site)) {
        const requested = normalizeTaskScope({ target: site }).terms.include[0]
        const candidates = ['domain', 'ip'].includes(requested?.kind)
          ? selectedAssets.filter(asset => taskTermAllowsUrl(site, asset.url)
            && taskTermInPolicy(state.policy, asset.url))
          : []
        const narrowedSites = [...new Set(candidates.map(asset => asset.url))]
        if (narrowedSites.length !== 1) {
          const allowed = taskScopeSummary(state.policy).includePreview.join('、')
          throw new Error('delegation cannot expand the current task scope; use an allowed exact entry'
            + (allowed ? ': ' + allowed : ''))
        }
        site = workerScope(narrowedSites[0])
      }
      const scopedAssets = materialOnly
        ? selectedAssets
        : selectedAssets.filter(asset => taskTermAllowsUrl(site, asset.url))
      const assetOrigins = new Set(scopedAssets.map(asset => { try { return new URL(asset.url).origin } catch { return '' } }).filter(Boolean))
      const selectedMaterialIds = Array.isArray(input.materialIds)
        ? [...new Set(input.materialIds.map(String).filter(Boolean))].slice(0, 100) : []
      const selectedMaterialIdSet = new Set(selectedMaterialIds)
      const materialRecords = (() => {
        try {
          return store.db.prepare('SELECT record FROM business_materials WHERE session_id=? ORDER BY rowid').all(parentId)
            .map(row => { try { return JSON.parse(row.record); } catch { return null; } })
            .filter(record => {
              if (!record?.id) return false
              if (materialOnly && selectedMaterialIdSet.size) return selectedMaterialIdSet.has(String(record.id))
              if (materialOnly) return !record.site || assetOrigins.has(String(record.site))
              return !record.site || record.site === site
            })
        } catch { return [] }
      })()
      if (materialOnly && selectedMaterialIdSet.size
        && materialRecords.length !== selectedMaterialIdSet.size)
        throw new Error('selected worker materials are missing from the task context')
      if (!materialOnly && !scopeManaged && !taskTermInPolicy(state.policy, site)
        && !selectedAssets.some(asset => taskTermAllowsUrl(site, asset.url)))
        throw new Error('worker scope has no saved asset in the current task context')
      // Reuse is decided by the work identity (site + question + selected
      // material revision), before occupancy, so asking the same question again
      // does not hit the worker ceiling and get reported as a new-work failure.
      const relevantRequests = context.requests.filter(request => {
        try { return assetOrigins.has(new URL(request.endpoint).origin) } catch { return false }
      })
      const materialRevision = createHash('sha256').update(JSON.stringify([
        ...relevantRequests.map(request => 'request:' + String(request.id) + ':' + String(request.revision)).sort(),
        ...scopedAssets.map(asset => 'asset:' + String(asset.id) + ':' + String(asset.url)).sort(),
        ...materialRecords.map(record => 'material:' + String(record.id) + ':' + String(record.digest || '')).sort(),
      ])).digest('hex').slice(0, 32);
      const leaseKey = workKey({ endpoint: site, question,
        identity: typedTask ? 'typed-worker:' + typedTask.taskId : 'site-worker', materialRevision });
      const previous = siteWorkerRows(store, parentId).find(row => row.site === site
        && (row.workKey === leaseKey || row.workKey === parentId + ':' + leaseKey));
      if (previous && !typedTask) return { reused: true, childId: previous.childId, ...siteWorkerView(store, parentId), note: 'same site and question are already assigned; use send for an explicit continuation, no duplicate work created' };
      const inventory = await reconcile(agent, signal);
      const workerLimit = Math.min(state.policy.workerLimit ?? 1, hostWorkerLimit(ctx));
      if (inventory.count >= workerLimit) throw new Error('worker limit reached, including idle and failed-cleanup workers');
      const remaining = state.policy.budget.toolCalls === null
        ? null : state.policy.budget.toolCalls - state.policy.used.toolCalls;
      const workerTools = toolsOf(agent);
      const workerDefinitions = toolDefinitions(workerTools, agent);
      if (!workerDefinitions) throw new Error('worker tool schema service unavailable');
      const available = workerDefinitions.map(row => row.name);
      const nested = name => /^(?:ralph$|subagent(?:_|$)|send_message$|interrupt_agent$|list_agents$|list_subagent_models$|workflow$)/.test(name);
      const deny = available.filter(nested);
      if (input.tools !== undefined && (!Array.isArray(input.tools) || input.tools.length > 12
        || input.tools.some(name => typeof name !== 'string' || !available.includes(name) || nested(name)))) throw new Error('select at most 12 available non-delegating tools');
      // Assistants must retain ordinary working capability, not just reading.
      // Competition helpers already have the managed competition runner; adding
      // a second shell there would only widen the tool table.
      let workerPreset = '';
      try {
        workerPreset = ctx.agentPresets?.presetForSession?.(agent.session)
          ?? ctx.sessionProjections?.snapshot?.(agent.session)?.values?.agentPreset ?? '';
      } catch { /* projection unavailable: fall back to persisted metadata */ }
      if (!workerPreset) workerPreset = agent.session?.mode || agent.session?.header?.agentPreset || '';
      const competitionWorker = state.policy.sceneId === 'competition' || state.policy.scenario === 'competition'
        || workerPreset === 'ctf-solver';
      const baseWorkerTool = name => /^(?:read|glob|grep|skill|saker_material|saker_browser|project_document|project_request|competition_challenge|competition_execution|redteam_execution|saker_role|oob_probe)$/.test(name);
      const generalWorkerTool = name => /^(?:pwsh|powershell|exec_command|run_shell|run_code|bash|sh|write|edit|read_image|view_image|web_fetch|web_search)$/.test(name);
      const needed = name => baseWorkerTool(name) || (!competitionWorker && generalWorkerTool(name));
      // `run_code` is the PTC transport, not a registered business capability.
      // 0.2.2 exposes it only through the selected executor, so it never appears
      // in schemas(agent); keep that transport in the allow list without adding
      // it to the visible/business set. Native hosts simply never send it.
      const allowedTransport = 'run_code';
      // These are host-execution adapters, not model-facing tools. They remain
      // allowed through the dispatch guard while the schema stays hidden.
      const allow = [...new Set([...available.filter(needed), allowedTransport, ...INTERNAL_CAPABILITIES, ...(input.tools || [])])];
      // 工作键/租约（第 8.3 节）：同一目标+问题+资料版本跨进程唯一；接手提高 generation，
      // 旧工作者的迟到报告只作历史。
      // 必要资料版本（v6 第 8.3 节）：用资料的 (id, revision) 摘要，而不是条数 ——
      // 同一条请求被修订（条数不变）时工作键必须跟着变，否则会被当成同一份工作复用。
      // 依赖的资料（v6 第 8.3 节）：这个子代理会用到的请求记录与父任务文件材料，资料更新时按 ID 唤醒它，
      // 不做全局广播。ID 与资料列表/已读标记同源（request 用 `id:revision`，文件用 `file:<id>`）。
      const materialIds = [
        ...relevantRequests.map(request => String(request.id) + ':' + String(request.revision)),
        ...materialRecords.map(record => 'file:' + record.id),
      ];
      const lease = claimWork(store, parentId, {
        workKey: leaseKey, worker: childId, ttlMs: 15 * 60 * 1000, materialIds,
        ownerPid: process.pid, ownerRuntime: 'site-worker',
      });
      if (!reserveWorkerSlot(store, parentId, workerLimit, inventory.count, childId, { ownerRuntime: 'site-worker' })) {
        releaseWork(store, lease.workKey, { worker: childId, generation: lease.generation });
        throw new Error('worker limit reached, including concurrent reservations');
      }
      let leasedTask = null;
      if (typedTask) {
        try {
          leasedTask = leasePlannerTask(store, parentId, typedTask.taskId, {
            workerId: childId, leaseId: 'lease-' + randomUUID(), leaseRevision: lease.generation,
            expiresAt: lease.expiresAt, heartbeatAt: lease.heartbeatAt,
          }).task;
        } catch (error) {
          releaseWorkerSlot(store, parentId, childId);
          releaseWork(store, lease.workKey, { worker: childId, generation: lease.generation });
          throw error;
        }
      }
      const row = { parentId, childId, site, focus, question, reason, state: 'starting', createdAt: Date.now(), runnerPid: process.pid,
        deliveryMode: leasedTask ? 'silent' : 'parent',
        allowedTools: allow, assistPurpose: input.assistPurpose || '',
        workKey: lease.workKey, generation: lease.generation, ...(roleInfo ? { role: roleInfo } : {}),
        ...(leasedTask ? { taskId: leasedTask.taskId, targetId: leasedTask.targetId, directionId: leasedTask.directionId,
          moduleId: leasedTask.moduleId, taskRevision: leasedTask.taskRevision, goalRevision: leasedTask.goalRevision,
          leaseId: leasedTask.leaseId, leaseRevision: leasedTask.leaseRevision, plannerRevision: leasedTask.plannerRevision } : {}) };
      try { save(store, row); }
      catch (error) {
        releaseWorkerSlot(store, parentId, childId);
        releaseWork(store, lease.workKey, { worker: childId, generation: lease.generation });
        if (leasedTask) {
          try { markPlannerTaskStatus(store, parentId, leasedTask.taskId, 'failed', { error: String(error.message || error) }); }
          catch { /* best-effort settlement; worker never started */ }
        }
        throw error;
      }
      parents.set(parentId, agent);
      releaseWorkerSlot(store, parentId, childId);
      try {
      const childAssets = scopedAssets
      const belongs = endpoint => { try { return assetOrigins.has(new URL(endpoint).origin) } catch { return false } };
      const childRequests = context.requests.filter(request => belongs(request.endpoint));
      copyExecutionReceipts(store, parentId, childId, childRequests.map(request => request.responseReceiptId).filter(Boolean));
      saveTaskContext(store, childId, { ...context, assets: childAssets, requests: childRequests, checks: context.checks.filter(check => belongs(check.endpoint)) });
      if (!materialOnly) copySiteMaterials(store, parentId, childId, site);
      if (materialOnly) {
        for (const record of materialRecords) {
          store.db.prepare('INSERT OR REPLACE INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
            .run(childId, record.id, record.sourceUrl || '', record.digest || '', JSON.stringify(record));
        }
      }
      const fileOnly = materialOnly && childAssets.length === 0
      const childTarget = materialOnly ? childAssets.map(asset => asset.url).join('\n') : site
      startTaskPolicy(store, childId, { mode: focus, question, target: childTarget, fileOnly, stop: 'budget', parentSession: parentId,
        budget: { toolCalls: remaining,
          discoveryCalls: remaining === null ? 0 : Math.min(remaining, Math.max(0, state.policy.budget.discoveryCalls - state.policy.used.discoveryCalls)),
          workers: 0 } });
      const childPolicy = readTaskPolicy(store, childId);
      if (state.policy.sceneRootSession) {
        childPolicy.sceneRootSession = state.policy.sceneRootSession;
        childPolicy.sceneId = state.policy.sceneId;
        childPolicy.sceneRevision = state.policy.sceneRevision;
        childPolicy.competitionChallengeId = state.policy.competitionChallengeId || '';
        childPolicy.competitionChallengeRevision = state.policy.competitionChallengeRevision || 0;
      }
      if (state.policy.budget.deadline !== null && state.policy.budget.deadline !== undefined)
        childPolicy.budget.deadline = childPolicy.budget.deadline === null
          ? state.policy.budget.deadline
          : Math.min(childPolicy.budget.deadline, state.policy.budget.deadline);
      writeTaskPolicy(store, childId, childPolicy, 'worker-deadline-set', { workId: childId });
      const prompt = utf8Prefix([
        'Saker assist brief',
        ...(roleInfo ? [
          'Dynamic role: ' + roleInfo.title + ' v' + roleInfo.roleVersion,
          'Role objective: ' + roleInfo.objective,
          'Role responsibilities: ' + roleInfo.responsibilities,
          'Role deliverable: ' + roleInfo.deliverable,
          'Logical parent: ' + (roleInfo.logicalParent || 'root') + ' (depth ' + roleInfo.depth + ')',
          'Work item: ' + roleInfo.workId,
          'Requested capabilities: ' + (roleInfo.capabilities.length ? roleInfo.capabilities.join(', ') : 'use the authorized task tools'),
          ...(roleInfo.handoffContext ? ['Handoff context: ' + roleInfo.handoffContext] : []),
        ] : []),
        'Parent objective: ' + utf8Prefix(state.policy.question || '', 900),
        'Assigned goal: ' + question,
        'Purpose: ' + (input.assistPurpose || focus),
        'Target: ' + (materialOnly ? 'selected task materials' : site),
        ...(state.policy.sceneId === 'competition' ? [
          'Competition root: ' + state.policy.sceneRootSession,
          'Current challenge: ' + (state.policy.competitionChallengeId || 'not selected')
            + ' revision=' + (state.policy.competitionChallengeRevision || 0),
        ] : []),
        'Material IDs: ' + (selectedMaterialIds.length ? selectedMaterialIds.join(', ') : 'use the copied task index'),
        'Remaining tool-call budget: ' + (remaining === null ? 'not set' : String(remaining)),
        'Why this separate work is needed: ' + reason,
        ...(leasedTask ? [
          'Typed Planner task (execute exactly this one task; do not create goals, spawn sub-workers or change finding status):',
          JSON.stringify({ taskId: leasedTask.taskId, targetId: leasedTask.targetId, directionId: leasedTask.directionId,
            moduleId: leasedTask.moduleId, objective: leasedTask.objective, expectedSignal: leasedTask.expectedSignal,
            falsifier: leasedTask.falsifier, evidenceRequired: leasedTask.evidenceRequired, taskRevision: leasedTask.taskRevision,
            goalRevision: leasedTask.goalRevision }),
          'End with one JSON object (WorkerReceipt) with fields: receiptId, taskId, targetId, directionId, moduleId, status (succeeded|blocked|failed|refuted|settled-with-gap), observations, receiptIds, evidenceRefs, negativeResult, blocker, suggestedNext, taskRevision, goalRevision. Every completed/refuted claim must cite real execution receipt IDs; never turn a transport error into a negative conclusion.',
        ] : []),
        'Work directly with the available tools. Use the copied parent context and selected materials so the parent does not need to fetch them first. Do not start another agent, change task scope, reset budget or claim tool success as business impact.',
        'Finish with one ordinary concise answer: result, supporting observations, gaps, and next useful step. The host returns the result and child-session source location automatically; do not call a report tool or poll task status.',
      ].join('\n'), leasedTask ? 8192 : 4096);
        // v6 5.5：用户给站点子代理选了模型时覆盖 provider/model；未选则沿用当前会话模型。
        const workerModel = input.modelOptions === undefined ? state.policy?.workerModel : input.modelOptions;
        // One activation path. The bridge flattens rc.2 and only keeps the rc.1
        // request wrapper while the migration baseline still needs it.
        const activation = await startHostActivation({ subagents, agents, shape }, {
          provider: 'spawn', childId, label: question.slice(0, 70), name: 'saker-' + childId.slice(0, 8),
          signal, delivery: leasedTask ? 'caller' : 'parent', parent: agent, maxDepth: 1, prompt: [{ type: 'text', text: prompt }],
          ...(workerModel ? { agentOptions: { ...workerModel } } : {}),
        });
        activations.set(childId, activation);
        const run = runTracker.get(childId);
        if (run?.runId) {
          const latestRun = siteWorkerRows(store, parentId).find(item => item.childId === childId);
          if (latestRun) { latestRun.activationRunId = run.runId; save(store, latestRun); }
        }
        Promise.resolve(activation.result).catch(error => {
          const current = siteWorkerRows(getStore(), parentId).find(item => item.childId === childId);
          if (current && current.state !== 'released') {
            current.error = 'activation result failed: ' + String(error?.message || error); save(getStore(), current);
            return cleanup(agent, childId, 'activation failed');
          }
        }).catch(error => ctx.logger?.warn?.('worker cleanup: %s', error.message));
        const scopeFailure = childScopeFailures.get(childId);
        if (scopeFailure) {
          await cleanup(agent, childId, 'tool scope initialization failed');
          throw new Error('worker tool scope initialization failed: ' + scopeFailure);
        }
        const latest = siteWorkerRows(store, parentId).find(item => item.childId === childId);
        if (latest.state === 'starting') { latest.state = 'running'; save(store, latest); }
        if (!agents.get(childId)) await cleanup(agent, childId, 'confirm native settlement after admission');
        return { childId, ...siteWorkerView(store, parentId) };
      } catch (error) {
        releaseWorkerSlot(store, parentId, childId);
        row.state = 'cleanup-failed'; row.error = String(error.message || error); row.startupRollbackUncertain = error instanceof AggregateError; save(store, row);
        await cleanup(agent, childId, 'startup failed'); throw error;
      }
    } finally { locks.delete(parentId); }
  }
  async function send(agent, input, signal) {
    const parentId = parentIdOf(agent), store = getStore(), { subagents, agents } = runtime();
    if (locks.has(parentId)) throw new Error('worker admission already in progress');
    locks.add(parentId);
    try {
    if (!siteWorkerRows(store, parentId).some(row => row.childId === input.childId)) throw new Error('worker not owned by this task');
    const inventory = await reconcile(agent, signal), state = taskPolicyStatus(store, parentId);
    const row = siteWorkerRows(store, parentId).find(row => row.childId === input.childId);
    if (!state.configured || state.stopped) throw new Error('parent task stopped');
    if (['cleanup-failed', 'closing', 'starting'].includes(row.state)) throw new Error('worker lifecycle unresolved');
    if (!agents.get(row.childId) && inventory.count >= (state.policy.workerLimit ?? 1)) throw new Error('worker limit reached');
    const previousPolicy = readTaskPolicy(store, row.childId);
    if (previousPolicy?.parentRound !== state.policy.startedAt) {
      if (row.state !== 'released' || agents.get(row.childId)) throw new Error('previous round worker must be released before continuation');
      const context = readTaskContext(store, parentId)
      const belongs = endpoint => row.site === 'task-materials'
        ? (context?.assets || []).some(asset => { try { return new URL(asset.url).origin === new URL(endpoint).origin } catch { return false } })
        : taskTermAllowsUrl(row.site, endpoint);
      if (row.site !== 'task-materials' && (!taskTermInPolicy(state.policy, row.site) || !context?.assets.some(asset => belongs(asset.url))))
        throw new Error('continuation scope must remain in the current authorized task');
      archiveTaskRound(store, row.childId, 'parent-round-continuation');
      const continuedRequests = context.requests.filter(request => belongs(request.endpoint));
      copyExecutionReceipts(store, parentId, row.childId, continuedRequests.map(request => request.responseReceiptId).filter(Boolean));
      saveTaskContext(store, row.childId, { ...context, assets: context.assets.filter(asset => belongs(asset.url)), requests: continuedRequests, checks: context.checks.filter(check => belongs(check.endpoint)) });
      copySiteMaterials(store, parentId, row.childId, row.site);
      row.focus = state.policy.flow?.kind === 'regular-with-nday' ? (row.focus || state.policy.mode) : state.policy.mode;
      const remaining = state.policy.budget.toolCalls === null ? null
        : state.policy.budget.toolCalls - state.policy.used.toolCalls;
      startTaskPolicy(store, row.childId, { mode: row.focus, question: text(input.message, 'continuation', 4000).slice(0,600), target: row.site, stop: 'budget', parentSession: parentId,
        budget: { toolCalls: remaining,
          discoveryCalls: remaining === null ? 0 : Math.min(remaining, Math.max(0, state.policy.budget.discoveryCalls-state.policy.used.discoveryCalls)), workers: 0 } });
      const next = readTaskPolicy(store, row.childId);
      if (state.policy.sceneRootSession) {
        next.sceneRootSession = state.policy.sceneRootSession;
        next.sceneId = state.policy.sceneId;
        next.sceneRevision = state.policy.sceneRevision;
        next.competitionChallengeId = state.policy.competitionChallengeId || '';
        next.competitionChallengeRevision = state.policy.competitionChallengeRevision || 0;
      }
      if (state.policy.budget.deadline !== null) next.budget.deadline = Math.min(next.budget.deadline ?? Infinity, state.policy.budget.deadline);
      writeTaskPolicy(store, row.childId, next, 'worker-deadline-set', { workId: row.childId });
    }
    if (previousPolicy?.parentRound === state.policy.startedAt && previousPolicy.mode !== state.policy.mode && state.policy.flow?.kind === 'regular-to-nday' && state.policy.flow.phase === 'nday') {
      if (row.state !== 'released' || agents.get(row.childId) || previousPolicy.blocker || previousPolicy.cancelled) throw new Error('先释放并处理子任务阻碍，再继续Nday');
      const next = { ...previousPolicy, mode: 'nday', flow: normalizeTaskFlow('single', 'nday'), planComplete: false, queueComplete: false };
      delete next.finishedAt; row.focus = 'nday';
      writeTaskPolicy(store, row.childId, next, 'worker-mode-changed', { workId: row.childId });
    }
    if (taskPolicyStatus(store, row.childId).stopped) throw new Error('child blocked or exhausted; reconcile before continuation');
    parents.set(parentId, agent);
    const message = text(input.message, 'continuation', 4000), previous = structuredClone(row);
    row.reports = [...(row.reports || []), ...(row.report ? [row.report] : [])].slice(-10);
    delete row.report; row.state = 'starting'; row.runnerPid = process.pid; save(store, row);
    try {
      const messageId = await subagents.sendMessage(agent, row.childId, [{ type: 'text', text: message }], { signal });
      const latest = siteWorkerRows(store, parentId).find(item => item.childId === row.childId);
      if (latest.state === 'starting') { latest.state = 'running'; save(store, latest); }
      if (!agents.get(row.childId)) await cleanup(agent, row.childId, 'confirm continuation settled');
      return { childId: row.childId, messageId, ...siteWorkerView(store, parentId) };
    } catch (error) {
      if (agents.get(row.childId)) { row.state = 'cleanup-failed'; row.error = 'continuation admission uncertain: ' + error.message; save(store, row); await cleanup(agent, row.childId, 'continuation failed'); }
      else save(store, previous);
      throw error;
    }
    } finally { locks.delete(parentId); }
  }
  async function report(agent, input, signal) {
    const store = getStore(), parentId = siteWorkerParent(store, agent.session.id);
    if (!parentId) throw new Error('only an owned worker may report');
    const row = siteWorkerRows(store, parentId).find(row => row.childId === agent.session.id);
    if (!['completed', 'blocked', 'needs-user'].includes(input.state)) throw new Error('end/wait report state required');
    const report = { state: input.state, summary: text(input.summary, 'summary', 4000), at: Date.now(), source: 'submitted-worker-report, not a verified finding' };
    if (row.workKey) {
      const done = completeWork(store, row.workKey, { worker: row.childId, generation: row.generation, result: report });
      if (done.superseded) {
        row.supersededReports = [...(row.supersededReports || []), { ...report, reason: '迟到结果，仅作历史' }].slice(-10);
        save(store, row);
        return { saved: true, delivered: false, superseded: true, note: '该工作已被接手，迟到报告只作历史，不覆盖当前结果。' };
      }
    }
    row.report = report; save(store, row);
    const { subagents, agents } = runtime(), parent = agents.get(parentId); let delivered = false;
    try { if (!taskPolicyStatus(store, parentId).policy?.cancelled) {
      if (row.deliveryMode !== 'parent' && row.deliveryMode !== 'silent') {
        const label = row.assistPurpose ? '独立工作' : '站点任务';
        await subagents.sendMessage(agent, parentId, [{ type: 'text',
          text: `${label} ${row.question || row.site}，子会话 ${row.childId}：${input.state}。${row.report.summary} 需要核对时按这个子会话ID读取原文，不能把摘要当作已验证结论。` }], { signal });
        delivered = true;
      }
    } }
    catch (error) { row.error = 'report delivery failed: ' + String(error.message || error); save(store, row); }
    // Let the report tool settle and the child finish its final message first.
    // A bounded fallback releases a child that keeps going after reporting done.
    if (parent && !reportTimers.has(row.childId)) {
      const timeout = setTimeout(() => cleanup(parent, row.childId, 'reported end; final turn grace expired').catch(error => ctx.logger?.warn?.('worker cleanup: %s', error.message)), 15000);
      timeout.unref?.(); reportTimers.set(row.childId, timeout);
    }
    return { saved: true, delivered, releaseAfterTurn: !!parent };
  }
  async function assist(agent, input, signal) {
    const goal = text(input?.goal, 'goal', 1800);
    const purpose = ['investigate', 'analyze', 'verify', 'review'].includes(input?.purpose)
      ? input.purpose : 'investigate';
    const reason = input?.why
      ? text(input.why, 'why', 600)
      : purpose === 'review' ? '独立复核关键疑点或证据边界' : '完成一项边界清楚、可与主任务并行推进的工作';
    const materialIds = Array.isArray(input?.materialIds)
      ? [...new Set(input.materialIds.map(value => String(value).trim()).filter(Boolean))].slice(0, 100) : [];
    const assetIds = Array.isArray(input?.assetIds)
      ? [...new Set(input.assetIds.map(value => String(value).trim()).filter(Boolean))].slice(0, 50) : [];
    const requestedTarget = typeof input?.target === 'string' ? input.target.trim() : '';
    const target = localPathTarget(requestedTarget) ? '' : requestedTarget;
    const state = taskPolicyStatus(getStore(), parentIdOf(agent));
    if (!state.configured || state.stopped) throw new Error('an active bounded task is required');
    const requestedModel = input?.modelOptions && typeof input.modelOptions === 'object'
      && !Array.isArray(input.modelOptions) && input.modelOptions.provider && input.modelOptions.model
      ? input.modelOptions : null;
    const modelOptions = requestedModel || (input?.modelTier === 'review' || purpose === 'review'
      ? state.policy.reviewModel || state.policy.workerModel || null
      : state.policy.workerModel || null);
    return delegate(agent, {
      focus: state.policy.mode,
      question: goal,
      reason,
      need: target ? 'independent-site-research' : 'large-site-materials',
      ...(target ? { site: target } : {}),
      materialIds,
      assetIds,
      tools: Array.isArray(input?.tools) ? input.tools : undefined,
      modelOptions,
      assistPurpose: purpose,
      role: input?.role,
    }, signal);
  }
  // 0.2.1 的 startActivation 不再接受 toolFilter。worker 的工具面在 agent/created
  // 与 inbox 插入后按持久化的 allowedTools 重新收窄；这是可见性层，执行守卫另在
  // ctx.tools.guard 上按任务限制逐次校验。
  function bindChildToolScope(agent) {
    const childId = agent?.session?.id;
    if (!childId) return;
    const store = getStore();
    const allowedTools = childAllowedTools(store, childId);
    if (allowedTools === undefined) return;
    if (!Array.isArray(allowedTools)) throw new Error('worker allowedTools record is invalid');
    const allowed = new Set(allowedTools);
    const tools = toolsOf(agent);
    const scopedTools = agent?.ctx?.tools || agent?.ctx?.get?.('tools');
    const guardTools = tools;
    let names = [];
    const definitions = toolDefinitions(tools, agent);
    if (!definitions) throw new Error('worker tool schema service unavailable');
    names = definitions.map(item => item.name).filter(Boolean);
    // tools.restrict() only accepts global tool names, and 0.2.2 reserves
    // run_code for the PTC transport. Execution remains guarded either way.
    let restrictable = new Set();
    try {
      const view = tools.view?.(agent);
      if (view?.restrictableNames) restrictable = new Set(view.restrictableNames);
      else if (typeof tools.getAll === 'function') restrictable = new Set(tools.getAll().map(item => item.name).filter(Boolean));
      else restrictable = new Set(names);
    } catch { /* leave the execution guard authoritative */ }
    const deny = names.filter(name => name !== 'run_code' && !INTERNAL_CAPABILITIES.has(name) && !/^recorded-/.test(name)
      && restrictable.has(name) && !allowed.has(name));
    try { childToolScopes.get(childId)?.(); } catch { /* 旧 scope 随 agent 销毁 */ }
    let guardDispose;
    try {
      if (typeof guardTools?.guard !== 'function') throw new Error('worker dispatch guard unavailable');
      guardDispose = guardTools.guard(exec => {
        if (exec.agent?.session?.id !== childId) return undefined;
        const current = childAllowedTools(getStore(), childId);
        return Array.isArray(current) && current.includes(exec.name) ? undefined
          : 'worker_tool_not_allowed：当前助手未获准使用 ' + exec.name;
      });
      let dispose;
      if (deny.length && scopedTools && typeof scopedTools.restrict === 'function') {
        try {
          dispose = scopedTools.restrict({ deny });
        } catch (error) {
          const message = String(error?.message || error);
          const listed = message.match(/unknown (?:global|inherited) tools? (.*?); known (?:global|inherited) tools:/i)?.[1] || '';
          const unknown = new Set([...listed.matchAll(/"([^"]+)"/g)].map(match => match[1]));
          const filtered = deny.filter(name => !unknown.has(name));
          if (unknown.size && filtered.length && filtered.length < deny.length) {
            try { dispose = scopedTools.restrict({ deny: filtered }); } catch { /* execution guard remains authoritative */ }
          }
        }
      }
      childToolScopes.set(childId, () => {
        if (typeof guardDispose === 'function') guardDispose(); else guardDispose?.dispose?.();
        if (typeof dispose === 'function') dispose(); else dispose?.dispose?.();
      });
      childScopeFailures.delete(childId);
    } catch (error) {
      try { if (typeof guardDispose === 'function') guardDispose(); else guardDispose?.dispose?.(); } catch { /* host rollback owns the failed context */ }
      // 不静默：初始化失败必须让创建监听器本身拒绝，由宿主回滚该次 activation。
      const message = 'worker tool scope initialization failed: ' + String(error?.message || error);
      childScopeFailures.set(childId, message);
      ctx.logger?.warn?.('%s', message);
      throw new Error(message);
    }
  }
  ctx.on?.('agent/created', ({ agent }) => bindChildToolScope(agent));
  ctx.on?.('agent/inbox/inserted', ({ agent }) => bindChildToolScope(agent));
  ctx.on?.('agent/disposed', ({ agent }) => {
    const store = getStore(), parentId = siteWorkerParent(store, agent.session.id);
    try { childToolScopes.get(agent.session.id)?.(); } catch { /* agent scope 随 agent 销毁 */ }
    childToolScopes.delete(agent.session.id);
    childScopeFailures.delete(agent.session.id);
    if (parentId) {
      clearTimeout(reportTimers.get(agent.session.id)); reportTimers.delete(agent.session.id);
      const row = siteWorkerRows(store, parentId).find(row => row.childId === agent.session.id);
      if (row.state !== 'cleanup-failed') {
        if (!row.report) {
          const summary = lastAssistantText(agent);
          row.report = { state: summary ? 'completed' : 'blocked',
            summary: summary || '子任务结束，未留下文字总结；请查看子会话的实际证据，不据此确认漏洞。',
            at: Date.now(), source: 'child-session-final-message' };
        }
        row.state = 'released'; row.releasedAt = Date.now(); save(store, row); notifySettled(row, 'released');
      }
    }
    if (parents.has(agent.session.id)) { parents.delete(agent.session.id); return cleanup(agent, undefined, 'parent disposed'); }
  });
  ctx.on?.('agent/turn-stopping', async ({ agent, turn }) => {
    const store = getStore(), parentId = siteWorkerParent(store, agent.session.id);
    if (!parentId || agent.inbox?.hasPending === true) return;
    const row = siteWorkerRows(store, parentId).find(item => item.childId === agent.session.id);
    if (row.report) {
      const parent = service('agents')?.get(parentId);
      if (parent) setTimeout(() => cleanup(parent, row.childId, 'reported task ended').catch(error => ctx.logger?.warn?.('worker cleanup: %s', error.message)), 0);
      return;
    }
    let latest;
    if (agent.session.eventAt && Number.isSafeInteger(agent.session.seq)) {
      for (let index = agent.session.seq-1; index >= 0; index--) {
        const event = agent.session.eventAt(index);
        if (event?.type === 'assistant/message' && event.data.turn === turn) { latest=event; break; }
      }
    } else latest = agent.session.events?.findLast(event => event.type === 'assistant/message' && event.data.turn === turn);
    const message = latest?.data.message;
    const summary = message?.content?.filter(block => block.type === 'text').map(block => block.text).join('\n').slice(0, 4000);
    await report(agent, { state: 'completed', summary: summary || '本轮子任务结束；未收到文字总结，请查看子会话的实际证据，不据此确认漏洞。' }, AbortSignal.timeout(5000));
    const parent = service('agents')?.get(parentId);
    if (parent) setTimeout(() => cleanup(parent, row.childId, 'task ended').catch(error => ctx.logger?.warn?.('worker cleanup: %s', error.message)), 0);
  });
  async function stopAndReport(parent, row, state) {
    if (closing.has(row.childId)) return;
    const { subagents, agents } = runtime(), store = getStore();
    if (!row.report) {
      row.report = { state: 'blocked', summary: state.policy?.blocker?.reason || ('子任务停止：' + state.reason),
        at: Date.now(), source: 'host-task-state', evidence: state.policy?.blocker?.evidence }; save(store, row);
      const child = agents.get(row.childId);
      if (child && !taskPolicyStatus(store, row.parentId).policy?.cancelled) {
        try { await subagents.sendMessage(child, row.parentId, [{ type: 'text', text: `站点${row.site}已停止请求：${row.report.summary}。证据：${row.report.evidence || row.childId}。不能继续绕行；请向用户汇报实际阻碍。` }], { signal: AbortSignal.timeout(5000) }); }
        catch (error) { row.error = 'stop report delivery failed: ' + error.message; save(store, row); }
      }
    }
    await cleanup(parent, row.childId, 'stopped or timed out');
  }
  const timer = setInterval(() => {
    for (const [id, parent] of parents) {
      try {
        for (const row of siteWorkerRows(getStore(), id)) if (activeStates.has(row.state)) {
          const state = taskPolicyStatus(getStore(), row.childId);
          if (state.stopped) stopAndReport(parent, row, state).catch(error => ctx.logger?.warn?.('worker cleanup: %s', error.message));
        }
      }
      catch (error) { ctx.logger?.warn?.('worker status: %s', error.message); }
    }
  }, 2000); timer.unref?.();
  async function startTypedWorker(parentAgent, task, signal) {
    const store = getStore();
    const parentId = parentIdOf(parentAgent);
    const state = taskPolicyStatus(store, parentId);
    const allowed = workerAllowedTask(task, state.policy);
    if (!allowed.ok) throw new Error('typed_task_rejected：' + allowed.reasons.join('；'));
    const stored = readPlannerTask(store, parentId, task.taskId);
    if (!stored || stored.status !== 'planned' || Number(stored.taskRevision) !== Number(task.taskRevision))
      throw new Error('typed_task_stale：任务已变更或不在待执行状态');
    const input = plannerTaskToWorkerInput(stored);
    return delegate(parentAgent, { ...input, focus: state.policy.mode, typedTask: stored }, signal);
  }
  function settleTypedWorker(parentAgent, workerId, receipt) {
    const store = getStore();
    const parentId = parentIdOf(parentAgent);
    const row = siteWorkerRows(store, parentId).find(item => item.childId === String(workerId || ''));
    if (!row) throw new Error('typed worker not owned by this task');
    if (!row.taskId) throw new Error('worker is not a typed Planner worker');
    if (row.typedSettled) return { idempotent: true, stale: false, receiptId: row.receiptId || null,
      task: readPlannerTask(store, parentId, row.taskId), evidenceGain: row.evidenceGain || null };
    const result = settleTypedRow(row, receipt);
    if (!result) throw new Error('typed worker settlement unavailable');
    return result;
  }
  return { delegate, assist, send, report, cleanup, startTypedWorker, settleTypedWorker,
    setSettledHandler(handler) { settledHandler = typeof handler === 'function' ? handler : null; },
    async status(agent, signal) { const id = parentIdOf(agent); parents.set(id, agent); await reconcile(agent, signal); return siteWorkerView(getStore(), id); },
    async dispose() { clearInterval(timer); runTracker.dispose(); for (const timeout of reportTimers.values()) clearTimeout(timeout); reportTimers.clear(); await Promise.allSettled([...parents.values()].map(parent => cleanup(parent, undefined, 'plugin unloaded'))); } };
}
