// Workbench read model and the single command surface used by both the native
// conversation strip and the full management page. Reads never start a model or
// mutate a task; commands are idempotent by commandId and re-check ownership.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { sessionWorkingDirectory } from 'dsh-saker/working-directory'
import { allFindings, getFinding, registerFinding, updateFinding } from './store.js'
import { readTaskContext } from './task-context.js'
import { readTaskPolicy, taskPolicyStatus, taskOverview, startTaskPolicy, pauseTaskPolicy, resumeTaskPolicy, archiveTaskRound, updateTaskProgress } from './task-policy.js'
import { taskTransaction } from './task-policy-record.js'
import { writeTaskPolicy } from './task-policy-record.js'
import { readChecks } from './checked.js'
import { knowledgeReadiness } from './knowledge-index.js'
import { taskCostOverview } from './task-cost.js'
import { taskElapsed } from './task-duration.js'
import { listRoleSpecs, listWorkItems, listRoleInstances, listAttempts, listRoleMessages, readRoleSpec, readWorkItem, createRoleSpec, createWorkItem, updateWorkItem, roleStatus, reconcileReleasedRoleSettlements } from './role-orchestration.js'
import { listWorkflowDefinitions, readWorkflowDefinition, saveWorkflowDefinition, selectWorkflow, selectedWorkflow, latestWorkflowRun } from './workflow/store.js'
import { siteWorkerRows, siteWorkerView } from './site-workers.js'
import { componentStatus } from './component-research.js'
import { moduleCapabilityResolver } from './module-capabilities.js'
import { projectSnapshot } from './artifact-files.js'
import { plannerRoleSummary } from './planner.js'
import { redactValue, redactSensitiveText } from './redaction.js'
import { materialsDetail } from './materials-view.js'
import { buildEvidenceIndex, resolveEvidenceRef } from './evidence-resolve.js'
import { EXECUTION_PREVIEW_CHAR_LIMIT, executionReceiptListProjection, readExecutionReceipt } from './execution-receipts.js'
import { listFindingEvidenceReviews, readFindingEvidenceReviews, reviewBasisDigest } from './finding-evidence-reviews.js'
import { attachFindingPresentations, findingPresentationDetail, formalBasisDigest,
  formalContentBasisDigest,
  readFindingPresentationMeta, saveFindingFormalReview, saveFindingName,
  findingAccessAllowed, findingEditAllowed, assertFindingVisible, readFindingNameRequest,
  readFindingFormalRequest } from './finding-presentation-store.js'
import { FORMAL_SEVERITIES, FORMAL_SEVERITY_LABELS, REVIEW_STATE_LABELS, findingsSummary,
  formalSeverityRank, normalizeSourceKind, toFindingPresentation, dedupeFindingPresentations,
  findingPresentationRevision } from './finding-presentation.js'
import { readFindingNote, saveFindingNote } from './finding-notes.js'
import { normalizedModelUsage, modelBudgetOwner, modelBudgetOverview } from './model-budget.js'
import {
  managedFileReferencedByAnyRound, purgeFileCandidates,
  recyclePurgeFiles, listPendingPurgeFiles, resumePendingPurgeFiles,
} from './purge-files.js'
import {
  listModuleDefinitions, detailModuleDefinition, archiveModuleDefinition,
  readModulePreference, writeModulePreference, defineModuleDraft, reviseModuleDraft,
  saveModulePersonal, beginModuleInvocation, finishModuleInvocation,
  cancelModuleInvocation, listModuleInvocations, detailModuleInvocation,
} from './test-module-registry.js'
import {
  analysisMethodSelection, listAnalysisMethods, readAnalysisMethod,
  saveAnalysisMethod, selectAnalysisMethod,
} from './analysis-methods.js'
import {
  attributedObjectMetaRows, attributedObjectRecordsByEntryId, attributedObjectRows, currentRoundScope, ensureRoundScope,
  objectVersionOf, roundIdOf, roundScope, roundScopesForRoot,
} from './round-attribution.js'

const digest = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
const json = value => { try { return JSON.parse(value) } catch { return null } }
// Two Desktop windows share one Host process and can submit the same commandId
// at the same time. Keep the in-flight promise so the second window waits for
// the first result instead of executing a second side effect.
const commandInFlight = new Map()
const iso = value => { const n = typeof value === 'number' ? value : Date.parse(value || ''); return Number.isFinite(n) ? new Date(n).toISOString() : '' }
const nowIso = () => new Date().toISOString()
const pageLimit = page => [20, 50, 100].includes(Number(page?.limit)) ? Number(page.limit) : 20
const decodeCursor = cursor => {
  if (!cursor) return { offset: 0, invalid: false }
  try {
    const value = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'))
    return {
      offset: Number.isSafeInteger(value.offset) && value.offset >= 0 ? value.offset : 0,
      revision: typeof value.revision === 'string' ? value.revision : '',
      query: typeof value.query === 'string' ? value.query : '',
      anchor: value.anchor && typeof value.anchor === 'object' ? value.anchor : null,
      pageBoundary: value.pageBoundary === true,
      limit: Number.isSafeInteger(value.limit) ? value.limit : 0,
      invalid: false,
    }
  } catch { return { offset: 0, invalid: true } }
}
const encodeCursor = value => Buffer.from(JSON.stringify(typeof value === 'number' ? { offset: value } : value), 'utf8').toString('base64url')
const bounded = (value, max = 500) => String(value ?? '').slice(0, max)
const sortableTime = value => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  const text = String(value ?? '').trim()
  if (/^-?\d+(?:\.\d+)?$/.test(text)) {
    const numeric = Number(text)
    if (Number.isFinite(numeric)) return numeric
  }
  const n = Date.parse(text)
  return Number.isFinite(n) ? n : 0
}

function queryDigest(query, limit) {
  return digest({ context: query.context || {}, filter: query.filter || {}, sort: query.sort || {}, limit })
}
function rowIdentity(row) {
  if (!row || typeof row !== 'object') return ''
  const parts = []
  for (const key of ['rootId', 'sessionId', 'findingId', 'roundId', 'kind', 'roleId', 'methodId', 'workId',
    'executionId', 'commandId', 'moduleId', 'id', 'revision', 'objectVersion']) {
    if (row[key] !== undefined && row[key] !== null && String(row[key]) !== '') parts.push(key + ':' + String(row[key]))
  }
  if (parts.length) return parts.join('|')
  return JSON.stringify(row)
}
function rowAnchorId(row) {
  return String(row?.findingId ?? row?.id ?? row?.rootId ?? row?.roundId ?? '')
}
function pageResult(data, query, sourceRevision, extra = {}) {
  const limit = pageLimit(query.page)
  const cursor = decodeCursor(query.page?.cursor)
  const queryHash = queryDigest(query, limit)
  const explicitAnchor = query.page?.anchor || query.context?.anchor || null
  const anchor = explicitAnchor || cursor.anchor
  let offset = cursor.offset
  const numericPage = Number(query.page?.number)
  if (!query.page?.cursor && Number.isSafeInteger(numericPage) && numericPage > 0) {
    offset = Math.min(Math.floor(Math.max(0, data.length - 1) / limit) * limit,
      (numericPage - 1) * limit)
  }
  let stale = false
  let anchorLocated = false
  const cursorIncomplete = !!query.page?.cursor
    && (cursor.invalid || !cursor.revision || !cursor.query || !cursor.limit)
  const cursorQueryMatches = !cursor.query || cursor.query === queryHash
  if (query.page?.cursor && (cursorIncomplete || (cursor.revision && cursor.revision !== sourceRevision) || !cursorQueryMatches)) {
    stale = true
    offset = 0
    if (anchor && cursorQueryMatches && !cursorIncomplete) {
      const anchorKey = anchor.key || rowIdentity(anchor)
      const matches = anchorKey ? data.map((row, index) => rowIdentity(row) === anchorKey ? index : -1).filter(index => index >= 0) : []
      let index = matches.length === 1 ? matches[0] : -1
      if (index < 0 && anchor.id && (anchor.rootId || anchor.roundId || anchor.kind)) {
        const structured = data.map((row, rowIndex) => {
          const id = rowAnchorId(row)
          if (id !== String(anchor.id)) return -1
          if (anchor.rootId && String(row.rootId ?? row.sessionId ?? '') !== String(anchor.rootId)) return -1
          if (anchor.roundId && String(row.roundId || '') !== String(anchor.roundId)) return -1
          if (anchor.kind && row.kind && String(row.kind) !== String(anchor.kind)) return -1
          return rowIndex
        }).filter(rowIndex => rowIndex >= 0)
        if (structured.length === 1) index = structured[0]
      }
      if (index < 0 && anchor.id && !(anchor.rootId || anchor.roundId || anchor.kind)) {
        const idMatches = data.map((row, rowIndex) =>
          rowAnchorId(row) === String(anchor.id) ? rowIndex : -1).filter(rowIndex => rowIndex >= 0)
        if (idMatches.length === 1) index = idMatches[0]
      }
      if (index >= 0) {
        offset = Math.floor(index / limit) * limit
        if (cursor.pageBoundary && !explicitAnchor && offset >= data.length)
          offset = Math.floor(Math.max(0, data.length - 1) / limit) * limit
        anchorLocated = true
      }
    }
  }
  const focusKey = String(query.page?.focusKey || '')
  let focusLocated = false
  if (focusKey) {
    const focusIndex = data.findIndex(row => rowIdentity(row) === focusKey || rowAnchorId(row) === focusKey)
    if (focusIndex >= 0) {
      // 显式 key 来自跨页的来源链接；直接定位到它所在的页，而不是打开首项。
      offset = Math.floor(focusIndex / limit) * limit
      focusLocated = true
    }
  }
  const rows = data.slice(offset, offset + limit)
  const hasMore = offset + rows.length < data.length
  const nextAnchor = rows.at(-1) ? { key: rowIdentity(rows.at(-1)), id: rowAnchorId(rows.at(-1)) } : null
  const notices = stale ? [...(extra.notices || []), anchorLocated
    ? '列表有更新，已定位到原选中记录'
    : anchor ? '原选中记录已离开结果集；已回到第一页并保留筛选'
      : '列表有更新，已回到第一页并保留筛选'] : [...(extra.notices || [])]
  if (focusKey && !focusLocated) notices.unshift('指定的资产已不在当前筛选结果中，未自动打开其他资产')
  const pageCount = Math.max(1, Math.ceil(data.length / limit))
  return {
    ok: true,
    data: rows,
    sourceRevision,
    revisionVector: { saker: sourceRevision },
    updatedAt: extra.updatedAt || nowIso(),
    stale,
    page: { nextCursor: hasMore ? encodeCursor({ offset: offset + rows.length, revision: sourceRevision, query: queryHash, limit, anchor: nextAnchor, pageBoundary: true }) : null,
      hasMore, total: data.length, totalKnown: true, page: Math.floor(offset / limit) + 1, pages: pageCount, pageSize: limit },
    capabilities: extra.capabilities || {},
    notices,
    ...(extra.nextChoice !== undefined ? { nextChoice: extra.nextChoice } : {}),
    ...(extra.activeSelection !== undefined ? { activeSelection: extra.activeSelection } : {}),
    ...(extra.selectedMethod !== undefined ? { selectedMethod: extra.selectedMethod } : {}),
    ...(extra.selectionRevision !== undefined ? { selectionRevision: extra.selectionRevision } : {}),
    ...(extra.selectionLocked !== undefined ? { selectionLocked: extra.selectionLocked } : {}),
    ...(extra.snapshotId !== undefined ? { snapshotId: extra.snapshotId, filterDigest: extra.filterDigest || '' } : {}),
    ...(extra.summary !== undefined ? { summary: extra.summary } : {}),
  }
}

function tableExists(store, name) {
  return !!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name)
}

function ensureRoot(store, rootId, policy = readTaskPolicy(store, rootId), scope = {}) {
  if (!rootId || !policy) return null
  const now = Date.now()
  const previousRoot = store.db.prepare('SELECT project_key FROM saker_business_roots WHERE root_id=?').get(rootId)
  const projectKey = String(scope.projectKey || previousRoot?.project_key || policy.projectKey || '')
  store.db.prepare(`INSERT INTO saker_business_roots(root_id,host_root_session,project_key,task_kind,created_at,updated_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(root_id) DO UPDATE SET updated_at=excluded.updated_at,
    project_key=CASE WHEN excluded.project_key<>'' THEN excluded.project_key ELSE project_key END,
    task_kind=excluded.task_kind, host_root_session=excluded.host_root_session`)
    .run(rootId, String(scope.hostSessionId || policy.hostSessionId || rootId), projectKey,
      String(policy.scenario || policy.mode || ''), Number(policy.startedAt) || now, now)
  const generation = generationOf(store, rootId)
  const state = taskPolicyStatus(store, rootId)
  store.db.prepare(`INSERT INTO saker_run_generations(root_id,generation,control_state,revision,admitted_at,deadline_at,cleanup_state,record,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(root_id,generation) DO UPDATE SET
    control_state=excluded.control_state, revision=excluded.revision,
    deadline_at=excluded.deadline_at, cleanup_state=excluded.cleanup_state, updated_at=excluded.updated_at`)
    .run(rootId, generation, controlStateOf(state), Number(policy.policyRev) || 1, Number(policy.startedAt) || now,
      Number(policy.budget?.deadline) || null, cleanupStateOf(store, rootId), JSON.stringify({ startedAt: policy.startedAt }), now)
  currentRoundScope(store, rootId, {
    policy, generation, projectKey,
    targetKey: scope.targetKey || targetKeyOf(policy.primaryTarget || policy.target),
    targetId: scope.targetId || policy.targetId,
    environmentId: scope.environmentId || policy.environmentId,
    hostSessionId: scope.hostSessionId || policy.hostSessionId,
    label: scope.label || scope.targetLabel || policy.primaryTarget || policy.target,
    state: 'current', source: 'workbench',
  })
  return { rootId, generation }
}

function generationOf(store, rootId) {
  const rounds = Number(store.db.prepare('SELECT COUNT(*) AS n FROM task_rounds WHERE session_id=?').get(rootId)?.n || 0)
  return rounds + 1
}

function controlStateOf(state) {
  if (!state?.configured) return 'ready'
  if (state.policy?.cancelled) return 'stopped'
  if (state.phase === 'completed') return 'completed'
  if (state.phase === 'idle') return 'turn-ended'
  if (state.stopped) return 'paused'
  return 'active'
}

function cleanupStateOf(store, rootId) {
  const rows = siteWorkerRows(store, rootId)
  if (rows.some(row => row.state === 'cleanup-failed')) return 'unknown'
  if (rows.some(row => row.state === 'closing')) return 'pending'
  return 'clear'
}

function findingState(row) {
  if (row.status === 'verified') return 'verified'
  if (row.status === 'false-positive') return 'not-reproduced'
  if (row.status === 'suspect') return 'candidate'
  if (row.status === 'fixed') return 'fixed'
  return 'needs-recheck'
}

function runtimeStateOf(state) {
  if (!state?.configured) return 'ready'
  if (state.policy?.cancelled) return 'stopped'
  if (state.phase === 'completed') return 'completed'
  if (state.phase === 'waiting-info') return 'paused'
  if (state.phase === 'failed') return 'stopped'
  if (state.phase === 'paused') return 'paused'
  if (state.phase === 'idle') return 'turn-ended'
  return 'active'
}

function businessStateOf(state) {
  if (!state?.configured) return 'ready'
  if (state.policy?.cancelled) return 'stopped'
  if (state.phase === 'completed') return 'ended'
  if (state.phase === 'waiting-info') return 'waiting-user'
  if (state.phase === 'failed') return 'failed'
  if (state.phase === 'idle') return 'turn-ended'
  if (state.phase === 'paused') return 'paused'
  return 'running'
}

function attentionOf(policy, state) {
  if (policy?.blocker) return {
    kind: 'root-blocker',
    reason: policy.blocker.reason || policy.blocker.code || '任务受阻',
    evidence: String(policy.blocker.evidence || '').slice(0, 240),
    next: '处理阻碍后明确继续；处理前不会自动绕行',
  }
  if (policy?.awaitingConfirmation) return {
    kind: 'scope-confirmation',
    reason: policy.awaitingConfirmation.note || '阶段完成，等待你确认下一范围',
    next: '确认下一步范围，或停止本轮',
  }
  if (policy?.pendingChange) return {
    kind: 'scope-change',
    reason: policy.pendingChange.summary || '范围或额度修改待确认',
    next: '逐项确认扩大范围或额度的改动',
  }
  return null
}

function findingSummary(row) {
  return {
    findingId: row.id, sessionId: row.session_id, seq: Number(row.seq) || row.seq || null,
    revision: row.updated_at || row.created_at || '',
    mode: row.mode || '',
    severity: row.severity, verificationState: findingState(row), status: row.status,
    evidenceLevel: row.evidence_level, title: row.title, summary: row.summary,
    target: row.target, identity: row.identity, proofKind: row.proof_kind,
    sourceOrigin: row.source_origin, updatedAt: row.updated_at, verifiedAt: row.verified_at,
    createdAt: row.created_at || row.createdAt || '',
    secondRating: row.second_rating, retestAt: row.retest_at, retestNote: row.retest_note,
    evidenceRefs: json(row.evidence_refs) || [],
  }
}

function decorateFindingRow(store, owner, row) {
  const id = row.findingId || row.id
  let full = null
  let deliveryReadError = ''
  try { full = owner && id ? getFinding(store, owner, id) : null } catch (error) { full = null; deliveryReadError = String(error?.message || error) }
  const delivery = full?.delivery || null
  const refs = Array.isArray(row.evidenceRefs) ? row.evidenceRefs : []
  const gaps = delivery?.gaps || []
  const missing = gaps.includes('actual-evidence-reference-invalid')
    || (refs.length > 0 && gaps.includes('actual-evidence-missing'))
  const available = delivery?.actualEvidence === true && !missing
  const evidenceState = refs.length ? 'available' : 'none'
  const referenceState = available ? 'available' : missing ? 'missing'
    : refs.length ? 'unresolved' : 'none'
  let userReview = null, reviewReadError = ''
  try {
    userReview = owner && id ? store.db.prepare(`SELECT decision,note,created_at FROM finding_evidence_reviews
      WHERE session_id=? AND finding_id=? ORDER BY review_seq DESC LIMIT 1`).get(owner, id) : null
  } catch (error) { userReview = null; reviewReadError = String(error?.message || error) }
  const method = delivery?.method
  const deliveryKey = method
    ? JSON.stringify([String(owner || full?.sessionId || ''), String(method.endpoint || ''), String(method.mechanism || '')])
    : ''
  const concise = value => String(value || '').trim().slice(0, 600)
  return { ...row,
    description: concise(row.description || full?.description || ''),
    impact: concise(row.impact || full?.impact || ''),
    chain: concise(row.chain || full?.chain || ''),
    evidence: concise(row.evidence || full?.evidence || ''),
    reproduction: concise(row.reproduction || full?.reproduction || ''),
    cwe: row.cwe || full?.cwe || '',
    proofKind: row.proofKind || full?.proofKind || '',
    evidenceCount: refs.length, evidenceState,
    evidenceHint: refs.length ? '查看依据' : '原件未保存',
    referenceState,
    delivery: delivery ? { ready: delivery.ready === true, gaps,
      missing: delivery.missing || [], actualEvidence: delivery.actualEvidence === true,
      independentReview: delivery.independentReview === true, reviewRecommended: delivery.reviewRecommended === true } : null,
    deliveryKey,
    userReview: userReview ? { decision: userReview.decision, note: userReview.note, at: userReview.created_at } : null,
    reviewReadError, deliveryReadError,
    originalState: row.verificationState || null }
}

function findingRoundMeta(store, row) {
  try {
    const mapped = store.db.prepare(`SELECT root_id,started_at,object_version,attribution FROM saker_round_objects
      WHERE object_kind='finding' AND root_id=? AND object_id=?
      ORDER BY updated_at DESC LIMIT 1`).get(row.session_id, row.id)
    if (!mapped) return { roundId: '', objectVersion: row.updated_at || row.created_at || '', attribution: '',
      projectKey: '', environmentId: '', targetLabel: '' }
    const scope = store.db.prepare(`SELECT project_key,environment_id,label FROM saker_round_scopes
      WHERE root_id=? AND started_at=?`).get(mapped.root_id, mapped.started_at)
    return {
      roundId: roundIdOf(mapped.root_id, mapped.started_at),
      objectVersion: mapped.object_version,
      attribution: mapped.attribution,
      projectKey: scope?.project_key || '', environmentId: scope?.environment_id || '',
      targetLabel: scope?.label || '',
    }
  } catch { return { roundId: '', objectVersion: row.updated_at || row.created_at || '', attribution: '' } }
}

function findingRows(store, rootId, mode = null) {
  if (rootId && mode) return store.db.prepare('SELECT * FROM findings WHERE session_id=? AND mode=? ORDER BY updated_at DESC, seq DESC').all(rootId, mode)
  if (rootId) return store.db.prepare('SELECT * FROM findings WHERE session_id=? ORDER BY updated_at DESC, seq DESC').all(rootId)
  return store.db.prepare('SELECT * FROM findings ORDER BY updated_at DESC, seq DESC').all()
}

function targetKeyOf(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  try {
    const parsed = new URL(raw)
    const path = parsed.pathname.replace(/\/+$/, '')
    return parsed.origin + (path && path !== '/' ? path : '')
  } catch {
    return raw.replace(/\/+$/, '').toLowerCase()
  }
}

function targetGroupKeyOf(row = {}) {
  return digest([String(row.projectKey || ''), String(row.targetId ?? row.targetKey ?? ''), String(row.environmentId || '')]).slice(0, 24)
}

function roundKeyOf(rootId, startedAt) {
  return String(rootId || '') + ':' + (Number(startedAt) || 0)
}

function canonicalPathKey(value) {
  return String(value || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function serviceOf(ctx, key) {
  const candidates = [ctx, ctx?.root, ctx?.root?.root]
  for (const candidate of candidates) {
    if (!candidate) continue
    try {
      const value = candidate[key] || candidate.get?.(key)
      if (value) return value
    } catch { /* a scoped context may refuse an unrelated service lookup */ }
  }
  return null
}

function workspaceRegistryOf(ctx) {
  return serviceOf(ctx, 'workspaceRegistry')
}

function workspaceSnapshotOf(ctx) {
  const registry = workspaceRegistryOf(ctx)
  if (!registry) return { available: false, items: [], byId: new Map(), byPath: new Map(), bySession: new Map() }
  let raw = []
  try { if (typeof registry.list === 'function') raw = registry.list() || [] } catch { raw = [] }
  const items = raw.map(item => ({
    id: String(item.id || item.workspaceId || ''),
    path: String(item.path || ''),
    title: String(item.title || ''),
    sessionIds: Array.isArray(item.sessionIds) ? item.sessionIds.map(String) : [],
  })).filter(item => item.id)
  const byId = new Map(items.map(item => [item.id, item]))
  const byPath = new Map(items.filter(item => item.path).map(item => [canonicalPathKey(item.path), item]))
  const bySession = new Map()
  for (const item of items) for (const sessionId of item.sessionIds) bySession.set(sessionId, item)
  return { available: true, items, byId, byPath, bySession }
}

function hostSessionOf(ctx, sessionId) {
  try {
    const sessions = serviceOf(ctx, 'sessions')
    return sessions?.get?.(sessionId) || null
  } catch { return null }
}

function sessionWorkspaceId(session) {
  return String(session?.workspaceId || session?.header?.workspaceId || session?.projectionValues?.workspaceId || '')
}

function sessionCwd(session) {
  return String(session?.cwd || session?.header?.cwd || session?.projectionValues?.cwd || session?.workspacePath || '')
}

function ensureRoundManagementRows(store) {
  if (!tableExists(store, 'saker_round_management')) return
  const at = Date.now()
  try {
    store.db.prepare(`INSERT OR IGNORE INTO saker_round_management(root_id,started_at,workspace_state,updated_at)
      SELECT root_id,started_at,'unknown',? FROM saker_round_scopes`).run(at)
    store.db.prepare(`INSERT OR IGNORE INTO saker_round_management(root_id,started_at,workspace_state,updated_at)
      SELECT session_id,started_at,'unknown',? FROM task_rounds`).run(at)
  } catch { /* older stores may not expose both round tables */ }
}

function syncWorkspaceBindings(store, ctx) {
  const snapshot = workspaceSnapshotOf(ctx)
  const at = Date.now()
  ensureRoundManagementRows(store)
  if (!tableExists(store, 'saker_project_bindings')) {
    return { available: false, state: 'unsupported', items: [], snapshot }
  }
  if (!snapshot.available) {
    try {
      store.db.prepare(`INSERT INTO saker_workspace_sync(id,revision,phase,state,snapshot,updated_at)
        VALUES(1,COALESCE((SELECT revision FROM saker_workspace_sync WHERE id=1),0),'pending','unavailable','{}',?)
        ON CONFLICT(id) DO UPDATE SET phase='pending',state='unavailable',updated_at=excluded.updated_at`).run(at)
    } catch { /* optional status table */ }
    return { available: false, state: 'unavailable', items: [], snapshot }
  }
  const projects = new Set()
  for (const row of store.db.prepare(`SELECT DISTINCT project_key FROM saker_round_scopes WHERE project_key<>''`).all())
    projects.add(String(row.project_key))
  for (const row of store.db.prepare(`SELECT DISTINCT project_key FROM saker_business_roots WHERE project_key<>''`).all())
    projects.add(String(row.project_key))
  for (const projectKey of projects) {
    const binding = store.db.prepare('SELECT * FROM saker_project_bindings WHERE project_key=?').get(projectKey) || null
    const scope = store.db.prepare(`SELECT host_session_id FROM saker_round_scopes
      WHERE project_key=? AND host_session_id<>'' ORDER BY started_at DESC LIMIT 1`).get(projectKey)
    const hostSessionId = String(scope?.host_session_id || '')
    let workspace = hostSessionId ? snapshot.bySession.get(hostSessionId) || null : null
    if (!workspace && hostSessionId) {
      const session = hostSessionOf(ctx, hostSessionId)
      const workspaceId = sessionWorkspaceId(session)
      if (workspaceId) workspace = snapshot.byId.get(workspaceId) || null
      if (!workspace) {
        const cwd = sessionCwd(session)
        if (cwd) workspace = snapshot.byPath.get(canonicalPathKey(cwd)) || null
      }
    }
    if (!workspace && binding?.workspace_id) workspace = snapshot.byId.get(String(binding.workspace_id)) || null
    const state = workspace ? 'registered' : (binding?.workspace_id ? 'removed' : 'unknown')
    store.db.prepare(`INSERT INTO saker_project_bindings(
      project_key,workspace_id,canonical_path,workspace_title,registration_state,last_seen_at,updated_at
    ) VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_key) DO UPDATE SET
      workspace_id=excluded.workspace_id,canonical_path=excluded.canonical_path,workspace_title=excluded.workspace_title,
      registration_state=excluded.registration_state,last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at`).run(
      projectKey, workspace?.id || String(binding?.workspace_id || ''), workspace?.path || String(binding?.canonical_path || ''),
      workspace?.title || String(binding?.workspace_title || ''), state, workspace ? at : Number(binding?.last_seen_at) || 0, at,
    )
    if (tableExists(store, 'saker_round_management')) {
      store.db.prepare(`UPDATE saker_round_management SET workspace_state=?,workspace_id=?,updated_at=?
        WHERE started_at IN (SELECT started_at FROM saker_round_scopes WHERE project_key=?)
          AND root_id IN (SELECT root_id FROM saker_round_scopes WHERE project_key=?)
          AND purged_at=0`).run(state, workspace?.id || String(binding?.workspace_id || ''), at, projectKey, projectKey)
    }
  }
  const revisionRow = store.db.prepare('SELECT revision,state,snapshot FROM saker_workspace_sync WHERE id=1').get() || { revision: 0, state: 'unknown', snapshot: '{}' }
  const state = snapshot.items.length ? 'ready' : 'empty'
  const snapshotJson = JSON.stringify({
    workspaces: snapshot.items.map(item => ({ id: item.id, path: item.path, title: item.title, sessionCount: item.sessionIds.length })),
  })
  const unchanged = String(revisionRow.state || '') === state && String(revisionRow.snapshot || '') === snapshotJson
  const nextRevision = unchanged ? Number(revisionRow.revision || 0) : Number(revisionRow.revision || 0) + 1
  try {
    store.db.prepare(`INSERT INTO saker_workspace_sync(id,revision,phase,state,snapshot,updated_at)
      VALUES(1,?, 'ready',?,?,?) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,phase='ready',state=excluded.state,
      snapshot=excluded.snapshot,updated_at=excluded.updated_at`).run(nextRevision, state, snapshotJson, at)
  } catch { /* optional status table */ }
  return { available: true, state, revision: nextRevision, items: snapshot.items, snapshot }
}

function managementRowOf(store, rootId, startedAt) {
  if (!tableExists(store, 'saker_round_management')) return null
  return store.db.prepare('SELECT * FROM saker_round_management WHERE root_id=? AND started_at=?')
    .get(String(rootId || ''), Number(startedAt) || 0) || null
}

function managementStateOf(row, management) {
  if (management?.purged_at) return 'purged'
  if (management?.archived_at) return 'archived'
  if (row.hostSessionArchived || String(management?.workspace_state || '') === 'removed') return 'archived'
  return 'current'
}

function archivedHostSessions(ctx) {
  try {
    const registry = workspaceRegistryOf(ctx)
    const archived = registry?.archivedSessionIds
    return new Set(Array.isArray(archived) ? archived.map(String) : [])
  } catch { return new Set() }
}

function decorateRoundVisibility(store, row, hostArchive = new Set()) {
  const startedAt = Number(row.startedAt ?? row.roundStartedAt ?? 0) || 0
  const rootId = String(row.rootId || row.sessionId || '')
  const management = managementRowOf(store, rootId, startedAt)
  const hostId = String(row.hostSessionId || (hostArchive.size && store.db
    .prepare('SELECT host_session_id FROM saker_round_scopes WHERE root_id=? AND started_at=?')
    .get(rootId, startedAt)?.host_session_id) || '')
  const hostSessionArchived = hostArchive.has(rootId) || hostArchive.has(hostId)
  const managementState = managementStateOf({ hostSessionArchived }, management)
  return {
    ...row,
    roundKey: roundKeyOf(rootId, startedAt),
    managementState,
    hostSessionArchived,
    workspaceState: String(management?.workspace_state || 'unknown'),
    workspaceId: String(management?.workspace_id || ''),
    manuallyArchived: !!(management?.archived_at),
    archiveReason: String(management?.archived_reason || ''),
    archiveAt: Number(management?.archived_at || 0),
    purgeAt: Number(management?.purged_at || 0),
  }
}

function scopeModeOf(query = {}) {
  const value = String(query?.context?.scope || query?.filter?.scope || 'current').toLowerCase()
  return ['current', 'archived', 'all'].includes(value) ? value : 'current'
}

function visibleRoundRows(store, rows, scope = 'current', ctx = null) {
  const hostArchive = archivedHostSessions(ctx)
  return (rows || []).map(row => decorateRoundVisibility(store, row, hostArchive))
    .filter(row => row.managementState !== 'purged' && (scope === 'all' || row.managementState === scope))
}

function visibleRoundKeys(store, ctx = null, scope = 'current') {
  return new Set(visibleRoundRows(store, rootsData(store, ctx, { history: true, scope: 'all' }), scope, ctx)
    .map(row => row.roundKey || roundKeyOf(row.rootId, row.startedAt)))
}

function rootsData(store, ctx = null, { history = false, scope = 'current' } = {}) {
  const rows = store.db.prepare("SELECT session_id,record,updated_at FROM task_policy WHERE parent_session='' ORDER BY updated_at DESC").all()
  const businessRoots = new Map(store.db.prepare('SELECT root_id,project_key FROM saker_business_roots').all()
    .map(row => [row.root_id, String(row.project_key || '')]))
  const findingAgg = new Map(store.db.prepare(`SELECT session_id,COUNT(*) AS n,
    SUM(CASE WHEN status='verified' THEN 1 ELSE 0 END) AS verified,
    SUM(CASE WHEN status IN ('pending','suspect','code-reviewed') THEN 1 ELSE 0 END) AS pending
    FROM findings WHERE COALESCE(mode,'') IN ('','pentest') GROUP BY session_id`).all().map(row => [row.session_id, row]))
  const storedRoundKeys = new Set(store.db.prepare('SELECT root_id,started_at FROM saker_round_scopes').all()
    .map(row => `${row.root_id}:${Number(row.started_at) || 0}`))
  const roleAgg = new Map(store.db.prepare("SELECT session_id,COUNT(*) AS n FROM role_instances WHERE state IN ('starting','active','waiting') GROUP BY session_id").all()
    .map(row => [row.session_id, Number(row.n) || 0]))
  const workerFailures = new Map()
  for (const row of store.db.prepare('SELECT parent_session,record FROM site_workers').all()) {
    const record = json(row.record) || {}
    if (record.state === 'cleanup-failed') workerFailures.set(row.parent_session, (workerFailures.get(row.parent_session) || 0) + 1)
  }
  const current = rows.map(row => {
    const policy = json(row.record) || {}
    const state = taskPolicyStatus(store, row.session_id)
    const finding = findingAgg.get(row.session_id) || { n: 0, verified: 0, pending: 0 }
    const rawTitle = String(policy.question || policy.requestText || policy.target || '')
    const genericTitle = !rawTitle || /按当前会话|按当前会话中的用户请求执行/i.test(rawTitle)
    let observedTarget = ''
    if (genericTitle && !(policy.primaryTarget || policy.target)) {
      const context = readTaskContext(store, row.session_id)
      const asset = (context?.assets || []).find(item => item && item.url)
      const request = (context?.requests || []).find(item => item && item.endpoint)
      observedTarget = String(asset?.url || request?.endpoint || '')
      if (!observedTarget) {
        const firstFinding = store.db.prepare('SELECT target FROM findings WHERE session_id=? AND target<>\'\' ORDER BY updated_at DESC LIMIT 1').get(row.session_id)
        observedTarget = String(firstFinding?.target || '')
      }
    }
    let hostTitle = ''
    if (genericTitle && !(policy.primaryTarget || policy.target || observedTarget)) {
      try {
        const sessions = ctx?.sessions || ctx?.get?.('sessions') || null
        const hostSession = sessions?.get?.(row.session_id) || null
        hostTitle = String(hostSession?.title || hostSession?.name || '')
      } catch { hostTitle = '' }
      if (!hostTitle) {
        try {
          const agents = ctx?.agents || ctx?.get?.('agents') || null
          const agent = agents?.get?.(row.session_id) || null
          hostTitle = String(agent?.session?.title || agent?.session?.name || agent?.title || '')
        } catch { hostTitle = '' }
      }
    }
    const title = genericTitle && (policy.primaryTarget || policy.target || observedTarget || hostTitle)
      ? String(policy.primaryTarget || policy.target || observedTarget || hostTitle)
      : (genericTitle ? String(policy.scenario || policy.mode || '任务') + ' ' + String(row.session_id).slice(-8) : (rawTitle || row.session_id))
    const attention = attentionOf(policy, state)
    const elapsed = taskElapsed(policy)
    const startedAt = Number(policy.startedAt) || 0
    const generation = generationOf(store, row.session_id)
    const scope = roundScope(store, row.session_id, startedAt, {
      policy, generation, state: 'current',
      label: policy.primaryTarget || policy.target || observedTarget,
      projectKey: policy.projectKey,
    })
    const targetLabel = String(scope.label || policy.primaryTarget || policy.target || observedTarget || '')
    const targetKey = String(scope.targetKey || targetKeyOf(targetLabel))
    const environmentId = String(scope.environmentId || policy.environmentId || '')
    const projectKey = String(scope.projectKey || businessRoots.get(row.session_id) || policy.projectKey || '')
    const mappedFindings = latestObjectMetaRows(store, scope, 'finding')
      .filter(item => !item.mode || item.mode === 'pentest')
    const hasStoredRound = storedRoundKeys.has(`${row.session_id}:${startedAt}`)
    const outcome = (hasStoredRound || mappedFindings.length) ? {
      verified: mappedFindings.filter(item => item.status === 'verified').length,
      pending: mappedFindings.filter(item => ['pending', 'suspect', 'code-reviewed'].includes(item.status)).length,
      total: mappedFindings.length,
    } : { verified: Number(finding.verified) || 0, pending: Number(finding.pending) || 0, total: Number(finding.n) || 0 }
    const unattributedFindings = Math.max(0, (Number(finding.n) || 0) - mappedFindings.length)
    const runtimeState = runtimeStateOf(state)
    const hasBlocker = !!state.policy?.blocker
    return {
      rootId: row.session_id, hostSessionId: scope.hostSessionId || policy.hostSessionId || '', generation,
      title,
      targetSummary: policy.primaryTarget || policy.target || observedTarget || '',
      targetLabel, targetKey, targetId: String(scope.targetId || policy.targetId || targetKey),
      environmentId, targetGroupKey: targetGroupKeyOf({ projectKey, targetId: scope.targetId || policy.targetId || targetKey, environmentId }),
      projectKey, scopeSource: scope.source, scopeBindingSource: scope.bindingSource || "",
      scopeLabelSource: scope.labelSource || "", scopeUpdatedAt: Number(scope.updatedAt) || 0,
      roundId: startedAt ? `${row.session_id}:${startedAt}` : null, archived: false,
      taskKind: policy.scenario || policy.mode || '',
      controlState: runtimeStateOf(state), businessState: businessStateOf(state),
      phase: state.phase, reason: state.reason || '', attentionReason: attention?.reason || '',
      attention,
      outcomeSummary: outcome,
      unattributedFindings,
      cleanupState: workerFailures.get(row.session_id) ? 'unknown' : cleanupStateOf(store, row.session_id),
      blocker: attention?.reason || '', activeRoleCount: roleAgg.get(row.session_id) || 0,
      used: { toolCalls: Number(policy.used?.toolCalls) || 0, modelCalls: Number(policy.used?.modelCalls) || 0 },
      startedAt, updatedAt: row.updated_at,
      duration: elapsed,
      canActions: { pause: runtimeState === 'active', resume: hasBlocker && runtimeState === 'paused',
        stop: runtimeState === 'active',
        continue: !hasBlocker && ['stopped', 'completed', 'paused'].includes(runtimeState) },
    }
  })
  if (!history) return visibleRoundRows(store, current, scope, ctx)
  const currentRoundIds = new Set(current.map(row => row.roundId).filter(Boolean))
  const archived = store.db.prepare('SELECT session_id,started_at,record FROM task_rounds ORDER BY started_at DESC').all()
    .map(row => {
      const policy = json(row.record) || {}
      const startedAt = Number(policy.startedAt || row.started_at) || 0
      const endedAt = Number(policy.endedAt) || startedAt
      const title = String(policy.question || policy.requestText || policy.target || policy.primaryTarget || '')
      const generation = Number(policy.generation) || 1
      const scope = roundScope(store, row.session_id, startedAt, {
        policy, generation, state: 'archived', projectKey: policy.projectKey || '',
        label: policy.primaryTarget || policy.target,
      })
      const targetLabel = String(scope.label || policy.primaryTarget || policy.target || '')
      const targetKey = String(scope.targetKey || targetKeyOf(targetLabel))
      const environmentId = String(scope.environmentId || policy.environmentId || '')
      const projectKey = String(scope.projectKey || policy.projectKey || '')
      return {
        rowId: `${row.session_id}:${startedAt}`,
        roundId: `${row.session_id}:${startedAt}`,
        rootId: row.session_id,
        hostSessionId: scope.hostSessionId || policy.hostSessionId || '',
        archived: true,
        generation: scope.generation || generation,
        title: title || `历史轮次 ${String(row.session_id).slice(-8)}`,
        targetSummary: targetLabel,
        targetLabel, targetKey, targetId: String(scope.targetId || policy.targetId || targetKey),
        environmentId, targetGroupKey: targetGroupKeyOf({ projectKey, targetId: scope.targetId || policy.targetId || targetKey, environmentId }),
        projectKey, scopeSource: scope.source, scopeBindingSource: scope.bindingSource || "",
        scopeLabelSource: scope.labelSource || "", scopeUpdatedAt: Number(scope.updatedAt) || 0,
        taskKind: policy.scenario || policy.mode || 'history',
        controlState: 'completed', businessState: 'ended', phase: 'archived', reason: '历史轮次',
        attentionReason: '', attention: null,
        outcomeSummary: { verified: 0, pending: 0, total: 0 },
        cleanupState: 'clear', blocker: '', activeRoleCount: 0,
        used: { toolCalls: Number(policy.used?.toolCalls) || 0, modelCalls: Number(policy.used?.modelCalls) || 0 },
        startedAt, updatedAt: endedAt, duration: taskElapsed(policy),
        canActions: { pause: false, resume: false, stop: false, continue: false },
      }
    }).filter(row => !currentRoundIds.has(row.roundId))
  return visibleRoundRows(store, current.concat(archived), scope, ctx).sort((left, right) => Number(right.updatedAt || 0) - Number(left.updatedAt || 0)
    || String(left.roundId || left.rootId).localeCompare(String(right.roundId || right.rootId)))
}

function commandContextIndex(store) {
  const index = new Map()
  for (const root of rootsData(store)) {
    const generation = Number(root.generation) || 0
    const roundId = root.roundId || (root.startedAt ? `${root.rootId}:${root.startedAt}` : '')
    const startedAt = Number(root.startedAt) || 0
    for (const candidate of new Set([0, generation])) {
      for (const sessionId of ['', root.rootId]) {
        const legacy = { rootId: root.rootId, generation: candidate, sessionId }
        const full = { ...legacy, roundId, startedAt }
        index.set(digest(legacy), legacy)
        index.set(digest(full), full)
      }
    }
  }
  return index
}

function queryRoots(store, query, ctx = null) {
  try { syncWorkspaceBindings(store, ctx) } catch { /* workspace sync is best-effort for legacy stores */ }
  const text = String(query.filter?.text || '').trim().toLowerCase()
  const state = String(query.filter?.state || '').trim()
  const business = String(query.filter?.business || '').trim()
  const projectKey = String(query.filter?.projectKey || '')
  const targetKey = String(query.filter?.targetKey || '')
  const unfiled = query.filter?.unfiled === true
  const historyAll = query.filter?.history === 'all'
  const explicitScope = Object.prototype.hasOwnProperty.call(query.context || {}, 'scope')
    || Object.prototype.hasOwnProperty.call(query.filter || {}, 'scope')
  let rows = rootsData(store, ctx, { history: historyAll,
    scope: historyAll && !explicitScope ? 'all' : scopeModeOf(query) })
  if (text) rows = rows.filter(row => [row.title, row.targetSummary, row.targetLabel, row.rootId,
    row.projectKey, row.environmentId].some(value => String(value || '').toLowerCase().includes(text)))
  if (state) rows = rows.filter(row => row.controlState === state)
  if (business) rows = rows.filter(row => row.businessState === business)
  if (projectKey) rows = rows.filter(row => row.projectKey === projectKey)
  if (targetKey) rows = rows.filter(row => row.targetKey === targetKey)
  if (unfiled) rows = rows.filter(row => !row.projectKey || !row.targetKey)
  const revision = digest(rows.map(row => [row.rootId, row.updatedAt, row.outcomeSummary.total]))
  return pageResult(rows, query, revision)
}

function parseRoundId(roundId) {
  const text = String(roundId || '')
  const split = text.lastIndexOf(':')
  if (split <= 0) return null
  const sessionId = text.slice(0, split)
  const startedAt = Number(text.slice(split + 1))
  if (!sessionId || !Number.isFinite(startedAt)) return null
  return { sessionId, startedAt, roundId: text }
}

function historicalRoundDetail(store, rootId, roundId) {
  const parsed = parseRoundId(roundId)
  if (!parsed || (rootId && parsed.sessionId !== rootId)) throw Object.assign(new Error('历史轮次不存在'), { code: 'round-not-found' })
  const row = store.db.prepare('SELECT session_id,started_at,record FROM task_rounds WHERE session_id=? AND started_at=?')
    .get(parsed.sessionId, parsed.startedAt)
  if (!row) throw Object.assign(new Error('历史轮次不存在'), { code: 'round-not-found' })
  const policy = json(row.record) || {}
  const root = rootsData(store, null, { history: true, scope: 'all' }).find(item => item.roundId === roundId) || null
  const startedAt = Number(policy.startedAt || row.started_at) || 0
  const endedAt = Number(policy.endedAt) || startedAt
  const scope = roundScope(store, parsed.sessionId, startedAt, {
    policy, generation: Number(policy.generation) || 1, state: 'archived', projectKey: policy.projectKey || '',
  })
  const roundAssets = [...latestObjectMetaRows(store, scope, 'asset'), ...latestObjectMetaRows(store, scope, 'request'),
    ...latestObjectMetaRows(store, scope, 'material')]
  const roundFindings = latestObjectMetaRows(store, scope, 'finding')
  return {
    ok: true,
    data: {
      root: root || { rootId: parsed.sessionId, roundId, archived: true,
        title: policy.question || policy.target || `历史轮次 ${String(parsed.sessionId).slice(-8)}`,
        targetSummary: policy.primaryTarget || policy.target || '', taskKind: policy.scenario || policy.mode || 'history',
        projectKey: scope.projectKey || '', targetKey: scope.targetKey || '', targetId: scope.targetId || '',
        environmentId: scope.environmentId || '', targetGroupKey: targetGroupKeyOf(scope),
        controlState: 'completed', businessState: 'ended', phase: 'archived', reason: '历史轮次',
        outcomeSummary: { verified: 0, pending: 0, total: 0 }, canActions: {} },
      policy,
      status: { phase: 'archived', reason: '历史轮次只读快照', stopped: true, idle: true },
      historical: true,
      round: { roundId, startedAt, endedAt, source: policy.source || 'archived', title: root?.title || policy.question || '',
        targetSummary: root?.targetSummary || policy.primaryTarget || policy.target || '', policy },
      overview: { counts: { findings: roundFindings.length, assets: roundAssets.length, checks: 0 }, gaps: [], moreGaps: 0,
        next: null, scope: policy.scope || null },
      findings: [], findingsOmitted: true, roles: { instances: [], settlementPending: 0 }, workers: { active: 0 },
      cost: { knownTokens: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
        modelCalls: Number(policy.used?.modelCalls) || 0, toolCalls: Number(policy.used?.toolCalls) || 0,
        unknownUsageCalls: 0, cashCost: 'unknown' },
      context: {
        assets: roundAssets.filter(item => item.kind === 'asset' || item.kind === 'material').length,
        requests: roundAssets.filter(item => item.kind === 'request').length,
        checks: 0, methods: 0,
      },
      canActions: { pause: false, resume: false, stop: false, continue: false },
    },
    sourceRevision: digest([roundId, startedAt, endedAt]), revisionVector: { saker: roundId },
    updatedAt: nowIso(), stale: false, page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true },
    capabilities: {}, notices: ['历史轮次是只读快照；暂停和停止只作用于当前轮。'],
  }
}

function rootDetail(store, ctx, rootId, query = {}) {
  const requestedRoundId = String(query.context?.roundId || '')
  if (requestedRoundId) {
    const parsed = parseRoundId(requestedRoundId)
    if (!parsed || (rootId && parsed.sessionId !== rootId))
      throw Object.assign(new Error('轮次不存在'), { code: 'round-not-found' })
    const currentPolicy = readTaskPolicy(store, rootId)
    if (currentPolicy && Number(currentPolicy.startedAt) === parsed.startedAt) {
      // A real current round ID is not a historical round. Continue through the
      // current policy branch so the caller gets the live task document.
    } else {
      return historicalRoundDetail(store, rootId, requestedRoundId)
    }
  }
  const policy = readTaskPolicy(store, rootId)
  if (!policy) throw new Error('task root not found')
  const state = taskPolicyStatus(store, rootId)
  const overview = taskOverview(store, rootId)
  const context = readTaskContext(store, rootId)
  const currentScope = scopeForQuery(store, rootId, '')
  const roles = roleStatus(store, rootId)
  const workers = siteWorkerView(store, rootId)
  const includeFindings = query.context?.detailMode !== 'summary'
  const currentAssets = latestObjectRows(store, currentScope, 'asset')
  const currentRequests = latestObjectRows(store, currentScope, 'request')
  const currentMaterials = latestObjectRows(store, currentScope, 'material')
  const currentFindings = latestObjectRows(store, currentScope, 'finding')
    .filter(row => !row.record?.mode || row.record.mode === 'pentest')
  const findings = includeFindings ? currentFindings.map(row => findingFromSnapshot(row, currentScope)) : []
  const roundOverview = { ...overview, counts: { ...(overview.counts || {}),
    assets: currentAssets.length, requests: currentRequests.length,
    findings: currentFindings.length } }
  // 概览页的 roots.detail(summary) 只渲染页头；费用查询走纯读，不补写会话事件。
  const cost = taskCostOverview(ctx, store, rootId, 0, { backfill: query.context?.detailMode !== 'summary' })
  return {
    ok: true,
    data: {
      root: rootsData(store, ctx, { scope: 'all' }).find(row => row.rootId === rootId) || null,
      policy: state.policy || policy, status: { phase: state.phase, reason: state.reason, stopped: state.stopped, idle: state.idle },
      overview: { counts: roundOverview.counts, gaps: overview.gaps, moreGaps: overview.moreGaps, next: overview.next, scope: overview.scope },
      findings, findingsOmitted: !includeFindings, roles, workers, cost,
      context: {
        assets: currentAssets.length, requests: currentRequests.length,
        checks: (context?.checks || []).length, methods: (context?.methods || []).length,
      },
      canActions: { pause: state.phase === 'running', resume: state.phase === 'paused' && !!state.policy?.blocker,
        stop: state.phase === 'running', continue: state.phase === 'paused' && !state.policy?.blocker },
    },
    sourceRevision: digest([rootId, state.phase, findings.length, roles.instances.length, workers.active]),
    revisionVector: { saker: digest([rootId, state.phase]) }, updatedAt: nowIso(), stale: false,
    page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [],
  }
}

function scopeForQuery(store, rootId, roundId = '') {
  const root = String(rootId || '')
  if (!root) return null
  if (roundId) {
    const parsed = parseRoundId(roundId)
    if (!parsed || parsed.sessionId !== root) throw Object.assign(new Error('历史轮次不存在'), { code: 'round-not-found' })
    const currentPolicy = readTaskPolicy(store, root)
    if (currentPolicy && Number(currentPolicy.startedAt) === parsed.startedAt) {
      return roundScope(store, root, parsed.startedAt, {
        policy: currentPolicy, generation: generationOf(store, root), state: 'current',
      })
    }
    const row = store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?')
      .get(root, parsed.startedAt)
    if (!row) throw Object.assign(new Error('历史轮次不存在'), { code: 'round-not-found' })
    const policy = json(row.record) || {}
    return roundScope(store, root, parsed.startedAt, {
      policy, generation: Number(policy.generation) || 1, state: 'archived', projectKey: policy.projectKey || '',
    })
  }
  const policy = readTaskPolicy(store, root)
  if (!policy) return null
  return roundScope(store, root, Number(policy.startedAt), {
    policy, generation: generationOf(store, root), state: 'current',
  })
}

function latestObjectRows(store, scope, kind) {
  if (!scope) return []
  let rows = attributedObjectRows(store, scope, kind)
  if (scope.state === 'current') {
    if (kind === 'asset' || kind === 'request') {
      const context = readTaskContext(store, scope.rootId)
      const liveRows = kind === 'asset' ? (context?.assets || []) : (context?.requests || [])
      const live = new Map(liveRows.map(row => [
        kind === 'request' ? String(row.id) + '\0' + String(row.revision || '') : String(row.id),
        objectVersionOf(kind, row),
      ]))
      rows = rows.filter(row => {
        const key = kind === 'request' ? String(row.id) + '\0' + String(row.record?.revision || row.version) : String(row.id)
        return live.get(key) === row.version
      })
    } else if (kind === 'material') {
      const live = new Map(store.db.prepare('SELECT id,digest FROM business_materials WHERE session_id=?')
        .all(scope.rootId).map(row => [String(row.id), String(row.digest)]))
      rows = rows.filter(row => live.get(String(row.id)) === String(row.version))
    } else if (kind === 'finding') {
      const live = new Map(store.db.prepare('SELECT id,updated_at FROM findings WHERE session_id=?')
        .all(scope.rootId).map(row => [String(row.id), String(row.updated_at)]))
      rows = rows.filter(row => live.get(String(row.id)) === String(row.version))
    }
  }
  const latest = new Map()
  for (const row of rows) {
    const key = kind === 'request' ? row.kind + ':' + row.id + ':' + row.version : row.kind + ':' + row.id
    const previous = latest.get(key)
    if (!previous || Number(row.updatedAt) >= Number(previous.updatedAt)) latest.set(key, row)
  }
  return [...latest.values()]
}

function latestObjectMetaRows(store, scope, kind, { text = '', filterText = true } = {}) {
  if (!scope) return []
  let rows = attributedObjectMetaRows(store, scope, kind, { text })
  if (scope.state === 'current') {
    if (kind === 'asset' || kind === 'request') {
      const context = readTaskContext(store, scope.rootId)
      const liveRows = kind === 'asset' ? (context?.assets || []) : (context?.requests || [])
      const live = new Map(liveRows.map(row => [
        kind === 'request' ? String(row.id) + '\0' + String(row.revision || '') : String(row.id),
        objectVersionOf(kind, row),
      ]))
      rows = rows.filter(row => {
        const key = kind === 'request' ? String(row.id) + '\0' + String(row.version || '') : String(row.id)
        return live.get(key) === row.version
      })
    } else if (kind === 'material') {
      const live = new Map(store.db.prepare('SELECT id,digest FROM business_materials WHERE session_id=?')
        .all(scope.rootId).map(row => [String(row.id), String(row.digest)]))
      rows = rows.filter(row => live.get(String(row.id)) === String(row.version))
    } else if (kind === 'finding') {
      const live = new Map(store.db.prepare('SELECT id,updated_at FROM findings WHERE session_id=?')
        .all(scope.rootId).map(row => [String(row.id), String(row.updated_at)]))
      rows = rows.filter(row => live.get(String(row.id)) === String(row.version))
    }
  }
  const latest = new Map()
  for (const row of rows) {
    const key = kind === 'request' ? row.kind + ':' + row.id + ':' + row.version : row.kind + ':' + row.id
    const previous = latest.get(key)
    if (!previous || Number(row.entryId) >= Number(previous.entryId)) latest.set(key, row)
  }
  const values = [...latest.values()]
  return filterText && text ? values.filter(row => row.textMatch) : values
}

function findingFromSnapshot(row, scope) {
  const record = row.record || {}
  const summary = findingSummary({
    id: record.id || row.id, seq: record.seq || row.seq, session_id: record.sessionId || record.session_id || scope.rootId,
    updated_at: record.updatedAt || record.updated_at || '',
    created_at: record.createdAt || record.created_at || '',
    verified_at: record.verifiedAt || record.verified_at || '',
    mode: record.mode || '',
    severity: record.severity || '', status: record.status || 'pending',
    evidence_level: record.evidenceLevel || record.evidence_level || 'unknown',
    title: record.title || row.id, summary: record.summary || '', target: record.target || '',
    identity: record.identity || '', proof_kind: record.proofKind || record.proof_kind || '',
    source_origin: record.sourceOrigin || record.source_origin || 'manual',
    second_rating: record.secondRating || record.second_rating || '',
    retest_at: record.retestAt || record.retest_at || '', retest_note: record.retestNote || record.retest_note || '',
    evidence_refs: JSON.stringify(record.evidenceRefs || record.evidence_refs || []),
  })
  return { ...summary, roundId: scope.roundId, roundStartedAt: scope.startedAt,
    archived: scope.state === 'archived', objectVersion: row.version, attribution: row.attribution,
    basisDigest: record && Object.keys(record).length ? formalBasisDigest(record) : null,
    contentDigest: record && Object.keys(record).length ? formalContentBasisDigest(record) : null,
    projectKey: scope.projectKey || '', environmentId: scope.environmentId || '',
    targetLabel: scope.label || scope.target || '' }
}

function attachPresentationsForRows(store, rows, rootId = '', ctx = null, options = {}) {
  if (!Array.isArray(rows) || !rows.length) return rows || []
  const buckets = new Map()
  rows.forEach((row, index) => {
    const historical = row.archived === true
    const key = historical ? 'h:' + String(row.roundId || row.roundStartedAt || '') : 'c'
    if (!buckets.has(key)) buckets.set(key, { historical, roundId: historical ? String(row.roundId || '') : '', items: [] })
    buckets.get(key).items.push({ row, index })
  })
  const out = new Array(rows.length)
  for (const bucket of buckets.values()) {
    let customAccess = false
    try {
      customAccess = !!(ctx && ((ctx.findingAccess && typeof ctx.findingAccess.canView === 'function')
        || typeof ctx.canViewFinding === 'function'))
    } catch { customAccess = false }
    const decorated = attachFindingPresentations(store, bucket.items.map(item => item.row), {
      historical: bucket.historical, roundId: bucket.roundId, rootId,
      asOfCutoff: options.asOfCutoff || '',
      ...(options.historicalAvailable === false ? { historicalAvailable: false } : {}),
      ...(customAccess ? { canView: row => findingAccessAllowed(store, row.sessionId, row.findingId, ctx) } : {}),
    })
    const byKey = new Map(decorated.map(row => [
      String(row.sessionId || row.session_id || '') + '\0' + String(row.findingId || row.id || ''), row,
    ]))
    bucket.items.forEach(item => {
      const key = String(item.row.sessionId || item.row.session_id || '') + '\0'
        + String(item.row.findingId || item.row.id || '')
      if (byKey.has(key)) out[item.index] = byKey.get(key)
    })
  }
  return out.filter(Boolean)
}

function historicalCutoffFor(store, rootId, scope, requested = '') {
  if (!scope || scope.state !== 'archived') return { asOfCutoff: '', historicalAvailable: true }
  const archived = store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?')
    .get(rootId, scope.startedAt)
  const endedAt = Number(json(archived?.record)?.endedAt) || 0
  if (!Number.isFinite(endedAt) || endedAt <= 0) return { asOfCutoff: '', historicalAvailable: false }
  const requestedAt = String(requested || '').trim() ? Date.parse(String(requested)) : NaN
  const cutoff = Number.isFinite(requestedAt) ? Math.min(requestedAt, endedAt) : endedAt
  return { asOfCutoff: new Date(cutoff).toISOString(), historicalAvailable: true }
}

function queryFindings(store, query, ctx) {
  const rootId = query.context?.rootId || ''
  const taskLevel = query.context?.taskLevel === true
  const filter = query.filter || {}
  const modeFilter = String(filter.mode || (rootId ? 'pentest' : ''))
  const scope = rootId ? scopeForQuery(store, rootId, String(query.context?.roundId || '')) : null
  const requestedAsOf = String(query.context?.asOf || query.filter?.asOf || '').trim()
  const historicalState = historicalCutoffFor(store, rootId, scope, requestedAsOf)
  const asOfCutoff = historicalState.asOfCutoff
  const directRootRows = () => findingRows(store, rootId)
    .map(row => ({ ...findingSummary(row), ...findingRoundMeta(store, row) }))
    .filter(row => !row.mode || row.mode === modeFilter)
  let rows
  if (!rootId) rows = findingRows(store, '', null).map(row => ({ ...findingSummary(row), ...findingRoundMeta(store, row) }))
  else if (taskLevel) rows = directRootRows()
  else {
    const snapshotRows = scope ? latestObjectRows(store, scope, 'finding') : []
    rows = snapshotRows.length || (scope && scope.state === 'archived')
      ? snapshotRows.map(row => findingFromSnapshot(row, scope)).filter(row => !row.mode || row.mode === modeFilter)
      : directRootRows()
  }
  if (!rootId) rows = visibleRoundRows(store, rows.map(row => ({
    ...row, startedAt: row.roundStartedAt || parseRoundId(row.roundId)?.startedAt || 0,
  })), scopeModeOf(query), ctx)
  rows = rows.filter(row => row.visible !== false && row.accessible !== false && row.authorized !== false)
  if (modeFilter) rows = rows.filter(row => !row.mode || row.mode === modeFilter)
  rows = rows.map(row => {
    const owner = String(row.sessionId || rootId || '')
    const policy = owner ? readTaskPolicy(store, owner) : null
    const round = String(row.roundId || (!taskLevel && policy && policy.startedAt ? roundIdOf(owner, policy.startedAt) : ''))
    return decorateFindingRow(store, owner, { ...row, roundId: row.roundId || round,
      note: readFindingNote(store, owner, round, row.findingId) })
  })
  rows = attachPresentationsForRows(store, rows, rootId, ctx, {
    asOfCutoff,
    ...(scope?.state === 'archived' && !historicalState.historicalAvailable ? { historicalAvailable: false } : {}),
  })
  rows = dedupeFindingPresentations(rows)
  rows = rows.map(row => ({ ...row, presentationRevision: findingPresentationRevision(row) }))
  const ratingChoiceMap = new Map()
  for (const row of rows) {
    const presentation = row.presentation || row
    const side = String(presentation.ratingSystem || row.ratingSystem || '').trim().toLowerCase()
    const version = String(presentation.ruleVersion || row.ruleVersion || '').trim()
    if (!side) continue
    const key = `${side}\u0000${version}`
    if (!ratingChoiceMap.has(key)) ratingChoiceMap.set(key, { ratingSystem: side, ruleVersion: version })
  }
  const ratingChoices = [...ratingChoiceMap.values()]
    .sort((left, right) => left.ratingSystem.localeCompare(right.ratingSystem)
      || left.ruleVersion.localeCompare(right.ruleVersion))
  const allCompleteness = findingsSummary(rows, { source: 'all', recordType: 'all' })
  // Source and record type are dimensions, not title heuristics.
  const sourceFilter = String(filter.source || 'formal').toLowerCase()
  if (sourceFilter !== 'all') rows = rows.filter(row => row.presentation.sourceKind === normalizeSourceKind(sourceFilter))
  const recordTypeFilter = String(filter.recordType || 'issue').toLowerCase()
  if (recordTypeFilter !== 'all') rows = rows.filter(row => row.presentation.recordType === recordTypeFilter)
  const from = String(filter.from || '').trim()
  const to = String(filter.to || '').trim()
  if (from) rows = rows.filter(row => String(row.createdAt || row.created_at || row.updatedAt || '') >= from)
  if (to) rows = rows.filter(row => String(row.createdAt || row.created_at || row.updatedAt || '') < to)
  if (filter.text) {
    const text = String(filter.text).trim().toLowerCase()
    rows = rows.filter(row => {
      const visible = redactSensitiveText([
        row.presentation.searchText, row.summary, row.target, row.findingId, row.sessionId,
        row.roundId, row.note?.body, row.displayTitle,
      ].filter(Boolean).join(' ')).toLowerCase()
      return visible.includes(text)
    })
  }
  if (filter.verification === 'needs-recheck')
    rows = rows.filter(row => ['needs-recheck', 'candidate'].includes(row.verificationState))
  else if (filter.verification) rows = rows.filter(row => row.verificationState === filter.verification)
  const reliabilitySummary = findingsSummary(rows, { source: 'all', recordType: 'all' })
  if (filter.reviewState) {
    const wanted = filter.reviewState === 'pending' || filter.reviewState === 'open-review'
      ? ['review', 'needs-grade', 'unknown']
      : Array.isArray(filter.reviewState) ? filter.reviewState : [filter.reviewState]
    rows = rows.filter(row => wanted.includes(row.presentation.reviewState))
  }
  if (filter.ratingSystem) rows = rows.filter(row => row.presentation.ratingSystem === String(filter.ratingSystem).toLowerCase())
  if (filter.ruleVersion) rows = rows.filter(row => row.presentation.ruleVersion === String(filter.ruleVersion))
  if (filter.severity) {
    const raw = String(filter.severity).trim().toLowerCase()
    if (raw === 'unrated') rows = rows.filter(row => ['review', 'needs-grade'].includes(row.reviewState))
    else if (raw === 'info' || raw === 'unclassified') rows = rows.filter(row => row.recordType === 'info' || row.reviewState === 'needs-grade')
    else rows = rows.filter(row => row.finalSeverity === raw)
  }
  if (filter.evidence === 'missing') rows = rows.filter(row => row.presentation.referenceState === 'missing')
  else if (filter.evidence === 'available') rows = rows.filter(row => row.presentation.referenceState === 'available')
  else if (filter.evidence === 'unresolved') rows = rows.filter(row => row.presentation.referenceState === 'unresolved')
  else if (filter.evidence === 'none') rows = rows.filter(row => row.presentation.referenceState === 'none')
  if (filter.delivery === 'ready') rows = rows.filter(row => row.delivery?.ready === true)
  else if (filter.delivery === 'incomplete') rows = rows.filter(row => row.delivery && row.delivery.ready !== true)
  else if (filter.delivery === 'unknown') rows = rows.filter(row => !row.delivery)
  const by = String(query.sort?.by || 'updatedAt')
  rows.sort((left, right) => by === 'severity'
    ? formalSeverityRank(left.reviewState === 'confirmed' ? left.finalSeverity : 'unrated')
      - formalSeverityRank(right.reviewState === 'confirmed' ? right.finalSeverity : 'unrated')
      || sortableTime(right.updatedAt || right.revision) - sortableTime(left.updatedAt || left.revision)
      || String(left.presentation.snapshotKey).localeCompare(String(right.presentation.snapshotKey))
    : sortableTime(right.updatedAt || right.revision) - sortableTime(left.updatedAt || left.revision)
      || String(left.presentation.snapshotKey).localeCompare(String(right.presentation.snapshotKey)))
  const summary = findingsSummary(rows, { source: 'all', recordType: 'all' })
  summary.ratingChoices = ratingChoices
  summary.formal = allCompleteness.formal
  summary.sample = allCompleteness.sample
  summary.unverified = allCompleteness.unverified
  if (!allCompleteness.sourceComplete) {
    summary.sourceComplete = false
    summary.sourceReadFailed = allCompleteness.sourceReadFailed
    summary.incomplete = true
    summary.gradeComplete = false
    summary.grades = null
    summary.gradeGroups = []
  }
  if (reliabilitySummary.reviewReadFailed > 0 || reliabilitySummary.states.unknown > 0) {
    summary.gradeComplete = false
    summary.grades = null
    summary.gradeGroups = []
    summary.incomplete = true
    summary.reviewReadFailed = Math.max(Number(summary.reviewReadFailed) || 0,
      Number(reliabilitySummary.reviewReadFailed) || 0, Number(reliabilitySummary.states.unknown) || 0)
  }
  const revision = digest(rows.map(row => [
    row.sessionId || row.session_id || '', row.findingId || row.id || '', row.roundId || '', row.objectVersion || '',
    findingPresentationRevision(row),
    row.title || '', row.summary || '', row.description || '', row.impact || '', row.evidence || '',
    row.reproduction || '', row.poc || '', row.chain || '', row.fix || '', row.cwe || '',
    row.target || '', row.resource || '', row.identity || '', row.permission || '', row.entry || '',
    row.note?.body || row.note || '', row.userReview || null,
    row.retest?.latest || row.retest || null, row.delivery?.ready ?? row.deliveryState ?? '',
    row.archived === true ? 1 : 0, row.evidenceRefs || [],
  ]))
  // Public query rows are copies: the stored record remains byte-for-byte
  // intact while contacts, credentials and control characters never leave
  // the read boundary as raw values.
  const publicRows = rows.map(row => redactValue(row))
  if (query.page?.all === true) return {
    ok: true, data: publicRows, sourceRevision: revision, revisionVector: { saker: revision },
    updatedAt: nowIso(), stale: false, summary,
    page: { nextCursor: null, hasMore: false, total: rows.length, totalKnown: true,
      page: 1, pages: 1, pageSize: rows.length || 1 },
    notices: summary.sourceReadFailed ? ['来源元数据读取失败，统计暂不可用；依赖该集合的导出已阻止。'] : [],
    capabilities: {},
  }
  return pageResult(publicRows, query, revision, { summary,
    notices: summary.sourceReadFailed ? ['来源元数据读取失败，统计暂不可用；依赖该集合的导出已阻止。'] : [] })
}

function findingDetail(store, findingId, rootId, roundId = '', asOfOverride = '', ctx = null) {
  const id = String(findingId || '')
  const root = String(rootId || '')
  if (!id) throw Object.assign(new Error('缺少 findingId'), { code: 'MISSING_PREREQUISITE' })
  if (!root) throw Object.assign(new Error('缺少 rootId'), { code: 'MISSING_PREREQUISITE' })
  // findingSummary expects the persisted row, not the public Finding object.
  // Using getFinding here mixed camelCase fields with the SQLite column names
  // and produced an undefined binding for session_id.
  const scope = roundId ? scopeForQuery(store, root, String(roundId)) : null
  let row = store.db.prepare('SELECT * FROM findings WHERE session_id=? AND id=?').get(root, id)
  let mappedObjectVersion = null
  const historicalState = historicalCutoffFor(store, root, scope, String(asOfOverride || '').trim())
  const asOfCutoff = historicalState.asOfCutoff
  if (scope) {
    const mapped = latestObjectRows(store, scope, 'finding').find(item => String(item.id) === id)
    if (!mapped) throw new Error('finding not found in selected round')
    mappedObjectVersion = mapped.version
    const record = mapped.record || {}
    row = {
      id, session_id: root, seq: record.seq, mode: record.mode || 'pentest',
      title: record.title || id, severity: record.severity || '', status: record.status || 'pending',
      evidence_level: record.evidenceLevel || record.evidence_level || 'unknown', type: record.type || '',
      target: record.target || '', summary: record.summary || '', description: record.description || '',
      poc: record.poc || '', chain: record.chain || '', evidence: record.evidence || '', fix: record.fix || '',
      verify_note: record.verifyNote || record.verify_note || '',
      created_at: record.createdAt || record.created_at || '', updated_at: record.updatedAt || record.updated_at || '',
      verified_at: record.verifiedAt || record.verified_at || '', source_origin: record.sourceOrigin || 'manual',
      baseline: record.baseline || '', diff_evidence: record.diffEvidence || '', marker_echo: record.markerEcho || '',
      impact: record.impact || '', cvss: record.cvss || '', retest_note: record.retestNote || '',
      retest_at: record.retestAt || '', request_pkt: record.requestPacket || '', response_pkt: record.responsePacket || '',
      snippet_entry: record.snippetEntry || '', snippet_sink: record.snippetSink || '',
      chain_tracer: record.chainTracer || '', chain_verdict: record.chainVerdict || '',
      cwe: record.cwe || '', patch: record.patch || '', sample_hash: record.sampleHash || '',
      family: record.family || '', packer: record.packer || '', iocs: record.iocs || '',
      detection_rule: record.detectionRule || '', timeline_at: record.timelineAt || '',
      entry: record.entry || '', identity: record.identity || '', permission: record.permission || '',
      resource: record.resource || '', audit_mode: record.auditMode || '',
      second_rating: record.secondRating || '', second_rating_note: record.secondRatingNote || '',
      proof_kind: record.proofKind || '', reproduction: record.reproduction || '',
      evidence_refs: JSON.stringify(record.evidenceRefs || []),
    }
  }
  if (!row) throw new Error('finding not found')
  const roundEnd = scope ? (Number(json(store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?')
    .get(root, scope.startedAt)?.record)?.endedAt) || Infinity) : Infinity
  const retests = tableExists(store, 'finding_retests')
    ? store.db.prepare('SELECT record,at FROM finding_retests WHERE session_id=? AND finding_id=? ORDER BY at DESC')
      .all(row.session_id, id).map(item => ({ record: json(item.record), at: Number(item.at) || 0 }))
      .filter(item => item.record && (!scope || (item.at >= scope.startedAt && item.at < roundEnd)))
      .map(item => item.record)
    : []
  const basis = json(row.evidence_refs) || []
  // 回执只来自解析后的同一 owner+requestId+revision，或是保存了精确 execution 引用的回执。
  const evidenceIndex = buildEvidenceIndex(store, row.session_id)
  const resolvedEvidenceReferences = basis.map(ref => resolveEvidenceRef(store, row.session_id, ref, evidenceIndex))
  const receiptMap = new Map()
  for (const ref of resolvedEvidenceReferences) {
    for (const receipt of ref.receipts || []) receiptMap.set(receipt.ownerSessionId + '\0' + receipt.id, receipt)
    if (ref.receipt && ref.openRef?.type === 'execution') receiptMap.set(ref.receipt.ownerSessionId + '\0' + ref.receipt.id, ref.receipt)
  }
  let receipts = [...receiptMap.values()]
  if (scope) {
    const archived = store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?').get(root, scope.startedAt)
    const endedAt = Number(json(archived?.record)?.endedAt) || Infinity
    receipts = receipts.filter(item => {
      const at = sortableTime(item.completedAt || item.startedAt)
      return at >= scope.startedAt && at < endedAt
    })
  }
  const receiptTotal = receipts.length
  receipts.sort((a, b) => Number(b.current !== false && b.integrityValid !== false) - Number(a.current !== false && a.integrityValid !== false)
    || sortableTime(b.completedAt) - sortableTime(a.completedAt))
  receipts.splice(50)
  const taskContext = readTaskContext(store, row.session_id)
  const requestRows = new Map((scope
    ? latestObjectRows(store, scope, 'request').map(item => item.record)
    : (taskContext?.requests || [])).map(item => [String(item.id), item]))
  const assetRows = new Map((scope
    ? latestObjectRows(store, scope, 'asset').map(item => item.record)
    : (taskContext?.assets || [])).map(item => [String(item.id), item]))
  const checkRows = new Map((scope?.state === 'archived' ? [] : readChecks(store, row.session_id))
    .map(item => [String(item.id), item]))
  const firstReceiptForRequest = requestId => receipts.find(item => String(item.requestId || '') === String(requestId || ''))
  const evidenceReferences = basis.map((ref, index) => {
    const kind = String(ref?.kind || ref?.refKind || 'ref')
    const id = String(ref?.id || ref?.ref || ref?.requestId || '')
    const label = String(ref?.title || ref?.label || id || '未命名引用')
    if (!id) return { kind, id: '', status: 'missing', label, reason: '引用没有可解析 ID' }
    if (kind === 'receipt' || kind === 'http') {
      const found = store.db.prepare('SELECT id FROM execution_receipts WHERE session_id=? AND id=?').get(row.session_id, id)
      return found
        ? { kind, id, status: 'openable', openKind: 'http', executionId: id, label, reason: '可读取已保存执行回执' }
        : { kind, id, status: 'missing', label, reason: '回执不存在或已失效' }
    }
    if (kind === 'request') {
      const receipt = firstReceiptForRequest(id)
      if (receipt) return { kind, id, status: 'openable', openKind: 'http', executionId: receipt.id, label,
        reason: '可读取该请求关联的执行回执' }
      const request = requestRows.get(id)
      return request
        ? { kind, id, status: 'summary-only', openKind: 'request', label,
          summary: [request.endpoint, request.authContext ? '账号 ' + request.authContext : ''].filter(Boolean).join(' · '),
          reason: '只有请求摘要，没有可直接打开的执行回执' }
        : { kind, id, status: 'missing', label, reason: '请求记录不存在或已移除' }
    }
    if (kind === 'file' || kind === 'material') {
      const found = store.db.prepare('SELECT 1 AS n FROM business_materials WHERE session_id=? AND id=?').get(row.session_id, id)
      return found
        ? { kind, id, status: 'openable', openKind: 'material', materialId: id, label, reason: '可读取已索引本地材料' }
        : { kind, id, status: 'missing', label, reason: '文件引用未在当前任务材料记录中解析到' }
    }
    if (kind === 'asset') {
      const asset = assetRows.get(id)
      return asset
        ? { kind, id, status: 'summary-only', label, summary: asset.url || id, reason: '资产记录可读，但没有独立原件' }
        : { kind, id, status: 'missing', label, reason: '资产记录不存在或已移除' }
    }
    if (kind === 'check') {
      const check = checkRows.get(id)
      return check
        ? { kind, id, status: 'summary-only', label, summary: [check.check || check.title, check.status].filter(Boolean).join(' · '),
          reason: '检查记录只有摘要' }
        : { kind, id, status: 'missing', label, reason: '检查记录不存在或已移除' }
    }
    return { kind, id, status: 'summary-only', label, reason: '该引用类型只能显示标识，未提供原件读取合同' }
  })
  const evidenceReview = readFindingEvidenceReviews(store, row.session_id,
    { id: row.id, updatedAt: row.updated_at }, resolvedEvidenceReferences, { roundId: scope?.roundId || '' })
  const notePolicy = readTaskPolicy(store, row.session_id)
  const noteRound = scope?.roundId || (notePolicy && notePolicy.startedAt ? roundIdOf(row.session_id, notePolicy.startedAt) : '')
  let delivery = null
  if (!scope || scope.state !== 'archived') {
    try { delivery = getFinding(store, row.session_id, row.id)?.delivery || null } catch { delivery = null }
  }
  const detailData = redactValue({ ...findingSummary(row), sessionId: row.session_id, description: row.description,
    poc: row.poc, impact: row.impact, evidence: row.evidence, requestPacket: row.request_pkt, responsePacket: row.response_pkt,
    verificationBasis: basis, evidenceReferences: resolvedEvidenceReferences, legacyEvidenceReferences: evidenceReferences,
    ...evidenceReview, receipts, receiptTotal, retests,
    delivery: delivery ? { ready: delivery.ready === true, gaps: delivery.gaps || [], missing: delivery.missing || [],
      actualEvidence: delivery.actualEvidence === true, independentReview: delivery.independentReview === true } : null,
    deliveryState: delivery ? (delivery.ready ? 'deliverable' : 'incomplete') : 'unknown',
    note: readFindingNote(store, row.session_id, noteRound, row.id),
    attribution: scope ? { roundId: scope.roundId, version: row.updated_at,
      archived: scope.state === 'archived', source: 'round-object-map' } : null })
  const presentationInfo = findingPresentationDetail(store, row.session_id, row.id, detailData, {
    historical: scope?.state === 'archived', roundId: scope?.roundId || '', asOfCutoff,
    historicalAvailable: scope?.state === 'archived' ? historicalState.historicalAvailable : true,
    versionUnresolved: scope?.state === 'archived' && !String(mappedObjectVersion ?? '').trim(),
    canEdit: findingEditAllowed(store, root, id, ctx),
  })
  Object.assign(detailData, presentationInfo)
  return { ok: true, data: detailData,
  sourceRevision: digest([row.id, row.updated_at, presentationInfo.presentationRevision || '',
    scope?.roundId || '']), revisionVector: { saker: presentationInfo.presentationRevision || row.updated_at || '' }, updatedAt: nowIso(),
  stale: false, page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [] }
}

function descendantSessionIds(store, rootId) {
  const ids = new Set([String(rootId || '')])
  for (const table of ['role_instances', 'role_attempts']) {
    try {
      for (const row of store.db.prepare(`SELECT DISTINCT child_id FROM ${table} WHERE session_id=?`).all(rootId)) {
        if (row.child_id) ids.add(String(row.child_id))
      }
    } catch { /* table absent before role schema migration */ }
  }
  ids.delete('')
  return [...ids]
}

function knownBoolean(value) {
  return value === true ? true : value === false ? false : null
}

function assetScopeState(value) {
  return value === true ? 'in' : value === false ? 'out' : 'unknown'
}

function requestConfirmationState(value) {
  return value === true ? 'confirmed' : value === false ? 'unconfirmed' : 'unknown'
}

function trafficRows(store, rootId, roundId = '') {
  const sessionIds = rootId ? descendantSessionIds(store, rootId) : []
  const rows = rootId
    ? store.db.prepare(`SELECT * FROM execution_receipt_index WHERE session_id IN (${sessionIds.map(() => '?').join(',')}) ORDER BY receipt_rowid DESC`).all(...sessionIds)
    : store.db.prepare('SELECT * FROM execution_receipt_index ORDER BY receipt_rowid DESC').all()
  const scope = rootId && roundId ? scopeForQuery(store, rootId, roundId) : null
  const requestKeys = new Set()
  let roundEnd = Infinity
  if (scope) {
    for (const request of latestObjectRows(store, scope, 'request')) {
      const record = request.record || {}
      requestKeys.add(String(request.id) + '\0' + String(record.revision || ''))
    }
    if (scope.state === 'archived') {
      const archived = store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?')
        .get(scope.rootId, scope.startedAt)
      roundEnd = Number(json(archived?.record)?.endedAt) || Infinity
    }
  }
  const inScope = row => {
    if (!scope) return true
    // An archived round may only be reconstructed from an explicit saved
    // request/version relation. A bare time window is not enough.
    if (scope.state === 'archived') {
      if (!row.request_id || !requestKeys.size) return false
      if (!requestKeys.has(String(row.request_id) + '\0' + String(row.request_revision || ''))) return false
      const at = sortableTime(row.completed_at)
      return Number.isFinite(at) && at >= scope.startedAt && at < roundEnd
    }
    const at = sortableTime(row.completed_at)
    if (at && at < scope.startedAt) return false
    if (Number.isFinite(roundEnd) && at && at >= roundEnd) return false
    if (row.request_id && requestKeys.size) {
      return requestKeys.has(String(row.request_id) + '\0' + String(row.request_revision || ''))
    }
    return true
  }
  const requestContexts = new Map()
  const requestContext = sessionId => {
    if (!requestContexts.has(sessionId)) requestContexts.set(sessionId, readTaskContext(store, sessionId))
    return requestContexts.get(sessionId)
  }
  return rows.filter(inScope).map(row => {
    const record = {
      request: row.has_request ? row.request_wire : undefined,
      responseHead: row.has_response_head ? '' : undefined,
      responseBodyBase64: row.has_response_body ? '' : undefined,
      requestSha256: row.has_request_digest ? 'recorded' : undefined,
      responseSha256: row.has_response_digest ? 'recorded' : undefined,
      endpoint: row.endpoint || '',
      status: row.status_value,
      outcome: row.outcome || '',
      capturedBytes: row.captured_bytes,
      responseBytes: row.response_bytes,
      source: row.source || '',
      requestId: row.request_id || undefined,
      requestRevision: row.request_revision || undefined,
      requestBasis: row.request_basis || undefined,
      projectRunId: row.project_run_id ?? undefined,
      projectCheckId: row.project_check_id ?? undefined,
      receiptCheckVersion: row.receipt_check_version,
      receiptCheck: row.receipt_check || '',
      receiptCheckReason: row.receipt_check_reason || '',
    }
    const requestLine = String(record.request || '').split('\r\n')[0] || ''
    const [, method = '', target = ''] = /^([A-Z]+) (\S+) HTTP\//.exec(requestLine) || []
    const projection = executionReceiptListProjection(store, row.session_id, record, { context: requestContext(row.session_id) })
    return {
      id: row.id, rootId: row.session_id, roundId: scope?.roundId || '', at: row.completed_at || '', method, url: target || record.endpoint || '',
      status: projection.statusCode, identity: row.identity || '',
      source: record.source || '', outcome: record.outcome || '', current: projection.requestVersionState === 'current',
      integrityValid: projection.receiptCheck === 'passed', requestId: record.requestId || '', requestRevision: record.requestRevision || '',
      receiptRowId: row.receipt_rowid ?? null,
      bytes: projection.responseBytes ?? 0,
      ...projection,
    }
  })
}

// The dashboard and the drill-down list must use the same receipt/round
// decision. Resolve every visible round through trafficRows() instead of
// reclassifying the global receipt set by a second timestamp heuristic.
function visibleTrafficRows(store, ctx, scope = 'current') {
  const rounds = rootsData(store, ctx, { history: true, scope: 'all' })
  const rows = []
  const byKey = new Map()
  let missingSequence = 0
  const rowKey = row => {
    const root = String(row.rootId || '')
    const id = String(row.id || '').trim()
    if (root && id) return root + '\0' + id
    if (row.receiptRowId !== null && row.receiptRowId !== undefined) return 'receipt:' + String(row.receiptRowId)
    return 'missing:' + String(++missingSequence)
  }
  const add = (row, round) => {
    const key = rowKey(row)
    if (byKey.has(key)) {
      const existing = byKey.get(key)
      const prevState = existing.roundState
      const nextState = round?.managementState || 'unassigned'
      if ((prevState === 'current' && nextState === 'archived')
        || (prevState === 'archived' && nextState === 'current')) {
        existing.roundState = 'unassigned'
        existing.roundArchived = false
        existing.attributionConflict = true
        existing.attribution = { ...(existing.attribution || {}), state: 'unassigned', conflict: true }
      }
      return
    }
    const roundId = round?.roundId || ''
    const roundState = round?.managementState || 'unknown'
    const entry = {
      ...row,
      ownerRootId: round?.rootId || row.rootId || '',
      roundId,
      roundState,
      roundLabel: round?.title || round?.targetLabel || '',
      roundArchived: roundState === 'archived',
      attribution: round ? {
        rootId: round.rootId || '', roundId, state: roundState,
        label: round.title || round.targetLabel || '',
      } : { rootId: row.rootId || '', roundId: '', state: 'unknown', label: '轮次未归属' },
    }
    rows.push(entry)
    byKey.set(key, entry)
  }
  for (const round of rounds) {
    for (const row of trafficRows(store, round.rootId, round.roundId)) add(row, round)
  }
  // "全部" is the only scope that also answers the unattributed question.
  // Current and archived deliberately exclude receipts that cannot be tied to
  // a visible round instead of silently counting them in both scopes.
  if (scope === 'all') {
    for (const row of trafficRows(store, '')) add(row, null)
  }
  const selected = scope === 'all' ? rows
    : rows.filter(row => !row.attributionConflict && row.roundState === scope)
  return selected.sort((left, right) => sortableTime(right.at) - sortableTime(left.at)
    || String(left.id).localeCompare(String(right.id)))
}

function trafficSnapshotId(scope, rows) {
  const occurrences = new Map()
  const items = (rows || []).map(row => {
    const root = String(row.rootId || '')
    const id = String(row.id || '').trim()
    const base = root && id ? root + '\0' + id
      : row.receiptRowId !== null && row.receiptRowId !== undefined ? 'receipt:' + String(row.receiptRowId)
        : 'anonymous:' + [row.method || '', row.url || '', row.at || '', row.status || '', row.statusState || ''].join('\0')
    const occurrence = (occurrences.get(base) || 0) + 1
    occurrences.set(base, occurrence)
    return [base, occurrence, String(row.status ?? ''), String(row.statusState ?? ''),
      String(row.receiptCheck ?? ''), String(row.roundState ?? ''), row.attributionConflict === true,
      String(row.at ?? '')]
  }).sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
  return digest([String(scope || ''), items])
}

function queryTraffic(store, query, ctx) {
  const requestedScope = String(query.context?.scope || '').toLowerCase()
  const scopeMode = requestedScope === 'unattributed' ? 'all' : scopeModeOf(query)
  const rootId = String(query.context?.rootId || '')
  const roundId = String(query.context?.roundId || '')
  const sourceRows = rootId
    ? trafficRows(store, rootId, roundId)
    : visibleTrafficRows(store, ctx, scopeMode)
  let rows = requestedScope === 'unattributed' ? sourceRows.filter(row => !row.roundId) : sourceRows
  const filter = query.filter || {}
  if (filter.text) {
    const text = String(filter.text).toLowerCase()
    rows = rows.filter(row => [row.id, row.method, row.url, row.identity, row.source, row.status]
      .some(value => String(value || '').toLowerCase().includes(text)))
  }
  if (filter.status === 'no-response') rows = rows.filter(row => row.statusState === 'no-response')
  else if (filter.status === 'unrecorded') rows = rows.filter(row => row.statusState === 'unrecorded')
  else if (filter.status) rows = rows.filter(row => String(row.status || '') === String(filter.status))
  if (filter.receiptCheck) rows = rows.filter(row => row.receiptCheck === filter.receiptCheck)
  if (filter.identity) rows = rows.filter(row => row.identity === filter.identity)
  const snapshotId = trafficSnapshotId(rootId
    ? ['root', rootId, roundId].join(':')
    : requestedScope === 'unattributed' ? 'unattributed' : scopeMode, rows)
  const filterDigest = digest({
    scope: requestedScope || scopeMode, rootId, roundId, filter,
  })
  return pageResult(rows, query, snapshotId, { snapshotId, filterDigest })
}

function relatedEndpoint(endpoint, base) {
  try {
    const target = new URL(String(endpoint))
    const root = new URL(String(base))
    if (target.origin !== root.origin) return false
    const basePath = root.pathname.replace(/\/+$/, '') || '/'
    const targetPath = target.pathname.replace(/\/+$/, '') || '/'
    return basePath === '/' || targetPath === basePath || targetPath.startsWith(basePath + '/')
  } catch {
    const left = String(base || '').replace(/\/+$/, '')
    const right = String(endpoint || '')
    return !!left && (right === left || right.startsWith(left + '/'))
  }
}

function assetRowsForScope(store, rootId, roundId = '') {
  const scope = scopeForQuery(store, rootId, String(roundId || ''))
  const mappedAssets = latestObjectRows(store, scope, 'asset')
  const mappedRequests = latestObjectRows(store, scope, 'request')
  const mappedMaterials = latestObjectRows(store, scope, 'material')
  const checks = scope?.state === 'archived' ? [] : readChecks(store, rootId)
  const components = componentStatus(store, rootId)
  const receipts = trafficRows(store, rootId, String(roundId || ''))
  const assets = mappedAssets.map(mapped => {
    const asset = mapped.record || {}
    return {
      kind: 'asset', id: asset.id || mapped.id, rootId, roundId: scope?.roundId || '',
      archived: scope?.state === 'archived', objectVersion: mapped.version, attribution: mapped.attribution,
      url: asset.url, inScope: asset.inScope === true, scopeState: assetScopeState(asset.inScope),
      reachable: knownBoolean(asset.reachable),
      checks: checks.filter(check => check.endpoint && asset.url && relatedEndpoint(check.endpoint, asset.url)).length,
      relatedChecks: checks.filter(check => check.endpoint && asset.url && relatedEndpoint(check.endpoint, asset.url))
        .slice(0, 20).map(check => ({ id: check.id, title: check.check || check.title || '',
          status: check.status || '', endpoint: check.endpoint || '' })),
    }
  })
  const requests = mappedRequests.map(mapped => {
    const request = mapped.record || {}
    return {
      kind: 'request', id: request.id || mapped.id, rootId, roundId: scope?.roundId || '',
      archived: scope?.state === 'archived', objectVersion: mapped.version, attribution: mapped.attribution,
      revision: request.revision, endpoint: request.endpoint, authContext: request.authContext,
      valid: request.valid === true, confirmationState: requestConfirmationState(request.valid),
      kindHint: request.kind || 'request',
    }
  })
  for (const asset of assets) {
    asset.relatedRequests = requests.filter(request => request.endpoint && asset.url &&
      relatedEndpoint(request.endpoint, asset.url)).slice(0, 20)
    asset.relatedReceipts = receipts.filter(receipt => asset.relatedRequests.some(request =>
      String(request.id) === String(receipt.requestId))).slice(0, 20).map(receipt => ({
        id: receipt.id, rootId: receipt.rootId, requestId: receipt.requestId,
        requestRevision: receipt.requestRevision, status: receipt.status, at: receipt.at,
      }))
  }
  for (const request of requests) {
    request.relatedReceipts = receipts.filter(receipt => String(receipt.requestId) === String(request.id))
      .slice(0, 20).map(receipt => ({ id: receipt.id, rootId: receipt.rootId, requestId: receipt.requestId,
        requestRevision: receipt.requestRevision, status: receipt.status, at: receipt.at }))
  }
  const materials = mappedMaterials.map(mapped => {
    const record = mapped.record || {}
    return { kind: 'material', id: record.id || mapped.id, rootId, roundId: scope?.roundId || '',
      archived: scope?.state === 'archived', objectVersion: mapped.version, attribution: mapped.attribution,
      name: record.name || record.displayName || mapped.id, format: record.summary?.format || record.kind || '',
      bytes: Number(record.bytes) || 0 }
  })
  return { scope, assets, requests, materials, checks, components }
}

function queryAssets(store, query, ctx) {
  const rootId = query.context?.rootId
  const text = String(query.filter?.text || '').trim().toLowerCase()
  const kind = String(query.filter?.kind || '').trim()
  if (!rootId) {
    const allRounds = rootsData(store, ctx, { history: true, scope: 'all' })
    const scopeMode = scopeModeOf(query)
    const rounds = allRounds.filter(round => scopeMode === 'all' || round.managementState === scopeMode)
    const all = []
    for (const round of rounds) {
      const value = assetRowsForScope(store, round.rootId, round.roundId)
      const decorate = row => ({
        ...row,
        ownerRootId: round.rootId,
        roundState: round.managementState,
        roundLabel: round.title || round.targetLabel || '',
        roundArchived: round.managementState === 'archived',
      })
      all.push(...value.assets.map(decorate), ...value.requests.map(decorate), ...value.materials.map(decorate))
    }
    if (scopeMode === 'all') {
      const knownObjects = new Set(all.map(row => String(row.rootId || '') + '\0' + String(row.kind || '')
        + '\0' + String(row.id || '')))
      for (const stored of store.db.prepare('SELECT session_id,record FROM task_context ORDER BY rowid DESC').all()) {
        const context = json(stored.record) || {}
        for (const asset of context.assets || []) {
          const key = String(stored.session_id || '') + '\0asset\0' + String(asset.id || '')
          if (!asset.id || knownObjects.has(key)) continue
          knownObjects.add(key)
          all.push({ kind: 'asset', id: asset.id, rootId: stored.session_id, ownerRootId: stored.session_id,
            roundId: '', roundState: 'unknown', roundLabel: '轮次未归属', roundArchived: false,
            url: asset.url, inScope: asset.inScope === true, scopeState: assetScopeState(asset.inScope),
            reachable: knownBoolean(asset.reachable), objectVersion: '', attribution: 'legacy-unassigned' })
        }
        for (const request of context.requests || []) {
          const key = String(stored.session_id || '') + '\0request\0' + String(request.id || '')
          if (!request.id || knownObjects.has(key)) continue
          knownObjects.add(key)
          all.push({ kind: 'request', id: request.id, rootId: stored.session_id, ownerRootId: stored.session_id,
            roundId: '', roundState: 'unknown', roundLabel: '轮次未归属', roundArchived: false,
            revision: request.revision, endpoint: request.endpoint, authContext: request.authContext,
            valid: request.valid === true, confirmationState: requestConfirmationState(request.valid),
            objectVersion: request.revision || '', attribution: 'legacy-unassigned' })
        }
      }
      const knownMaterials = new Set(all.filter(row => row.kind === 'material')
        .map(row => String(row.rootId || '') + '\0' + String(row.id || '')))
      for (const row of store.db.prepare('SELECT session_id,id,record FROM business_materials ORDER BY rowid DESC').all()) {
        const key = String(row.session_id || '') + '\0' + String(row.id || '')
        if (knownMaterials.has(key)) continue
        knownMaterials.add(key)
        const record = json(row.record) || {}
        all.push({ kind: 'material', id: row.id, rootId: row.session_id, ownerRootId: row.session_id,
          roundId: '', roundState: 'unknown', roundLabel: '轮次未归属', roundArchived: false,
          name: record.name || record.displayName || row.id,
          format: record.summary?.format || record.kind || '', bytes: Number(record.bytes) || 0 })
      }
    }
    const data = kind ? all.filter(row => row.kind === kind) : all
    const filtered = text ? data.filter(row => [row.kind, row.id, row.url, row.endpoint, row.name,
      row.format, row.authContext, row.rootId, row.roundLabel].some(value =>
        String(value || '').toLowerCase().includes(text))) : data
    return pageResult(filtered, query, digest(filtered.map(row => [row.rootId, row.roundId, row.roundState,
      row.kind, row.id, row.revision, row.objectVersion, row.url, row.endpoint, row.name, row.format, row.bytes])))
  }
  const value = assetRowsForScope(store, rootId, String(query.context?.roundId || ''))
  const { scope, assets, requests, materials, checks, components } = value
  const data = [...assets, ...requests, ...materials,
    { kind: 'check', id: 'checks', tested: checks.filter(check => check.status === 'not-hit').length,
      blocked: checks.filter(check => check.status === 'blocked').length,
      notTested: checks.filter(check => check.status === 'not-tested').length,
      total: checks.length, components: components.facts.length,
      advisories: components.advisories.length, evaluations: components.evaluations.length }]
  let filtered = kind ? data.filter(row => row.kind === kind) : data
  if (text) filtered = filtered.filter(row => [row.kind, row.id, row.url, row.endpoint, row.name, row.authContext, row.format]
    .some(value => String(value || '').toLowerCase().includes(text)))
  const revision = digest(filtered.map(row => [rootId, row.roundId, row.kind, row.id, row.revision, row.objectVersion,
    row.url, row.endpoint, row.name, row.format, row.bytes, row.checks, row.tested, row.blocked, row.notTested, row.total]))
  return pageResult(filtered, query, revision, {
    notices: !scope || (!assets.length && !requests.length && !materials.length)
      ? ['该轮次尚未记录对象归属；原记录仍可从原会话读取。'] : [],
  })
}

function queryExploration(store, query) {
  const rootId = query.context?.rootId
  if (!rootId) return pageResult([], query, digest([]))
  const roundId = String(query.context?.roundId || '')
  const scope = roundId ? scopeForQuery(store, rootId, roundId) : null
  let roundEnd = Infinity
  if (scope?.state === 'archived') {
    const archived = store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?')
      .get(scope.rootId, scope.startedAt)
    roundEnd = Number(json(archived?.record)?.endedAt) || Infinity
  }
  const inWindow = value => {
    const at = sortableTime(value)
    return !scope || (!at || (at >= scope.startedAt && at < roundEnd))
  }
  const nodes = [], edges = [], nodeById = new Map()
  const addNode = node => {
    const id = String(node?.id || '')
    if (!id || nodeById.has(id)) return nodeById.get(id) || null
    const next = { ...node, id }
    nodes.push(next)
    nodeById.set(id, next)
    return next
  }
  addNode({ id: rootId, kind: 'root', title: '任务根',
    state: scope?.state === 'archived' ? 'archived' : controlStateOf(taskPolicyStatus(store, rootId)) })
  const works = listWorkItems(store, rootId, 0).filter(work => inWindow(work.createdAt || work.updatedAt))
  for (const work of works) {
    addNode({ id: work.workId, kind: 'work', title: work.title || work.question, state: work.state, revision: work.revision })
    edges.push({ from: rootId, to: work.workId, kind: 'contains' })
  }
  const attempts = listAttempts(store, rootId, 0).filter(attempt => inWindow(attempt.startedAt || attempt.updatedAt))
  for (const attempt of attempts) {
    addNode({ id: attempt.attemptId, kind: 'attempt', title: '尝试 ' + (attempt.workId || ''), state: attempt.state,
      revision: attempt.inputRevision || '', sourceRefs: [{ kind: 'work', id: attempt.workId }, { kind: 'session', id: attempt.childId }] })
    const workId = String(attempt.workId || '')
    if (workId) edges.push({ from: workId, to: attempt.attemptId, kind: 'attempted' })
  }
  const run = latestWorkflowRun(store, rootId)
  if (run && run.data && inWindow(run.started_at || run.updated_at)) {
    const runNodeId = 'workflow:' + run.run_id
    addNode({ id: runNodeId, kind: 'workflow', title: run.data.workflow?.title || run.data.workflow?.name || '测试方法',
      state: run.state || '', revision: run.revision ?? 0 })
    edges.push({ from: rootId, to: runNodeId, kind: 'runs' })
    const steps = Array.isArray(run.data.nodes) ? run.data.nodes : []
    for (const step of steps) {
      const stepId = 'step:' + run.run_id + ':' + (step.id || step.stepId || '')
      const index = steps.indexOf(step)
      addNode({ id: stepId, kind: 'step', title: step.title || step.name || step.id || '步骤',
        state: index < (run.current_index ?? 0) ? 'done' : index === (run.current_index ?? 0) ? 'current' : 'pending',
        revision: run.revision ?? 0 })
      edges.push({ from: runNodeId, to: stepId, kind: 'contains' })
    }
  }
  const receipts = trafficRows(store, rootId, roundId)
  for (const receipt of receipts) {
    addNode({ id: receipt.id, kind: 'receipt', title: receipt.method + ' ' + receipt.url, state: receipt.outcome || 'captured', at: receipt.at })
    for (const attempt of attempts) {
      if (attempt.childId && String(receipt.rootId || '') === String(attempt.childId)) {
        edges.push({ from: attempt.attemptId, to: receipt.id, kind: 'produced' })
      }
    }
  }
  const findings = scope
    ? latestObjectRows(store, scope, 'finding').map(row => findingFromSnapshot(row, scope))
        .filter(row => !row.mode || row.mode === 'pentest')
    : allFindings(store, rootId, 'pentest')
  const unresolvedEvidence = []
  const evidenceIndex = buildEvidenceIndex(store, rootId)
  let requestNodeCount = 0
  for (const finding of findings) {
    addNode({ id: finding.id, kind: 'finding', title: finding.title, state: findingState(finding), revision: finding.updated_at })
    const evidenceRefs = Array.isArray(finding.evidenceRefs) ? finding.evidenceRefs : (json(finding.evidence_refs) || [])
    for (const ref of evidenceRefs) {
      const resolved = resolveEvidenceRef(store, rootId, ref, evidenceIndex)
      const sourceRef = { ...ref, quality: resolved.quality, location: resolved.location }
      if (resolved.openRef?.type === 'request' && ['exact', 'unique-legacy'].includes(resolved.location)) {
        const nodeId = 'request:' + resolved.openRef.ownerSessionId + ':' + resolved.id + ':' + resolved.revision
        if (!nodeById.has(nodeId)) requestNodeCount += 1
        addNode({ id: nodeId, kind: 'request', title: '请求 ' + resolved.id + (resolved.revision ? ':' + resolved.revision : ''),
          state: resolved.quality, ownerSessionId: resolved.openRef.ownerSessionId,
          requestId: resolved.id, revision: resolved.revision || '', location: resolved.location,
          quality: resolved.quality })
        edges.push({ from: finding.id, to: nodeId, kind: 'references', sourceRef })
        if (resolved.receiptCount === 1) {
          const receipt = resolved.receipts[0]
          if (receipt.ownerSessionId === resolved.openRef.ownerSessionId && nodeById.has(receipt.id))
            edges.push({ from: nodeId, to: receipt.id, kind: 'has-receipt',
              sourceRef: { ...sourceRef, resolvedTo: receipt.id } })
        }
        continue
      }
      if (resolved.openRef?.type === 'execution' && nodeById.has(resolved.openRef.id)) {
        edges.push({ from: finding.id, to: resolved.openRef.id, kind: 'supported-by',
          sourceRef: { ...sourceRef, resolvedTo: resolved.openRef.id } })
        continue
      }
      unresolvedEvidence.push({ findingId: finding.id, ref, location: resolved.location,
        reasonCode: resolved.reasonCode || (resolved.receiptCount > 1 ? 'MULTIPLE_RECEIPTS' : '') })
    }
  }
  const nodeIds = new Set(nodes.map(node => String(node.id)))
  const seenEdges = new Set()
  const validEdges = edges.filter(edge => {
    const from = String(edge.from), to = String(edge.to), key = from + '\0' + to + '\0' + String(edge.kind)
    if (!nodeIds.has(from) || !nodeIds.has(to) || seenEdges.has(key)) return false
    seenEdges.add(key)
    return true
  })
  return pageResult([{
    nodes,
    edges: validEdges,
    meta: {
      complete: true,
      sourceCounts: { work: works.length, attempt: attempts.length, receipt: receipts.length, finding: findings.length, request: requestNodeCount },
      nodeCount: nodes.length,
      edgeCount: validEdges.length,
      unresolvedEvidence,
    },
  }], query, digest([rootId, nodes.length, validEdges.length, unresolvedEvidence.length]))
}

function recordedAssetUrl(value) {
  try {
    const url = new URL(String(value || ''))
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null
  } catch { return null }
}

function readablePath(path) {
  try { return decodeURI(path) } catch { return path }
}

// A saved-origin directory. Group the saved records within their recorded
// environment, and keep each source's owner for the read-only inspector.
function queryAssetMap(store, query, ctx) {
  const { rootId, roundId, assetKey, ...listContext } = query.context
  const groups = new Map()
  const visibleRounds = rootId ? [] : rootsData(store, ctx, { history: true, scope: scopeModeOf(query) })
  const roots = rootId ? [String(rootId)] : [...new Set(visibleRounds.map(row => row.rootId))]
  const visibleKeys = new Set(visibleRounds.map(row => row.roundId || roundKeyOf(row.rootId, row.startedAt)))
  const receipts = store.db.prepare(`SELECT id,endpoint,status_value,request_id,request_revision,
    substr(request_wire, 1, min(instr(request_wire || char(13), char(13)),
      instr(request_wire || char(10), char(10))) - 1) AS request_line
    FROM execution_receipt_index WHERE session_id=? ORDER BY receipt_rowid DESC`)
  const objectKey = (id, version) => JSON.stringify([id, version])
  const methodFrom = value => /^([A-Z]+)\s/.exec(String(value || ''))?.[1]
  const refFor = (owner, scope, kind, id) => ({
    rootId: owner, roundId: scope?.state === 'archived' ? scope.roundId : '', kind, id,
  })
  const selectedScope = rootId ? scopeForQuery(store, rootId, String(roundId || '')) : null
  function groupFor(url, scope, owner) {
    const { projectKey = '', environmentId = '', targetId = '' } = scope || {}
    const partition = projectKey && environmentId && targetId ? '' : (scope?.roundId || owner)
    const id = 'asset:' + digest([projectKey, environmentId, targetId, partition, url.origin]).slice(0, 24)
    if (!groups.has(id)) groups.set(id, {
      id, origin: url.origin, host: url.host, projectKey, environmentId, startedAt: partition ? scope?.startedAt : null,
      scopeStates: new Set(), owners: new Set(), endpoints: new Map(), refs: [], assetCount: 0, receiptCount: 0,
    })
    const group = groups.get(id)
    group.owners.add(owner)
    return group
  }
  function addEndpoint(group, url, method, ref, status) {
    const path = url.pathname
    const key = method + ' ' + path
    if (!group.endpoints.has(key)) {
      group.endpoints.set(key, {
        id: group.id + ':' + digest(key).slice(0, 16), kind: 'endpoint', title: method + ' ' + readablePath(path),
        subtitle: group.host, state: 'recorded', sourceRefs: [], sourceCount: 0,
      })
    }
    const node = group.endpoints.get(key)
    node.sourceCount++
    if (node.sourceRefs.length < 12) node.sourceRefs.push(ref)
    if (status != null && node.state === 'recorded') node.state = 'HTTP ' + status
    if (ref.kind === 'receipt') group.receiptCount++
  }
  function addAsset(owner, scope, asset) {
    const url = recordedAssetUrl(asset.url)
    if (!url) return
    const group = groupFor(url, scope, owner)
    group.scopeStates.add(assetScopeState(asset.inScope))
    group.assetCount++
    if (group.refs.length < 12) group.refs.push({ ...refFor(owner, scope, 'asset', asset.id), url: asset.url })
  }
  function addRequest(owner, scope, request) {
    const url = recordedAssetUrl(request.endpoint)
    if (!url) return
    const method = String(request.method || methodFrom(request.request) || 'HTTP').toUpperCase()
    addEndpoint(groupFor(url, scope, owner), url, method, { ...refFor(owner, scope, 'request', request.id),
      revision: request.revision }, null)
  }
  for (const owner of roots) {
    const scopes = new Map(roundScopesForRoot(store, owner).map(scope => [scope.roundId, scope]))
    const current = scopeForQuery(store, owner)
    if (current) scopes.set(current.roundId, current)
    if (selectedScope) scopes.set(selectedScope.roundId, selectedScope)
    const visible = scope => rootId ? !!scope && scope.roundId === selectedScope?.roundId
      : visibleKeys.has(scope?.roundId || current?.roundId)
    const requestScopes = new Map()
    const attributedAssets = new Set()
    for (const scope of scopes.values()) {
      for (const row of latestObjectRows(store, scope, 'asset')) {
        attributedAssets.add(objectKey(row.id, row.version))
        if (visible(scope)) addAsset(owner, scope, row.record)
      }
      for (const row of latestObjectRows(store, scope, 'request')) {
        const key = objectKey(row.id, row.record.revision || row.version)
        requestScopes.set(key, requestScopes.has(key) ? null : scope)
        if (visible(scope)) addRequest(owner, scope, row.record)
      }
    }
    if (!rootId && visible(null)) {
      const context = readTaskContext(store, owner)
      for (const asset of context?.assets || []) {
        if (!attributedAssets.has(objectKey(asset.id, objectVersionOf('asset', asset)))) addAsset(owner, null, asset)
      }
      for (const request of context?.requests || []) {
        if (!requestScopes.has(objectKey(request.id, objectVersionOf('request', request)))) addRequest(owner, null, request)
      }
    }
    for (const receipt of receipts.all(owner)) {
      // A receipt can inherit a round only through its pinned request version.
      const scope = requestScopes.get(objectKey(receipt.request_id, receipt.request_revision))
      if (!visible(scope)) continue
      const first = /^([A-Z]+) (\S+) HTTP\//.exec(receipt.request_line || '')
      const url = recordedAssetUrl(receipt.endpoint) || recordedAssetUrl(first?.[2])
      if (!url) continue
      addEndpoint(groupFor(url, scope, owner), url, first?.[1] || 'HTTP',
        refFor(owner, scope, 'receipt', receipt.id), receipt.status_value)
    }
  }
  const text = String(query.filter?.text || '').trim().toLowerCase()
  const matches = [...groups.values()].filter(group => !text || [group.origin, group.projectKey, group.environmentId,
    ...[...group.endpoints.values()].map(node => node.title)].some(value => String(value || '').toLowerCase().includes(text)))
  const scopeState = group => group.scopeStates.size === 1 ? [...group.scopeStates][0] : 'unknown'
  const list = matches.map(group => ({
    id: group.id, origin: group.origin, host: group.host, projectKey: group.projectKey,
    environmentId: group.environmentId, startedAt: group.startedAt || null, scopeState: scopeState(group), sources: group.owners.size,
    endpoints: group.endpoints.size, receipts: group.receiptCount,
  })).sort((a, b) => b.endpoints - a.endpoints || b.receipts - a.receipts || a.origin.localeCompare(b.origin) || a.id.localeCompare(b.id))
  const summary = {
    assets: list.length,
    endpoints: list.reduce((sum, row) => sum + (Number(row.endpoints) || 0), 0),
    receipts: list.reduce((sum, row) => sum + (Number(row.receipts) || 0), 0),
  }
  const explicitKey = String(assetKey || '')
  const result = pageResult(list, { ...query, context: { ...listContext, rootId, roundId },
    page: { ...(query.page || {}), ...(explicitKey ? { focusKey: explicitKey } : {}) } }, digest(list))
  const selected = explicitKey ? (result.data.find(row => row.id === explicitKey) || null) : (result.data[0] || null)
  const group = selected && groups.get(selected.id)
  const nodes = group ? [{ id: group.id, kind: 'asset', title: group.host, subtitle: group.origin,
    state: scopeState(group), sourceRefs: group.refs, sourceCount: group.assetCount }, ...group.endpoints.values()] : []
  return { ...result, summary, data: { assets: result.data, selected, summary,
    graph: { nodes, edges: nodes.slice(1).map(node => ({ from: selected.id, to: node.id, kind: 'recorded-endpoint' })) } } }
}

function queryCoverage(store, query) {
  const rootId = query.context?.rootId
  if (!rootId) return pageResult([], query, digest([]))
  const roundId = String(query.context?.roundId || '')
  const scope = roundId ? scopeForQuery(store, rootId, roundId) : null
  const context = scope && scope.state === 'archived'
    ? {
        assets: latestObjectRows(store, scope, 'asset').map(row => row.record || {}),
        requests: latestObjectRows(store, scope, 'request').map(row => row.record || {}),
      }
    : readTaskContext(store, rootId)
  const checks = scope?.state === 'archived' ? [] : readChecks(store, rootId)
  const assets = context?.assets || []
  const requests = context?.requests || []
  const nodes = []
  const edges = []
  const requestNodes = []
  const requestIdCounts = new Map()
  for (const request of requests) requestIdCounts.set(request.id, (requestIdCounts.get(request.id) || 0) + 1)
  const orderedAssets = [...assets].sort((a, b) => String(b.url).length - String(a.url).length)
  const endpointKey = value => {
    const url = recordedAssetUrl(value)
    if (!url) return ''
    url.hash = ''
    return url.href
  }
  const statusLabel = status => ({
    'not-hit': '已测未命中', blocked: '受阻', 'not-tested': '未测', 'not-applicable': '不适用',
  }[status] || status || '未测')
  const requestLabel = request => {
    let parsed = null
    try { parsed = new URL(request.endpoint) } catch { parsed = null }
    const first = /^([A-Z]+)\s+(\S+)\s+HTTP\//.exec(String(request.request || ''))
    const method = String(request.method || first?.[1] || 'HTTP').toUpperCase()
    const path = parsed ? readablePath(parsed.pathname) + parsed.search : String(request.endpoint || request.id || '')
    return {
      title: method + ' ' + (path || '/'),
      subtitle: [parsed?.host || '', request.authContext ? '身份 ' + request.authContext : '']
        .filter(Boolean).join(' · '),
      method, path: path || '/', host: parsed?.host || '', identity: request.authContext || '',
    }
  }
  if (!assets.length && !requests.length) {
    const hosts = new Map()
    for (const receipt of trafficRows(store, rootId, roundId).slice(0, 80)) {
      let host = ''
      try { host = new URL(String(receipt.url || '')).host } catch { host = '' }
      if (host && !hosts.has(host)) {
        const hostNode = { id: 'observed-host:' + host, kind: 'asset', title: host, state: 'observed',
          sourceRefs: [{ kind: 'receipt', id: receipt.id }] }
        hosts.set(host, hostNode)
        nodes.push(hostNode)
      }
      const endpointId = 'observed-endpoint:' + receipt.id
      let path = receipt.url || ''
      try { const parsed = new URL(receipt.url); path = parsed.pathname + parsed.search } catch { /* keep raw */ }
      nodes.push({ id: endpointId, kind: 'endpoint',
        title: (receipt.method || 'HTTP') + ' ' + (path || '/'),
        subtitle: [host, receipt.identity ? '身份 ' + receipt.identity : '',
          receipt.status ? 'HTTP ' + receipt.status : '已观察'].filter(Boolean).join(' · '),
        method: receipt.method || 'HTTP', path: path || '/', host: host, identity: receipt.identity || '',
        endpoint: receipt.url || '',
        state: receipt.status ? 'HTTP ' + receipt.status : 'observed',
        sourceRefs: [{ kind: 'receipt', id: receipt.id }] })
      if (host && hosts.has(host)) edges.push({ from: hosts.get(host).id, to: endpointId, kind: 'exposes' })
    }
  }
  for (const asset of assets) {
    let host = ''
    try { host = new URL(asset.url).host } catch { host = String(asset.url || '') }
    nodes.push({ id: asset.id, kind: 'asset', title: host || String(asset.url || asset.id),
      subtitle: [String(asset.url || ''), asset.inScope === true ? '范围内' : '线索'],
      host, url: asset.url,
      state: assetScopeState(asset.inScope),
      sourceRefs: [{ kind: 'asset', id: asset.id }] })
  }
  for (const request of requests) {
    const label = requestLabel(request)
    const confirmation = requestConfirmationState(request.valid)
    const id = requestIdCounts.get(request.id) === 1 ? request.id
      : 'endpoint:' + digest([request.id, request.revision]).slice(0, 24)
    const node = { id, kind: 'endpoint', title: label.title,
      subtitle: [label.subtitle, ({ confirmed: '已确认', unconfirmed: '待确认', unknown: '确认状态未记录' })[confirmation]].filter(Boolean).join(' · '),
      state: confirmation,
      method: label.method, path: label.path, host: label.host,
      endpoint: request.endpoint,
      requestId: request.id, identity: label.identity, revision: request.revision || '',
      sourceRefs: [{ kind: 'request', id: request.id, revision: request.revision || '' }] }
    nodes.push(node)
    requestNodes.push(node)
    const owner = orderedAssets.find(asset => asset.url && request.endpoint && relatedEndpoint(request.endpoint, asset.url))
    if (owner) edges.push({ from: owner.id, to: node.id, kind: 'exposes' })
  }
  for (const check of checks) {
    const id = check.id || 'check-' + nodes.length
    const title = check.check || check.entryId || check.title || check.name || check.kind || '检查项'
    nodes.push({ id, kind: 'check', title,
      subtitle: [check.authContext ? '身份 ' + check.authContext : '', statusLabel(check.status), id].filter(Boolean).join(' · '),
      checkId: id, entryId: check.entryId || '', identity: check.authContext || '',
      state: check.status || 'not-tested',
      sourceRefs: [{ kind: 'check', id: check.id || '' }] })
    const endpoint = endpointKey(check.endpoint)
    if (endpoint) {
      const matches = requestNodes.filter(request => endpointKey(request.endpoint) === endpoint
        && request.identity === String(check.authContext || '')
        && (!check.requestRevision || request.revision === check.requestRevision))
      if (matches.length === 1) edges.push({ from: matches[0].id, to: id, kind: 'tested-by' })
    }
  }
  const notTested = checks.filter(check => check.status === 'not-tested').length
  const blocked = checks.filter(check => check.status === 'blocked').length
  const notHit = checks.filter(check => check.status === 'not-hit').length
  return pageResult([{
    nodes, edges,
    checkDimensions: { total: checks.length, notHit, blocked, notTested },
    knownDenominator: checks.length, unmeasured: notTested, blocked,
  }], query, digest([rootId, nodes.length, edges.length, checks.length]))
}

function queryMethods(store, query) {
  const rootId = query.context?.rootId || ''
  const selected = selectedWorkflow(store, rootId, 'pentest', { fallback: false })
  let rows = listWorkflowDefinitions(store, rootId).map(item => ({
    methodId: item.id, version: item.version, title: item.name || item.title || item.id,
    category: item.category || '', scope: item.builtin ? 'builtin' : (item.source === 'session' ? 'session' : 'personal'),
    nodeCount: Number(item.nodes) || 0,
    contentHash: item.contentHash || '',
    description: item.description || '', selected: selected?.id === item.id,
  }))
  if (query.filter?.text) {
    const text = String(query.filter.text).toLowerCase()
    rows = rows.filter(row => [row.methodId, row.title, row.category, row.description, row.scope]
      .some(value => String(value || '').toLowerCase().includes(text)))
  }
  return pageResult(rows, query, digest(rows.map(row => [row.methodId, row.version])))
}

function queryRoles(store, query) {
  const rootId = query.context?.rootId || ''
  const snapshot = rootId ? roleStatus(store, rootId) : null
  const source = snapshot ? snapshot.roles : (() => {
    const latest = new Map()
    for (const row of store.db.prepare('SELECT owner_session,record,digest FROM role_specs ORDER BY version DESC,updated_at DESC').all()) {
      const role = json(row.record)
      const key = String(row.owner_session || '') + '\0' + String(role?.roleId || '')
      if (role && !latest.has(key)) latest.set(key, { ...role, digest: row.digest, ownerSession: row.owner_session })
    }
    return [...latest.values()]
  })()
  const versionRows = store.db.prepare('SELECT owner_session,role_id,version,digest,updated_at FROM role_specs ORDER BY role_id,version DESC').all()
  const versionsByRole = new Map()
  for (const row of versionRows) {
    if (rootId && row.owner_session !== rootId && row.owner_session !== 'global') continue
    const key = String(row.owner_session || '') + '\0' + row.role_id
    if (!versionsByRole.has(key)) versionsByRole.set(key, [])
    versionsByRole.get(key).push({ version: row.version, digest: row.digest, updatedAt: row.updated_at,
      scope: row.owner_session === 'global' ? 'global' : 'root' })
  }
  const instancesByRole = new Map()
  if (snapshot) for (const instance of snapshot.instances) {
    const key = instance.roleId + '@' + instance.roleVersion
    if (!instancesByRole.has(key)) instancesByRole.set(key, [])
    instancesByRole.get(key).push({ childId: instance.childId, state: instance.state, workId: instance.workId,
      rootId: instance.rootId || rootId, updatedAt: instance.updatedAt,
      ...(instance.settlement ? { settlement: instance.settlement } : {}) })
  } else if (tableExists(store, 'role_instances')) {
    for (const row of store.db.prepare('SELECT session_id,child_id,role_id,role_version,work_id,state,updated_at FROM role_instances ORDER BY rowid DESC LIMIT 500').all()) {
      const key = row.role_id + '@' + row.role_version
      if (!instancesByRole.has(key)) instancesByRole.set(key, [])
      instancesByRole.get(key).push({ childId: row.child_id, state: row.state, workId: row.work_id,
        rootId: row.session_id, updatedAt: row.updated_at })
    }
  }
  let roles = source.map(role => ({
    roleId: role.roleId, version: role.version, title: role.title, objective: role.objective,
    responsibilities: role.responsibilities, deliverable: role.deliverable, scope: role.scope,
    source: role.source, digest: role.digest, capabilities: role.capabilities || [],
    ownerSession: role.ownerSession || (role.scope === 'root' ? rootId : ''),
    versions: versionsByRole.get(String(role.ownerSession || (role.scope === 'root' ? rootId : 'global')) + '\0' + role.roleId) || [],
    instances: instancesByRole.get(role.roleId + '@' + role.version) || [],
  }))
  if (query.filter?.text) {
    const text = String(query.filter.text).toLowerCase()
    roles = roles.filter(role => [role.title, role.objective, role.responsibilities, role.deliverable, role.roleId, role.scope]
      .some(value => String(value || '').toLowerCase().includes(text)))
  }
  return pageResult(roles, query, digest(roles.map(row => [row.roleId, row.version, row.digest])))
}

function readRoleAny(store, roleId, version, ownerSession = '') {
  const id = String(roleId || '')
  if (!id) return null
  const owner = String(ownerSession || '')
  const exact = Number(version)
  let rows
  if (Number.isInteger(exact) && exact > 0) {
    rows = owner
      ? store.db.prepare('SELECT owner_session,record,digest FROM role_specs WHERE owner_session=? AND role_id=? AND version=?').all(owner, id, exact)
      : store.db.prepare('SELECT owner_session,record,digest FROM role_specs WHERE role_id=? AND version=?').all(id, exact)
  } else {
    rows = owner
      ? store.db.prepare(`SELECT owner_session,record,digest FROM role_specs WHERE owner_session=? AND role_id=?
          ORDER BY version DESC,updated_at DESC LIMIT 1`).all(owner, id)
      : store.db.prepare(`SELECT owner_session,record,digest FROM role_specs WHERE role_id=?
          ORDER BY version DESC,updated_at DESC LIMIT 1`).all(id)
  }
  // A bare role ID can appear in both personal and session ownership. Only an
  // exact owner (or a unique row) may be selected; never silently borrow one.
  if (rows.length !== 1) return null
  const role = json(rows[0].record)
  return role ? { ...role, digest: rows[0].digest, ownerSession: rows[0].owner_session } : null
}

function queryExecution(store, query) {
  const rootId = query.context?.rootId
  if (!rootId) return pageResult([], query, digest([]))
  const roundId = String(query.context?.roundId || '')
  const scope = roundId ? scopeForQuery(store, rootId, roundId) : null
  const roundAt = scope?.startedAt || 0
  let roundEnd = Infinity
  if (scope?.state === 'archived') {
    const archived = store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?')
      .get(scope.rootId, scope.startedAt)
    roundEnd = Number(json(archived?.record)?.endedAt) || Infinity
  }
  const inWindow = value => {
    const at = sortableTime(value)
    return !scope || (!at || (at >= scope.startedAt && at < roundEnd))
  }
  const records = []
  for (const receipt of trafficRows(store, rootId, roundId)) records.push({ kind: 'http', id: receipt.id, at: receipt.at,
    tool: 'host-http-execution', summary: receipt.method + ' ' + receipt.url, state: receipt.outcome || 'captured',
    identity: receipt.identity, source: receipt.source })
  const modelRows = roundAt
    ? store.db.prepare(`SELECT record FROM task_model_calls WHERE root_session=? AND round_at=? ORDER BY rowid DESC LIMIT 200`).all(rootId, roundAt)
    : store.db.prepare('SELECT record FROM task_model_calls WHERE session_id=? ORDER BY rowid DESC LIMIT 200').all(rootId)
  for (const row of modelRows) {
    const call = json(row.record) || {}
    records.push({ kind: 'model', id: call.id || '', at: iso(call.at), tool: call.provider ? call.provider + '/' + call.model : 'model',
      summary: '模型回合', state: call.state || '', identity: '', source: 'model-admission' })
  }
  for (const attempt of listAttempts(store, rootId, 100)) if (inWindow(attempt.startedAt))
    records.push({ kind: 'attempt', id: attempt.attemptId, at: iso(attempt.startedAt),
      tool: attempt.childId, summary: '工作尝试 ' + attempt.workId, state: attempt.state })
  for (const worker of siteWorkerRows(store, rootId)) if (inWindow(worker.createdAt))
    records.push({ kind: 'role', id: worker.childId, at: iso(worker.createdAt),
      tool: worker.role?.title || worker.focus || 'worker', summary: worker.question, state: worker.state, identity: worker.role?.title || '' })
  records.sort((a, b) => sortableTime(b.at) - sortableTime(a.at))
  const filter = query.filter || {}
  let rows = records
  if (filter.kind) rows = rows.filter(row => row.kind === filter.kind)
  if (filter.text) {
    const text = String(filter.text).toLowerCase()
    rows = rows.filter(row => [row.id, row.summary, row.state, row.identity, row.tool, row.kind]
      .some(value => String(value || '').toLowerCase().includes(text)))
  }
  return pageResult(rows, query, digest(rows.map(row => [row.kind, row.id, row.state])))
}

function maskSecrets(text) {
  return String(text || '').replace(/^((?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\s*:\s*).*$/gim, '$1***')
}

function decodeReceiptBody(value) {
  try {
    const buffer = Buffer.from(String(value || ''), 'base64')
    return buffer.length ? buffer.toString('utf8') : ''
  } catch { return '' }
}

function executionDetail(store, rootId, executionId, executionKind, roundId = '') {
  const id = String(executionId || '')
  if (!id) throw Object.assign(new Error('executionId required'), { code: 'MISSING_PREREQUISITE' })
  const kindName = String(executionKind || 'http')
  const scope = roundId ? scopeForQuery(store, rootId, String(roundId)) : null
  if (kindName === 'http') {
    // The list and the detail must use the same ownership/version decision.
    // Reading the row through trafficRows also rejects a receipt hidden from
    // the selected round instead of re-admitting it by time window.
    const listed = trafficRows(store, rootId, String(roundId || '')).find(item => String(item.id) === id)
    if (!listed) throw Object.assign(new Error('execution receipt not found in selected round'), { code: 'MISSING_PREREQUISITE' })
    const record = readExecutionReceipt(store, listed.rootId, id)
    const body = decodeReceiptBody(record.responseBodyBase64).slice(0, EXECUTION_PREVIEW_CHAR_LIMIT)
    const requestLine = String(record.request || '').split('\r\n')[0] || ''
    const [, method = '', target = ''] = /^([A-Z]+) (\S+) HTTP\//.exec(requestLine) || []
    return {
      id, kind: 'http', at: record.completedAt || record.startedAt || '',
      status: record.statusCode, statusCode: record.statusCode, statusState: record.statusState, statusValue: record.statusValue,
      method, url: target || record.endpoint || '',
      outcome: record.outcome || '', error: record.error || '', source: record.source || '',
      identity: record.identity?.name || record.identityLabel || record.authContext || '',
      request: maskSecrets(record.request || '').slice(0, 8192),
      responseHead: maskSecrets(record.responseHead || '').slice(0, 4096),
      responseBody: maskSecrets(body), responseBodyEncoding: body ? 'utf8-preview' : 'binary-or-empty',
      bytes: record.responseBytes ?? 0, capturedBytes: record.capturedBytes, responseBytes: record.responseBytes,
      partialResponse: record.partialResponse, previewTruncated: record.previewTruncated,
      receiptCheck: record.receiptCheck, receiptCheckReason: record.receiptCheckReason,
      requestVersionState: record.requestVersionState, requestVersionReason: record.requestVersionReason,
      current: record.requestVersionState === 'current', integrityValid: record.receiptCheck === 'passed',
      currentReason: record.currentReason,
      previewLimit: record.previewLimit ?? EXECUTION_PREVIEW_CHAR_LIMIT,
      requestSha256: record.requestSha256 || '', responseSha256: record.responseSha256 || '',
      refs: [{ kind: 'receipt', id }],
    }
  }
  if (kindName === 'model') {
    const roundAt = scope?.startedAt || 0
    const row = (roundAt
      ? store.db.prepare('SELECT record FROM task_model_calls WHERE root_session=? AND round_at=? ORDER BY rowid DESC LIMIT 500').all(rootId, roundAt)
      : store.db.prepare('SELECT record FROM task_model_calls WHERE session_id=? ORDER BY rowid DESC LIMIT 500').all(rootId))
      .map(item => json(item.record)).find(item => item && String(item.id || '') === id)
    if (!row) throw Object.assign(new Error('model call not found'), { code: 'MISSING_PREREQUISITE' })
    return { id, kind: 'model', at: iso(row.at), state: row.state || '', record: maskSecrets(JSON.stringify(row)).slice(0, 8192) }
  }
  if (kindName === 'attempt') {
    const row = store.db.prepare('SELECT record FROM role_attempts WHERE session_id=? AND attempt_id=?').get(rootId, id)
    if (!row) throw Object.assign(new Error('attempt not found'), { code: 'MISSING_PREREQUISITE' })
    return { id, kind: 'attempt', record: maskSecrets(row.record).slice(0, 8192) }
  }
  if (kindName === 'role') {
    const worker = siteWorkerRows(store, rootId).find(item => String(item.childId) === id)
    if (!worker) throw Object.assign(new Error('role instance not found'), { code: 'MISSING_PREREQUISITE' })
    return { id, kind: 'role', record: maskSecrets(JSON.stringify(worker)).slice(0, 8192) }
  }
  throw Object.assign(new Error('unsupported execution kind'), { code: 'MISSING_PREREQUISITE' })
}

function queryCapabilities(store, ctx, query) {
  const rootId = query.context?.rootId || ''
  const agent = ctx.agents?.get?.(rootId) || ctx.agents?.get?.(query.context?.sessionId) || null
  let tools = (ctx.tools?.schemas?.(agent) || []).map(tool => ({
    id: 'tool:' + tool.name, name: tool.name, purpose: String(tool.description || '').slice(0, 240),
    source: /mcp|burp|yakit/i.test(tool.name) ? 'host-mcp' : 'host-tool', status: 'visible',
    detail: '由当前 Host 会话实际暴露；在线/合同状态需在调用时复核。',
  }))
  if (query.filter?.text) {
    const text = String(query.filter.text).toLowerCase()
    tools = tools.filter(tool => [tool.name, tool.purpose, tool.source, tool.status]
      .some(value => String(value || '').toLowerCase().includes(text)))
  }
  return pageResult(tools, query, digest(tools.map(tool => tool.name)))
}

function queryProjectFiles(ctx, query, store = null) {
  const sessionId = String(query.context?.sessionId || query.context?.rootId || '')
  const agent = ctx.agents?.get?.(sessionId) || null
  const session = agent?.session || null
  if (!session) throw Object.assign(new Error('当前 Host 会话不可用，无法读取工作区文件'), { code: 'WORKSPACE_UNAVAILABLE' })
  let workspace = sessionWorkingDirectory(ctx, session, '')
  if (typeof workspace === 'string' && workspace.startsWith('file:')) {
    try { workspace = fileURLToPath(workspace) } catch { workspace = '' }
  }
  if (!workspace || !existsSync(workspace) || !statSync(workspace).isDirectory())
    throw Object.assign(new Error('会话工作区不存在或不是目录'), { code: 'WORKSPACE_UNAVAILABLE' })
  const roleSnapshot = store && sessionId ? plannerRoleSummary(store, sessionId) : null
  const snapshot = projectSnapshot(workspace, { roleSnapshot })
  return {
    ok: true, data: snapshot,
    sourceRevision: digest([workspace, snapshot.workspace, snapshot.artifacts]),
    revisionVector: { saker: digest(snapshot.artifacts || {}) },
    updatedAt: nowIso(), stale: false,
    page: { nextCursor: null, hasMore: false, total: (snapshot.artifacts?.reportGroups || []).reduce((sum, group) => sum + (group.files || []).length, 0), totalKnown: true },
    capabilities: {}, notices: [],
  }
}

function queryAttention(store, query = {}, ctx = null) {
  const rows = []
  const scope = scopeModeOf(query)
  const visibleRounds = rootsData(store, ctx, { history: scope !== 'current', scope })
  const visibleRoundIds = new Set(visibleRounds.map(root => root.roundId).filter(Boolean))
  const visibleRootIds = new Set(visibleRounds.map(root => root.rootId).filter(Boolean))
  const contextIndex = commandContextIndex(store)
  for (const root of visibleRounds) {
    if (root.attention) rows.push({ id: 'root:' + root.rootId, rootId: root.rootId,
      roundId: root.roundId || '', roundState: root.managementState || '',
      kind: root.attention.kind, title: root.title, reason: root.attention.reason,
      next: root.attention.next, evidence: root.attention.evidence || '',
      revision: root.updatedAt })
    if (root.cleanupState !== 'clear') rows.push({ id: 'cleanup:' + root.rootId, rootId: root.rootId, kind: 'cleanup',
      roundId: root.roundId || '', roundState: root.managementState || '',
      title: root.title, reason: '并行任务释放未确认，名额仍保留', next: '核对原会话与 Host 成员后重试清理', revision: root.updatedAt })
  }
  for (const command of store.db.prepare("SELECT command_id,kind,status,error,updated_at,context_hash FROM saker_command_records WHERE status IN ('result-unknown','blocked','conflict') ORDER BY updated_at DESC LIMIT 50").all()) {
    const context = contextIndex.get(command.context_hash) || null
    const commandRoundId = String(context?.roundId || '')
    const commandRootId = String(context?.rootId || '')
    const commandVisible = commandRoundId ? visibleRoundIds.has(commandRoundId)
      : commandRootId ? visibleRootIds.has(commandRootId) : scope === 'all'
    if (!commandVisible) continue
    rows.push({ id: 'command:' + command.command_id, rootId: context?.rootId || '', kind: 'command',
      title: command.kind, reason: command.error || command.status, context,
      roundId: commandRoundId, roundState: commandRoundId
        ? (visibleRounds.find(root => root.roundId === commandRoundId)?.managementState || 'unknown') : 'unknown',
      next: '查询同一 commandId 的进度，不要重新发送', revision: command.updated_at })
  }
  const filter = query.filter || {}
  let filtered = rows
  if (filter.kind) filtered = filtered.filter(row => row.kind === filter.kind)
  if (filter.text) {
    const text = String(filter.text).toLowerCase()
    filtered = filtered.filter(row => [row.kind, row.title, row.reason, row.next, row.rootId]
      .some(value => String(value || '').toLowerCase().includes(text)))
  }
  return pageResult(filtered, query, digest(filtered))
}

function queryLogs(store, query) {
  const rootId = query.context?.rootId || ''
  if (!rootId) return pageResult([], query, digest([]))
  const roundId = String(query.context?.roundId || '')
  const scope = roundId ? scopeForQuery(store, rootId, roundId) : null
  let roundEnd = Infinity
  if (scope?.state === 'archived') {
    const archived = store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?')
      .get(scope.rootId, scope.startedAt)
    roundEnd = Number(json(archived?.record)?.endedAt) || Infinity
  }
  const inScope = row => {
    if (!scope) return true
    const at = sortableTime(row.at)
    return at && at >= scope.startedAt && at < roundEnd
  }
  let rows = store.db.prepare('SELECT kind,record,created_at FROM task_policy_events WHERE session_id=? ORDER BY id DESC LIMIT 300').all(rootId)
    .map(row => ({ at: row.created_at, kind: row.kind, record: row.record }))
    .filter(inScope)
  if (query.filter?.text) {
    const text = String(query.filter.text).toLowerCase()
    rows = rows.filter(row => [row.kind, row.record, row.at].some(value => String(value || '').toLowerCase().includes(text)))
  }
  return pageResult(rows, query, digest(rows.map(row => [row.at, row.kind])))
}

function queryDiagnostics(store) {
  let pkg = {}
  let clientDigest = ''
  try {
    pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    clientDigest = createHash('sha256').update(readFileSync(new URL('./client.js', import.meta.url))).digest('hex')
  } catch { /* the build still reports what the running Host exposes */ }
  let desktopManifest = null
  let installed = null
  try {
    const home = String(process.env.DSH_HOME || '').replaceAll('\\', '/')
    const artifactHome = home ? `${home}/saker-desktop-artifacts/desktop` : ''
    const manifest = artifactHome ? `${artifactHome}/packages.json` : ''
    if (manifest && existsSync(manifest)) desktopManifest = JSON.parse(readFileSync(manifest, 'utf8'))
    const metadata = artifactHome ? `${artifactHome}/installed.json` : ''
    if (metadata && existsSync(metadata)) installed = JSON.parse(readFileSync(metadata, 'utf8'))
  } catch { desktopManifest = null; installed = null }
  let pendingCommands = 0
  try {
    pendingCommands = Number(store.db.prepare(`SELECT count(*) AS n FROM saker_command_records
      WHERE status IN ('executing','result-unknown')`).get().n) || 0
  } catch { pendingCommands = 0 }
  return {
    ok: true,
    data: {
      plugin: { name: pkg.name || '@dsh-external/dsh-redteam-results', version: pkg.version || '', engines: pkg.engines || {} },
      clientDigest,
      buildId: String(installed?.buildId || process.env.SAKER_BUILD_ID || ''),
      hostVersion: String(installed?.hostVersion || ''),
      desktopInstall: desktopManifest,
      pendingCommands,
    },
    sourceRevision: digest([pkg.version || '', clientDigest, installed?.buildId || process.env.SAKER_BUILD_ID || '']),
    revisionVector: { saker: pkg.version || '' }, updatedAt: nowIso(), stale: false,
    page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [],
  }
}

// 隔天复核摘要：只读当前任务投影，最多三组、每组两个指针。
// 不调用 ensureRoot、不回填 task_cost_events、不写事件、不发起任何 Host 动作。
function reviewSummary(store, rootId) {
  const policy = readTaskPolicy(store, rootId)
  if (!policy) throw new Error('task root not found')
  const state = taskPolicyStatus(store, rootId)
  const generation = generationOf(store, rootId)
  const controlState = runtimeStateOf(state)
  const businessState = businessStateOf(state)
  const groups = { review: [], records: [], unresolved: [] }
  const seen = new Set()
  const add = (group, item) => {
    if (!item || !item.id || groups[group].length >= 2) return
    const key = item.kind + '\0' + item.id
    if (seen.has(key)) return
    seen.add(key)
    groups[group].push({ ...item, group,
      groupLabel: group === 'review' ? '待你复核' : group === 'records' ? '最新可核对记录' : '未确认的操作结果' })
  }
  const evidenceIndex = buildEvidenceIndex(store, rootId)
  const resolveRow = row => {
    const refs = json(row.evidence_refs) || []
    return refs.map(ref => resolveEvidenceRef(store, rootId, ref, evidenceIndex))
  }
  const pendingRows = store.db.prepare(`SELECT * FROM findings WHERE session_id=? AND mode='pentest'
    AND status IN ('pending','suspect','code-reviewed') ORDER BY updated_at DESC, seq DESC LIMIT 20`).all(rootId)
  const reviewedRows = store.db.prepare(`SELECT f.*, r.review_seq AS review_seq, r.decision AS review_decision,
      r.basis_digest AS review_basis_digest, r.created_at AS review_created_at
    FROM findings f JOIN finding_evidence_reviews r
      ON r.session_id=f.session_id AND r.finding_id=f.id
    WHERE f.session_id=? AND f.mode='pentest'
      AND r.review_seq=(SELECT MAX(r2.review_seq) FROM finding_evidence_reviews r2
        WHERE r2.session_id=f.session_id AND r2.finding_id=f.id)
    ORDER BY r.created_at DESC LIMIT 20`).all(rootId)
  const candidates = []
  for (const row of pendingRows) {
    const resolved = resolveRow(row)
    candidates.push({ row, resolved, at: row.updated_at || row.created_at || '',
      reasonCode: 'FINDING_PENDING', reason: '发现仍待复核' })
  }
  for (const row of reviewedRows) {
    const resolved = resolveRow(row)
    const stale = String(row.review_basis_digest || '') !== reviewBasisDigest({ id: row.id, updatedAt: row.updated_at }, resolved).basisDigest
    if (row.review_decision === 'supported' && !stale) continue
    candidates.push({ row, resolved, at: row.review_created_at || row.updated_at || '',
      reasonCode: stale ? 'REVIEW_STALE' : 'REVIEW_INSUFFICIENT',
      reason: stale ? '原判断保留，当前依据不可复核' : '依据复核记录为“依据不足”' })
  }
  candidates.sort((a, b) => sortableTime(b.at) - sortableTime(a.at) || String(a.row.id).localeCompare(String(b.row.id)))
  for (const item of candidates) {
    add('review', { kind: 'finding', id: item.row.id, rootId, title: item.row.title || item.row.id,
      hint: item.reason, reasonCode: item.reasonCode, at: item.at,
      canOpenEvidence: item.resolved.some(ref => !!ref.openRef),
      evidenceHint: item.resolved.some(ref => !!ref.openRef) ? '看依据' : '看发现' })
  }
  for (const receipt of trafficRows(store, rootId).slice(0, 20)) {
    add('records', { kind: 'http', id: receipt.id, rootId: receipt.rootId || rootId,
      title: [receipt.method, receipt.url].filter(Boolean).join(' ') || receipt.id,
      hint: receipt.outcome || (receipt.status ? 'HTTP ' + receipt.status : '已保存回执'),
      at: receipt.at, canOpenEvidence: true })
  }
  for (const item of candidates) {
    const evidence = item.resolved.find(ref => ref.openRef)
    if (!evidence) continue
    add('records', { kind: 'finding', id: item.row.id, rootId, title: item.row.title || item.row.id,
      hint: '已保存且能定位的原件', at: item.at, canOpenEvidence: true,
      evidenceRef: { kind: evidence.kind, id: evidence.id, revision: evidence.revision || '' } })
  }
  const contextIndex = commandContextIndex(store)
  const commands = store.db.prepare(`SELECT command_id,context_hash,kind,status,error,updated_at
    FROM saker_command_records WHERE status IN ('result-unknown','blocked','conflict')
    ORDER BY updated_at DESC LIMIT 200`).all()
  for (const command of commands) {
    const context = contextIndex.get(command.context_hash)
    if (!context || context.rootId !== rootId) continue
    add('unresolved', { kind: 'command', id: command.command_id, commandId: command.command_id, rootId,
      title: command.kind || '工作台操作', hint: command.error || command.status,
      context, reasonCode: 'COMMAND_RESULT_UNKNOWN', at: new Date(Number(command.updated_at) || 0).toISOString(),
      canOpenEvidence: false })
  }
  const items = [groups.review, groups.records, groups.unresolved].filter(group => group.length)
  const stateLabel = ({ active: '运行中', paused: '处于暂停', stopped: '已停止', completed: '本轮结束',
    'turn-ended': '本轮结束', 'waiting-user': '待你处理', ready: '待开始', ended: '已结束' })[businessState] || businessState || '状态未知'
  const unresolved = groups.unresolved.length
  const reasonCode = state.reason ? 'TASK_REASON' : unresolved ? 'COMMAND_RESULT_UNKNOWN' : ''
  const reasonDetail = String(state.reason || '')
  const reasonLabel = reviewReasonLabel(reasonDetail) || (unresolved ? '存在执行结果未确认的操作' : stateLabel)
  return {
    ok: true,
    data: {
      rootId, generation,
      sourceRevision: digest([rootId, generation, items.map(group => group.map(item => [item.kind, item.id, item.at]))]),
      state: businessState, controlState, phase: state.phase || '', reasonCode, reasonLabel, reasonDetail, items,
      counts: { review: groups.review.length, records: groups.records.length, unresolved: groups.unresolved.length },
      empty: items.length === 0, emptyLabel: '暂无已核对记录',
    },
    sourceRevision: digest([rootId, generation, items.length]), revisionVector: { saker: String(generation) },
    updatedAt: nowIso(), stale: false, page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true },
    capabilities: {}, notices: [],
  }
}

// 把内部 reason（如 paused:needs-user）翻成用户能读的状态，同时保留原码。
function reviewReasonLabel(value) {
  const raw = String(value || '').trim()
  if (!raw) return ''
  if (/[\u4e00-\u9fa5]/.test(raw)) return raw
  const single = { time_budget_exhausted: '时间上限已到，处于暂停', model_calls_exhausted: '模型额度不足',
    plan_complete: '本轮结束',
    'needs-user': '待你处理', user: '用户操作', 'result-unknown': '执行结果未确认',
    'command-result-unknown': '执行结果未确认', completed: '本轮结束', stopped: '已停止', paused: '处于暂停' }
  if (single[raw]) return single[raw]
  const [head, tail] = raw.split(':')
  const heads = { paused: '处于暂停', stopped: '已停止', completed: '本轮结束', 'turn-ended': '本轮结束',
    running: '运行中', failed: '失败', 'waiting-user': '待你处理', 'needs-user': '待你处理', ready: '待开始' }
  const tails = { 'needs-user': '待你处理', user: '用户操作', exhausted: '额度不足',
    'model-calls-exhausted': '模型额度不足', 'result-unknown': '执行结果未确认', unknown: '结果未知' }
  return [heads[head] || '', tails[tail] || ''].filter(Boolean).join(' · ') || raw
}

function emptyUsage(rootId, reason = '暂无可观察用量') {
  return {
    ok: true,
    data: {
      rootId, roundAt: null, source: 'task_model_calls', unavailable: true, reason,
      usage: { knownTokens: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null,
        observedWireAttempts: 0, settledUsageCount: 0, unknownUsageCount: 0, inFlightCount: 0,
        unobservedDispatchCount: 0, cancelledBeforeDispatch: 0, excludedFromBudgetCount: 0, totalCalls: 0,
        partial: true, cashCost: 'unknown' },
      budget: null, taskAuxiliary: null, searchAuxiliary: null, staleCursor: false, rows: [], limit: 20,
    },
    sourceRevision: digest([rootId, 'unavailable']), revisionVector: { saker: '' }, updatedAt: nowIso(), stale: true,
    page: { nextCursor: null, hasMore: false, total: 0, totalKnown: true }, capabilities: {}, notices: [reason],
  }
}

function usageRound(store, rootId, query = {}) {
  let owner = null, ownerReason = ''
  try { owner = modelBudgetOwner(store, rootId) } catch (error) { ownerReason = error?.message || '无法确认账本归属' }
  if (!owner) return emptyUsage(rootId, ownerReason || '无法确认这条任务的账本归属；暂无可观察用量')
  const requestedRoundId = String(query.context?.roundId || '')
  let roundAt = owner.round
  if (requestedRoundId) {
    const parsed = parseRoundId(requestedRoundId)
    if (!parsed || parsed.sessionId !== rootId)
      return emptyUsage(rootId, '账本归属不匹配所选轮次；暂无可观察用量')
    const policy = readTaskPolicy(store, rootId)
    const current = policy && Number(policy.startedAt) === parsed.startedAt
    const archived = current ? null : store.db.prepare('SELECT 1 AS found FROM task_rounds WHERE session_id=? AND started_at=?')
      .get(rootId, parsed.startedAt)
    if (!current && !archived)
      return emptyUsage(rootId, '该轮次没有可确认的账本归属；暂无可观察用量')
    roundAt = parsed.startedAt
  } else {
    const requested = Number(query.context?.roundAt || query.filter?.roundAt || 0)
    if (Number.isSafeInteger(requested) && requested > 0) roundAt = requested
  }
  let related = []
  try {
    related = store.db.prepare('SELECT id,session_id,state,record FROM task_model_calls WHERE root_session=? AND round_at=? ORDER BY rowid')
      .all(owner.root, roundAt).map(row => ({ id: row.id, sessionId: row.session_id, state: row.state, record: json(row.record) || {} }))
  } catch { related = [] }
  const usage = { knownTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  let knownSamples = 0, observedWireAttempts = 0, unknownUsageCount = 0, inFlightCount = 0
  let unobservedDispatchCount = 0, cancelledBeforeDispatch = 0, excludedFromBudgetCount = 0
  const detail = []
  for (const row of related) {
    const record = row.record
    if (record.wire) observedWireAttempts += 1
    if (record.readOnly === true) excludedFromBudgetCount += 1
    const normalized = record.state === 'settled' ? normalizedModelUsage(record.usage) : null
    if (record.state === 'settled' && normalized) {
      knownSamples += 1
      for (const key of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) usage[key] += normalized[key]
      usage.knownTokens += normalized.totalTokens
    } else if (record.state === 'settled' || record.state === 'unknown') {
      unknownUsageCount += 1
    } else if (record.state === 'dispatched' || record.state === 'reserved') {
      inFlightCount += 1
      if (!record.wire) unobservedDispatchCount += 1
    } else if (record.state === 'cancelled' && !record.wire) {
      cancelledBeforeDispatch += 1
    }
    detail.push({
      id: row.id, sessionId: row.sessionId, state: record.state || row.state,
      provider: record.provider || '', model: record.model || '', purpose: record.purpose || '',
      at: record.at || 0, settledAt: record.settledAt || 0, wire: !!record.wire,
      readOnly: record.readOnly === true, usage: normalized,
      usageUnknown: !normalized && record.state !== 'cancelled',
      budgetRole: record.readOnly === true ? 'excluded' : 'charged',
    })
  }
  const searchEvents = []
  const searchedSessions = new Set([owner.root, ...related.map(row => row.sessionId)])
  for (const sessionId of searchedSessions) {
    try {
      for (const row of store.db.prepare(`SELECT seq,at,record FROM task_cost_events
        WHERE session_id=? AND kind='web/deepseek-search-llm-request' AND at>=? ORDER BY seq`).all(sessionId, roundAt)) {
        let record = {}
        try { record = JSON.parse(row.record) || {} } catch { record = {} }
        searchEvents.push({ sessionId, seq: row.seq, at: row.at, record })
      }
    } catch { /* older stores without the auxiliary event table read as no event */ }
  }
  for (const event of searchEvents) {
    observedWireAttempts += 1
    unknownUsageCount += 1
    detail.push({
      id: `web-search:${event.sessionId}:${event.seq}`, sessionId: event.sessionId, state: 'unknown',
      provider: 'deepseek-official-search', model: String(event.record.model || ''), purpose: '辅助搜索',
      at: event.at, settledAt: 0, wire: true, readOnly: false, usage: null,
      usageUnknown: true, budgetRole: 'auxiliary',
    })
  }
  detail.sort((a, b) => Number(b.at) - Number(a.at) || String(a.id).localeCompare(String(b.id)))
  const revision = digest([rootId, owner.root, roundAt,
    related.map(row => [row.id, row.state, row.record.settledAt || 0, Boolean(row.record.wire)]),
    searchEvents.map(event => [event.sessionId, event.seq, event.at])])
  const limit = Math.max(1, Math.min(100, Number(query.page?.limit) || 20))
  let offset = decodeCursor(query.page?.cursor).offset
  let staleCursor = false
  if (query.page?.cursor) {
    try {
      const decoded = JSON.parse(Buffer.from(String(query.page.cursor), 'base64url').toString('utf8'))
      if (decoded.revision && decoded.revision !== revision) staleCursor = true
    } catch { /* invalid cursor starts at the first page */ }
  }
  if (staleCursor) offset = 0
  const pageRows = detail.slice(offset, offset + limit)
  const hasMore = !staleCursor && offset + pageRows.length < detail.length
  const currentRound = roundAt === owner.round
  let budget = null
  if (currentRound) {
    try {
      const overview = modelBudgetOverview(store, rootId)
      if (overview) budget = { limits: overview.limits, chargedCalls: overview.chargedCalls, knownTokens: overview.knownTokens,
        heldTokens: overview.heldTokens, unknownCalls: overview.unknownCalls, unresolvedCalls: overview.unresolvedCalls,
        blocked: overview.blocked, wireAttempts: overview.wireAttempts }
    } catch { budget = { unavailable: true, reason: '该轮预算记录损坏' } }
  }
  let taskAuxiliary = null
  try {
    const curations = store.db.prepare(`SELECT usage,wire_attempts FROM knowledge_curations
      WHERE root_session=? AND wire_attempts>0`).all(owner.root)
    if (curations.length) {
      let tokens = 0, known = 0, unknown = 0, wires = 0
      for (const row of curations) {
        wires += Number(row.wire_attempts) || 0
        let parsed = null
        try { parsed = JSON.parse(row.usage || '{}') } catch { parsed = null }
        const normalized = parsed ? normalizedModelUsage(parsed) : null
        if (normalized) { tokens += normalized.totalTokens; known += 1 } else unknown += 1
      }
      taskAuxiliary = { label: '知识整理｜整个任务', wireAttempts: wires, knownCurations: known,
        unknownCurations: unknown, knownTokens: known ? tokens : null, cashCost: 'unknown' }
    }
  } catch { taskAuxiliary = null }
  const searchAuxiliary = searchEvents.length ? {
    label: 'DeepSeek 辅助搜索｜本轮', source: 'web/deepseek-search-llm-request',
    wireAttempts: searchEvents.length, events: searchEvents.length, knownTokens: null,
    unknownEvents: searchEvents.length, cashCost: 'unknown',
  } : null;
  const partial = unknownUsageCount > 0 || inFlightCount > 0
  return {
    ok: true,
    data: {
      rootId, ledgerRoot: owner.root, roundAt, currentRound, source: 'task_model_calls', unavailable: false, reason: '',
      usage: {
        knownTokens: knownSamples ? usage.knownTokens : null,
        inputTokens: knownSamples ? usage.inputTokens : null,
        outputTokens: knownSamples ? usage.outputTokens : null,
        cacheReadTokens: knownSamples ? usage.cacheReadTokens : null,
        cacheWriteTokens: knownSamples ? usage.cacheWriteTokens : null,
        observedWireAttempts, settledUsageCount: knownSamples, unknownUsageCount, inFlightCount,
        unobservedDispatchCount, cancelledBeforeDispatch, excludedFromBudgetCount,
        totalCalls: detail.length, partial, cashCost: 'unknown',
      },
      budget, taskAuxiliary, searchAuxiliary, staleCursor, rows: pageRows, limit,
    },
    sourceRevision: revision, revisionVector: { saker: revision }, updatedAt: nowIso(), stale: staleCursor,
    page: { nextCursor: hasMore
      ? Buffer.from(JSON.stringify({ offset: offset + pageRows.length, revision }), 'utf8').toString('base64url') : null,
      hasMore, total: detail.length, totalKnown: true },
    capabilities: {}, notices: staleCursor ? ['账本在翻页期间发生变化，已回到第一页'] : [],
  }
}

function directoryData(store, ctx = null, query = {}) {
  // The project/target directory is an inventory, not the current-round KPI.
  // Keep archived rounds visible so same-target environments do not appear to
  // disappear when the overview scope is switched to "current".
  const rows = rootsData(store, ctx, { history: true, scope: 'all' })
  const projects = new Map()
  const bindingTitles = new Map()
  try {
    if (tableExists(store, 'saker_project_bindings')) {
      for (const binding of store.db.prepare('SELECT project_key,workspace_title FROM saker_project_bindings').all()) {
        const title = String(binding.workspace_title || '').trim()
        if (binding.project_key && title) bindingTitles.set(String(binding.project_key), title)
      }
    }
  } catch { /* older stores may not have workspace bindings yet */ }
  const unfiled = { label: '未归档', rounds: 0, currentRounds: 0, archivedRounds: 0, rootIds: [], roundIds: [] }
  for (const row of rows) {
    const projectKey = String(row.projectKey || '')
    const targetKey = String(row.targetKey || '')
    const targetId = String(row.targetId || targetKey)
    const environmentId = String(row.environmentId || '')
    const targetGroupKey = targetGroupKeyOf({ projectKey, targetKey: targetId, environmentId })
    if (!projectKey || !targetId) {
      unfiled.rounds += 1
      if (row.archived) unfiled.archivedRounds += 1
      else { unfiled.currentRounds += 1; unfiled.rootIds.push(row.rootId) }
      if (row.roundId) unfiled.roundIds.push(row.roundId)
      continue
    }
    if (!projects.has(projectKey)) projects.set(projectKey, {
      projectKey, label: bindingTitles.get(projectKey) || projectKey, targets: new Map(), rounds: 0,
    })
    const project = projects.get(projectKey)
    project.rounds += 1
    if (!project.targets.has(targetGroupKey)) project.targets.set(targetGroupKey, {
      projectKey, targetKey, targetId, environmentId, targetGroupKey,
      label: row.targetLabel || row.targetSummary || targetKey,
      rounds: 0, currentRounds: 0, archivedRounds: 0, verified: 0, pending: 0,
      rootIds: [], roundIds: [], updatedAt: 0, labelUpdatedAt: 0,
    })
    const target = project.targets.get(targetGroupKey)
    if (Number(row.scopeUpdatedAt) >= Number(target.labelUpdatedAt || 0)
      && (row.scopeLabelSource === 'manual' || row.scopeSource === 'manual-alias' || !target.labelUpdatedAt)) {
      target.label = row.targetLabel || target.label
      target.labelUpdatedAt = Number(row.scopeUpdatedAt)
        || (row.scopeLabelSource === 'manual' || row.scopeSource === 'manual-alias' ? 1 : 0)
    }
    target.rounds += 1
    if (row.archived) target.archivedRounds += 1
    else {
      target.currentRounds += 1
      target.rootIds.push(row.rootId)
      target.verified += Number(row.outcomeSummary?.verified) || 0
      target.pending += Number(row.outcomeSummary?.pending) || 0
    }
    if (row.roundId) target.roundIds.push(row.roundId)
    target.updatedAt = Math.max(target.updatedAt, Number(row.updatedAt) || 0)
  }
  const groups = [...projects.values()]
    .map(project => ({ ...project, targets: [...project.targets.values()]
      .sort((left, right) => right.updatedAt - left.updatedAt || left.label.localeCompare(right.label)) }))
    .sort((left, right) => (right.targets[0]?.updatedAt || 0) - (left.targets[0]?.updatedAt || 0)
      || left.label.localeCompare(right.label))
  return {
    projects: groups,
    targetsTotal: groups.reduce((sum, project) => sum + project.targets.length, 0),
    unfiled,
  }
}

function queryTargetDirectory(store, query, ctx = null) {
  const projectKey = String(query.context?.projectKey || '')
  const targetKey = String(query.context?.targetKey || '')
  const targetId = String(query.context?.targetId || '')
  const hasEnvironment = Object.prototype.hasOwnProperty.call(query.context || {}, 'environmentId')
  const environmentId = String(query.context?.environmentId || '')
  const targetGroupKey = String(query.context?.targetGroupKey || '')
  const rows = rootsData(store, ctx, { history: true, scope: 'all' }).filter(row => {
    if (row.projectKey !== projectKey) return false
    if (targetGroupKey && row.targetGroupKey !== targetGroupKey) return false
    if (targetId && row.targetId !== targetId) return false
    if (!targetId && row.targetKey !== targetKey) return false
    if (hasEnvironment && String(row.environmentId || '') !== environmentId) return false
    return true
  }).sort((left, right) => Number(right.updatedAt || 0) - Number(left.updatedAt || 0)
    || String(left.roundId || left.rootId).localeCompare(String(right.roundId || right.rootId)))
  if (!projectKey || (!targetKey && !targetId) || !rows.length) {
    const empty = pageResult([], query, digest([projectKey, targetKey, targetId, environmentId]))
    empty.data = Object.freeze([])
    empty.summary = { projectKey, targetKey, targetId, environmentId, counts: { rounds: 0, currentRounds: 0,
      archivedRounds: 0, findings: 0, assets: 0 } }
    return empty
  }
  const text = String(query.filter?.text || '').trim()
  const scopes = rows.map(row => ({
    row,
    scope: {
      rootId: row.rootId, startedAt: Number(row.startedAt),
      roundId: row.roundId || roundIdOf(row.rootId, row.startedAt),
      state: row.archived ? 'archived' : 'current', projectKey: row.projectKey,
      targetKey: row.targetKey, targetId: row.targetId, environmentId: row.environmentId,
    },
  }))
  const objectMeta = kind => scopes.flatMap(({ row, scope }) => latestObjectMetaRows(store, scope, kind, {
    text, filterText: false,
  }).map(meta => ({
    ...meta, rootId: row.rootId, roundId: scope.roundId, roundStartedAt: scope.startedAt,
    archived: row.archived, revision: kind === 'request' ? meta.version : '', objectVersion: meta.version,
    _scope: scope,
  })))
  const allFindings = objectMeta('finding')
    .filter(row => !row.mode || row.mode === 'pentest')
    .sort((left, right) => sortableTime(right.sortAt) - sortableTime(left.sortAt)
      || String(left.roundId).localeCompare(String(right.roundId))
      || String(left.id).localeCompare(String(right.id))
      || String(left.version).localeCompare(String(right.version)))
  const allAssets = ['asset', 'request', 'material'].flatMap(objectMeta)
    .sort((left, right) => sortableTime(right.sortAt) - sortableTime(left.sortAt)
      || String(left.roundId).localeCompare(String(right.roundId))
      || String(left.kind).localeCompare(String(right.kind))
      || String(left.id).localeCompare(String(right.id))
      || String(left.version).localeCompare(String(right.version)))
  const summary = {
    projectKey, targetKey: String(rows[0].targetKey || targetKey), targetId: String(rows[0].targetId || targetId),
    environmentId: String(rows[0].environmentId || environmentId),
    targetGroupKey: String(rows[0].targetGroupKey || targetGroupKey),
    label: (rows.filter(row => row.scopeLabelSource === 'manual' || row.scopeSource === 'manual-alias')
      .sort((left, right) => Number(right.scopeUpdatedAt) - Number(left.scopeUpdatedAt))[0]?.targetLabel)
      || rows[0].targetLabel || rows[0].targetSummary || targetKey,
    counts: {
      rounds: rows.length, currentRounds: rows.filter(row => !row.archived).length,
      archivedRounds: rows.filter(row => row.archived).length,
      findings: allFindings.length, assets: allAssets.length,
    },
  }
  const tab = String(query.context?.tab || 'summary')
  if (tab === 'summary') return {
    ok: true, data: summary, summary,
    sourceRevision: digest([rows.map(row => [row.roundId, row.updatedAt]), summary.counts]),
    revisionVector: { saker: digest([summary.counts]) }, updatedAt: nowIso(), stale: false,
    page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [],
  }
  const attachTargetPresentations = rowsToAttach => {
    const buckets = new Map()
    rowsToAttach.forEach((row, index) => {
      const historical = row.archived === true
      const roundId = historical ? String(row.roundId || '') : ''
      const key = (historical ? 'h:' : 'c:') + roundId
      if (!buckets.has(key)) buckets.set(key, { historical, roundId, items: [] })
      buckets.get(key).items.push({ row, index })
    })
    const out = new Array(rowsToAttach.length)
    for (const bucket of buckets.values()) {
      const decorated = attachFindingPresentations(store, bucket.items.map(item => item.row), {
        historical: bucket.historical, roundId: bucket.roundId,
      })
      bucket.items.forEach((item, index) => { out[item.index] = decorated[index] })
    }
    return out
  }
  let data
  if (tab === 'rounds') {
    const term = text.toLowerCase()
    data = term ? rows.filter(row => [row.title, row.targetSummary, row.rootId, row.roundId, row.taskKind]
      .some(value => String(value || '').toLowerCase().includes(term))) : rows
  } else if (tab === 'assets') {
    data = text ? allAssets.filter(row => row.textMatch) : allAssets
  } else if (tab === 'findings') {
    data = text ? allFindings.filter(row => row.textMatch) : allFindings
    const basisByEntry = new Map()
    const entryIds = data.map(meta => Number(meta.entryId)).filter(id => Number.isSafeInteger(id) && id > 0)
    for (let offset = 0; offset < entryIds.length; offset += 400) {
      const chunk = entryIds.slice(offset, offset + 400)
      const basisRows = store.db.prepare(`SELECT rowid AS entry_id,
        json_extract(record,'$.id') AS id, json_extract(record,'$.mode') AS mode,
        json_extract(record,'$.target') AS target, json_extract(record,'$.identity') AS identity,
        json_extract(record,'$.type') AS type, json_extract(record,'$.description') AS description,
        json_extract(record,'$.impact') AS impact, json_extract(record,'$.evidence') AS evidence,
        json_extract(record,'$.proofKind') AS proofKind, json_extract(record,'$.reproduction') AS reproduction,
        json_extract(record,'$.cwe') AS cwe, json_extract(record,'$.family') AS family,
        json_extract(record,'$.packer') AS packer, json_extract(record,'$.iocs') AS iocs,
        json_extract(record,'$.patch') AS patch, json_extract(record,'$.evidenceRefs') AS evidenceRefs
      FROM saker_round_objects WHERE rowid IN (${chunk.map(() => '?').join(',')})`).all(...chunk)
      for (const row of basisRows) {
        let evidenceRefs = []
        try { evidenceRefs = JSON.parse(row.evidenceRefs || '[]') } catch { evidenceRefs = [] }
        basisByEntry.set(Number(row.entry_id), formalBasisDigest({ ...row, evidenceRefs }))
      }
    }
    data = attachTargetPresentations(data.map(meta => ({
      ...meta, sessionId: meta.rootId, findingId: meta.id, id: meta.id,
      title: '', severity: meta.severity || '', status: meta.status || '',
      updatedAt: String(meta.updatedAt || meta.sortAt || ''), revision: meta.version,
      evidenceRefs: [], delivery: null, basisDigest: basisByEntry.get(Number(meta.entryId)) || null,
    })))
    if (query.filter?.verification === 'needs-recheck')
      data = data.filter(row => ['needs-recheck', 'candidate'].includes(row.verificationState))
    else if (query.filter?.verification) data = data.filter(row => findingState(row) === query.filter.verification)
    if (query.filter?.severity === 'unrated')
      data = data.filter(row => !row.finalSeverity && !['info', 'excluded', 'fixed'].includes(row.reviewState))
    else if (query.filter?.severity)
      data = data.filter(row => row.finalSeverity === query.filter.severity)
    if (query.sort?.by === 'severity') data = data.slice().sort((left, right) =>
      formalSeverityRank(left.reviewState === 'confirmed' ? left.finalSeverity : 'unrated')
        - formalSeverityRank(right.reviewState === 'confirmed' ? right.finalSeverity : 'unrated')
      || sortableTime(right.updatedAt) - sortableTime(left.updatedAt)
      || String(left.findingId).localeCompare(String(right.findingId)))
  } else {
    throw Object.assign(new Error('不支持的目标页签'), { code: 'INVALID_PAGE_TAB' })
  }
  const revision = digest(data.map(row => tab === 'rounds'
    ? [row.roundId, row.updatedAt, row.generation, row.projectKey, row.targetId, row.environmentId, row.targetLabel,
      row.scopeSource, row.scopeUpdatedAt]
    : tab === 'findings'
      ? [row.presentation?.snapshotKey, row.revision, row.updatedAt, row.presentation?.displayTitle,
        row.finalSeverity, row.reviewState, row.sourceKind, row.objectVersion]
      : [row.roundId, row.kind, row.id, row.objectVersion, row.updatedAt, row.attribution]))
  const result = pageResult(data, query, revision, {
    notices: data.length ? [] : ['该范围没有匹配记录；筛选条件已保留。'],
  })
  if (tab !== 'rounds') {
    const records = attributedObjectRecordsByEntryId(store, result.data)
    const decoded = result.data.map(meta => {
      const record = records.get(Number(meta.entryId))
      if (!record) throw Object.assign(new Error('轮次对象正文缺失'), { code: 'ROUND_OBJECT_MISSING' })
      if (tab === 'findings') {
        const finding = findingFromSnapshot({ id: meta.id, version: meta.version,
          attribution: meta.attribution, record }, meta._scope)
        const row = { ...finding, sessionId: meta.rootId, rootId: meta.rootId, roundId: meta.roundId,
          roundStartedAt: meta.roundStartedAt, archived: meta.archived, objectVersion: meta.version,
          basisDigest: meta.basisDigest || finding.basisDigest || null }
        return meta.archived ? row : decorateFindingRow(store, meta.rootId, row)
      }
      if (meta.kind === 'asset') return {
        kind: 'asset', id: record.id || meta.id, rootId: meta.rootId, roundId: meta.roundId,
        roundStartedAt: meta.roundStartedAt, archived: meta.archived, objectVersion: meta.version,
        attribution: meta.attribution, url: record.url || '', inScope: record.inScope === true,
        reachable: record.reachable === true, updatedAt: meta.updatedAt,
      }
      if (meta.kind === 'request') return {
        kind: 'request', id: record.id || meta.id, rootId: meta.rootId, roundId: meta.roundId,
        roundStartedAt: meta.roundStartedAt, archived: meta.archived, objectVersion: meta.version,
        attribution: meta.attribution, revision: record.revision || meta.version,
        endpoint: record.endpoint || '', authContext: record.authContext || '',
        valid: record.valid === true, updatedAt: meta.updatedAt,
      }
      return {
        kind: 'material', id: record.id || meta.id, rootId: meta.rootId, roundId: meta.roundId,
        roundStartedAt: meta.roundStartedAt, archived: meta.archived, objectVersion: meta.version,
        attribution: meta.attribution, name: record.name || record.displayName || meta.id,
        format: record.summary?.format || record.kind || '', bytes: Number(record.bytes) || 0,
        updatedAt: meta.updatedAt,
      }
    })
    result.data = tab === 'findings' ? attachTargetPresentations(decoded) : decoded
  }
  result.summary = summary
  result.attributionState = allFindings.length || allAssets.length ? 'known' : 'unknown'
  return result
}

const SEVERITY_ORDER = ['critical', 'high', 'medium', 'low', 'info', 'unrated']
const SEVERITY_LABELS = { critical: '严重', high: '高危', medium: '中危', low: '低危', info: '信息', unrated: '未评级' }
const severityKeyOf = value => {
  const key = String(value || '').trim().toLowerCase()
  return SEVERITY_ORDER.includes(key) && key !== 'unrated' ? key : 'unrated'
}
const severityOrderOf = value => {
  const index = SEVERITY_ORDER.indexOf(severityKeyOf(value))
  return index < 0 ? SEVERITY_ORDER.length : index
}

function safeTimeZone(value) {
  const requested = String(value || '').trim()
  try {
    if (requested) {
      new Intl.DateTimeFormat('en-CA', { timeZone: requested }).format(new Date())
      return requested
    }
  } catch { /* invalid client timezone falls back to the Host timezone */ }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

function localDayKey(value, timeZone) {
  const date = new Date(Number(value) || Date.parse(String(value || '')))
  if (!Number.isFinite(date.getTime())) return ''
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(date)
  const part = type => parts.find(item => item.type === type)?.value || ''
  return part('year') + '-' + part('month') + '-' + part('day')
}

function dashboardTokenUsage(store, timeZone, scope = 'current', ctx = null) {
  const zone = safeTimeZone(timeZone)
  const now = Date.now()
  const nowParts = new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(now))
  const valueOf = type => Number(nowParts.find(item => item.type === type)?.value) || 0
  const anchor = Date.UTC(valueOf('year'), valueOf('month') - 1, valueOf('day'))
  const days = []
  const byDay = new Map()
  for (let offset = 6; offset >= 0; offset -= 1) {
    const date = new Date(anchor - offset * 86400000)
    const key = String(date.getUTCFullYear()) + '-' + String(date.getUTCMonth() + 1).padStart(2, '0')
      + '-' + String(date.getUTCDate()).padStart(2, '0')
    const row = { date: key, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0,
      totalTokens: 0, calls: 0, settledCalls: 0, unknownCalls: 0, unsettledCalls: 0 }
    days.push(row)
    byDay.set(key, row)
  }
  const seen = new Set()
  const visibleRounds = visibleRoundKeys(store, ctx, scope)
  let settledUsageCount = 0, unknownCount = 0, unsettledCount = 0, undatedCount = 0
  let outsideRangeCount = 0, outsideScopeCount = 0
  const totals = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 }
  for (const stored of store.db.prepare('SELECT id,root_session,round_at,record FROM task_model_calls ORDER BY rowid').all()) {
    let record = null
    try { record = JSON.parse(stored.record) } catch { record = null }
    const id = String(record?.id || stored.id || '')
    if (id && seen.has(id)) continue
    if (id) seen.add(id)
    const rootSession = String(stored.root_session || record?.rootId || record?.rootSession || '')
    const roundAt = Number(stored.round_at || record?.roundAt || record?.round || 0) || 0
    if (!visibleRounds.has(roundKeyOf(rootSession, roundAt))) {
      outsideScopeCount += 1
      continue
    }
    if (!record) { unknownCount += 1; continue }
    const at = Number(record.at) || Date.parse(String(record.at || '')) || Date.parse(String(record.settledAt || ''))
    const key = at ? localDayKey(at, zone) : ''
    if (!key) { undatedCount += 1; continue }
    const day = byDay.get(key)
    if (!day) { outsideRangeCount += 1; continue }
    if (record.state === 'settled') {
      const normalized = normalizedModelUsage(record.usage)
      if (!normalized) { unknownCount += 1; day.unknownCalls += 1; continue }
      settledUsageCount += 1
      day.settledCalls += 1
      for (const key of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'totalTokens'])
        totals[key] += normalized[key]
      day.calls += 1
      for (const name of ['inputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'outputTokens', 'totalTokens'])
        day[name] += normalized[name]
    } else if (['unknown', 'failed'].includes(String(record.state || ''))) {
      unknownCount += 1
      day.unknownCalls += 1
    } else if (['reserved', 'dispatched'].includes(String(record.state || ''))) {
      unsettledCount += 1
      day.unsettledCalls += 1
    }
  }
  for (const day of days) {
    day.available = day.settledCalls > 0
    day.partial = day.unknownCalls > 0 || day.unsettledCalls > 0
    day.settledTotalValid = day.available && Number.isFinite(Number(day.totalTokens)) && Number(day.totalTokens) >= 0
  }
  const available = settledUsageCount > 0
  const settledTotalValid = available && Number.isFinite(Number(totals.totalTokens)) && Number(totals.totalTokens) >= 0
  let state = 'empty'
  let stateLabel = '暂无 Token 记录'
  if (available && !settledTotalValid) { state = 'needs_review'; stateLabel = '用量待核对' }
  else if (settledUsageCount === 0 && unknownCount === 0 && unsettledCount === 0) { state = 'empty'; stateLabel = '暂无 Token 记录' }
  else if (settledUsageCount === 0 && unknownCount > 0) { state = 'incomplete'; stateLabel = '用量暂不完整' }
  else if (settledUsageCount === 0 && unsettledCount > 0) { state = 'unsettled'; stateLabel = '等待结算' }
  else if (settledUsageCount > 0 && (unknownCount > 0 || unsettledCount > 0)) { state = 'partial'; stateLabel = '部分结算' }
  else if (settledUsageCount > 0) { state = 'settled'; stateLabel = '已结算' }
  const scopeLabel = scope === 'archived' ? '已归档范围' : scope === 'all' ? '全部范围' : '当前范围'
  return {
    scope,
    scopeLabel,
    scopeNote: 'Token 使用当前轮次范围；上方当前/已归档/全部切换会同步过滤 Token 统计，未归属账本的调用单独保留。',
    timezone: zone,
    available,
    state,
    stateLabel,
    settledTotalValid,
    days,
    totals: available ? totals : {
      inputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, outputTokens: null, totalTokens: null,
    },
    settledUsageCount,
    unknownCount,
    unsettledCount,
    undatedCount,
    outsideRangeCount,
    outsideScopeCount,
    partial: unknownCount > 0 || unsettledCount > 0 || undatedCount > 0,
  }
}

function safeContextText(value, limit = 160) {
  return typeof value === 'string' ? value.trim().slice(0, limit) : ''
}

function safeContextTokenCount(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) {
    const number = Number(value)
    return Number.isSafeInteger(number) && number >= 0 ? number : null
  }
  return null
}

function contextTimestamp(value) {
  const maxDateMs = 8640000000000000
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0 || value > maxDateMs) return null
    const date = new Date(value)
    return Number.isFinite(date.getTime()) ? { ms: value, text: date.toISOString() } : null
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:?\d{2})$/i.exec(text)
  if (!match) return null
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3])
  const hour = Number(match[4]), minute = Number(match[5]), second = Number(match[6])
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) return null
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const monthDays = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]
  if (day > monthDays) return null
  const zone = match[8]
  if (zone.toUpperCase() !== 'Z') {
    const digits = zone.slice(1).replace(':', '')
    if (Number(digits.slice(0, 2)) > 23 || Number(digits.slice(2, 4)) > 59) return null
  }
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? { ms, text } : null
}

function contextSequence(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value.trim())) {
    const parsed = Number(value.trim())
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
  }
  return null
}

function contextEventScope(base, item) {
  const values = {
    sessionId: safeContextText(item?.sessionId || item?.sessionID || item?.session, 256),
    rootId: safeContextText(item?.rootId, 256),
    roundId: safeContextText(item?.roundId, 256),
  }
  for (const key of ['sessionId', 'rootId', 'roundId']) {
    if (base[key] && values[key] && base[key] !== values[key]) return null
  }
  return {
    sessionId: values.sessionId || base.sessionId || '',
    rootId: values.rootId || base.rootId || '',
    roundId: values.roundId || base.roundId || '',
  }
}

function contextCompactionSummary(raw, fallbackScope) {
  const empty = {
    status: 'none_observed', observed: false, count: 0, failedOrCancelled: 0,
    pending: 0, uncertain: 0, total: 0, events: [], truncated: false, complete: false,
    failed: 0, cancelled: 0, sourceTruncated: false, sourceComplete: true,
    displayTruncated: false, orderKnown: true, orderBasis: 'none', latest: null,
    latestKnown: false, latestStatus: 'none_observed', latestReason: 'none',
    counts: { completed: 0, failed: 0, cancelled: 0, failedOrCancelled: 0, pending: 0, uncertain: 0, total: 0 },
    shownCount: 0, totalLogicalCount: 0, ignoredForeignCount: 0, scopeConflict: false,
  }
  if (!raw || typeof raw !== 'object') return empty
  const input = Array.isArray(raw.compactionEvents) ? raw.compactionEvents
    : Array.isArray(raw.events)
      ? raw.events.filter(item => item && (item.type === 'compaction' || item.kind === 'compaction'))
      : raw.compactionEvent && typeof raw.compactionEvent === 'object' ? [raw.compactionEvent] : []
  const sourceTruncated = raw.truncated === true || raw.complete === false || raw.sourceTruncated === true
  const declaredOrder = String(raw.eventOrder || raw.eventsOrder || raw.compactionOrder || raw.arrayOrder || '').trim().toLowerCase()
  const arrayOrder = ['ascending', 'asc', 'oldest-first', 'chronological'].includes(declaredOrder) ? 'ascending'
    : ['descending', 'desc', 'newest-first', 'reverse-chronological'].includes(declaredOrder) ? 'descending' : ''
  const base = {
    sessionId: safeContextText(raw.sessionId || raw.sessionID || raw.session || fallbackScope?.sessionId, 256),
    rootId: safeContextText(raw.rootId || fallbackScope?.rootId, 256),
    roundId: safeContextText(raw.roundId || fallbackScope?.roundId, 256),
  }
  for (const [key, reader] of [
    ['sessionId', item => item?.sessionId || item?.sessionID || item?.session],
    ['rootId', item => item?.rootId],
    ['roundId', item => item?.roundId],
  ]) {
    if (base[key]) continue
    const explicit = new Set(input.filter(item => item && typeof item === 'object')
      .map(item => safeContextText(reader(item), 256)).filter(Boolean))
    if (explicit.size > 1) {
      return {
        ...empty,
        latestStatus: 'unknown',
        latestReason: 'scope_unknown',
        sourceTruncated,
        sourceComplete: !sourceTruncated,
        orderKnown: false,
        scopeConflict: true,
        ignoredForeignCount: input.filter(item => item && typeof item === 'object').length,
        truncated: sourceTruncated,
      }
    }
    if (explicit.size === 1) base[key] = [...explicit][0]
  }
  const groups = new Map()
  let ignoredForeignCount = 0
  let invalidOrdinal = 0
  const addStage = (group, outcome, seq, time, index) => {
    group.outcomes.add(outcome)
    group.stages.push({ outcome, seq, time })
    if (seq !== null) group.maxSeq = group.maxSeq === null ? seq : Math.max(group.maxSeq, seq)
    if (time) group.maxTime = !group.maxTime || time.ms > group.maxTime.ms ? time : group.maxTime
    group.lastIndex = index
  }
  input.forEach((item, index) => {
    if (!item || typeof item !== 'object') {
      invalidOrdinal += 1
      groups.set('invalid\0' + index, {
        eventId: '未记录事件', requestId: '未记录请求', eventSource: '未记录来源',
        scope: base, outcomes: new Set(['unknown']),
        stages: [{ outcome: 'unknown', seq: null, time: null }],
        maxSeq: null, maxTime: null, firstIndex: index, lastIndex: index, identityComplete: false,
      })
      return
    }
    const scope = contextEventScope(base, item)
    if (!scope) { ignoredForeignCount += 1; return }
    const eventId = safeContextText(item.eventId || item.compactionId || item.attemptId || item.id, 128)
    const eventSource = safeContextText(item.eventSource || item.source || raw.eventSource, 128)
    const requestId = safeContextText(item.requestId || item.request || raw.requestId || raw.request, 128)
    const rawOutcome = safeContextText(item.outcome ?? item.state, 64).toLowerCase()
    const outcome = ({
      completed: 'completed', complete: 'completed', done: 'completed', success: 'completed', succeeded: 'completed',
      pending: 'pending', running: 'pending', started: 'pending', queued: 'pending',
      failed: 'failed', failure: 'failed', error: 'failed',
      cancelled: 'cancelled', canceled: 'cancelled',
    })[rawOutcome] || 'unknown'
    const seq = contextSequence(item.eventSeq ?? item.sequence ?? item.seq ?? item.hostSeq)
    const time = contextTimestamp(item.occurredAt ?? item.eventAt ?? item.timestamp ?? item.reportedAt ?? item.at)
    const completeIdentity = !!(eventId && eventSource && requestId)
    const key = completeIdentity
      ? [scope.sessionId || '', scope.rootId || '', scope.roundId || '', eventSource, requestId, eventId].join('\0')
      : 'invalid\0' + index
    if (!groups.has(key)) {
      groups.set(key, {
        eventId: eventId || '未记录事件', requestId: requestId || '未记录请求',
        eventSource: eventSource || '未记录来源', scope, outcomes: new Set(), stages: [],
        maxSeq: null, maxTime: null, firstIndex: index, lastIndex: index, identityComplete: completeIdentity,
      })
    }
    const group = groups.get(key)
    if (!completeIdentity) group.outcomes.add('unknown')
    addStage(group, completeIdentity ? outcome : 'unknown', seq, time, index)
  })
  let completed = 0
  let failed = 0
  let cancelled = 0
  let pending = 0
  let uncertain = 0
  const details = []
  for (const group of groups.values()) {
    const states = group.outcomes
    const terminal = ['completed', 'failed', 'cancelled'].filter(state => states.has(state))
    let outcome = 'uncertain'
    if (!group.identityComplete || states.has('unknown') || terminal.length > 1) outcome = 'uncertain'
    else if (terminal.length === 1) outcome = terminal[0]
    else if (states.has('pending')) outcome = 'pending'
    if (outcome === 'completed') completed += 1
    else if (outcome === 'failed') failed += 1
    else if (outcome === 'cancelled') cancelled += 1
    else if (outcome === 'pending') pending += 1
    else uncertain += 1
    const chosen = outcome === 'uncertain' ? group.stages : group.stages.filter(stage => stage.outcome === outcome)
    const sequenced = chosen.length > 0 && chosen.every(stage => stage.seq !== null)
    const timed = chosen.length > 0 && chosen.every(stage => !!stage.time)
    const pickedSeq = sequenced ? Math.max(...chosen.map(stage => stage.seq)) : null
    const pickedTime = timed ? chosen.reduce((latest, stage) => (
      !latest || stage.time.ms > latest.ms ? stage.time : latest
    ), null) : null
    details.push({
      eventId: group.eventId,
      requestId: group.requestId,
      eventSource: group.eventSource,
      reportedAt: pickedTime ? pickedTime.text : '',
      occurredAt: pickedTime ? pickedTime.ms : null,
      eventSeq: pickedSeq,
      orderIndex: arrayOrder === 'descending' ? group.firstIndex : group.lastIndex,
      outcome,
      identityComplete: group.identityComplete,
    })
  }
  if (invalidOrdinal > 0 && uncertain === 0) uncertain += invalidOrdinal
  const failedOrCancelled = failed + cancelled
  const total = completed + failed + cancelled + pending + uncertain
  const orderCandidates = details
  let ordered = details.slice()
  let orderKnown = details.length <= 1
  let orderBasis = 'none'
  let latest = null
  let latestKnown = false
  let latestReason = 'none'
  if (details.length > 0) {
    const allSequenced = details.every(item => item.eventSeq !== null)
    const allTimed = details.every(item => item.occurredAt !== null)
    if (allSequenced) {
      orderKnown = true
      orderBasis = 'sequence'
      ordered = details.slice().sort((left, right) => left.eventSeq - right.eventSeq)
      const max = ordered[ordered.length - 1].eventSeq
      const leaders = ordered.filter(item => item.eventSeq === max)
      if (leaders.length === 1) { latest = leaders[0]; latestKnown = true }
      else latestReason = 'same_sequence'
    } else if (allTimed) {
      orderKnown = true
      orderBasis = 'time'
      ordered = details.slice().sort((left, right) => left.occurredAt - right.occurredAt)
      const max = ordered[ordered.length - 1].occurredAt
      const leaders = ordered.filter(item => item.occurredAt === max)
      if (leaders.length === 1) { latest = leaders[0]; latestKnown = true }
      else latestReason = 'same_time'
    } else if (arrayOrder) {
      orderKnown = true
      orderBasis = 'array'
      ordered = details.slice().sort((left, right) => (
        arrayOrder === 'descending' ? right.orderIndex - left.orderIndex : left.orderIndex - right.orderIndex
      ))
      const newestIndex = arrayOrder === 'descending'
        ? Math.min(...details.map(item => item.orderIndex))
        : Math.max(...details.map(item => item.orderIndex))
      const leaders = details.filter(item => item.orderIndex === newestIndex)
      if (leaders.length === 1) { latest = leaders[0]; latestKnown = true }
      else latestReason = 'same_order'
    } else {
      latestReason = details.some(item => item.occurredAt === null) ? 'missing_or_invalid_time' : 'order_unknown'
    }
    if (details.length === 1 && !latestKnown) {
      latest = details[0]
      latestKnown = true
      orderBasis = allSequenced ? 'sequence' : allTimed ? 'time' : arrayOrder ? 'array' : 'single'
      latestReason = 'none'
    }
    if (sourceTruncated) {
      latest = null
      latestKnown = false
      latestReason = 'source_partial'
    }
  } else {
    latestReason = sourceTruncated ? 'source_partial' : 'none'
  }
  const displayTruncated = orderCandidates.length > 50
  const visible = orderKnown ? ordered.slice(Math.max(0, ordered.length - 50)) : ordered.slice(0, 50)
  const status = completed > 0 ? 'observed' : failedOrCancelled > 0 ? 'failed' : pending > 0 ? 'pending'
    : uncertain > 0 ? 'uncertain' : 'none_observed'
  const latestStatus = latestKnown && latest ? latest.outcome : sourceTruncated ? 'unknown'
    : total > 0 ? 'unknown' : 'none_observed'
  return {
    status, observed: completed > 0, count: completed, failedOrCancelled,
    pending, uncertain, total, failed, cancelled,
    counts: { completed, failed, cancelled, failedOrCancelled, pending, uncertain, total },
    events: visible, truncated: sourceTruncated || displayTruncated,
    complete: !sourceTruncated && uncertain === 0, sourceTruncated, sourceComplete: !sourceTruncated,
    displayTruncated, orderKnown, orderBasis, latest, latestKnown, latestStatus, latestReason,
    shownCount: visible.length, totalLogicalCount: details.length, ignoredForeignCount, scopeConflict: false,
  }
}

// This is a metadata-only contract. It deliberately accepts no prompts, model
// output, headers or arbitrary extension fields, and it never invents 128k.
export function normalizeContextUsage(raw, scope) {
  const compaction = contextCompactionSummary(raw, scope)
  if (!raw || typeof raw !== 'object') {
    return {
      status: 'unknown',
      reason: '当前请求未提供容量信息',
      window: null,
      reservedCompletion: null,
      policySource: '',
      effectiveThreshold: null,
      retainTarget: null,
      modelVersion: '',
      eventSource: '',
      reportedAt: '',
      requestId: '',
      surfaceTokens: null,
      compaction,
    }
  }
  const value = raw.capacity && typeof raw.capacity === 'object' ? raw.capacity : raw
  const window = safeContextTokenCount(value.window ?? value.windowTokens)
  const reservedCompletion = safeContextTokenCount(
    value.reservedCompletion ?? value.outputReserve ?? value.reservedCompletionTokens,
  )
  const effectiveThreshold = safeContextTokenCount(
    value.effectiveThreshold ?? value.thresholdTokens ?? value.threshold,
  )
  const retainTarget = safeContextTokenCount(
    value.retainTarget ?? value.retainTokens ?? value.retain,
  )
  const policySource = safeContextText(value.policySource || value.source, 128)
  const modelVersion = safeContextText(value.modelVersion || raw.modelVersion, 128)
  const eventSource = safeContextText(value.eventSource || raw.eventSource, 128)
  const reportedAt = safeContextText(value.reportedAt || raw.reportedAt, 64)
  const requestId = safeContextText(value.requestId || raw.requestId || raw.request, 128)
  const surfaceTokens = safeContextTokenCount(raw.surfaceTokens ?? value.surfaceTokens)
  const capacitySpecified = [window, reservedCompletion, effectiveThreshold, retainTarget].some(item => item !== null)
    || !!policySource
  const capacityKeysPresent = [
    'window', 'windowTokens', 'reservedCompletion', 'outputReserve', 'reservedCompletionTokens',
    'effectiveThreshold', 'thresholdTokens', 'threshold', 'retainTarget', 'retainTokens', 'retain',
  ].some(key => Object.prototype.hasOwnProperty.call(value, key))
  const explicitInvalid = raw.valid === false || value.valid === false
    || ['invalid', 'error'].some(status => [String(raw.status || '').toLowerCase(), String(value.status || '').toLowerCase()].includes(status))
  let status = 'observed'
  let reason = ''
  if (explicitInvalid) {
    status = 'invalid'
    reason = safeContextText(value.reason || raw.reason, 200) || '当前上下文配置无法计算有效保留空间'
  } else if (!capacitySpecified && !capacityKeysPresent) {
    status = 'unknown'
    reason = safeContextText(value.reason || raw.reason, 200) || '当前请求未提供容量信息'
  } else if ([window, reservedCompletion, effectiveThreshold, retainTarget].some(item => item === null) || !policySource) {
    status = 'incomplete'
    reason = '当前上下文配置字段不完整，无法确认有效保留空间'
  } else if (window <= reservedCompletion || effectiveThreshold <= retainTarget
    || effectiveThreshold > window - reservedCompletion) {
    status = 'invalid'
    reason = '当前上下文配置无法计算有效保留空间'
  }
  return {
    status,
    reason,
    window,
    reservedCompletion,
    policySource,
    effectiveThreshold,
    retainTarget,
    modelVersion,
    eventSource,
    reportedAt,
    requestId,
    surfaceTokens,
    compaction,
  }
}

function hostContextUsage(ctx, queryContext = {}) {
  const sessionId = String(queryContext.sessionId || queryContext.rootId || '')
  const binding = {
    selected: !!sessionId, bound: false, sessionId,
    rootId: safeContextText(queryContext.rootId || sessionId, 256),
    roundId: safeContextText(queryContext.roundId, 256),
    requestId: '', reportedAt: '', source: '',
    reason: sessionId ? '' : '未选择具体会话',
  }
  if (!sessionId) return { usage: null, binding }
  try {
    const agent = ctx?.agents?.get?.(sessionId)
    const session = agent?.session || ctx?.sessions?.get?.(sessionId)
    const projection = session?.projectionValues || session?.projections || session?.snapshot || {}
    const raw = projection.contextUsage || session?.contextUsage
    if (!raw || typeof raw !== 'object') {
      binding.reason = '宿主未提供数据'
      return { usage: null, binding }
    }
    const rawSessionId = safeContextText(raw.sessionId || raw.sessionID || raw.session, 256)
    const rawRootId = safeContextText(raw.rootId, 256)
    const rawRoundId = safeContextText(raw.roundId, 256)
    if ((rawSessionId && rawSessionId !== sessionId) || (rawRootId && rawRootId !== sessionId)
      || (rawRootId && queryContext.rootId && rawRootId !== String(queryContext.rootId))
      || (queryContext.roundId && rawRoundId && rawRoundId !== String(queryContext.roundId))) {
      binding.reason = '计量与会话或轮次不匹配，已忽略'
      return { usage: null, binding }
    }
    binding.bound = true
    binding.requestId = safeContextText(raw.requestId || raw.request, 128)
    binding.reportedAt = safeContextText(raw.reportedAt || raw.at, 64)
    binding.source = safeContextText(raw.metricSource || raw.measurementSource || raw.policySource, 128)
    return { usage: raw, binding }
  } catch {
    binding.reason = '宿主未提供数据'
    return { usage: null, binding }
  }
}

function runtimeStatusSummary() {
  let localDocuments
  try {
    localDocuments = knowledgeReadiness()
  } catch {
    localDocuments = { status: 'unavailable', documents: null, checkedAt: nowIso(), note: '本地资料索引暂不可读' }
  }
  return {
    hostAuthorization: {
      status: 'host-managed',
      label: '由桌面宿主管理',
      note: '插件不读取、不复制也不改变登录与授权状态',
    },
    localDocuments,
    internalTextService: {
      status: 'not-verified',
      label: '未验证',
      note: '本次没有内网文本服务的服务端回执',
    },
    optionalOnline: {
      status: 'not-checked',
      label: '未检查',
      note: '可选联网内容不阻塞本地资料列表',
    },
  }
}

function dashboard(store, ctx = null, query = {}) {
  try { syncWorkspaceBindings(store, ctx) } catch { /* workspace sync is best-effort for legacy stores */ }
  const scopeMode = scopeModeOf(query)
  const tokenScope = scopeMode
  const roots = rootsData(store, ctx, { history: scopeMode !== 'current', scope: scopeMode })
  const rawFindings = visibleRoundRows(store, findingRows(store).filter(row => row.visible !== false && row.accessible !== false && row.authorized !== false).map(row =>
    decorateFindingRow(store, row.session_id, { ...findingSummary(row), ...findingRoundMeta(store, row) })
  ).map(row => ({ ...row, startedAt: parseRoundId(row.roundId)?.startedAt || 0 })), scopeMode, ctx)
  const findings = dedupeFindingPresentations(attachPresentationsForRows(store, rawFindings, '', ctx))
  const directory = directoryData(store, ctx, query)
  const formalFindings = findings.filter(row => row.presentation.sourceKind === 'formal' && row.presentation.recordType === 'issue')
  const reviewSummary = findingsSummary(findings, { source: 'formal', recordType: 'issue' })
  const confirmedFormalFindings = formalFindings.filter(row => row.presentation.reviewState === 'confirmed')
  const formalSeverityOrder = ['critical', 'high', 'medium', 'low', 'none']
  const gradeComplete = reviewSummary.gradeComplete === true
  const gradesCombinable = reviewSummary.gradesCombinable !== false
  const gradeSource = gradesCombinable ? (reviewSummary.grades || {}) : {}
  const findingSeverities = {
    total: gradeComplete ? reviewSummary.confirmedTotal : null,
    groups: formalSeverityOrder.map(severity => ({ severity, label: FORMAL_SEVERITY_LABELS[severity],
      total: gradeComplete && gradesCombinable ? (gradeSource[severity] || 0) : null })),
    gradeGroups: reviewSummary.gradeGroups || [],
    gradesCombinable,
    complete: gradeComplete,
    unit: 'formal-confirmed-unresolved-records',
  }
  const priorityRows = formalFindings.filter(row => ['review', 'needs-grade', 'unknown'].includes(row.presentation.reviewState))
    .sort((left, right) => formalSeverityRank(left.reviewState === 'confirmed' ? left.finalSeverity : 'unrated')
      - formalSeverityRank(right.reviewState === 'confirmed' ? right.finalSeverity : 'unrated')
      || sortableTime(right.updatedAt) - sortableTime(left.updatedAt)
      || String(left.presentation.snapshotKey).localeCompare(String(right.presentation.snapshotKey)))
  const priorityCounts = new Map(SEVERITY_ORDER.map(key => [key, 0]))
  for (const row of priorityRows) {
    const key = row.reviewState === 'confirmed' ? severityKeyOf(row.finalSeverity) : 'unrated'
    priorityCounts.set(key, (priorityCounts.get(key) || 0) + 1)
  }
  const missingReferences = formalFindings.filter(row => row.presentation.referenceState === 'missing').length
  const deliverable = new Set(formalFindings.filter(row => row.delivery?.ready === true)
    .map(row => row.deliveryKey).filter(Boolean)).size
  const assetMap = queryAssetMap(store, { context: { scope: scopeMode }, filter: {}, page: { limit: 20 } }, ctx)
  const allHttpRows = visibleTrafficRows(store, ctx, 'all')
  const httpRows = scopeMode === 'current'
    ? allHttpRows.filter(row => row.roundState === 'current')
    : scopeMode === 'archived'
      ? allHttpRows.filter(row => row.roundState === 'archived')
      : allHttpRows
  const currentHttpCount = allHttpRows.filter(row => row.roundState === 'current').length
  const archivedHttpCount = allHttpRows.filter(row => row.roundState === 'archived').length
  const unassignedHttpCount = allHttpRows.filter(row => !['current', 'archived'].includes(row.roundState)).length
  const httpSplit = {
    current: currentHttpCount, archived: archivedHttpCount, unassigned: unassignedHttpCount,
    all: allHttpRows.length,
  }
  const httpStatusNumber = row => Number(row.status)
  const httpHasStatus = row => row.status !== '' && row.status !== null && row.status !== undefined && Number.isFinite(httpStatusNumber(row))
  const httpIsNoResponse = row => row.statusState === 'no-response'
  const httpIsUnrecorded = row => row.statusState === 'unrecorded'
  const httpStatusGroups = {
    success2xx: httpRows.filter(row => httpHasStatus(row) && httpStatusNumber(row) >= 200 && httpStatusNumber(row) < 300).length,
    client4xx: httpRows.filter(row => httpHasStatus(row) && httpStatusNumber(row) >= 400 && httpStatusNumber(row) < 500).length,
    other: httpRows.filter(row => httpHasStatus(row) && !(httpStatusNumber(row) >= 200 && httpStatusNumber(row) < 300)
      && !(httpStatusNumber(row) >= 400 && httpStatusNumber(row) < 500)).length,
    noResponse: httpRows.filter(httpIsNoResponse).length,
    unrecorded: httpRows.filter(httpIsUnrecorded).length,
    noStatus: httpRows.filter(row => !httpHasStatus(row) && !httpIsNoResponse(row) && !httpIsUnrecorded(row)).length,
  }
  const httpIdentityErrors = httpRows.filter(row => !String(row.id || '').trim() || !String(row.rootId || '').trim()).length
  const activityCounts = {
    assets: Number(assetMap.summary?.assets) || 0,
    endpoints: Number(assetMap.summary?.endpoints) || 0,
    http: {
      total: httpRows.length,
      success2xx: httpStatusGroups.success2xx,
      client4xx: httpStatusGroups.client4xx,
      other: httpStatusGroups.other,
      noStatus: httpStatusGroups.noStatus,
      noResponse: httpStatusGroups.noResponse,
      unrecorded: httpStatusGroups.unrecorded,
      statusGroups: httpStatusGroups,
      current: httpSplit.current,
      archived: httpSplit.archived,
      unassigned: httpSplit.unassigned,
      all: httpSplit.all,
      identityErrors: httpIdentityErrors,
      snapshotId: trafficSnapshotId(scopeMode, httpRows),
      filterDigest: digest({ scopeMode, rootId: String(query.context?.rootId || ''), filter: query.filter || {} }),
      receiptFailed: httpRows.filter(row => row.receiptCheck === 'failed').length,
    },
  }
  const tokenUsage = dashboardTokenUsage(store, query.context?.timezone || query.context?.timeZone, tokenScope, ctx)
  const contextProbe = hostContextUsage(ctx, query.context)
  const contextScope = contextProbe.binding.bound ? {
    sessionId: contextProbe.binding.sessionId,
    rootId: contextProbe.binding.rootId,
    roundId: contextProbe.binding.roundId,
  } : null
  const contextUsage = Object.assign(normalizeContextUsage(contextProbe.usage, contextScope), {
    binding: contextProbe.binding,
  })
  const runtimeStatus = runtimeStatusSummary()
  return {
    ok: true,
    data: {
      roots: roots.length, activeRoots: roots.filter(row => row.controlState === 'active').length,
      runningRoots: roots.filter(row => row.businessState === 'running').length,
      continuableRoots: roots.filter(row => ['paused', 'stopped', 'turn-ended', 'waiting-user', 'ended', 'ready'].includes(row.businessState)).length,
      targets: directory.targetsTotal, unfiledRounds: directory.unfiled.rounds,
      directory,
      verified: confirmedFormalFindings.length,
      verifiedRecords: confirmedFormalFindings.length,
      formalConfirmedRecords: confirmedFormalFindings.length,
      reviewSummary,
      sourceSummary: {
        formal: findings.filter(row => row.presentation.sourceKind === 'formal' && row.presentation.recordType === 'issue').length,
        sample: findings.filter(row => row.presentation.sourceKind === 'sample').length,
        unverified: findings.filter(row => row.presentation.sourceKind === 'unverified').length,
        info: findings.filter(row => row.presentation.recordType === 'info').length,
      },
      missingReferences,
      deliverable,
      deliverableUnit: 'deduped-records',
      pending: priorityRows.length,
      attention: queryAttention(store, query, ctx).page.total,
      findingSeverities,
      priorityFindings: { total: priorityRows.length, rows: priorityRows.slice(0, 5),
        groups: SEVERITY_ORDER.map(severity => ({ severity, label: SEVERITY_LABELS[severity],
          total: priorityCounts.get(severity) || 0 })) },
      activityCounts,
      tokenUsage,
      contextUsage,
      runtimeStatus,
      recentRoots: roots.slice(0, 5),
      recentFindings: findings.filter(row => row.presentation.sourceKind === 'formal'
        && row.presentation.recordType === 'issue')
        .sort((left, right) => sortableTime(right.updatedAt) - sortableTime(left.updatedAt)
          || String(left.findingId).localeCompare(String(right.findingId))).slice(0, 5),
    },
    sourceRevision: digest([roots.length, findings.length, findingSeverities, priorityRows.map(row => row.findingId),
      activityCounts, tokenScope, tokenUsage.totals, tokenUsage.settledUsageCount, tokenUsage.outsideScopeCount,
      contextUsage, runtimeStatus.localDocuments?.status, runtimeStatus.localDocuments?.documents,
      runtimeStatus.localDocuments?.checkedAt]),
    revisionVector: { saker: digest([roots.length, findings.length]) }, updatedAt: nowIso(), stale: false,
    page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [],
  }
}

function roundObjectCounts(store, rootId, startedAt) {
  const counts = { finding: 0, asset: 0, request: 0, material: 0, other: 0 }
  for (const row of store.db.prepare(`SELECT object_kind,COUNT(*) AS n FROM saker_round_objects
    WHERE root_id=? AND started_at=? GROUP BY object_kind`).all(String(rootId || ''), Number(startedAt) || 0)) {
    const kind = String(row.object_kind || '')
    if (Object.prototype.hasOwnProperty.call(counts, kind)) counts[kind] += Number(row.n) || 0
    else counts.other += Number(row.n) || 0
  }
  return counts
}

function roundIsActive(store, rootId, startedAt) {
  const policy = readTaskPolicy(store, String(rootId || '')) || {}
  if (Number(policy.startedAt) !== Number(startedAt)) return { active: false, reason: '' }
  const state = taskPolicyStatus(store, String(rootId || ''))
  const runtime = runtimeStateOf(state)
  if (['active', 'paused'].includes(runtime)) return { active: true, reason: runtime === 'paused' ? '任务已暂停，先继续或停止' : '任务仍在运行，先结束运行' }
  try {
    const role = store.db.prepare(`SELECT COUNT(*) AS n FROM role_instances
      WHERE session_id=? AND state IN ('starting','active','waiting')`).get(String(rootId || ''))
    if (Number(role?.n) > 0) return { active: true, reason: '仍有角色实例在运行或待释放' }
  } catch { /* role schema may be absent */ }
  try {
    const worker = store.db.prepare(`SELECT COUNT(*) AS n FROM site_workers
      WHERE parent_session=? AND state IN ('active','running','cleanup-failed')`).get(String(rootId || ''))
    if (Number(worker?.n) > 0) return { active: true, reason: '仍有并行任务未完成释放' }
  } catch { /* worker schema may be absent */ }
  return { active: false, reason: '' }
}

function managementRoundEntries(store, ctx, query = {}) {
  ensureRoundManagementRows(store)
  const scopeRows = rootsData(store, ctx, { history: true, scope: 'all' })
  const entries = scopeRows.map(row => {
    const rootId = String(row.rootId || '')
    const startedAt = Number(row.startedAt) || 0
    const counts = roundObjectCounts(store, rootId, startedAt)
    const active = roundIsActive(store, rootId, startedAt)
    return {
      roundId: row.roundId || roundKeyOf(rootId, startedAt),
      rootId, startedAt,
      title: row.title || row.targetLabel || `轮次 ${String(rootId).slice(-8)}`,
      projectKey: row.projectKey || '', environmentId: row.environmentId || '',
      targetLabel: row.targetLabel || row.targetSummary || '',
      taskKind: row.taskKind || '', generation: Number(row.generation) || 0,
      state: row.managementState, workspaceState: row.workspaceState, hostSessionArchived: row.hostSessionArchived,
      archiveReason: row.archiveReason || '', archivedAt: Number(row.archiveAt) || 0,
      endedAt: Number(row.updatedAt) || startedAt,
      active: active.active, activeReason: active.reason,
      counts,
      canArchive: row.managementState === 'current' && !active.active,
      canRestore: row.managementState === 'archived' && !row.hostSessionArchived,
      canPurge: (row.managementState === 'current' || row.managementState === 'archived') && !active.active,
    }
  })
  const seen = new Set(entries.map(row => row.roundId))
  for (const receipt of store.db.prepare('SELECT * FROM saker_purge_receipts ORDER BY created_at DESC').all()) {
    const roundId = roundKeyOf(receipt.root_id, receipt.started_at)
    if (seen.has(roundId)) continue
    const record = json(receipt.receipt) || {}
    entries.push({
      roundId, rootId: String(receipt.root_id || ''), startedAt: Number(receipt.started_at) || 0,
      title: record.title || `已清理轮次 ${String(receipt.root_id || '').slice(-8)}`,
      projectKey: record.projectKey || '', environmentId: record.environmentId || '',
      targetLabel: record.targetLabel || '', taskKind: record.taskKind || '',
      generation: Number(record.generation) || 0, state: 'purged', workspaceState: 'purged',
      archiveReason: record.archiveReason || '', archivedAt: Number(record.archivedAt) || 0,
      endedAt: Number(record.endedAt) || Number(receipt.created_at) || 0,
      active: false, activeReason: '', counts: record.counts || {},
      purgeAt: Number(receipt.created_at) || 0, purgeId: String(receipt.purge_id || ''),
      canArchive: false, canRestore: false, canPurge: false,
    })
    seen.add(roundId)
  }
  return entries
}

function filteredManagementRows(store, ctx, filter = {}) {
  let rows = managementRoundEntries(store, ctx)
  const state = String(filter.state || 'current')
  rows = rows.filter(row => state === 'all' ? row.state !== 'purged' : row.state === state)
  if (filter.projectKey) rows = rows.filter(row => row.projectKey === filter.projectKey)
  if (filter.environmentId) rows = rows.filter(row => row.environmentId === filter.environmentId)
  if (filter.text) {
    const text = String(filter.text).trim().toLowerCase()
    rows = rows.filter(row => [row.title, row.rootId, row.projectKey, row.environmentId, row.targetLabel]
      .some(value => String(value || '').toLowerCase().includes(text)))
  }
  const from = filter.endedFrom ? Date.parse(String(filter.endedFrom)) : NaN
  const to = filter.endedTo ? Date.parse(String(filter.endedTo)) + 86399999 : NaN
  if (Number.isFinite(from)) rows = rows.filter(row => endedAt(row) >= from)
  if (Number.isFinite(to)) rows = rows.filter(row => endedAt(row) <= to)
  rows.sort((left, right) => endedAt(right) - endedAt(left) || String(left.roundId).localeCompare(String(right.roundId)))
  return rows
}

function managementList(store, ctx, query = {}) {
  const rows = filteredManagementRows(store, ctx, query.filter || {})
  return pageResult(rows, query, digest(rows.map(row => [row.roundId, row.state, row.archivedAt, row.purgeAt,
    row.generation, row.counts.finding, row.counts.asset, row.counts.request, row.counts.material])))
}

function endedAt(row) {
  return Number(row?.endedAt) || Number(row?.startedAt) || 0
}

function selectedManagementRows(store, ctx, body = {}, query = {}) {
  const all = managementRoundEntries(store, ctx, query)
  const byId = new Map(all.map(row => [row.roundId, row]))
  let selected = []
  if (Array.isArray(body.rounds) && body.rounds.length) {
    selected = body.rounds.map(item => {
      if (typeof item === 'string') return byId.get(item) || null
      if (item && item.rootId) return byId.get(roundKeyOf(item.rootId, item.startedAt)) || null
      return null
    }).filter(Boolean)
  } else if (body.filterAll === true) {
    const excluded = new Set(Array.isArray(body.excludedRounds) ? body.excludedRounds.map(String) : [])
    selected = filteredManagementRows(store, ctx, body.filter || query.filter || {})
      .filter(row => !excluded.has(row.roundId))
  } else {
    selected = []
  }
  return { all, selected, unique: [...new Map(selected.map(row => [row.roundId, row])).values()] }
}

function sharedRoundObjectKeys(store, rows, selected) {
  const selectedKeys = new Set(selected.map(row => row.roundId))
  const keys = new Set()
  for (const row of rows) {
    if (selectedKeys.has(row.roundId)) continue
    for (const object of store.db.prepare(`SELECT object_kind,owner_id,object_id,object_version FROM saker_round_objects
      WHERE root_id=? AND started_at=?`).all(row.rootId, row.startedAt)) {
      // Main records are removed by session/owner + object id, not by revision.
      // A retained round referencing another revision of the same id still needs
      // the shared main record, so this key must match the DELETE identity.
      keys.add([object.object_kind, object.owner_id, object.object_id].join('\0'))
    }
  }
  return keys
}

function roundObjectRevision(store, rootId, startedAt) {
  let rows = []
  try {
    rows = store.db.prepare(`SELECT object_kind,owner_id,object_id,object_version,record
      FROM saker_round_objects WHERE root_id=? AND started_at=?
      ORDER BY object_kind,owner_id,object_id,object_version`).all(rootId, startedAt)
  } catch {
    return digest([])
  }
  return digest(rows.map(row => [row.object_kind, row.owner_id, row.object_id, row.object_version, row.record]))
}

function managementPreview(store, ctx, query = {}) {
  const body = { ...(query.filter || {}), ...(query.context || {}) }
  const action = String(body.action || query.context?.action || '').trim()
  if (!['archive', 'restore', 'purge'].includes(action))
    throw Object.assign(new Error('请选择归档、恢复或永久清理'), { code: 'INVALID_ACTION' })
  const resolved = selectedManagementRows(store, ctx, body, query)
  const selected = resolved.unique
  if (!selected.length) throw Object.assign(new Error('没有选中可处理的轮次'), { code: 'NO_SELECTION' })
  const skipped = []
  const actionable = []
  for (const row of selected) {
    if (action === 'archive' && !row.canArchive) {
      skipped.push({ roundId: row.roundId, title: row.title, projectKey: row.projectKey,
        environmentId: row.environmentId, targetLabel: row.targetLabel, startedAt: row.startedAt,
        endedAt: row.endedAt,
        reason: row.state === 'purged' ? '记录已清理' : (row.active ? row.activeReason : '该轮不在当前视图') })
      continue
    }
    if (action === 'restore' && !row.canRestore) {
      skipped.push({ roundId: row.roundId, title: row.title, projectKey: row.projectKey,
        environmentId: row.environmentId, targetLabel: row.targetLabel, startedAt: row.startedAt,
        endedAt: row.endedAt,
        reason: row.state === 'purged' ? '记录已清理' : row.hostSessionArchived ? '请先在 dsh 恢复所属会话' : '该轮不在已归档视图' })
      continue
    }
    if (action === 'purge' && !row.canPurge) {
      skipped.push({ roundId: row.roundId, title: row.title, projectKey: row.projectKey,
        environmentId: row.environmentId, targetLabel: row.targetLabel, startedAt: row.startedAt,
        endedAt: row.endedAt,
        reason: row.state === 'purged' ? '记录已清理' : (row.active ? row.activeReason : '该轮当前无法清理') })
      continue
    }
    actionable.push(row)
  }
  const counts = { finding: 0, asset: 0, request: 0, material: 0, other: 0 }
  let http = 0
  for (const row of actionable) {
    for (const key of Object.keys(counts)) counts[key] += Number(row.counts?.[key]) || 0
    try { http += trafficRows(store, row.rootId, row.roundId).length } catch { /* receipt index may be absent */ }
  }
  let shared = 0
  if (action === 'purge') {
    const sharedKeys = sharedRoundObjectKeys(store, resolved.all, actionable)
    const selectedKeys = new Set()
    for (const row of actionable) {
      for (const object of store.db.prepare(`SELECT object_kind,owner_id,object_id,object_version FROM saker_round_objects
        WHERE root_id=? AND started_at=?`).all(row.rootId, row.startedAt)) {
        const key = [object.object_kind, object.owner_id, object.object_id].join('\0')
        if (sharedKeys.has(key)) selectedKeys.add(key)
      }
    }
    shared = selectedKeys.size
  }
  const previewId = 'preview-' + randomUUID()
  const roundRevisions = new Map(actionable.map(row => [row.roundId, roundObjectRevision(store, row.rootId, row.startedAt)]))
  const revision = digest({ action, rounds: actionable.map(row => [row.roundId, row.generation, row.state,
    roundRevisions.get(row.roundId)]),
    counts, http, shared, skipped })
  const impact = { rounds: actionable.length, objects: counts, http, sharedObjects: shared,
    archiveMaterials: counts.material, skipped: skipped.length }
  const now = Date.now()
  const expiresAt = now + 10 * 60 * 1000
  store.db.prepare(`INSERT INTO saker_management_previews(
    preview_id,action,revision,filter,rounds,impact,skipped,created_at,expires_at
  ) VALUES(?,?,?,?,?,?,?,?,?)`).run(previewId, action, revision,
    JSON.stringify(body.filter || {}), JSON.stringify(actionable.map(row => ({
      roundId: row.roundId, rootId: row.rootId, startedAt: row.startedAt, generation: row.generation,
      state: row.state, title: row.title, projectKey: row.projectKey, environmentId: row.environmentId,
      targetLabel: row.targetLabel, taskKind: row.taskKind, endedAt: row.endedAt, counts: row.counts,
      objectRevision: roundRevisions.get(row.roundId),
    }))), JSON.stringify(impact), JSON.stringify(skipped), now, expiresAt)
  return { ok: true, data: { previewId, revision, action, impact, skipped,
    rounds: actionable.map(row => ({ roundId: row.roundId, title: row.title, projectKey: row.projectKey,
      environmentId: row.environmentId, endedAt: row.endedAt })), expiresAt } }
}

function hasOtherRoundState(store, rootId) {
  const rounds = Number(store.db.prepare('SELECT COUNT(*) AS n FROM task_rounds WHERE session_id=?')
    .get(String(rootId || ''))?.n || 0)
  const scopes = Number(store.db.prepare('SELECT COUNT(*) AS n FROM saker_round_scopes WHERE root_id=?')
    .get(String(rootId || ''))?.n || 0)
  return rounds > 0 || scopes > 0
}

function managementPreviewForApply(store, ctx, previewId, revision) {
  if (!previewId || !revision) throw Object.assign(new Error('缺少预览修订'), { code: 'MISSING_PREVIEW' })
  const preview = store.db.prepare('SELECT * FROM saker_management_previews WHERE preview_id=?').get(previewId)
  if (!preview) throw Object.assign(new Error('预览已失效，请重新预览'), { code: 'PREVIEW_STALE' })
  if (Number(preview.expires_at) < Date.now()) throw Object.assign(new Error('预览已过期，请重新预览'), { code: 'PREVIEW_EXPIRED' })
  if (String(preview.revision) !== revision) throw Object.assign(new Error('预览内容已变化，请重新预览'), { code: 'PREVIEW_STALE' })
  const action = String(preview.action)
  const rounds = json(preview.rounds) || []
  const current = managementRoundEntries(store, ctx, {})
  const currentById = new Map(current.map(row => [row.roundId, row]))
  const eligibility = { archive: 'canArchive', restore: 'canRestore', purge: 'canPurge' }[action]
  for (const planned of rounds) {
    const now = currentById.get(planned.roundId)
    if (!now || now.state !== planned.state || Number(now.generation) !== Number(planned.generation))
      throw Object.assign(new Error('记录有变化，重新预览'), { code: 'PREVIEW_STALE', details: { roundId: planned.roundId } })
    if (roundObjectRevision(store, planned.rootId, planned.startedAt) !== planned.objectRevision)
      throw Object.assign(new Error('记录有变化，重新预览'), { code: 'PREVIEW_STALE', details: { roundId: planned.roundId } })
    for (const kind of ['finding', 'asset', 'request', 'material', 'other']) {
      if (Number(now.counts?.[kind] || 0) !== Number(planned.counts?.[kind] || 0))
        throw Object.assign(new Error('记录有变化，重新预览'), { code: 'PREVIEW_STALE', details: { roundId: planned.roundId } })
    }
    if (!now[eligibility])
      throw Object.assign(new Error('记录有变化，重新预览'), { code: 'PREVIEW_STALE', details: { roundId: planned.roundId } })
  }
  if (action === 'purge') {
    const selectedRows = rounds.map(planned => currentById.get(planned.roundId)).filter(Boolean)
    const sharedKeys = sharedRoundObjectKeys(store, current, selectedRows)
    const sharedIdentities = new Set()
    for (const row of selectedRows) {
      for (const object of store.db.prepare(`SELECT object_kind,owner_id,object_id,object_version FROM saker_round_objects
        WHERE root_id=? AND started_at=?`).all(row.rootId, row.startedAt)) {
        const key = [object.object_kind, object.owner_id, object.object_id].join('\0')
        if (sharedKeys.has(key)) sharedIdentities.add(key)
      }
    }
    const impact = json(preview.impact) || {}
    if (Number(impact.sharedObjects || 0) !== sharedIdentities.size)
      throw Object.assign(new Error('共享原件有变化，重新预览'), { code: 'PREVIEW_STALE' })
  }
  return { preview, action, rounds, current, selectedRoundIds: new Set(rounds.map(row => row.roundId)) }
}

/**
 * A session root can hold several rounds. Root-scoped tables are removed only
 * after the exact round has been deleted and no other round snapshot remains.
 * The current policy must also refer to that exact round; a newer round is
 * never erased because an older round was purged.
 */
function purgeRootScopedStateIfExclusive(store, planned) {
  if (hasOtherRoundState(store, planned.rootId)) return { removed: 0 }
  const policy = readTaskPolicy(store, planned.rootId)
  if (policy && Number(policy.startedAt) !== Number(planned.startedAt)) return { removed: 0 }
  let removed = 0
  const remove = (sql, ...args) => {
    try { removed += Number(store.db.prepare(sql).run(...args).changes) || 0 } catch { /* older stores */ }
  }
  remove('DELETE FROM task_context_records WHERE session_id=?', planned.rootId)
  remove('DELETE FROM task_context WHERE session_id=?', planned.rootId)
  remove('DELETE FROM checked_items WHERE session_id=?', planned.rootId)
  remove('DELETE FROM task_policy_events WHERE session_id=?', planned.rootId)
  remove('DELETE FROM business_materials WHERE session_id=?', planned.rootId)
  remove('DELETE FROM findings WHERE session_id=?', planned.rootId)
  remove('DELETE FROM saker_finding_names WHERE session_id=?', planned.rootId)
  remove('DELETE FROM saker_finding_formal_reviews WHERE session_id=?', planned.rootId)
  try { remove('DELETE FROM execution_receipt_index WHERE session_id=?', planned.rootId) } catch { /* optional */ }
  try { remove('DELETE FROM execution_receipts WHERE session_id=?', planned.rootId) } catch { /* optional */ }
  try { remove('DELETE FROM saker_round_objects WHERE root_id=?', planned.rootId) } catch { /* optional */ }
  try { remove('DELETE FROM saker_round_scopes WHERE root_id=?', planned.rootId) } catch { /* optional */ }
  try { remove('DELETE FROM saker_run_generations WHERE root_id=?', planned.rootId) } catch { /* optional */ }
  try { remove('DELETE FROM saker_business_roots WHERE root_id=?', planned.rootId) } catch { /* optional */ }
  remove('DELETE FROM task_policy WHERE session_id=?', planned.rootId)
  return { removed }
}

function applyManagement(store, ctx, payload = {}) {
  const body = payload.payload || {}
  if (String(body.action || '') === 'recycle') {
    const requested = Array.isArray(body.purgeIds) ? body.purgeIds.map(String).filter(Boolean) : []
    const ids = requested.length ? requested
      : store.db.prepare(`SELECT purge_id FROM saker_purge_receipts
        WHERE status IN ('pending-files','recycling') ORDER BY created_at`).all().map(row => row.purge_id)
    const moved = []
    for (const purgeId of ids) {
      try { moved.push(recyclePurgeFiles(store, purgeId)) }
      catch (error) { moved.push({ purgeId, moved: 0, bytes: 0, remaining: 0,
        errors: [{ reason: String(error?.message || error) }] }) }
    }
    return {
      ok: true, action: 'recycle', receipts: moved,
      moved: moved.reduce((sum, item) => sum + (Number(item.moved) || 0), 0),
      bytes: moved.reduce((sum, item) => sum + (Number(item.bytes) || 0), 0),
      remaining: moved.reduce((sum, item) => sum + (Number(item.remaining) || 0), 0),
    }
  }
  const previewId = String(body.previewId || payload.context?.previewId || '')
  const revision = String(body.revision || payload.context?.revision || '')
  store.db.exec('BEGIN IMMEDIATE')
  let action = ''
  let rounds = []
  let result = null
  try {
    const loaded = managementPreviewForApply(store, ctx, previewId, revision)
    action = loaded.action
    rounds = loaded.rounds
    const current = loaded.current
    const selectedRoundIds = loaded.selectedRoundIds
    const now = Date.now()
    result = { action, rounds: rounds.length, archiveMaterials: 0, deletedObjects: 0, sharedObjects: 0,
      http: 0, skipped: json(loaded.preview.skipped) || [], purgeIds: [], recycledFiles: 0, recycledBytes: 0,
      pendingFiles: 0, fileRecycle: [], fileRecycleError: '' }
    for (const planned of rounds) {
      if (action === 'archive') {
        store.db.prepare(`INSERT INTO saker_round_management(root_id,started_at,archived_at,archived_reason,archived_by,workspace_state,updated_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(root_id,started_at) DO UPDATE SET
          archived_at=excluded.archived_at,archived_reason=excluded.archived_reason,archived_by=excluded.archived_by,
          workspace_state=excluded.workspace_state,updated_at=excluded.updated_at`).run(
          planned.rootId, planned.startedAt, now, 'user-archive', 'workbench', 'registered', now)
      } else if (action === 'restore') {
        store.db.prepare(`UPDATE saker_round_management SET archived_at=0,archived_reason='',archived_by='',updated_at=?
          WHERE root_id=? AND started_at=?`).run(now, planned.rootId, planned.startedAt)
      } else {
        const counts = roundObjectCounts(store, planned.rootId, planned.startedAt)
        const shared = sharedRoundObjectKeys(store, current.filter(row => !selectedRoundIds.has(row.roundId)), [planned])
        let sharedObjects = 0
        const materialRecords = []
        const objects = store.db.prepare(`SELECT object_kind,owner_id,object_id,object_version,record FROM saker_round_objects
          WHERE root_id=? AND started_at=?`).all(planned.rootId, planned.startedAt)
        const exclusive = []
        for (const object of objects) {
          const key = [object.object_kind, object.owner_id, object.object_id].join('\0')
          if (shared.has(key)) sharedObjects += 1
          else exclusive.push(object)
        }
        for (const object of exclusive) {
          if (object.object_kind === 'finding') {
            store.db.prepare('DELETE FROM findings WHERE session_id=? AND id=?').run(object.owner_id, object.object_id)
            if (tableExists(store, 'finding_evidence_reviews'))
              store.db.prepare('DELETE FROM finding_evidence_reviews WHERE session_id=? AND finding_id=?')
                .run(object.owner_id, object.object_id)
            if (tableExists(store, 'saker_finding_notes'))
              store.db.prepare('DELETE FROM saker_finding_notes WHERE session_id=? AND round_id=? AND finding_id=?')
                .run(object.owner_id, planned.roundId, object.object_id)
            if (tableExists(store, 'saker_finding_names'))
              store.db.prepare('DELETE FROM saker_finding_names WHERE session_id=? AND finding_id=? AND round_id=?')
                .run(object.owner_id, object.object_id, planned.roundId)
            if (tableExists(store, 'saker_finding_formal_reviews'))
              store.db.prepare('DELETE FROM saker_finding_formal_reviews WHERE session_id=? AND finding_id=? AND round_id=?')
                .run(object.owner_id, object.object_id, planned.roundId)
          } else if (object.object_kind === 'material') {
            const record = json(object.record)
            if (record) materialRecords.push(record)
            store.db.prepare('DELETE FROM business_materials WHERE session_id=? AND id=?').run(object.owner_id, object.object_id)
          } else if (object.object_kind === 'request') {
            try { store.db.prepare('DELETE FROM execution_receipt_index WHERE session_id=? AND request_id=?')
              .run(object.owner_id, object.object_id) } catch { /* optional index */ }
            try { store.db.prepare('DELETE FROM execution_receipts WHERE session_id=? AND json_extract(record,\'$.requestId\')=?')
              .run(object.owner_id, object.object_id) } catch { /* optional base table */ }
          }
        }
        const deleted = Number(store.db.prepare(`DELETE FROM saker_round_objects WHERE root_id=? AND started_at=?`)
          .run(planned.rootId, planned.startedAt).changes) || 0
        try { store.db.prepare('DELETE FROM task_rounds WHERE session_id=? AND started_at=?').run(planned.rootId, planned.startedAt) } catch { /* optional */ }
        try { store.db.prepare('DELETE FROM saker_run_generations WHERE root_id=? AND generation=?').run(planned.rootId, planned.generation) } catch { /* optional */ }
        try { store.db.prepare('DELETE FROM saker_round_scopes WHERE root_id=? AND started_at=?').run(planned.rootId, planned.startedAt) } catch { /* optional */ }
        const rootCleanup = purgeRootScopedStateIfExclusive(store, planned)
        const pendingFiles = purgeFileCandidates(store, materialRecords)
          .filter(candidate => !managedFileReferencedByAnyRound(store.db, candidate.path))
          .map(candidate => ({ path: candidate.path, bytes: candidate.bytes, missing: candidate.missing }))
        const purgeId = 'purge-' + randomUUID()
        result.purgeIds.push(purgeId)
        store.db.prepare(`INSERT INTO saker_round_management(root_id,started_at,workspace_state,purge_id,purged_at,purge_receipt,updated_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(root_id,started_at) DO UPDATE SET
          workspace_state='purged',purge_id=excluded.purge_id,purged_at=excluded.purged_at,purge_receipt=excluded.purge_receipt,updated_at=excluded.updated_at`).run(
          planned.rootId, planned.startedAt, 'purged', purgeId, now, JSON.stringify({
            title: planned.title, projectKey: planned.projectKey, environmentId: planned.environmentId,
            targetLabel: planned.targetLabel, taskKind: planned.taskKind, generation: planned.generation,
            archivedAt: planned.state === 'archived' ? now : 0, endedAt: planned.endedAt, counts,
            managedFiles: pendingFiles,
          }), now)
        store.db.prepare(`INSERT INTO saker_purge_receipts(purge_id,command_id,root_id,started_at,receipt,pending_files,status,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?)`).run(purgeId, String(payload.commandId || ''), planned.rootId, planned.startedAt,
          JSON.stringify({ title: planned.title, projectKey: planned.projectKey, environmentId: planned.environmentId,
            targetLabel: planned.targetLabel, taskKind: planned.taskKind, generation: planned.generation,
            archivedAt: planned.state === 'archived' ? now : 0, endedAt: planned.endedAt, counts,
            managedFiles: pendingFiles }),
          JSON.stringify(pendingFiles.map(item => ({ ...item, rootId: planned.rootId, startedAt: planned.startedAt }))),
          pendingFiles.length ? 'pending-files' : 'completed', now, now)
        result.deletedObjects += deleted + rootCleanup.removed
        result.archiveMaterials += Number(counts.material) || 0
        result.sharedObjects += sharedObjects
      }
    }
    store.db.prepare('DELETE FROM saker_management_previews WHERE preview_id=?').run(previewId)
    store.db.exec('COMMIT')
  } catch (error) {
    store.db.exec('ROLLBACK')
    throw error
  }
  if (action === 'purge') {
    for (const purgeId of result.purgeIds) {
      try {
        const recycled = recyclePurgeFiles(store, purgeId)
        result.fileRecycle.push(recycled)
        result.recycledFiles += Number(recycled.moved) || 0
        result.recycledBytes += Number(recycled.bytes) || 0
        result.pendingFiles += Number(recycled.remaining) || 0
      } catch (error) {
        result.fileRecycleError = String(error?.message || error)
        result.fileRecycle.push({ purgeId, moved: 0, bytes: 0, remaining: null,
          errors: [{ reason: result.fileRecycleError }] })
      }
    }
  }
  return { ok: true, ...result, revision: digest([action, rounds.map(row => row.roundId), result]) }
}

function workspaceStatusQuery(store, ctx) {
  const sync = syncWorkspaceBindings(store, ctx)
  const bindings = store.db.prepare('SELECT * FROM saker_project_bindings ORDER BY updated_at DESC').all()
  return {
    ok: true, data: { ...sync, bindings },
    sourceRevision: digest([sync.revision, bindings.map(row => [
      row.project_key, row.workspace_id, row.workspace_title, row.registration_state,
    ])]),
    revisionVector: { saker: String(sync.revision || 0) }, updatedAt: nowIso(), stale: false,
    page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [],
  }
}

function rebindWorkspace(store, ctx, payload = {}) {
  const body = payload.payload || {}
  const projectKey = String(body.projectKey || payload.context?.projectKey || '').trim()
  const workspaceId = String(body.workspaceId || '').trim()
  if (!projectKey || !workspaceId) throw Object.assign(new Error('缺少项目或工作区'), { code: 'MISSING_PREREQUISITE' })
  const snapshot = workspaceSnapshotOf(ctx)
  if (!snapshot.available) throw Object.assign(new Error('工作区同步暂不可用'), { code: 'WORKSPACE_UNAVAILABLE' })
  const workspace = snapshot.byId.get(workspaceId)
  if (!workspace) throw Object.assign(new Error('目标工作区不存在或不可访问'), { code: 'WORKSPACE_NOT_FOUND' })
  const binding = store.db.prepare('SELECT * FROM saker_project_bindings WHERE project_key=?').get(projectKey) || null
  const expected = String(body.expectedWorkspaceId || '')
  if (expected && String(binding?.workspace_id || '') !== expected)
    throw Object.assign(new Error('项目绑定已变化，请重新选择'), { code: 'BINDING_CHANGED' })
  const at = Date.now()
  store.db.prepare(`INSERT INTO saker_project_bindings(project_key,workspace_id,canonical_path,workspace_title,registration_state,last_seen_at,updated_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_key) DO UPDATE SET
    workspace_id=excluded.workspace_id,canonical_path=excluded.canonical_path,workspace_title=excluded.workspace_title,
    registration_state='registered',last_seen_at=excluded.last_seen_at,updated_at=excluded.updated_at`).run(
    projectKey, workspace.id, workspace.path, workspace.title, 'registered', at, at)
  store.db.prepare(`UPDATE saker_round_management SET workspace_state='registered',workspace_id=?,updated_at=?
    WHERE purged_at=0 AND started_at IN (SELECT started_at FROM saker_round_scopes WHERE project_key=?)
      AND root_id IN (SELECT root_id FROM saker_round_scopes WHERE project_key=?)`).run(workspace.id, at, projectKey, projectKey)
  return { projectKey, workspaceId: workspace.id, path: workspace.path, title: workspace.title, reboundAt: at }
}

export function workbenchQuery(ctx, store, payload = {}) {
  const kind = String(payload.kind || 'dashboard.summary')
  const query = { context: payload.context || {}, filter: payload.filter || {}, sort: payload.sort || {}, page: payload.page || {} }
  if (kind === 'dashboard.summary') return dashboard(store, ctx, query)
  if (kind === 'workspaces.status') return workspaceStatusQuery(store, ctx)
  if (kind === 'manage.list') return managementList(store, ctx, query)
  if (kind === 'manage.preview') return managementPreview(store, ctx, query)
  if (kind === 'manage.pending-files') {
    const rows = listPendingPurgeFiles(store, { attempt: true })
    return {
      ok: true, data: rows,
      sourceRevision: digest(rows.map(row => [row.purgeId, row.status, row.pendingFiles, row.bytes])),
      revisionVector: { saker: String(rows.length) }, updatedAt: nowIso(), stale: false,
      page: { nextCursor: null, hasMore: false, total: rows.length, totalKnown: true },
      capabilities: {}, notices: [],
    }
  }
  if (kind === 'directory.target') return queryTargetDirectory(store, query, ctx)
  if (kind === 'roots.list') return queryRoots(store, query, ctx)
  if (kind === 'roots.detail') return rootDetail(store, ctx, String(query.context.rootId || ''), query)
  if (kind === 'review.summary') return reviewSummary(store, String(query.context.rootId || ''))
  if (kind === 'usage.round') return usageRound(store, String(query.context.rootId || ''), query)
  if (kind === 'findings.list') return queryFindings(store, query, ctx)
  if (kind === 'findings.detail') {
    const rootId = String(query.context.rootId || '')
    const findingId = String(query.context.findingId || payload.findingId || '')
    assertFindingVisible(store, rootId, findingId, ctx)
    return findingDetail(store, findingId, rootId, String(query.context.roundId || ''),
      String(query.context.asOf || ''), ctx)
  }
  if (kind === 'findings.name-request' || kind === 'findings.formal-review-request') {
    const rootId = String(query.context.rootId || '')
    const findingId = String(query.context.findingId || payload.findingId || '')
    const requestId = String(query.context.requestId || '')
    assertFindingVisible(store, rootId, findingId, ctx)
    const isName = kind === 'findings.name-request'
    const record = isName ? readFindingNameRequest(store, rootId, findingId, requestId)
      : readFindingFormalRequest(store, rootId, findingId, requestId)
    const meta = readFindingPresentationMeta(store, rootId, findingId)
    return { ok: true, data: {
      found: Boolean(record), requestId, record,
      current: isName ? meta.nameLatest : meta.formalLatest,
      requestMatchesCurrent: Boolean(record) && (isName
        ? Number(record.nameSeq) === Number(meta.nameLatest?.nameSeq)
        : Number(record.reviewSeq) === Number(meta.formalLatest?.reviewSeq)),
      currentChangedAfterRequest: Boolean(record) && (isName
        ? Number(record.nameSeq) < Number(meta.nameLatest?.nameSeq || 0)
        : Number(record.reviewSeq) < Number(meta.formalLatest?.reviewSeq || 0)),
    } }
  }
  if (kind === 'findings.review-history') return listFindingEvidenceReviews(store,
    String(query.context.rootId || ''), String(query.context.findingId || payload.findingId || ''),
    { cursor: String(query.page.cursor || ''), limit: Number(query.page.limit) || 20,
      roundId: String(query.context.roundId || '') })
  if (kind === 'evidence.material') {
    const data = materialsDetail(store, String(query.context.rootId || ''), {
      kind: String(query.context.materialKind || 'file'),
      id: String(query.context.materialId || ''),
      offset: Number(query.context.offset) || 0,
      limit: Number(query.context.limit) || 8192,
      roundId: String(query.context.roundId || ''),
    })
    return { ok: true, data, sourceRevision: digest([data.kind, data.id, data.offset, data.totalBytes]),
      revisionVector: { saker: String(data.offset || 0) }, updatedAt: nowIso(), stale: false,
      page: { nextCursor: null, hasMore: data.nextOffset !== null && data.nextOffset !== undefined, total: 1, totalKnown: true },
      capabilities: {}, notices: [] }
  }
  if (kind === 'traffic.list') return queryTraffic(store, query, ctx)
  if (kind === 'assets.list') return queryAssets(store, query, ctx)
  if (kind === 'assets.map') return queryAssetMap(store, query, ctx)
  if (kind === 'assets.coverage') return queryCoverage(store, query)
  if (kind === 'exploration.graph') return queryExploration(store, query)
  if (kind === 'methods.list') return queryMethods(store, query)
  if (kind === 'methods.detail') {
    const method = readWorkflowDefinition(store, String(query.context.methodId || payload.methodId || ''),
      query.context.rootId || '', query.context.version || '',
      { contentHash: query.context.contentHash || query.context.digest || '' })
    if (!method) throw Object.assign(new Error('方法版本不存在或摘要不一致'), { code: 'method-missing' })
    return { ok: true, data: method, sourceRevision: digest([method.id, method.version]), revisionVector: { saker: method.version || '' },
      updatedAt: nowIso(), stale: false, page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [] }
  }
  if (kind === 'analysisMethods.list') {
    const ownerKey = String(query.context.ownerKey || 'personal')
    const rows = listAnalysisMethods(store, { ownerKey, text: query.filter.text || '', includeArchived: query.filter.includeArchived === true })
    const sessionId = String(query.context.sessionId || query.context.rootId || '')
    const selected = analysisMethodSelection(store, sessionId)
    const selectedMethod = selected.nextChoice.mode === 'reference' && selected.nextChoice.methodRef
      ? readAnalysisMethod(store, selected.nextChoice.methodRef) : null
    const activeMethod = selected.activeSelection?.mode === 'reference' && selected.activeSelection.methodRef
      ? readAnalysisMethod(store, selected.activeSelection.methodRef) : null
    let nextChoice = selectedMethod ? { ...selected.nextChoice, method: selectedMethod } : selected.nextChoice
    let activeSelection = selected.activeSelection
      ? (activeMethod ? { ...selected.activeSelection, method: activeMethod } : selected.activeSelection)
      : null
    if (sessionId && selected.selection.defaultMethod === true && Number(selected.revision) === 0) {
      const legacy = selectedWorkflow(store, sessionId, 'pentest', { fallback: false })
      if (legacy?.snapshotMissing) {
        nextChoice = {
          mode: 'legacy-flow', methodRef: null, legacyRef: null, legacySnapshot: null,
          legacyMissing: true, legacyTitle: '上次使用的流程',
        }
        activeSelection = null
      }
    }
    return pageResult(rows, query, digest(rows.map(row => [row.ref.ownerKey, row.id, row.version, row.digest, row.archived])), {
      nextChoice,
      activeSelection,
      selectedMethod,
      selectionRevision: selected.revision,
      selectionLocked: selected.locked,
    })
  }
  if (kind === 'analysisMethods.detail') {
    const ref = query.context.methodRef || payload.methodRef || {
      ownerKey: query.context.ownerKey, id: query.context.methodId, version: query.context.version, digest: query.context.digest,
    }
    const method = readAnalysisMethod(store, ref)
    if (!method) throw Object.assign(new Error('方法版本不存在'), { code: 'method-missing' })
    return { ok: true, data: method, sourceRevision: digest([method.ref.ownerKey, method.id, method.version, method.digest]),
      revisionVector: { saker: String(method.version) }, updatedAt: nowIso(), stale: false,
      page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [] }
  }
  if (kind === 'roles.list') return queryRoles(store, query)
  if (kind === 'roles.detail') {
    const roleId = String(query.context.roleId || payload.roleId || '')
    const role = query.context.rootId
      ? readRoleSpec(store, query.context.rootId, roleId, query.context.version,
        { ownerSession: query.context.ownerSession || '' })
      : readRoleAny(store, roleId, query.context.version, query.context.ownerSession || '')
    if (!role) throw new Error('role not found')
    return { ok: true, data: role, sourceRevision: digest([role.roleId, role.version, role.digest]), revisionVector: { saker: String(role.version) },
      updatedAt: nowIso(), stale: false, page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [] }
  }
  if (kind === 'work.list') return pageResult(listWorkItems(store, query.context.rootId || '', 200).map(work => ({ ...work })), query,
    digest(listWorkItems(store, query.context.rootId || '', 200).map(work => [work.workId, work.revision])))
  if (kind === 'modules.list') {
    const agent = ctx.agents?.get?.(query.context.rootId || query.context.sessionId) || null
    const capabilityResolver = moduleCapabilityResolver(ctx, agent)
    const listed = listModuleDefinitions(store, {
      rootId: query.context.rootId || '',
      filter: query.filter || {},
      page: query.page || {},
      capabilityResolver,
    })
    return { ok: true, data: listed, sourceRevision: digest(listed.items.map(item => [item.id, item.version, item.digest, item.archived])),
      revisionVector: { saker: digest([listed.items.length, listed.page.total]) }, updatedAt: nowIso(), stale: false,
      page: listed.page, capabilities: {}, notices: [], taxonomy: listed.taxonomy, facetCounts: listed.facetCounts, aliasIndex: listed.aliasIndex }
  }
  if (kind === 'modules.detail') {
    const agent = ctx.agents?.get?.(query.context.rootId || query.context.sessionId) || null
    const capabilityResolver = moduleCapabilityResolver(ctx, agent)
    const found = detailModuleDefinition(store, {
      rootId: query.context.rootId || '',
      ref: query.context.moduleRef || payload.moduleRef || { id: query.context.moduleId, version: query.context.version, ownerKey: query.context.ownerKey },
      capabilityResolver,
    })
    return { ok: true, data: found, sourceRevision: digest([found.id, found.version, found.digest]),
      revisionVector: { saker: String(found.version) }, updatedAt: nowIso(), stale: false,
      page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [] }
  }
  if (kind === 'modules.invocations.list') {
    const listed = listModuleInvocations(store, { rootId: query.context.rootId || '', filter: query.filter || {}, page: query.page || {} })
    return { ok: true, data: listed, sourceRevision: digest(listed.items.map(item => [item.invocationRef.id, item.invocationRef.revision, item.state])),
      revisionVector: { saker: String(listed.page.total) }, updatedAt: nowIso(), stale: false,
      page: listed.page, capabilities: {}, notices: [] }
  }
  if (kind === 'modules.invocations.detail') {
    const found = detailModuleInvocation(store, query.context.rootId || '', query.context.invocationId || payload.invocationId)
    return { ok: true, data: found, sourceRevision: digest([found.invocation_id, found.revision, found.state]),
      revisionVector: { saker: String(found.revision) }, updatedAt: nowIso(), stale: false,
      page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [] }
  }
  if (kind === 'project.files') return queryProjectFiles(ctx, query, store)
  if (kind === 'execution.records') return queryExecution(store, query)
  if (kind === 'execution.detail') {
    const data = executionDetail(store, query.context.rootId || '', query.context.executionId || payload.executionId,
      query.context.executionKind || payload.executionKind, String(query.context.roundId || ''))
    return { ok: true, data, sourceRevision: digest([data.id, data.kind, data.status, data.at]),
      revisionVector: { saker: String(data.id) }, updatedAt: nowIso(), stale: false,
      page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [] }
  }
  if (kind === 'capabilities.list') return queryCapabilities(store, ctx, query)
  if (kind === 'capabilities.detail') {
    const id = String(query.context.capabilityId || payload.capabilityId || '')
    const listed = queryCapabilities(store, ctx, { ...query, page: { limit: 100 } })
    const found = listed.data.find(item => item.id === id)
    if (!found) throw Object.assign(new Error('capability not found'), { code: 'MISSING_PREREQUISITE' })
    return { ok: true, data: found, sourceRevision: digest([found.id, found.name]), revisionVector: { saker: found.name },
      updatedAt: nowIso(), stale: false, page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [] }
  }
  if (kind === 'attention.list') return queryAttention(store, query, ctx)
  if (kind === 'logs.list') return queryLogs(store, query)
  if (kind === 'diagnostics.status') return queryDiagnostics(store)
  if (kind === 'command.status') {
    const commandId = String(query.context.commandId || payload.commandId || '')
    if (!commandId) throw Object.assign(new Error('commandId required'), { code: 'MISSING_PREREQUISITE' })
    const row = store.db.prepare('SELECT * FROM saker_command_records WHERE command_id=?').get(commandId)
    if (!row) return { ok: true, data: { commandId, status: 'unknown', phase: '', result: null, error: '', canRetry: false },
      sourceRevision: digest([commandId]), revisionVector: { saker: commandId }, updatedAt: nowIso(), stale: true,
      page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [] }
    const currentContext = commandContext(payload)
    const legacyContext = { rootId: currentContext.rootId, generation: currentContext.generation,
      sessionId: currentContext.sessionId }
    if (row.context_hash !== digest(currentContext) && row.context_hash !== digest(legacyContext))
      throw Object.assign(new Error('该命令不属于当前范围'), { code: 'SCOPE_MISMATCH' })
    return { ok: true, data: {
      commandId, kind: row.kind, status: row.status, phase: row.phase,
      result: row.result ? json(row.result) : null, error: row.error || '',
      canRetry: ['rejected', 'result-unknown'].includes(row.status) ? false : row.status !== 'completed',
    }, sourceRevision: digest([commandId, row.status, row.updated_at]), revisionVector: { saker: String(row.updated_at) },
    updatedAt: nowIso(), stale: false, page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [] }
  }
  if (kind === 'work.detail') {
    const work = readWorkItem(store, query.context.rootId || '', String(query.context.workId || payload.workId || ''))
    if (!work) throw new Error('work not found')
    return { ok: true, data: work, sourceRevision: digest([work.workId, work.revision]), revisionVector: { saker: String(work.revision) },
      updatedAt: nowIso(), stale: false, page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true }, capabilities: {}, notices: [] }
  }
  throw Object.assign(new Error('unknown workbench query: ' + kind), { code: 'unknown-query' })
}

function commandContext(payload) {
  const context = payload.context || {}
  const roundId = String(context.roundId || payload.roundId || '')
  const parsed = roundId ? parseRoundId(roundId) : null
  return {
    rootId: String(context.rootId || payload.rootId || ''),
    generation: Number(context.generation || payload.generation || 0) || 0,
    sessionId: String(context.sessionId || payload.sessionId || ''),
    roundId,
    startedAt: Number(context.startedAt ?? payload.startedAt ?? parsed?.startedAt ?? 0) || 0,
  }
}

function commandIdOf(payload) {
  return String(payload.commandId || '').trim() || 'cmd-' + randomUUID()
}

function definitionOwnerOf(kind, payload = {}) {
  if (!['analysisMethod.save', 'analysisMethod.select', 'method.save', 'role.define', 'role.save',
    'module.define', 'module.revise', 'module.save', 'module.archive'].includes(kind)) return ''
  const context = payload.context || {}
  const body = payload.payload || {}
  return String(context.ownerKey ?? body.ownerKey ?? body.destination ?? (
    ['method.save', 'role.define', 'role.save'].includes(kind) ? 'personal' : ''
  ))
}

function saveCommand(store, record) {
  store.db.prepare(`INSERT INTO saker_command_records(command_id,context_hash,kind,payload_hash,status,phase,result,error,owner_pid,owner_runtime,expires_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(command_id) DO UPDATE SET
    status=excluded.status, phase=excluded.phase, result=excluded.result, error=excluded.error,
    owner_pid=excluded.owner_pid, owner_runtime=excluded.owner_runtime, expires_at=excluded.expires_at, updated_at=excluded.updated_at`)
    .run(record.commandId, record.contextHash, record.kind, record.payloadHash, record.status, record.phase,
      record.result || '', record.error || '', record.ownerPid || 0, record.ownerRuntime || '',
      record.expiresAt || 0, record.createdAt, Date.now())
}

function ownerAlive(pid) {
  const value = Number(pid)
  if (!Number.isSafeInteger(value) || value < 1) return false
  try { process.kill(value, 0); return true; }
  catch (error) { return error?.code !== 'ESRCH' && error?.code !== 'EINVAL'; }
}

/**
 * Claim a commandId before any side effect. The transaction only protects the
 * claim; execution happens after commit. A dead submitter is never replayed
 * because its side effect is unknown; the caller gets result-unknown instead.
 */
function claimCommand(store, record) {
  const now = Date.now()
  store.db.exec('BEGIN IMMEDIATE')
  try {
    const existing = store.db.prepare('SELECT * FROM saker_command_records WHERE command_id=?').get(record.commandId)
    if (!existing) {
      store.db.prepare(`INSERT INTO saker_command_records(command_id,context_hash,kind,payload_hash,status,phase,result,error,owner_pid,owner_runtime,expires_at,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        record.commandId, record.contextHash, record.kind, record.payloadHash, 'submitting', 'authorized', '',
        '', record.ownerPid || 0, record.ownerRuntime || '', record.expiresAt || now + 10 * 60 * 1000,
        record.createdAt, now,
      )
      store.db.exec('COMMIT')
      return { owner: true, record }
    }
    if (existing.context_hash !== record.contextHash || existing.payload_hash !== record.payloadHash) {
      store.db.exec('ROLLBACK')
      throw Object.assign(new Error('commandId already exists with different content'), { code: 'command-conflict' })
    }
    if (existing.status === 'submitting') {
      if (ownerAlive(existing.owner_pid)) {
        store.db.exec('COMMIT')
        return { owner: false, existing, inFlight: true }
      }
      store.db.prepare("UPDATE saker_command_records SET status='result-unknown',phase='failed',error=?,updated_at=? WHERE command_id=? AND status='submitting'")
        .run('previous command owner exited before a result was recorded; do not replay side effects; issue a new command after checking state', now, record.commandId)
      const unknown = store.db.prepare('SELECT * FROM saker_command_records WHERE command_id=?').get(record.commandId)
      store.db.exec('COMMIT')
      return { owner: false, existing: unknown }
    }
    store.db.exec('COMMIT')
    return { owner: false, existing }
  } catch (error) {
    try { store.db.exec('ROLLBACK') } catch { /* transaction already closed */ }
    throw error
  }
}

function requireRootPolicy(store, rootId) {
  const policy = readTaskPolicy(store, rootId)
  if (!policy) throw Object.assign(new Error('task root not found'), { code: 'root-missing' })
  return policy
}

function currentRoundIdentity(store, rootId, policy = requireRootPolicy(store, rootId)) {
  return {
    rootId: String(rootId || ''),
    generation: generationOf(store, rootId),
    startedAt: Number(policy?.startedAt) || 0,
    roundId: policy?.startedAt ? `${rootId}:${Number(policy.startedAt)}` : '',
  }
}

function assertCurrentRoundCommand(store, rootId, context, policy = requireRootPolicy(store, rootId)) {
  const current = currentRoundIdentity(store, rootId, policy)
  const expectedGeneration = Number(context?.generation)
  const expectedRoundId = String(context?.roundId || '')
  const parsedRound = expectedRoundId ? parseRoundId(expectedRoundId) : null
  const expectedStartedAt = Number(context?.startedAt ?? parsedRound?.startedAt) || 0
  const stale = !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1
    || expectedGeneration !== current.generation
    || !expectedRoundId || !parsedRound
    || expectedRoundId !== current.roundId
    || parsedRound.sessionId !== current.rootId
    || expectedStartedAt <= 0
    || expectedStartedAt !== current.startedAt
    || parsedRound.startedAt !== expectedStartedAt
  if (stale) throw Object.assign(new Error('轮次已变化，请刷新'), {
    code: 'STALE_GENERATION',
    details: {
      rootId: current.rootId, requestedGeneration: Number.isSafeInteger(expectedGeneration) ? expectedGeneration : 0,
      requestedRoundId: expectedRoundId, requestedStartedAt: expectedStartedAt,
      currentGeneration: current.generation, currentStartedAt: current.startedAt, currentRoundId: current.roundId,
    },
  })
  return current
}

function parseBudget(value = {}) {
  const out = {}
  for (const key of ['minutes', 'toolCalls', 'modelCalls', 'tokens', 'workers', 'unmeteredToolCalls']) {
    if (value[key] !== undefined && value[key] !== null && value[key] !== '') out[key] = Number(value[key])
  }
  return out
}

export async function workbenchCommand(ctx, store, payload = {}, services = {}) {
  const commandId = commandIdOf(payload)
  const kind = String(payload.kind || '')
  const context = commandContext(payload)
  const ownerKey = definitionOwnerOf(kind, payload)
  const payloadHash = digest({ kind, context, ownerKey,
    expected: payload.expected || {}, subjectRef: payload.subjectRef || null, payload: payload.payload || {} })
  const contextHash = digest(context)
  const running = commandInFlight.get(commandId)
  if (running) {
    if (running.contextHash !== contextHash || running.payloadHash !== payloadHash)
      throw Object.assign(new Error('commandId is already running with different content'), { code: 'command-conflict' })
    return running.promise
  }
  const execute = async () => {
    const record = {
      commandId, contextHash, kind, payloadHash, status: 'submitting', phase: 'authorized',
      result: '', error: '', ownerPid: process.pid, ownerRuntime: 'workbench',
      expiresAt: Date.now() + 10 * 60 * 1000, createdAt: Date.now(),
    }
    const claim = claimCommand(store, record)
    if (!claim.owner) {
      const existing = claim.existing
      if (existing.status === 'completed' || existing.status === 'accepted') {
        const parsed = existing.result ? json(existing.result) : null
        return { ok: true, commandId, duplicate: true, status: existing.status, result: parsed }
      }
      if (existing.status === 'result-unknown')
        return { ok: false, commandId, code: 'HOST_RESULT_UNKNOWN', error: existing.error || '上次操作结果未知，请先查询同一命令' }
      if (existing.status === 'rejected')
        throw Object.assign(new Error(existing.error || 'this commandId was already rejected'), { code: 'command-rejected', commandId })
      if (claim.inFlight)
        throw Object.assign(new Error('commandId is already running in another Desktop process; query the same commandId instead of retrying'), { code: 'command-in-flight', commandId })
      throw Object.assign(new Error('commandId is in an unknown state; query it before retrying'), { code: 'command-state-unknown', commandId })
    }
    try {
      const result = await executeCommand(ctx, store, kind, payload, context, services)
      record.status = 'completed'; record.phase = 'settled'; record.result = JSON.stringify(result)
      saveCommand(store, record)
      return { ok: true, commandId, status: 'completed', result }
    } catch (error) {
      record.status = error?.unknown === true ? 'result-unknown' : 'rejected'
      record.phase = 'failed'; record.error = String(error?.message || error)
      saveCommand(store, record)
      throw Object.assign(new Error(String(error?.message || error)), {
        code: error?.code || 'command-rejected', commandId,
        ...(error?.details ? { details: error.details } : {}),
      })
    }
  }
  const promise = execute()
  commandInFlight.set(commandId, { contextHash, payloadHash, promise })
  try {
    return await promise
  } finally {
    if (commandInFlight.get(commandId)?.promise === promise) commandInFlight.delete(commandId)
  }
}

async function executeCommand(ctx, store, kind, payload, context, services) {
  const body = payload.payload || {}
  if (kind === 'analysisMethod.save') {
    const ownerKey = String(payload.context?.ownerKey || body.ownerKey || 'personal')
    return saveAnalysisMethod(store, body.method || body, { ownerKey })
  }
  if (kind === 'analysisMethod.select') {
    const sessionId = String(payload.context?.sessionId || payload.context?.rootId || context.sessionId || context.rootId || '')
    return selectAnalysisMethod(store, sessionId, {
      mode: body.mode,
      methodRef: body.methodRef,
      legacyRef: body.legacyRef,
      expectedRevision: body.expectedRevision,
      ownerKey: String(payload.context?.ownerKey || body.ownerKey || ''),
    })
  }
  if (kind === 'workspace.rebind') return rebindWorkspace(store, ctx, payload)
  if (kind === 'round.manage') return applyManagement(store, ctx, payload)
  if (kind === 'method.save') {
    const targetRoot = String(context.rootId || context.sessionId || '')
    const destination = String(body.destination || (targetRoot ? 'session' : 'personal'))
    const scope = targetRoot && destination !== 'personal' ? 'session' : 'personal'
    const saved = saveWorkflowDefinition(store, body.definition || {}, { scope, sessionId: targetRoot })
    return { definitionRef: { methodId: saved.id, version: saved.version, digest: saved.contentHash || saved.semanticHash || '' },
      executionDigest: saved.digest || saved.semanticHash || saved.contentHash || '', validationWarnings: saved.warnings || [] }
  }
  if (kind === 'root.start') {
    const rootId = context.rootId || context.sessionId || 'root-' + randomUUID()
    if (readTaskPolicy(store, rootId)) throw Object.assign(new Error('task already started; open the existing task'), { code: 'root-exists' })
    const policy = startTaskPolicy(store, rootId, {
      mode: body.taskKind === 'nday' ? 'nday' : 'regular',
      target: body.target || body.targetInputs?.[0] || '', question: body.goal || body.question || '',
      budget: parseBudget(body.limits), ...(body.methodRef ? { methodId: body.methodRef.id } : {}),
      projectKey: payload.context?.projectKey,
      targetId: payload.context?.targetId,
      environmentId: payload.context?.environmentId,
      hostSessionId: payload.context?.hostSessionId || payload.context?.sessionId,
    })
    ensureRoot(store, rootId, policy, {
      projectKey: payload.context?.projectKey,
      workspaceKey: payload.context?.workspaceKey,
      targetId: payload.context?.targetId,
      environmentId: payload.context?.environmentId,
      hostSessionId: payload.context?.hostSessionId || payload.context?.sessionId,
    })
    return { rootId, generation: generationOf(store, rootId), policy }
  }
  const rootId = context.rootId || context.sessionId
  if (kind === 'module.prefer') {
    const ref = body.moduleSnapshotRef || {}
    const contextInfo = payload.context || {}
    return writeModulePreference(store, {
      hostSession: String(contextInfo.sessionId || context.sessionId || rootId || ''),
      workspaceKey: String(contextInfo.workspaceKey || ''),
      projectKey: String(contextInfo.projectKey || ''),
      moduleSnapshotRef: ref,
      operation: body.operation || 'auto',
    }, { expectedRevision: payload.expected?.preferenceRevision ?? null })
  }
  if (kind === 'role.define' && !rootId) {
    const role = createRoleSpec(store, 'workspace-draft', { ...body, scope: 'global', source: 'user' }).role
    return { roleId: role.roleId, version: role.version, executionDigest: role.digest, role, ownerRef: { kind: 'personal' } }
  }
  if (kind === 'role.save' && !rootId) {
    const source = readRoleAny(store, String(body.roleRef?.id || body.roleId || ''), body.roleRef?.version || body.version,
      body.roleRef?.ownerSession || body.ownerSession || '')
    if (!source) throw Object.assign(new Error('role version not found'), { code: 'MISSING_PREREQUISITE' })
    const saved = createRoleSpec(store, 'workspace-draft', { ...source, roleId: 'role-' + randomUUID(), version: undefined,
      title: body.alias || source.title, scope: 'global', source: 'user' }).role
    return { savedRoleRef: { roleId: saved.roleId, version: saved.version }, executionDigest: saved.digest }
  }
  if (kind === 'module.define' && !rootId) {
    const ownerKey = body.destination === 'personal' ? 'personal' : 'workspace'
    const saved = defineModuleDraft(store, ownerKey, body)
    return { moduleSnapshotRef: { id: saved.id, version: saved.version, digest: saved.digest, ownerKey },
      definition: saved, destination: ownerKey === 'personal' ? 'personal' : 'workspace' }
  }
  if (kind === 'module.save' && !rootId) {
    const saved = saveModulePersonal(store, { moduleSnapshotRef: body.moduleSnapshotRef, moduleId: body.moduleId || '',
      name: body.name || '',
      previousVersion: body.previousVersion || null, rootId: '' })
    return { moduleSnapshotRef: { id: saved.id, version: saved.version, digest: saved.digest, ownerKey: 'personal' }, definition: saved }
  }
  const policy = requireRootPolicy(store, rootId)
  if (kind === 'directory.round.bind' || kind === 'directory.round.rename') {
    return taskTransaction(store, () => {
      const requestedRound = String(body.roundId || context.roundId || '')
      const parsed = requestedRound ? parseRoundId(requestedRound) : null
      const current = !parsed || Number(parsed.startedAt) === Number(policy.startedAt)
      if (parsed && parsed.sessionId !== rootId) throw Object.assign(new Error('轮次不属于当前任务'), { code: 'round-not-found' })
      const archived = parsed && !current
        ? store.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?').get(rootId, parsed.startedAt)
        : null
      if (parsed && !current && !archived) throw Object.assign(new Error('历史轮次不存在'), { code: 'round-not-found' })
      if (current) assertCurrentRoundCommand(store, rootId, context, policy)
      const roundPolicy = current ? policy : (json(archived.record) || {})
      const startedAt = current ? Number(policy.startedAt) : Number(parsed.startedAt)
      const generation = current ? generationOf(store, rootId) : Number(roundPolicy.generation) || 1
      if (kind === 'directory.round.rename') {
        const label = String(body.label || body.targetLabel || '').trim()
        if (!label) throw Object.assign(new Error('显示名不能为空'), { code: 'INVALID_DEFINITION' })
        const scope = ensureRoundScope(store, rootId, {
          policy: roundPolicy, startedAt, generation, current, state: current ? 'current' : 'archived',
          label, source: 'manual-alias', forceLabel: true, labelSource: 'manual',
          commandId: commandIdOf(payload), revision: Date.now(),
          snapshotRevision: digest(roundPolicy),
        })
        return { rootId, roundId: roundIdOf(rootId, startedAt), label: scope.label, source: scope.source }
      }
      const projectKey = String(body.projectKey || '').trim()
      const existingScope = roundScope(store, rootId, startedAt, {
        policy: roundPolicy, generation, state: current ? 'current' : 'archived',
      })
      const targetLabel = String(body.targetLabel || existingScope.label
        || roundPolicy.primaryTarget || roundPolicy.target || '').trim()
      const requestedTarget = String(body.target || '').trim()
      const requestedTargetKey = targetKeyOf(requestedTarget)
      const authorizedTarget = targetKeyOf(roundPolicy.primaryTarget || roundPolicy.target)
      const authorizedTargetId = String(existingScope.targetId || roundPolicy.targetId || authorizedTarget).trim()
      const suppliedTargetId = String(body.targetId || '').trim()
      const targetId = current
        ? authorizedTargetId
        : String(suppliedTargetId || existingScope.targetId || requestedTargetKey || authorizedTarget).trim()
      const environmentId = String(body.environmentId || '').trim()
      if (!projectKey || !targetId) throw Object.assign(new Error('补归属需要项目和目标'), { code: 'INVALID_DEFINITION' })
      const targetKey = current
        ? String(existingScope.targetKey || authorizedTarget || targetId).trim()
        : String(existingScope.targetKey || requestedTargetKey || targetId).trim()
      const suppliedIdMatches = !suppliedTargetId || !authorizedTargetId || suppliedTargetId === authorizedTargetId
        || targetKeyOf(suppliedTargetId) === authorizedTarget
      if (current && requestedTargetKey && authorizedTarget && requestedTargetKey !== authorizedTarget && !suppliedIdMatches)
        throw Object.assign(new Error('补归属不会修改任务授权范围；请先在测试设置中完成显式范围变更'), {
          code: 'SCOPE_CHANGE_REQUIRES_SETTINGS',
          details: { authorizedTarget, requestedTarget: requestedTargetKey },
        })
      const nextPolicy = current ? { ...policy, projectKey, targetId, environmentId } : null
      if (nextPolicy) writeTaskPolicy(store, rootId, nextPolicy, 'round-scope-bound', { source: 'manual-binding' })
      if (current) {
        ensureRoot(store, rootId, nextPolicy, { projectKey, targetId, environmentId,
          label: targetLabel || existingScope.label || policy.primaryTarget || policy.target,
          targetKey: authorizedTarget, source: 'manual-binding' })
      }
      const scope = ensureRoundScope(store, rootId, {
        policy: nextPolicy || roundPolicy, startedAt, generation, current,
        state: current ? 'current' : 'archived', projectKey, targetId, environmentId,
        targetKey: targetKey || authorizedTarget, label: targetLabel || existingScope.label || targetId,
        source: 'manual-binding',
        forceAssociation: true, commandId: commandIdOf(payload), revision: Date.now(),
        snapshotRevision: digest(roundPolicy),
      })
      return { rootId, roundId: roundIdOf(rootId, startedAt), projectKey: scope.projectKey, targetId: scope.targetId,
        targetKey: scope.targetKey, environmentId: scope.environmentId, label: scope.label, source: scope.source }
    })
  }
  if (kind === 'roles.reconcile') {
    return reconcileReleasedRoleSettlements(store, rootId)
  }
  if (kind === 'root.pause') {
    return taskTransaction(store, () => {
      const currentPolicy = requireRootPolicy(store, rootId)
      const current = assertCurrentRoundCommand(store, rootId, context, currentPolicy)
      pauseTaskPolicy(store, rootId, { code: 'needs-user', reason: body.reason || 'workbench pause', evidence: 'workbench command' }, 'workbench')
      ensureRoot(store, rootId)
      return { controlState: 'paused', rootId, generation: current.generation }
    })
  }
  if (kind === 'root.resume') {
    return taskTransaction(store, () => {
      const currentPolicy = requireRootPolicy(store, rootId)
      const current = assertCurrentRoundCommand(store, rootId, context, currentPolicy)
      resumeTaskPolicy(store, rootId, body.reason || 'workbench resume', 'desktop-user')
      ensureRoot(store, rootId)
      return { controlState: 'active', rootId, generation: current.generation }
    })
  }
  if (kind === 'root.continue') {
    return taskTransaction(store, () => {
      const currentPolicy = requireRootPolicy(store, rootId)
      const current = assertCurrentRoundCommand(store, rootId, context, currentPolicy)
      if (currentPolicy.parentSession) throw Object.assign(new Error('child task cannot create a successor root'), { code: 'SCOPE_CLOSED' })
      archiveTaskRound(store, rootId, 'desktop-user')
      const minutes = Number(currentPolicy.budget?.minutes)
      const nextStartedAt = Math.max(Date.now(), current.startedAt + 1)
      const next = {
        ...currentPolicy, cancelled: false, finishedAt: null, turnEndedAt: null, blocker: null,
        policyRev: (Number(currentPolicy.policyRev) || 1) + 1, startedAt: nextStartedAt,
        budget: { ...currentPolicy.budget,
          ...(currentPolicy.budget?.deadline !== null && Number.isFinite(minutes) && minutes > 0
            ? { deadline: nextStartedAt + minutes * 60000 } : {}) },
      }
      writeTaskPolicy(store, rootId, next, 'workbench-continue')
      ensureRoot(store, rootId, next)
      return { rootId, generation: generationOf(store, rootId), predecessorGeneration: current.generation, policy: next }
    })
  }
  const generation = context.generation || generationOf(store, rootId)
  if (kind === 'scope.stop') {
    const scopeKind = String(body.scopeKind || 'work')
    const scopeId = String(body.scopeId || '')
    if (!['work', 'group', 'instance', 'root'].includes(scopeKind)) throw Object.assign(new Error('invalid scope kind'), { code: 'INVALID_DEFINITION' })
    if (scopeKind === 'root') {
      const plan = taskTransaction(store, () => {
        const currentPolicy = requireRootPolicy(store, rootId)
        const current = assertCurrentRoundCommand(store, rootId, context, currentPolicy)
        const agent = services.agentFor?.(rootId) || ctx.agents?.get?.(rootId)
        updateTaskProgress(store, rootId, { cancelled: true })
        ensureRoot(store, rootId)
        return { agent, generation: current.generation }
      })
      if (plan.agent && services.roleRuntime) await services.roleRuntime.stop(plan.agent,
        { all: true, generation: plan.generation, reason: body.reason || 'root stopped' }, AbortSignal.timeout(15000))
      return { controlState: 'stopped', cleanupState: cleanupStateOf(store, rootId), generation: plan.generation }
    }
    if (scopeKind === 'instance') {
      const current = assertCurrentRoundCommand(store, rootId, context)
      const agent = services.agentFor?.(rootId) || ctx.agents?.get?.(rootId)
      if (!agent || !services.roleRuntime) throw Object.assign(new Error('role runtime unavailable'), { code: 'ADAPTER_UNVERIFIED' })
      const stopped = await services.roleRuntime.stop(agent,
        { instanceId: scopeId, generation: current.generation, reason: body.reason || 'scope stop' }, AbortSignal.timeout(15000))
      return { controlState: stopped.ok ? 'stopped' : 'cleanup-unknown', cleanupState: stopped.ok ? 'clear' : 'unknown',
        stopped, generation: current.generation }
    }
    return taskTransaction(store, () => {
      const currentPolicy = requireRootPolicy(store, rootId)
      const current = assertCurrentRoundCommand(store, rootId, context, currentPolicy)
      const work = readWorkItem(store, rootId, scopeId)
      if (!work) throw Object.assign(new Error('work not found'), { code: 'MISSING_PREREQUISITE' })
      const next = updateWorkItem(store, rootId, scopeId, { expectedRevision: work.revision, state: 'stopped' }, 'scope-stop')
      store.db.prepare(`INSERT INTO saker_scope_controls(root_id,generation,scope_kind,scope_id,state,epoch,record,updated_at)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(root_id,generation,scope_kind,scope_id) DO UPDATE SET
        state=excluded.state, epoch=excluded.epoch, record=excluded.record, updated_at=excluded.updated_at`)
        .run(rootId, current.generation, scopeKind, scopeId, 'stopped', Date.now(), JSON.stringify({ workRevision: next.revision }), Date.now())
      return { controlState: 'stopped', scopeKind, scopeId, workRevision: next.revision, generation: current.generation }
    })
  }
  if (kind === 'work.propose') {
    const work = createWorkItem(store, rootId, { ...body, question: body.question, target: body.target || body.targetRefs?.[0] })
    return { workId: work.work.workId, workRevision: work.work.revision, duplicate: work.duplicate === true, work: work.work }
  }
  if (kind === 'work.guidance') {
    const work = readWorkItem(store, rootId, String(body.workRef?.id || body.workId || ''))
    if (!work) throw Object.assign(new Error('work not found'), { code: 'MISSING_PREREQUISITE' })
    const guidanceId = 'guidance-' + randomUUID()
    store.db.prepare('INSERT INTO saker_work_guidance(guidance_id,root_id,generation,work_id,work_revision,instruction,material_refs,created_at) VALUES(?,?,?,?,?,?,?,?)')
      .run(guidanceId, rootId, generation, work.workId, work.revision, String(body.instruction || '').slice(0, 4000), JSON.stringify(body.materialRefs || []), Date.now())
    return { guidanceId, workRevision: work.revision, effectiveFrom: 'next-action', workId: work.workId }
  }
  if (kind === 'role.define') {
    const role = createRoleSpec(store, rootId, { ...body, scope: 'root', source: 'model' }).role
    return { roleId: role.roleId, version: role.version, executionDigest: role.digest, role }
  }
  if (kind === 'role.resume') {
    const agent = services.agentFor?.(rootId) || ctx.agents?.get?.(rootId)
    if (!agent || !services.roleRuntime?.resumeQueued) throw Object.assign(new Error('role runtime unavailable'), { code: 'ADAPTER_UNVERIFIED' })
    const resumed = await services.roleRuntime.resumeQueued(agent, { reason: body.reason || 'workbench resume queued' }, AbortSignal.timeout(20000))
    return resumed
  }
  if (kind === 'role.save') {
    const source = readRoleSpec(store, rootId, String(body.roleRef?.id || body.roleId || ''), body.roleRef?.version || body.version,
      { ownerSession: body.roleRef?.ownerSession || '', digest: body.roleRef?.digest || '' })
    if (!source) throw Object.assign(new Error('role version not found'), { code: 'MISSING_PREREQUISITE' })
    const saved = createRoleSpec(store, rootId, { ...source, roleId: 'role-' + randomUUID(), version: undefined,
      title: body.alias || source.title, scope: 'global', source: 'user' }).role
    return { savedRoleRef: { roleId: saved.roleId, version: saved.version }, executionDigest: saved.digest }
  }
  if (kind === 'work.assign') {
    const agent = services.agentFor?.(rootId) || ctx.agents?.get?.(rootId)
    if (!agent || !services.roleRuntime) throw Object.assign(new Error('role runtime unavailable'), { code: 'ADAPTER_UNVERIFIED' })
    const started = await services.roleRuntime.start(agent, {
      roleId: body.roleSnapshotRef?.id || body.roleId, roleVersion: body.roleSnapshotRef?.version || body.roleVersion,
      workId: body.workRef?.id || body.workId, logicalParent: body.logicalParent,
      idempotencyKey: commandIdOf(payload), requestedBy: 'workbench',
    }, AbortSignal.timeout(20000))
    return started
  }
  if (kind === 'work.retest') {
    const current = assertCurrentRoundCommand(store, rootId, context)
    const findingId = String(body.findingRef?.id || body.findingId || '')
    const source = findingId ? getFinding(store, rootId, findingId) : null
    if (!source) throw Object.assign(new Error('finding not found for retest'), { code: 'MISSING_PREREQUISITE' })
    const work = createWorkItem(store, rootId, { title: '复测：' + source.title, question: body.reason || '复测指定发现，保留原证据与账号条件。',
      target: source.target, materialIds: body.materialRefs || [], successCriterion: '重新采集必要证据并给出仍可复现、未复现或无法确认。',
      falsifier: '身份、目标或测试条件变化无法解释结果。', ...(body.parentWorkId ? { parentWorkId: body.parentWorkId } : {}) })
    return { rootId, generation: current.generation, workId: work.work.workId, attemptId: null, freshBoundary: {
      findingId, revision: source.updated_at, requiresNewCapture: true }, work: work.work }
  }
  if (kind === 'method.select') {
    const ref = body.methodRef || {}
    const selected = selectWorkflow(store, rootId, {
      id: ref.id || body.methodId, version: ref.version || body.version, digest: ref.digest || body.digest,
    })
    const chosen = selectAnalysisMethod(store, rootId, {
      mode: 'legacy-flow',
      legacyRef: { kind: 'legacy-workflow', id: selected.id, version: selected.version, digest: selected.contentHash },
    })
    return { selectionRevision: chosen.revision, effectiveFrom: 'next-turn', method: selected }
  }
  if (kind === 'module.define') {
    const ownerKey = body.destination === 'personal' ? 'personal' : rootId ? 'session:' + rootId : 'workspace'
    const saved = defineModuleDraft(store, ownerKey, body)
    return { moduleSnapshotRef: { id: saved.id, version: saved.version, digest: saved.digest, ownerKey },
      definition: saved, destination: ownerKey === 'personal' ? 'personal' : 'session' }
  }
  if (kind === 'module.revise') {
    const ownerKey = body.destination === 'personal' ? 'personal' : rootId ? 'session:' + rootId : 'workspace'
    const saved = reviseModuleDraft(store, ownerKey, body)
    return { moduleSnapshotRef: { id: saved.id, version: saved.version, digest: saved.digest, ownerKey },
      definition: saved, base: saved.base, reason: saved.reason }
  }
  if (kind === 'module.save') {
    const saved = saveModulePersonal(store, { moduleSnapshotRef: body.moduleSnapshotRef, moduleId: body.moduleId || '',
      name: body.name || '', previousVersion: body.previousVersion || null, rootId })
    return { moduleSnapshotRef: { id: saved.id, version: saved.version, digest: saved.digest, ownerKey: 'personal' }, definition: saved }
  }
  if (kind === 'module.archive') {
    const ref = body.definitionRef || body.moduleSnapshotRef || {}
    const ownerKey = ref.ownerKey || (rootId ? 'session:' + rootId : 'personal')
    return archiveModuleDefinition(store, { ownerKey, moduleId: ref.id, reason: body.reason })
  }
  if (kind === 'module.begin') {
    const workRef = body.workRef || {}
    const work = readWorkItem(store, rootId, String(workRef.id || body.workId || ''))
    if (!work) throw Object.assign(new Error('work not found'), { code: 'MISSING_PREREQUISITE' })
    const expectedWork = payload.expected?.workRevision
    if (expectedWork !== undefined && Number(expectedWork) !== work.revision)
      throw Object.assign(new Error('work revision 已变化'), { code: 'REVISION_CONFLICT' })
    const agent = services.agentFor?.(rootId) || ctx.agents?.get?.(rootId)
    const executorRef = String(agent?.id || agent?.sessionId || context.sessionId || rootId)
    const contextInfo = payload.context || {}
    const preference = readModulePreference(store, {
      hostSession: String(contextInfo.sessionId || context.sessionId || rootId),
      workspaceKey: String(contextInfo.workspaceKey || ''),
      projectKey: String(contextInfo.projectKey || ''),
    })
    let moduleSnapshotRef = body.moduleSnapshotRef
    let consumedPreference = null
    if ((!moduleSnapshotRef || !moduleSnapshotRef.id) && preference?.state === 'pending' && preference.module_snapshot_ref) {
      try { moduleSnapshotRef = JSON.parse(preference.module_snapshot_ref) } catch { moduleSnapshotRef = null }
      if (moduleSnapshotRef) consumedPreference = preference
    }
    const begun = beginModuleInvocation(store, {
      rootId, generation, workId: work.workId, executorRef,
      roleInstanceRef: String(body.roleInstanceRef || ''),
      moduleSnapshotRef,
      operation: body.operation || 'auto',
      inputRefs: body.inputRefs || [],
      capabilityBindings: body.capabilityBindings || {},
      policyRevision: Number(work.revision) || 1,
      prerequisites: moduleSnapshotRef?.id ? detailModuleDefinition(store, {
        rootId, ref: moduleSnapshotRef,
        capabilityResolver: moduleCapabilityResolver(ctx, agent),
      }) : null,
    })
    if (consumedPreference) {
      store.db.prepare(`UPDATE saker_module_preferences SET state='bound', bound_work_ref=?, revision=revision+1, updated_at=?
        WHERE host_session=? AND workspace_key=? AND project_key=?`)
        .run(work.workId, Date.now(), consumedPreference.host_session, consumedPreference.workspace_key, consumedPreference.project_key)
    }
    return { ...begun, consumedPreference: consumedPreference ? { workId: work.workId, revision: Number(consumedPreference.revision) + 1 } : null }
  }
  if (kind === 'module.finish') {
    return finishModuleInvocation(store, { rootId, invocationRef: body.invocationRef, outcome: body.outcome, outputRefs: body.outputRefs || [] })
  }
  if (kind === 'module.cancel') {
    return cancelModuleInvocation(store, { rootId, invocationRef: body.invocationRef, reason: body.reason })
  }
  if (kind === 'finding.name.save' || kind === 'finding.formal-review.save') {
    const findingId = String(body.findingId || body.findingRef?.id || '')
    const finding = findingId ? store.db.prepare('SELECT * FROM findings WHERE session_id=? AND id=?').get(rootId, findingId) : null
    if (!finding) throw Object.assign(new Error('finding not found'), { code: 'MISSING_PREREQUISITE' })
    assertFindingVisible(store, rootId, findingId, ctx)
    const policy = readTaskPolicy(store, rootId)
    const requestedRound = String(body.roundId || context.roundId || '')
    if (requestedRound) {
      const parsed = parseRoundId(requestedRound)
      if (!parsed || parsed.sessionId !== rootId) throw Object.assign(new Error('轮次不存在'), { code: 'round-not-found' })
      if (policy && Number(policy.startedAt) !== parsed.startedAt)
        throw Object.assign(new Error('历史轮次只读，不能修改当前展示元数据或人工结论'), { code: 'round-readonly' })
    }
    const roundId = requestedRound || (policy ? roundIdOf(rootId, policy.startedAt) : '')
    const saved = kind === 'finding.name.save'
      ? saveFindingName(store, { ...body, rootId, sessionId: rootId, findingId, roundId, requestId: body.requestId || ('name-' + payload.commandId) }, 'desktop-user', ctx)
      : saveFindingFormalReview(store, { ...body, rootId, sessionId: rootId, findingId, roundId, requestId: body.requestId || ('formal-' + payload.commandId) }, 'desktop-user', ctx)
    return { ...saved, findingId }
  }
  if (kind === 'finding.note.save') {
    const findingId = String(body.findingRef?.id || body.findingId || '')
    const policy = readTaskPolicy(store, rootId)
    if (!policy) throw Object.assign(new Error('task root not found'), { code: 'MISSING_PREREQUISITE' })
    const requestedRound = String(context.roundId || '')
    if (requestedRound) {
      const parsed = parseRoundId(requestedRound)
      if (!parsed || parsed.sessionId !== rootId) throw Object.assign(new Error('轮次不存在'), { code: 'round-not-found' })
      if (Number(policy.startedAt) !== parsed.startedAt)
        throw Object.assign(new Error('历史轮次只读，不能修改备注'), { code: 'round-readonly' })
    }
    const round = requestedRound || roundIdOf(rootId, policy.startedAt)
    const finding = getFinding(store, rootId, findingId)
    if (!finding) throw Object.assign(new Error('finding not found'), { code: 'MISSING_PREREQUISITE' })
    assertFindingVisible(store, rootId, findingId, ctx)
    const scope = scopeForQuery(store, rootId, round)
    if (!latestObjectRows(store, scope, 'finding').some(row => String(row.id) === findingId))
      throw Object.assign(new Error('该发现不属于所选轮次'), { code: 'MISSING_PREREQUISITE' })
    return saveFindingNote(store, { sessionId: rootId, roundId: round, findingId,
      body: body.note ?? body.body ?? '', expectedRevision: body.expectedRevision || 0, ctx })
  }
  if (kind === 'finding.record') {
    const finding = registerFinding(store, rootId, body.mode || 'pentest', { ...body, ...(body.claim ? { title: body.claim.title || body.claim, summary: body.claim.summary || body.claim.description || '' } : {}) })
    return { findingId: finding.id, revision: finding.updated_at, verificationState: findingState(finding), finding }
  }
  if (kind === 'finding.review') {
    const findingId = String(body.findingRef?.id || body.findingId || '')
    assertFindingVisible(store, rootId, findingId, ctx)
    if (!findingEditAllowed(store, rootId, findingId, ctx))
      throw Object.assign(new Error('这条发现当前为只读：可以查看，但不能修改人工复核'), { code: 'READ_ONLY' })
    const current = getFinding(store, rootId, findingId)
    if (!current) throw Object.assign(new Error('finding not found'), { code: 'MISSING_PREREQUISITE' })
    const next = updateFinding(store, rootId, 'pentest', findingId, { status: body.reviewResult === 'confirmed' ? 'verified' : 'suspect',
      secondRating: body.reviewResult === 'confirmed' ? current.severity : 'info', secondRatingNote: String(body.reason || 'workbench review').slice(0, 2000) })
    return { findingId, revision: next.updated_at, verificationState: findingState(next) }
  }
  if (kind === 'role.message') {
    const agent = services.agentFor?.(rootId) || ctx.agents?.get?.(rootId)
    if (!agent || !services.roleRuntime) throw Object.assign(new Error('role runtime unavailable'), { code: 'ADAPTER_UNVERIFIED' })
    const sent = await services.roleRuntime.message(agent, { toInstance: body.recipientRef?.id || body.toInstance,
      messageId: body.messageId || commandIdOf(payload), message: body.summary || body.message || '', kind: body.kind || 'request',
      materialRefs: body.contentRefs || [] }, AbortSignal.timeout(15000))
    return { messageId: sent.message?.messageId || '', deliveryState: sent.message?.state || 'accepted', businessProcessed: false }
  }
  throw Object.assign(new Error('unknown workbench command: ' + kind), { code: 'unknown-command' })
}

export function workbenchStatus(store) {
  return {
    commands: store.db.prepare('SELECT command_id,kind,status,phase,error,updated_at FROM saker_command_records ORDER BY updated_at DESC LIMIT 50').all(),
    roots: store.db.prepare('SELECT root_id,host_root_session,task_kind,updated_at FROM saker_business_roots ORDER BY updated_at DESC LIMIT 50').all(),
  }
}
