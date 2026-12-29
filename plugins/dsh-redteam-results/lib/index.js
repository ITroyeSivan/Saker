
// ── 平台数据根（$DSH_HOME）────────────────────────────────────────────
// 宿主按 $DSH_HOME 装配 profiles/会话/存储；插件一律跟随，避免「一半落 A 一半落 B」。
// 未设置时等价于 ~/.dsh，故对既有用户是零行为变更。
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
// dsh-redteam-results — 会话隔离的 redteam 成果登记（渗透 / 代码审计 / CTF）宿主插件。
//
// 三件事：
//   1) 模型侧工具：redteam_finding_register / update / delete——执行时从 exec.agent
//      自动取 sessionId 与 agentPreset，成果严格按「会话 × 模式」隔离；
//   2) 存储：node:sqlite 单库 ~/.dsh/redteam-results/results.db（行级持久——删除某条
//      成果即删除对应行，除非删库，数据永远在）；
//   3) Web 通道：不走 connection.rpc（其在部分 fiber 上注册 webServer 路由会静默失败），
//      而是 better-sidebar 同款配方——静态注入 webServer/webRuntime，自己注册
//      /dsh-redteam-results 前缀路由 + 同源信任栅栏，会话标签页直接 POST JSON 读写。
//
// 「验证」按钮：取 agents 注册表把复核请求作为一条用户消息 followup 进当前会话，
// 模型按模式验证纪律复核后用 redteam_finding_update 回写状态。

import path from "node:path";
import crypto from "node:crypto";
import os from "node:os";
import fs from "node:fs";
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { buildDeliveryFiles, zipDelivery, DELIVERY_SNAPSHOT_VERSIONS, truncateUtf8Preview } from './bundle.js';
import { saveTaskContext, readTaskContext, readTaskRecord, taskContextView } from './task-context.js';
import { stageMethodPackage, readMethodPackage, methodPackageState, recordMethodReview, activateMethodPackage, listMethodPackages, activeMethodPackage } from './method-packages.js';
import { createResearch, observeResearch, assessResearch, closeResearch, researchDetail, researchIndex, researchGroups, researchNext, compactResearchResult } from './research.js';
import { executeRecordedRequest, executeDirectRequest, readExecutionReceipt, executionReceiptSummary } from './execution-receipts.js';
import { responseBodyText } from './response-body.js';
import { evaluateAssetDiscovery, evaluateFingerprint, evaluateNdayMatch, evaluateComponentApplicability,
  evaluateChangeResearch, evaluateVersionReproduction, evaluateResponseDiff, evaluateEvidenceReview,
  evaluateLocalRetest, evaluatePatchReviewChain, evaluateScopeAttribution, evaluateSubdomainDiscovery,
  evaluateServiceDiscovery, evaluateWebLiveness, evaluateContentDiscovery, evaluateMaterialParse,
  evaluateApiContractTest, evaluateFileBoundary, evaluateResultSummary, evaluateProjectCheck,
  evaluateDnsOrigin, evaluateSurfaceDiscovery, evaluateJsAnalysis, evaluateApiSchemaAnalysis,
  evaluatePublicSourceResearch, evaluateBusinessMap, evaluateVariantResearch, evaluateTemplateCheck,
  evaluateIdentityCompare, evaluateAuthSessionTest, evaluateInjectionTest, evaluateClientSideTest,
  evaluateServerFetch, evaluateBusinessLogic, evaluateProtocolBoundary, evaluateConfigExposure,
  evaluateCryptoTransport, evaluateAiApp, evaluateTargetedVerify, evaluateImpactProof,
  evaluateCodeAudit, evaluateCtfSolve, evaluateJsResourceDiscovery, evaluateJsChunkDiscovery,
  evaluateSourceMapRecovery, evaluateJsDeobfuscation, evaluateSecretAssessment, evaluateJwtAnalysis,
  evaluateTrafficAnalysis, evaluateAdRecon, evaluateAdPathReview, evaluateHostPosture,
  evaluateInternalServiceReview, evaluateCredentialPolicyAudit, evaluateNetworkPathCheck,
  evaluateCatalogModule } from './catalog-evaluator.js';
import { readModuleDefinition, resolveModuleSnapshot } from './test-module-registry.js';
import { saveCatalogCase, listCatalogCases, readCatalogCase, deleteCatalogCase } from './catalog-cases.js';
import { resolveTaskIdentity, identityDenial, taskIdentityRevision } from './identity-binding.js';
import { recordRetest, listRetests, retestSummary, RETEST_VERDICTS, markVerifyStarted, clearVerifyStarted, listVerifyStarted } from './retest.js';
import { verifyEffect, readEffectVerification } from './effect-verifications.js';
import { readOobConfig, issueCallbackHost, fetchOobRecords, recordInteraction, readInteractionRecord, interactionSummary } from './server-side-access.js';
import { runBrowserExecution, recordBrowserReceipt, readBrowserReceipt } from './browser-execution.js';
import { runEffectJob, readEffectJob } from './effect-jobs.js';
import { startTaskPolicy, updateTaskProgress, taskPolicyStatus, readTaskPolicy, taskExecutionGuard, taskPrompt, taskPromptStable, taskOverview, chooseTaskMode, pauseTaskPolicy, resumeTaskPolicy, archiveTaskRound, takeTaskContinuation, finishTaskOnTurnEnd, checkpointTask, setTaskInteraction, setTaskWorkers, setTaskExplain, setTaskActionLimits, setTaskMode, setTaskBudget, updateTaskFromChat, applyPendingTaskChange, cancelPendingTaskChange, targetTrafficDenial, excludedPathDenial, effectivePolicy, confirmTaskCheckpoint, isHumanUserMessage, sakerNoticeSource, resumeTurnEndedTask, autoTaskResponseDirective, hasUnreleasedWorker, repairLegacyAutoTaskScopes } from './task-policy.js';
import { projectContinuation, projectTurnDecision, markProjectContinuation, pauseProjectRun, resumeProjectRun, projectExecutableChecks, selectProjectCheck, startProjectTask, startProjectRetest, setProjectRunState, completeProjectRun, recoverInterruptedProjectRuns, synchronizeStoppedProjectRun, pauseProjectContinuation, resumeProjectContinuation, captureProjectNativeEvent } from './project-runtime.js';
import { activeProjectRun, readProjectRun, listProjectRuns, listProjectChecks, listProjectSources, readProjectSource, listProjectActions, defineProjectChecks, recordProjectCheck, readProjectCheck, upsertProjectSource, beginProjectAction, finishProjectAction, reconcileProjectAction, saveProjectBrowserObservation, projectObservationRefs, saveProjectEvidence, reopenProjectCheck, projectDocumentKey } from './project-store.js';
import { buildProjectDeliveryFiles, zipProjectDelivery, projectCounts, projectCheckView } from './project-delivery.js';
import { startBrowserSession } from './browser-session.js';
import { executeProjectHttp } from './project-execution.js';
import { columnNumber, readDocumentSection, readDocumentSections } from './project-documents.js';
import { parseDocumentIsolated } from './project-document-parser.js';
import { recordProjectDocumentRead } from './project-progress.js';
import { taskStartInput, taskProgressInput } from './task-inputs.js';
import { chatDefaults, saveChatDefaults, promptDraft, promptTemplates } from './chat-setup.js';
import { listAccounts, saveAccount, removeAccount, ACCOUNT_STATUSES } from './accounts.js';
import { builtinTemplates, promptFields, searchTemplates, renderTemplate, missingRequired } from './prompt-templates.js';
import { listUserTemplates, searchUserTemplates, readUserTemplate, upsertUserTemplate, upsertUserTemplateWithDraftSync, archiveUserTemplate,
  deleteUserTemplate, saveAsTemplate, importUserTemplates, exportUserTemplates, readDraft, listDrafts,
  saveDraft } from './prompt-store.js';
import { materialsList, materialsDetail, searchMaterials, readMaterialExcerpt, removeMaterial } from './materials-view.js';
import { importPastedMaterial } from './materials-import.js';
import { deriveRequest, importRequestMaterial } from './request-import.js';
import { componentStatus, evaluateComponent, importComponentAdvisory, observeComponent } from './component-research.js';
import { mapComponentUpstream, researchComponentUpstream, componentUpstreamStatus } from './component-upstream.js';
import { listWorkDependingOnMaterial } from './work-lease.js';
import { executionLedger } from './execution-view.js';
import { readPentestSession } from './session-read.js';
import { createPurposeTasks } from './purpose-tasks.js';
import { createRoleOrchestrator, createRoleSpec, createWorkItem, readRoleSpec, readWorkItem, roleStatus as readRoleStatus, reconcileOrphanedRoles } from './role-orchestration.js';
import { breakdownFromEvents, maskedRecord, diagnosticsDelta } from './request-diagnostics.js';
import { redactText, redactValue } from './redaction.js';
import { recordMaterialRead, recordMaterialView, materialReadKey } from './material-reads.js';
import { captureTaskCost, taskCostOverview, listOrdinaryReports } from './task-cost.js';
import { registerModelAdmission, recoverModelRuntime, modelBudgetOverview, normalizedModelUsage } from './model-budget.js';
import { readSettingsSection } from 'dsh-saker/settings-compat';
import { createSiteWorkers, siteWorkerView, siteWorkerRows, siteWorkerParent, hostWorkerLimit, hostWorkerLimitInfo, reconcileOrphanedSiteWorkers } from './site-workers.js';
import { buildPlannerSnapshot, createPlannedTask, markPlannerTaskStatus, plannerRoleSummary, rotateTarget, setTaskExecutionMode, OPEN_TASK_STATUSES } from './planner.js';
import { indexBusinessMaterials, businessMaterialView } from './business-materials.js';
import { runComparisonJob, readComparisonJob, comparisonFindingInput } from './comparison-jobs.js';
import { recordImpactReview } from './impact-reviews.js';
import { saveFindingEvidenceReview } from './finding-evidence-reviews.js';
import { PROOF_KINDS, parseReproduction, renderReproduction, renderFindingDelivery } from './delivery.js';
import { registerTaskPrompt } from './task-prompt.js';
import { registerWorkflowTools } from './workflow/tools.js';
import { deleteWorkflowDefinition, latestWorkflowRun, listWorkflowDefinitions,
  readWorkflowDefinition, saveWorkflowDefinition, selectWorkflow, selectedWorkflow,
  selectedWorkflowPrompt } from './workflow/store.js';
import { writeTaskPolicy, listTaskEvents, taskTransaction } from './task-policy-record.js';
import { taskScopeAllowsUrl, taskScopeAllowsAsset, isPassiveBrowserDependency } from './task-scope.js';
import { settingsView, saveTaskSettings, readSettingsRequest, legacySaveTaskSettings,
  recordKnowledgeAccess, knowledgeAccessSummary } from './task-settings.js';
import { SAKER_SCENES, isSakerPreset, normalizeScene, scenePreset } from 'dsh-saker/scene-context';
import {
  analysisMethodPrompt, analysisMethodSelection, finishAnalysisTurn,
  lastAnalysisTurn, lockAnalysisSelection, selectAnalysisMethod,
} from './analysis-methods.js';
import { readSceneContext, sceneRootSession, reconcileSceneFromTask, setSceneContinuation, writeSceneContext } from './scene-context.js';
import { resolveScopeDescriptor, scopeError, sessionWorkspaceIdentity } from './scope-resolution.js';
import {
  deleteKnowledgeEntry,
  importLegacyCompetitionKnowledge,
  indexKnowledgeEntry,
  knowledgeEntryIdentity,
  knowledgeIndexStatus,
  knowledgeOperationReceipt,
  knowledgeSchemaAudit,
  getKnowledgePackageBatch,
  listKnowledgePackageBatches,
  listKnowledgePackageBatchesPage,
  listKnowledgeEntries,
  migrateKnowledgeProject,
  readKnowledgeIndexRef,
  readKnowledgeSource,
  searchKnowledgeIndex,
  updateKnowledgeLifecycle,
} from './knowledge-index.js';
import {
  listProductDocuments,
  readProductDocument,
  createProductDocument,
  saveProductDocument,
  reconcileProductDocumentRequest,
  setProductDocumentAccess,
  previewProductDocument,
  exportProductDocument,
} from './product-documents.js';
import { auditTraceSession } from './trace-audit.js';
import { buildSessionLedger } from './session-ledger.js';
import {
  importKnowledgePackage, knowledgePackageImports, previewKnowledgePackage,
  previewKnowledgePackageRollback, resolveKnowledgePackageBatch, rollbackKnowledgePackageBatch,
} from './knowledge-packages.js';
import { readWebReference, runReferenceSearch, decodeWebRef } from './reference-router.js';
import { legacyKnowledgeStatus, listLegacyKnowledge, mergeKnowledgeSearch, readLegacyKnowledgeRef, searchLegacyKnowledge } from './legacy-knowledge.js';
import {
  cancelKnowledgeCuration,
  createManualKnowledgeCuration,
  curationSystemPrompt,
  curationUserPrompt,
  discardKnowledgeCuration,
  getKnowledgeCuration,
  recoverKnowledgeCurations,
  saveKnowledgeCuration,
  startKnowledgeCuration,
  updateKnowledgeCuration,
} from './knowledge-curation.js';
import { addCompetitionAnswer, competitionPromptState, competitionSummary, createCompetitionChallenge, listCompetitionAnswers, listCompetitionChallenges, readCompetitionChallenge, readCurrentCompetitionChallenge, setCurrentCompetitionChallenge, updateCompetitionAnswer, updateCompetitionChallenge } from './competition-store.js';
import { ensureDirs, listCompetitionExecutions, readCompetitionExecution, readCompetitionOutput, recoverCompetitionExecutions, runCompetitionExecution, stopAllCompetitionExecutions, stopCompetitionExecution, writeCompetitionInput } from './competition-execution.js';
import { deleteKnowledgeSource, importKnowledgeBuffer, importKnowledgePath, importKnowledgeText, listKnowledgeSources, readKnowledge, searchKnowledge } from './competition-knowledge.js';
import { defineTool } from "@deepseek-ai/dsh-tools";
import { sessionWorkingDirectory, ensureWorkingDirectory } from 'dsh-saker/working-directory';
import { readInventory } from 'dsh-saker/asset-inventory';
import { saveChecks, readChecks, compactChecks, renderCheckedTsv, checkedKey } from './checked.js';
import { workbenchQuery, workbenchCommand } from './workbench.js';
import { attachFindingPresentations, findingPresentationDetail, readFindingMeta } from './finding-presentation-store.js';
import { normalizeSourceKind } from './finding-presentation.js';
import { pauseRootForNativeStop } from './native-stop.js';
import { openStore, registerFinding, updateFinding, removeFinding, getFinding, allFindings, listFindings, listFindingsAll, groupByTarget, groupByTargetAll, computeStats, computeStatsAll, modeCounts, modeCountsAll, ledgerOverview, ledgerOverviewAll, getMeta, setMeta, SEVERITIES, STATUSES, REGISTER_STATUSES, MODE_STATUSES, ALL_STATUSES, EVIDENCE_LEVELS, SOURCE_ORIGINS, SECOND_RATINGS, secondReviewError, secondReviewVerdict, statusesOf } from "./store.js";

const name = "dsh-redteam-results";
// webServer/webRuntime 在 0.2.1 web profile 里可能由 host 平面后注册；
// 不把它们放进硬 inject，否则整个插件会因缺少一个可选路由服务而不激活。
const inject = { tools: { required: true }, agentPresets: { required: true }, systemPrompt: { required: true },
  sessions: { required: true }, agents: { required: true }, subagents: { required: true }, llm: { required: true },
  sessionQuery: { required: false }, settings: { required: false } };

const ROUTE_PATH = "/dsh-redteam-results";
/** 进程级 CSRF token：GET <route>/csrf 由同源页取走（跨源响应不可读），POST 须回带 x-dsh-csrf 头。 */
const CSRF_TOKEN = crypto.randomBytes(24).toString("hex");
export function checkCsrf(req, token) {
	return String(req?.headers?.["x-dsh-csrf"] ?? "") === String(token ?? "");
}
/** 验证按钮防重：sessionId:id → 最近注入时间（10 分钟窗口内不重复 followup，防连点灌多条复核消息）。 */
const VERIFY_SENT = new Map();
const VERIFY_WINDOW_MS = 10 * 60 * 1000;
const workerManagers = new WeakMap();
const purposeManagers = new WeakMap();
const roleManagers = new WeakMap();
const modelAdmissions = new WeakMap();
const collaborationControls = new WeakMap();
function scheduleCollaborationFor(ctx, sessionId, delay = 0) {
  return collaborationControls.get(ctx)?.schedule(sessionId, delay);
}
function clearCollaborationFor(ctx, sessionId) {
  return collaborationControls.get(ctx)?.clear(sessionId);
}
const projectBrowsers = new Map();
function modelTokenBudgetAvailable(ctx) {
  const admission = modelAdmissions.get(ctx);
  if (!admission?.available) return false;
  try {
    const counter = ctx.get?.('sakerInputCounter');
    return typeof counter?.countInput === 'function';
  } catch {
    return false;
  }
}

function readTurnBoundary(ctx, agent) {
  if (!agent) return undefined;
  try {
    const agents = ctx.agents || ctx.get?.('agents');
    if (typeof agents?.turnBoundaryOf === 'function') return agents.turnBoundaryOf(agent.session);
  } catch { /* host predates the owning-service reader */ }
  try {
    return ctx.sessionProjections?.stateOf(agent.session, 'turnBoundary');
  } catch {
    return undefined;
  }
}

const MODES = ["pentest", "code-audit", "ctf-solver"];
const MODE_LABELS = {
	pentest: "渗透测试模式",
	"code-audit": "代码审计模式"
};
const DB_PATH = path.join(DSH_HOME, "redteam-results", "results.db");
const MAX_BODY = 5 * 1024 * 1024;

function hashFileInChunks(file) {
  const hash = crypto.createHash('sha256')
  const buffer = Buffer.allocUnsafe(1024 * 1024)
  const descriptor = fs.openSync(file, 'r')
  let bytes = 0
  try {
    let read
    while ((read = fs.readSync(descriptor, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, read))
      bytes += read
    }
  } finally {
    fs.closeSync(descriptor)
  }
  return { sha256: hash.digest('hex'), bytes }
}

function readFileRange(file, offset, limit) {
  const descriptor = fs.openSync(file, 'r')
  try {
    const stat = fs.fstatSync(descriptor)
    const start = Math.max(0, Math.min(stat.size, offset))
    const length = Math.max(0, Math.min(limit, stat.size - start))
    const buffer = Buffer.allocUnsafe(length)
    if (length) fs.readSync(descriptor, buffer, 0, length, start)
    return { buffer, totalBytes: stat.size, complete: start + length >= stat.size }
  } finally {
    fs.closeSync(descriptor)
  }
}

function attachFindingSourceKinds(st, sessionId, rows) {
  return (rows || []).map(row => {
    let sourceKind = row.sourceKind ?? row.presentation?.sourceKind
    if (sourceKind === undefined || sourceKind === null || String(sourceKind).trim() === '') {
      try { sourceKind = readFindingMeta(st, sessionId, row.id)?.source_kind } catch { sourceKind = '' }
    }
    return { ...row, sourceKind: normalizeSourceKind(sourceKind) }
  })
}

function nonPentestFilter(p = {}) {
  return {
    severity: String(p.severity ?? ''),
    status: String(p.status ?? ''),
    q: String(p.q ?? ''),
    from: String(p.from ?? ''),
    to: String(p.to ?? ''),
    delivery: String(p.delivery ?? 'all'),
  }
}

function nonPentestRevision(st, mode, scope, sessionId, filter) {
  const scopeKey = scope === 'all' ? 'all' : 'session'
  const sessions = scopeKey === 'all'
    ? st.db.prepare('SELECT DISTINCT session_id FROM findings WHERE mode=? ORDER BY session_id').all(mode)
      .map(row => String(row.session_id))
    : [String(sessionId || '')]
  const rows = []
  for (const sid of sessions) {
    for (const row of allFindings(st, sid, mode)) rows.push({ ...row, sessionId: sid })
  }
  rows.sort((left, right) => String(left.sessionId).localeCompare(String(right.sessionId))
    || String(left.id).localeCompare(String(right.id)))
  return crypto.createHash('sha256').update(JSON.stringify({
    mode, scope: scopeKey, sessionId: scopeKey === 'all' ? '' : String(sessionId || ''), filter, rows,
  })).digest('hex')
}

let store; // 进程级单句柄（DatabaseSync 同步 API，SQLite 自带串行化）
function theStore() {
	if (store === undefined) {
		const opened = openStore(DB_PATH);
		try { recoverInterruptedProjectRuns(opened); recoverCompetitionExecutions(opened); store = opened; }
		catch (error) { opened.close(); throw error; }
	}
	return store;
}

function findingWithProjectEvidence(store, sessionId, input, previous) {
  if (readTaskPolicy(store, sessionId)?.scenario !== 'project') return input;
  const run = activeProjectRun(store, sessionId);
  if (!run || run.state !== 'running' || !run.currentCheckId) return input;
  const currentRefs = projectObservationRefs(store, sessionId, run.runId, run.currentCheckId);
  if (!currentRefs.length) return input;
  let refs = input.evidenceRefs === undefined ? (previous?.evidenceRefs || []) : input.evidenceRefs;
  if (typeof refs === 'string') refs = JSON.parse(refs);
  if (!Array.isArray(refs)) throw new Error('evidenceRefs 需要数组');
  const merged = [...refs];
  for (const ref of currentRefs) if (!merged.some(item => item.kind === ref.kind && item.id === ref.id)) merged.push(ref);
  return { ...input, evidenceRefs: merged };
}

function projectActionSummary(action) {
  const textOrNull = value => typeof value === 'string' && value.length ? value : null;
  const reconciliation = action?.reconciliation && typeof action.reconciliation === 'object'
    ? {
        outcome: textOrNull(action.reconciliation.outcome),
        reason: textOrNull(action.reconciliation.reason),
        evidenceRefs: Array.isArray(action.reconciliation.evidenceRefs)
          ? action.reconciliation.evidenceRefs.map(value => String(value)).filter(Boolean)
          : [],
        at: textOrNull(action.reconciliation.at),
      }
    : null;
  return {
    actionId: textOrNull(action?.actionId),
    state: textOrNull(action?.executionState),
    method: textOrNull(action?.method),
    targetUrl: action?.targetUrl ? redactText(String(action.targetUrl)) : null,
    requestRef: textOrNull(action?.requestRef),
    pageRef: textOrNull(action?.pageRef),
    reconciliation,
  };
}

function latestExplicitUserText(agent) {
  try {
    const events = agent?.session?.events || []
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      if (event?.type !== 'user/message') continue
      const data = event.data || {}
      if (data.source?.kind !== 'user' || data.source?.form === 'snapshot') continue
      const content = Array.isArray(data.content) ? data.content : []
      return content.filter(item => item?.type === 'text').map(item => String(item.text || '')).join('\n')
    }
  } catch { /* session may be closing */ }
  return ''
}

const claimedRequestText = new WeakMap()

function runManagedEvidenceCommand(command, cwd, timeoutMs, signal) {
  return new Promise(resolve => {
    const stdout = []
    const stderr = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let timedOut = false
    let cancelled = false
    let settled = false
    let timer
    const child = process.platform === 'win32'
      ? spawn(command, { cwd, windowsHide: true, shell: process.env.ComSpec || 'cmd.exe', stdio: ['ignore', 'pipe', 'pipe'] })
      : spawn(command, { cwd, windowsHide: true, shell: process.env.SHELL || '/bin/sh', stdio: ['ignore', 'pipe', 'pipe'] })
    const stopChild = () => {
      if (!child.pid) return
      if (process.platform === 'win32') {
        spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', 'taskkill', '/PID', String(child.pid), '/T', '/F'],
          { windowsHide: true, timeout: 5000, encoding: 'utf8' })
      } else {
        try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* gone */ } }
      }
    }
    const collect = (target, chunk, stream) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
      const used = stream === 'stdout' ? stdoutBytes : stderrBytes
      const remaining = Math.max(0, 2 * 1024 * 1024 - used)
      if (remaining > 0) target.push(bytes.subarray(0, remaining))
      if (stream === 'stdout') stdoutBytes += Math.min(bytes.length, remaining)
      else stderrBytes += Math.min(bytes.length, remaining)
    }
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      resolve({
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8'),
        stdoutBytes, stderrBytes, timedOut, cancelled, ...value,
      })
    }
    const onAbort = () => { cancelled = true; stopChild() }
    child.stdout.on('data', chunk => collect(stdout, chunk, 'stdout'))
    child.stderr.on('data', chunk => collect(stderr, chunk, 'stderr'))
    child.once('error', error => finish({ outcome: 'failed', exitCode: null, error: error.message }))
    child.once('close', (code, terminatedBy) => finish({
      outcome: cancelled ? 'cancelled' : timedOut ? 'timeout' : code === 0 ? 'completed' : 'failed',
      exitCode: code, signal: terminatedBy,
    }))
    timer = setTimeout(() => { timedOut = true; stopChild() }, timeoutMs)
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

function saveFreeBrowserRecord(store, sessionId, kind, displayName, payload) {
  const safe = redactValue(payload);
  const id = 'free-' + kind + '-' + crypto.randomUUID();
  const record = {
    id,
    kind,
    source: 'host-free-browser',
    createdAt: new Date().toISOString(),
    payload: safe,
  };
  const original = Buffer.from(JSON.stringify(record));
  const digest = crypto.createHash('sha256').update(original).digest('hex');
  store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
    .run(sessionId, id, String(safe?.url || safe?.result?.url || ''), digest,
      JSON.stringify({ ...record, displayName, originalBase64: original.toString('base64'), bytes: original.length, digest, relativeRef: 'materials/' + id }));
  return id;
}

function saveHumanTakeoverObservation(store, sessionId, policy, page) {
  const safe = redactValue(page);
  const id = 'human-takeover-observation-' + crypto.randomUUID();
  const takeover = policy.manualTakeover || {};
  const record = {
    id,
    kind: 'human-takeover-observation',
    source: 'desktop-user-browser-takeover',
    scenario: policy.scenario,
    projectRunId: takeover.runId || null,
    controlRev: takeover.controlRev ?? null,
    observedAt: new Date().toISOString(),
    page: safe,
  };
  const original = Buffer.from(JSON.stringify(record));
  const digest = crypto.createHash('sha256').update(original).digest('hex');
  store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?)')
    .run(sessionId, id, String(safe?.url || ''), digest,
      JSON.stringify({ ...record, displayName: '人工操作后页面观察', originalBase64: original.toString('base64'),
        bytes: original.length, digest, relativeRef: 'materials/' + id }));
  return id;
}

function browserTakeoverView(browser) {
  if (!browser) return { available: false, open: false, identityRef: '', headless: null };
  return {
    available: !browser.closed,
    open: !browser.closed,
    identityRef: String(browser.identityRef || ''),
    headless: browser.headless === true,
  };
}

function setManualTakeover(store, sessionId, input, expectedPolicyRev) {
  const policy = readTaskPolicy(store, sessionId);
  if (!policy) throw new Error('任务尚未开始');
  if (expectedPolicyRev !== undefined && Number(expectedPolicyRev) !== policy.policyRev)
    throw new Error('任务状态已变化，请刷新后重试');
  if (policy.manualTakeover?.active) return policy;
  const manualTakeover = {
    active: true,
    startedAt: Date.now(),
    source: 'desktop-user',
    scenario: policy.scenario,
    runId: input.runId || null,
    controlRev: input.controlRev ?? null,
    identityRef: String(input.identityRef || ''),
  };
  return writeTaskPolicy(store, sessionId, { ...policy, manualTakeover }, 'manual-takeover-start',
    { runId: manualTakeover.runId, controlRev: manualTakeover.controlRev });
}

function clearManualTakeover(store, sessionId, observationRef) {
  const policy = readTaskPolicy(store, sessionId);
  if (!policy?.manualTakeover?.active) throw new Error('当前没有人工接管');
  const history = [...(policy.takeoverHistory || []), {
    ...policy.manualTakeover,
    endedAt: Date.now(),
    observationRef,
  }].slice(-20);
  const next = { ...policy, takeoverHistory: history };
  delete next.manualTakeover;
  if (next.blocker?.source === 'manual-takeover') delete next.blocker;
  delete next.turnEndedAt;
  if (!next.planComplete && !next.cancelled) delete next.finishedAt;
  return writeTaskPolicy(store, sessionId, next, 'manual-takeover-resume', {
    runId: policy.manualTakeover.runId,
    controlRev: policy.manualTakeover.controlRev,
    observationRef,
  });
}

//#region 通道与工具共用的业务逻辑

/** 一键验证的注入文案（用户消息；进入会话后由模型按模式验证纪律复核并回写状态）。 */
export function verifyMessage(finding) {
	const lines = [
		`复核「发现的问题」中的 #${finding.seq}：${finding.title}`,
		finding.mode === "ctf-solver"
			? `模块 ${finding.type || "（未填）"} ｜ 题目地址 ${finding.target || "（未填）"} ｜ 当前状态 ${finding.status} ｜ 证据等级 ${finding.evidenceLevel}`
			: finding.mode === "incident-response"
			? `等级 ${finding.severity} ｜ 主机 ${finding.target || "（未填）"} ｜ 当前状态 ${finding.status} ｜ 证据等级 ${finding.evidenceLevel}`
			: `等级 ${finding.severity} ｜ 目标 ${finding.target || "（未填）"} ｜ 当前状态 ${finding.status} ｜ 证据等级 ${finding.evidenceLevel}`
	];
	if (finding.poc) lines.push(`${finding.mode === "ctf-solver" ? "解题材料（脚本/过程）" : finding.mode === "incident-response" ? "取证过程 / 检测命令" : "复现材料"}：\n${finding.poc}`);
	if (finding.mode === 'pentest' && finding.reproduction) {
		try { lines.push('完整复现方法：\n' + renderReproduction(parseReproduction(finding.reproduction))); }
		catch { lines.push('结构化复现方法不完整，请核对原记录后补齐。'); }
	}
	if (finding.requestPkt) lines.push(`完整请求包：\n${finding.requestPkt}`);
	if (finding.responsePkt) lines.push(`关键响应：\n${finding.responsePkt}`);
	if (finding.baseline || finding.diffEvidence || finding.markerEcho) lines.push(`对照三件套：基线=${finding.baseline || "缺"} ｜ 差分=${finding.diffEvidence || "缺"} ｜ marker=${finding.markerEcho || "缺"}`);
	if (finding.impact) lines.push(`${finding.mode === "binary-analysis" ? "能力与危害" : "影响证明"}：${finding.impact}`);
	if (finding.chain) lines.push(`${finding.mode === "code-audit" ? "工人链" : finding.mode === "attack-defense" ? "获取路径（L<级>: 链级前缀照录）" : finding.mode === "binary-analysis" ? "还原/产出链" : finding.mode === "cloud-security" ? "路径链（入口→身份→权限→资源）" : finding.mode === "ctf-solver" ? "解题路径（怎么解的）" : finding.mode === "incident-response" ? "取证过程（怎么证实）" : "调用链（entry → sink）"}：${finding.chain}`);
	if (finding.mode === "code-audit" && finding.chainTracer) lines.push(`追踪员链：${finding.chainTracer}`);
	if (finding.evidence) lines.push(`证据引用：${finding.evidence}`);
	if (finding.timelineAt) lines.push(`攻击时间：${finding.timelineAt}`);
	if (finding.entry || finding.identity || finding.permission || finding.resource) lines.push(`攻击路径四要素：入口=${finding.entry || "缺"} ｜ 身份=${finding.identity || "缺"} ｜ 权限=${finding.permission || "缺"} ｜ 资源=${finding.resource || "缺"}`);
	const statusGuide = finding.mode === "code-audit"
		? ["请按代审自动验证纪律核对（双链一致/扫描对账）；自动验证成立可单独回写 verified，只有确实开展独立复核时才成对填写 secondRating+secondRatingNote。依据如下：",
			"- 静态审计：复核通过只能回写 code-reviewed（代码侧已复核）——代码级推理不得标 verified；",
			"- verified 仅限动态验证成功：EXP 本地复现真实生效，或在线授权环境实测 L1 通过；",
			"- 动态审计复现不成立 → false-positive；验证未完成/环境性失败保持 pending。"].join("\n")
		: finding.mode === "attack-defense"
		? ["请按攻防评估自动验证纪律核对（确定性信号按战果类型择一：对照文件字节一致 / victim 侧标记数据被读到 / OOB 回调命中；入口/注入类战果仍用对照三件套：基线/差分/marker 逐字回显）；自动验证成立可单独回写 verified，独立复核不是前置。依据如下：",
			"- verified=战果真实有效（上述信号至少其一成立，L 链级如实）；",
			"- 验证未完成或环境性失败（目标不可达/WAF 拦截/超时）→ 保持 pending，不得因此判 false-positive；",
			"- false-positive=复核后确认战果不成立或误记；",
			"- fixed=已交付（仅当此前已 verified）。"].join("\n")
		: finding.mode === "binary-analysis"
		? ["请按二进制分析自动验证纪律核对（静态优先：重读关键反汇编段/重跑分析脚本比对一致性；动态验证仅在必要时建议用户指定干净隔离 VM）；自动验证成立可单独回写 verified，独立复核不是前置。依据如下：",
			"- verified=已定论（字节/指令级证据支撑，结论可独立复核复现）；",
			"- suspect=疑似（静态线索成立但未到定论强度，或还原三验未全过）——合法中间态，不强行升格；",
			"- pending=分析中（复核未完成或需补充证据）；",
			"- 复核推翻原结论 → 更新 description/chain 如实记录矛盾证据，不删行。"].join("\n")
		: finding.mode === "cloud-security"
		? ["请按云安全攻防自动验证纪律核对（云 API 响应+策略文档+权限清单至少其二；只读 Describe/Get/List 优先并核对入口/身份/权限/资源）；自动验证成立可单独回写 verified，独立复核不是前置。依据如下：",
			"- verified=已证实（路径可到达性有真实云证据支撑，四要素无悬空）；",
			"- 验证未完成或环境性失败（API 不可达/权限不足/限速）→ 保持 pending，不得因此判 false-positive；",
			"- false-positive=复核后确认路径不成立或误判；",
			"- fixed=已修复（仅当此前已 verified、修复后复测不成功才可标记）。"].join("\n")
		: finding.mode === "ctf-solver"
		? ["请按 CTF 解题自动验证纪律核对（flag 原文+平台回执/得分变动+解题脚本可重放，至少其二可追溯；web 题可附请求-响应对）；自动验证成立可单独回写 verified，独立复核不是前置。依据如下：",
			"- verified=已解（flag 已提交且平台确认得分，证据可追溯）；",
			"- stuck=卡点（思路断/技术堵点/环境问题）——写明卡在哪一步、已试过什么；",
			"- pending=未解（尚未出 flag 或验证未完成）；",
			"- 复核推翻原结论（flag 无效/非本题 flag）→ 如实更新 description 与验证记录，不删行。"].join("\n")
		: finding.mode === "incident-response"
		? ["请按应急溯源自动验证纪律核对（日志/样本/时间戳/网络记录多源一致，时间线逐节点闭合；单条日志不构成结论）；自动验证成立可单独回写 verified，独立复核不是前置。依据如下：",
			"- verified=已证实（多源证据交叉确凿，证据编号可追溯）；",
			"- code-reviewed=复核通过（证据链形式复核完成，未到已证实强度不升格）；",
			"- 复核未完成或证据不足（日志缺失/时间窗未定）→ 保持 pending；",
			"- false-positive=排除（误报或与失陷无关的正常业务现象）；",
			"- fixed=已处置（处置清单执行完成并复测无再生即标——与渗透「修复后复测不成功」语义不同）；",
			"- 复核推翻原结论 → 如实更新 description 与验证记录，不删行。"].join("\n")
		: ["请按本模式自动验证纪律核对（渗透模式=对照三件套：基线/差分/marker 逐字回显）；自动验证成立可单独回写 verified，独立复核不是前置。依据如下：",
			"- verified=验证完成且真实可再复现；",
			"- suspect=疑似未定论（静态线索/侧信道现象成立，但影响链未闭环或复核只能部分复现）——合法中间态，报告按未验证项处理；",
			"- 验证未完成或环境性失败（WAF 拦截/目标不可达/超时）→ 保持 pending，不得因此判 suspect/false-positive；",
			"- false-positive=验证后确认漏洞不存在或误判；",
			"- fixed=仅当此前已 verified 真实存在、用户修复后本次复测不成功才可标记（须有本次复测记录）。"].join("\n");
	lines.push(statusGuide);
	lines.push(`回写工具：redteam_finding_update（sessionId=${finding.sessionId || "当前会话"}，id=${finding.id || "当前记录"}）。`);
	return lines.join("\n");
}

const FINDING_POLICY_MODES = new Set([
	"pentest", "code-audit", "redteam", "attack-defense", "cloud-security", "incident-response",
]);
const FINDING_POLICY_SEVERITIES = new Set(["medium", "high", "critical"]);
const WEAK_FINDING_RE = /(^|[^a-z])(tls|ssl|cors|hsts|csp|x-frame-options|security headers?|missing headers?|clickjacking|banner|version disclosure|information disclosure|info disclosure|self-xss|open redirect|rate limit|cookie flags?)([^a-z]|$)/i;

/**
 * Model-facing admission policy: only medium/high/critical findings enter the
 * result ledger. Weak configuration findings need a real chain plus impact or
 * PoC; a header checklist or scanner note is not enough.
 */
export function findingAdmissionError(mode, args = {}) {
	if (!FINDING_POLICY_MODES.has(String(mode || ""))) return "";
	const severity = String(args.severity || "").toLowerCase();
	if (!FINDING_POLICY_SEVERITIES.has(severity)) {
		return "成果等级只接收 medium / high / critical；low / info 不进入成果库。请继续利用链验证，或不要登记。";
	}
	const text = [args.title, args.type, args.summary, args.description, args.impact, args.chain, args.note]
		.filter(Boolean).join(" ");
	if (!WEAK_FINDING_RE.test(text)) return "";
	const chain = String(args.chain || "").trim();
	const impact = String(args.impact || "").trim();
	const poc = String(args.poc || "").trim();
	if (!chain || (!impact && !poc)) {
		return "该条属于 TLS/CORS/安全头/信息泄露等弱配置项，默认不接收。确有利用链时，请补齐 chain（入口→影响）与 impact 或 PoC 后重新登记；否则不要写入成果。";
	}
	return "";
}

function sessionOf(ctx, exec) {
	const agent = exec?.agent;
	const id = agent?.session?.id;
	if (!id) return undefined;
	let preset = presetOfSession(agent?.session, ctx);
	if (!preset) {
		try { preset = ctx.agentPresets?.composedPreset?.(agent.ctx); } catch { /* 组合未就绪 */ }
	}
	return { id: String(id), mode: MODES.includes(preset) ? preset : "" };
}

function presetOfSession(session, ctx) {
	let preset = '';
	if (session && ctx) {
		try {
			const projected = ctx.agentPresets?.presetForSession?.(session)
				?? ctx.sessionProjections?.snapshot?.(session)?.values?.agentPreset;
			if (typeof projected === 'string' && projected) preset = projected;
		} catch { /* projection unavailable: fall back to session metadata */ }
	}
	if (!preset) preset = session?.mode || session?.header?.agentPreset || '';
	return typeof preset === 'string' ? preset : '';
}

function sessionBlankState(session) {
  try {
    const snapshot = typeof session?.getSnapshot === 'function' ? session.getSnapshot() : session?.session?.getSnapshot?.() ?? session;
    if (typeof snapshot?.blank === 'boolean') return snapshot.blank;
    if (typeof session?.blank === 'boolean') return session.blank;
    const metadata = snapshot?.projectionValues?.sessionListMetadata
      ?? session?.projectionValues?.sessionListMetadata;
    if (typeof metadata?.blank === 'boolean') return metadata.blank;
  } catch { /* host snapshot unavailable */ }
  return null;
}

/**
 * 成果归属按“当前选中的方法”修正：宿主目前只暴露 pentest 预设，
 * 用户点“审查一段代码”后选中的是 code-review（mode=code-audit）。
 * 如果仍按 session.mode 记账，代码审计成果会落到渗透测试页。
 */
export function findingModeOf(store, session) {
  if (!session) return '';
  if (session.mode !== 'pentest') return session.mode;
  try {
    const workflow = selectedWorkflow(store, session.id, session.mode, { fallback: false });
    if (workflow && workflow.mode === 'code-audit') return 'code-audit';
  } catch { /* 选择表不可读时退回宿主模式 */ }
  return session.mode;
}

// A purpose task owns a bounded child policy but reads the parent task's
// evidence snapshot. Only the parent recorded at admission is readable, and
// the parent round must still match, so a stale child cannot read a new round.
export function purposeReadSessionId(store, session) {
	const own = readTaskPolicy(store, session.id);
	if (own?.purposeTask !== true || !own.parentSession) return session.id;
	const parent = readTaskPolicy(store, String(own.parentSession));
	if (!parent) throw new Error('父任务不存在或已归档，不能读取复核资料');
	if (own.parentRound !== parent.startedAt) throw new Error('父任务轮次已变化，请重新派发复核或报告');
	return String(own.parentSession);
}
export function findingReadView(store, sessionId, args = {}) {
  const offset = args.id ? (args.read ?? args.offset ?? 0) : (args.offset ?? 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('发现读取偏移必须是非负整数');
  if (!args.id) {
    if (args.read !== undefined) throw new Error('发现详情分段需要id');
    const rows = store.db.prepare("SELECT id,substr(title,1,60) AS title,status,severity,substr(target,1,80) AS target FROM findings WHERE session_id=? AND mode='pentest' ORDER BY seq DESC LIMIT 10 OFFSET ?").all(sessionId, offset);
    const total = store.db.prepare("SELECT count(*) AS n FROM findings WHERE session_id=? AND mode='pentest'").get(sessionId).n;
    const index = { rows, total, nextOffset: offset + rows.length < total ? offset + rows.length : null };
    return { ...index, text: JSON.stringify(index) };
  }
  const finding = getFinding(store, sessionId, args.id);
  if (!finding || finding.mode !== 'pentest') throw new Error('发现不存在于当前可读任务');
  const content = Buffer.from(JSON.stringify(finding, null, 2));
  if (offset > content.length) throw new Error('发现读取偏移超过正文');
  let end = Math.min(content.length, offset + 6000), text;
  for (let trim = 0; trim < 4; trim++) {
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(content.subarray(offset, end)); break; }
    catch { end--; }
  }
  if (text === undefined) throw new Error('读取偏移落在字符中间，请使用上次返回的nextOffset');
  const nextOffset = end < content.length ? end : null;
  return { id: args.id, offset, nextOffset, totalBytes: content.length,
    text: `发现 ${args.id}；正文UTF-8字节 ${offset}–${end}/${content.length}；nextOffset=${nextOffset}\n` + text };
}

function resolveAgents(ctx) {
	try { return ctx.get("agents"); } catch { /* 该 fiber 未声明 agents */ }
	try { return ctx.agents; } catch { /* 同上 */ }
	return undefined;
}

//#endregion

//#region HTTP 通道（自注册路由 + 同源信任栅栏）

function hostOf(headers) {
	const h = headers?.host;
	return typeof h === "string" ? h : "";
}

function isLoopbackHostname(hostname) {
	if (hostname === "localhost" || hostname === "[::1]") return true;
	const parts = hostname.split(".");
	return parts.length === 4 && parts[0] === "127" && parts.every((p) => /^\d{1,3}$/.test(p) && Number(p) <= 255);
}

/** 同源信任栅栏：Host 是本机/受信授权，且 Origin（浏览器跨站标记）与 Host 同源。 */
export function isTrustedRequest(req, trustedHosts) {
	const host = hostOf(req.headers);
	if (host === "") return false;
	let hostUrl;
	try { hostUrl = new URL(`http://${host}`); } catch { return false; }
	const okHost = isLoopbackHostname(hostUrl.hostname) || (trustedHosts ?? []).some((t) => {
		try { return new URL(`http://${t}`).hostname === hostUrl.hostname; } catch { return false; }
	});
	if (!okHost) return false;
	const origin = req.headers?.origin;
	if (typeof origin === "string" && origin !== "null") {
		try {
			const originUrl = new URL(origin);
			if (originUrl.host !== hostUrl.host) return false; // 含端口：本机他端口页面的 Origin 不放行
		} catch { return false; }
	}
	return true;
}

function readBody(req) {
	return new Promise((resolve, reject) => {
		let size = 0;
		const chunks = [];
		req.on("data", (c) => {
			size += c.length;
			if (size > MAX_BODY) { reject(new Error("body too large")); req.destroy(); return; }
			chunks.push(c);
		});
		req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
		req.on("error", reject);
	});
}

function methodAction(st, args, actor) {
  const parse = () => typeof args.document === 'string' ? JSON.parse(args.document) : args.document;
  if (args.action === 'list') return listMethodPackages(st, args.offset ?? 0);
  if (args.action === 'detail') return { ...readMethodPackage(st, args.digest), ...methodPackageState(st, args.digest) };
  if (args.action === 'active') return { method: activeMethodPackage(st, args.id) };
  if (args.action === 'stage') return stageMethodPackage(st, parse());
  if (args.action === 'review' || args.action === 'verify') return recordMethodReview(st, args.digest, args.action === 'review' ? 'review' : 'verification', parse(), actor);
  if (args.action === 'activate' || args.action === 'rollback') return activateMethodPackage(st, args.digest, args.expectedDigest, actor, args.action === 'rollback');
  throw new Error('invalid method action');
}

/**
 * 错误里的「可恢复操作」（v6 第 9.3 节）：返回错误时同时告诉调用方下一步能做什么，
 * 而不是只丢一句报错。code 缺失时给通用提示，并建议把 requestId 一并反馈。
 */
function recoverableHint(code) {
  const value = String(code || '');
  if (/-conflict$/.test(value) || value === 'work-lease-held') return '现状和你手上的版本对不上：刷新后重试，本地未提交的内容仍保留。';
  if (/csrf/.test(value)) return '令牌可能已过期：关闭并重新打开面板后再试。';
  if (/untrusted-host/.test(value)) return '只允许本机同源页面调用：重新打开 Saker 面板后再试。';
  if (/method-not-allowed/.test(value)) return '这是客户端内部接口；重新打开面板会重新发起正确的请求。';
  if (/not-found|missing/.test(value)) return '检查端点和参数名；可用端点见插件 README。';
  return '按提示修正后重试；若持续失败，把 requestId 一并反馈。';
}

/**
 * v6 第 9.3 节统一返回契约：保留旧顶层字段（旧客户端继续可用），
 * 同时补 data / revision / requestId。没有版本号的端点返回 revision: null，
 * 不拿别的修订号冒充。
 */
export function contractEnvelope(body, requestId) {
  const id = requestId === undefined ? 'rtr-' + crypto.randomUUID() : String(requestId);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: String(body ?? ''), revision: null, requestId: id };
  }
  const { ok: okValue, data: explicitData, revision: explicitRevision, requestId: _requestId, ...legacy } = body;
  const ok = okValue !== false;
  const revision = explicitRevision === undefined ? null : explicitRevision;
  if (!ok) return { ...legacy, ok: false, revision, requestId: id };
  return { ...legacy, ok: true, data: explicitData === undefined ? legacy : explicitData, revision, requestId: id };
}

/**
 * 本次模型输入分项（v6 第 6.3 节）：读当前会话最近一次装配的事件，拆成六类字节数，
 * 并把**已遮蔽**的原始记录写进私有目录（<home>/saker-diagnostics/），不随公开内容发布。
 */
function requestDiagnosticsView(session, sessionId) {
  // 先只取当前 surface（本次仍可见的消息）；request/header 不是 surface 事件，
  // 单独从完整日志里取最近一条工具定义。不能把完整日志的所有旧消息都累加成本次输入。
  let events = [];
  if (session?.surface && typeof session.eventAt === 'function') {
    for (const seq of session.surface.nodes || []) {
      try { events.push(session.eventAt(seq)); } catch { /* 坏节点隔离，不拖垮整页 */ }
    }
  }
  let toolEvent = null;
  if (typeof session?.snapshotEvents === 'function') {
    try {
      const all = [...session.snapshotEvents()];
      for (let i = all.length - 1; i >= 0; i--) if (all[i]?.type === 'request/header') { toolEvent = all[i]; break; }
      if (!events.length) events = all; // surface 不可用时才退回完整日志，并保留这一限制。
    } catch { /* 读取失败不编造 */ }
  }
  if (toolEvent && !events.includes(toolEvent)) events.push(toolEvent);
  const breakdown = breakdownFromEvents(events);
  let rawPath = '';
  let previous = null, history = [];
  const capturedAt = new Date().toISOString();
  try {
    const dir = path.join(DSH_HOME, 'saker-diagnostics');
    fs.mkdirSync(dir, { recursive: true });
    rawPath = path.join(dir, String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_') + '.json');
    // 上下文增长（v6 第 10.5 节）：读上一次记录做逐项差，再把本次追加进最多 20 条的历史。
    try {
      const existing = JSON.parse(fs.readFileSync(rawPath, 'utf8'));
      if (existing && existing.breakdown) previous = existing.breakdown;
      else if (existing && Array.isArray(existing.history) && existing.history.length) previous = existing.history[existing.history.length - 1].breakdown;
      if (existing && Array.isArray(existing.history)) history = existing.history.slice(-19);
    } catch { /* 首次诊断或旧文件损坏：没有上一次基线，不编造 */ }
    history.push({ at: capturedAt, breakdown });
    fs.writeFileSync(rawPath, JSON.stringify({ sessionId, at: capturedAt, breakdown, history, events: maskedRecord(events) }, null, 1), 'utf8');
  } catch { rawPath = ''; }
  return { ...breakdown, at: capturedAt, previous, delta: diagnosticsDelta(previous, breakdown), rawPath,
    note: '按实际装配的事件分项计量；单位是 UTF-8 字节（当前没有可用的 token 计量器，不冒充精确 token）。'
      + '敏感字段已遮蔽，原始记录在私有目录。' };
}

function settingsHost(ctx) {
  const workers = hostWorkerLimitInfo(ctx);
  return {
    maxWorkers: workers.limit,
    workersKnown: workers.known,
    workersReason: workers.reason,
    maxWorkersRaw: workers.raw,
    modelAdmission: modelAdmissions.get(ctx)?.available !== false,
    tokens: modelTokenBudgetAvailable(ctx),
  };
}

const STOP_SOURCE_LABELS = Object.freeze({
  'host-user-stop': '官方停止',
  'native-user-stop': '官方停止',
  'desktop-user-stop': '用户停止',
  'desktop-user': '用户停止',
  'plugin-stop': '插件停止',
  'host-rejected': '宿主拒绝',
  'restart-reconcile': '插件停止',
  'manual-takeover': '插件停止',
  'host-turn-end-failure': '插件停止',
});
const STOP_BLOCK_SOURCES = new Set(['host-user-stop', 'native-user-stop', 'host-rejected', 'plugin-stop',
  'restart-reconcile', 'manual-takeover', 'host-turn-end-failure']);
function taskStopState(policy, { agent, workers, now = Date.now() } = {}) {
  if (!policy) return { requested: false, pending: false, confirmed: false, state: 'none', label: '', source: '', sourceLabel: '' };
  const blockerSource = String(policy.blocker?.source || '');
  const officialStop = blockerSource === 'host-user-stop' || blockerSource === 'native-user-stop';
  const request = policy.stopRequest && typeof policy.stopRequest === 'object' ? policy.stopRequest : null;
  const requested = policy.cancelled === true || officialStop || STOP_BLOCK_SOURCES.has(blockerSource);
  if (!requested) return { requested: false, pending: false, confirmed: false, state: 'none', label: '', source: '', sourceLabel: '' };
  const agentRunning = agent?.status === 'running';
  const activeWorkers = Math.max(0, Number(workers?.active || 0));
  const cancelUnconfirmed = request?.agentCancel === 'unavailable' || request?.agentCancel === 'failed'
    || policy.stopUnconfirmed === true;
  const busy = agentRunning || activeWorkers > 0;
  const requestedAt = Number(request?.at || policy.blocker?.recordedAt || policy.finishedAt
    || policy.startedAt || 0) || null;
  const waited = requestedAt === null ? 0 : Math.max(0, now - requestedAt);
  const confirmed = !busy;
  const unconfirmed = busy && (cancelUnconfirmed || waited >= 5000);
  const source = officialStop ? 'host-user-stop'
    : (request?.source || (STOP_BLOCK_SOURCES.has(blockerSource) ? blockerSource
      : (policy.cancelled ? 'desktop-user-stop' : 'plugin-stop')));
  const confirmedAt = Number(policy.stopConfirmedAt) || null;
  return {
    requested: true,
    pending: !confirmed,
    confirmed,
    state: confirmed ? 'stopped' : unconfirmed ? 'unconfirmed' : 'stopping',
    label: confirmed ? '已停止' : unconfirmed ? '停止待确认' : '正在停止…',
    source,
    sourceLabel: STOP_SOURCE_LABELS[source] || '停止',
    requestedAt,
    confirmedAt: confirmed ? confirmedAt : null,
    agentRunning,
    activeWorkers,
    lastActivityAt: confirmed ? confirmedAt : null,
  };
}

const legacyKnowledgeIndexed = new Set();
const migratedKnowledgeProjects = new Set();
function legacyKnowledgeRevision(store, sessionId) {
  const row = store.db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(k.revision),0) AS revisions,
    COALESCE(MAX(k.updated_at),'') AS latest FROM competition_knowledge k
    WHERE k.session_id=? AND COALESCE(json_extract(k.record,'$.hidden'),0)=0
    AND k.revision=(SELECT MAX(k2.revision) FROM competition_knowledge k2
      WHERE k2.session_id=k.session_id AND k2.source_id=k.source_id
      AND COALESCE(json_extract(k2.record,'$.hidden'),0)=0)`).get(sessionId);
  return [Number(row?.count) || 0, Number(row?.revisions) || 0, String(row?.latest || '')].join(':');
}
function legacyKnowledgeKey(store, rootSession, projectKey) {
  return [rootSession, projectKey, legacyKnowledgeRevision(store, rootSession)].join('\0');
}
function ensureKnowledgeProjectMigrated(store, rootSession, projectKey) {
  if (!rootSession || !projectKey || rootSession === projectKey) return { updated: 0, merged: 0, conflicts: 0 };
  const key = rootSession + '\0' + projectKey;
  if (migratedKnowledgeProjects.has(key)) return null;
  const result = migrateKnowledgeProject(rootSession, projectKey);
  migratedKnowledgeProjects.add(key);
  return result;
}
function knowledgeScope(store, sessionId, ctx, { migrate = false } = {}) {
  const id = String(sessionId || '');
  const root = sceneRootSession(store, id) || id;
  let session;
  try {
    const sessions = ctx?.sessions || ctx?.get?.('sessions');
    session = sessions?.get?.(root) || sessions?.get?.(id);
  } catch { /* session lookup is optional for direct store tests */ }
  const identity = session?.workspaceId || session?.projectId || session?.cwd
    || session?.header?.workspaceId || session?.header?.projectId || session?.header?.cwd
    || session?.projectionValues?.workspaceId || session?.projectionValues?.cwd;
  const projectKey = identity ? 'workspace:' + crypto.createHash('sha256').update(String(identity)).digest('hex').slice(0, 32) : root;
  if (migrate) ensureKnowledgeProjectMigrated(store, root, projectKey);
  return { rootSession: root, projectKey };
}
function knowledgeProjectKey(store, sessionId, ctx, options = { migrate: true }) {
  return knowledgeScope(store, sessionId, ctx, options).projectKey;
}

function scopeResolveQuery(ctx, store, payload = {}) {
  const context = payload.context || {};
  const entrySessionId = String(context.entrySessionId || context.sessionId || payload.entrySessionId || '');
  const workspaceId = String(context.workspaceId || payload.workspaceId || '');
  let sessions = null;
  try { sessions = ctx.get?.('sessions') || ctx.sessions; } catch { sessions = null; }
  const session = entrySessionId ? sessions?.get?.(entrySessionId) : null;
  let workspaceAccessible = false;
  if (workspaceId) {
    try {
      const workspaces = ctx.get?.('workspaces') || null;
      workspaceAccessible = !!workspaces?.get?.(workspaceId);
    } catch { workspaceAccessible = false; }
  }
  const rootSession = sceneRootSession(store, entrySessionId) || entrySessionId;
  const projectKey = knowledgeScope(store, entrySessionId, ctx, { migrate: false }).projectKey;
  let rootProjectKey = '';
  try {
    rootProjectKey = String(store.db.prepare(
      'SELECT project_key FROM saker_business_roots WHERE root_id=? OR host_root_session=? ORDER BY updated_at DESC LIMIT 1',
    ).get(rootSession, rootSession)?.project_key || '');
  } catch { /* older stores may not have the root table yet */ }
  const data = resolveScopeDescriptor({
    entrySessionId,
    workspaceId,
    session,
    rootSession,
    projectKey,
    rootProjectKey,
    workspaceAccessible,
    cwd: sessionWorkingDirectory(ctx, session, ''),
  });
  return {
    ok: true,
    data,
    sourceRevision: data.scopeRevision,
    revisionVector: { saker: data.scopeRevision },
    updatedAt: new Date().toISOString(),
    stale: false,
    page: { nextCursor: null, hasMore: false, total: 1, totalKnown: true },
    capabilities: {},
    notices: data.classification === 'legacy-unassigned'
      ? [{ kind: 'legacy-unassigned', message: '历史任务的项目归属无法确认，只在显式历史列表中展示。' }]
      : [],
  };
}

function assertWorkbenchEntryScope(ctx, store, payload = {}) {
  const context = payload.context || {};
  const entrySessionId = String(context.entrySessionId || context.sessionId || '');
  if (!entrySessionId) return undefined;
  let sessions = null;
  try { sessions = ctx.get?.('sessions') || ctx.sessions; } catch { sessions = null; }
  const session = sessions?.get?.(entrySessionId);
  // Business-root UUIDs are not Host sessions. Only enforce when the supplied
  // entry is a real Host session; otherwise keep the existing root route.
  if (!session) return undefined;
  const projectKey = knowledgeScope(store, entrySessionId, ctx, { migrate: false }).projectKey;
  const rootSession = sceneRootSession(store, entrySessionId) || entrySessionId;
  let rootProjectKey = '';
  try {
    rootProjectKey = String(store.db.prepare(
      'SELECT project_key FROM saker_business_roots WHERE root_id=? OR host_root_session=? ORDER BY updated_at DESC LIMIT 1',
    ).get(rootSession, rootSession)?.project_key || '');
  } catch { rootProjectKey = ''; }
  const descriptor = resolveScopeDescriptor({
    entrySessionId,
    session,
    rootSession,
    projectKey,
    rootProjectKey,
    cwd: sessionWorkingDirectory(ctx, session, ''),
  });
  const expected = String(context.scopeRevision || '');
  if (expected && expected !== descriptor.scopeRevision) {
    throw scopeError('项目范围已变化，请刷新后重试');
  }
  const rootId = String(context.rootId || '');
  if (!rootId) return;
  let targetRootProjectKey = '';
  try {
    targetRootProjectKey = String(store.db.prepare(
      'SELECT project_key FROM saker_business_roots WHERE root_id=? OR host_root_session=? ORDER BY updated_at DESC LIMIT 1',
    ).get(rootId, rootId)?.project_key || '');
  } catch { targetRootProjectKey = ''; }
  if (!targetRootProjectKey && sessions?.get?.(rootId)) {
    try { targetRootProjectKey = knowledgeScope(store, rootId, ctx, { migrate: false }).projectKey; } catch { targetRootProjectKey = ''; }
  }
  if (targetRootProjectKey && targetRootProjectKey !== descriptor.projectKey) {
    throw scopeError('该记录不属于当前项目');
  }
  return descriptor;
}

async function assertDomainEntryScope(ctx, store, endpoint, payload = {}) {
  if (!/^(?:curation|knowledge|account)\./.test(String(endpoint || ''))) return;
  let sessions = null;
  try { sessions = ctx.get?.('sessions') || ctx.sessions; } catch { sessions = null; }
  // Minimal test hosts and pure dispatch fixtures may not mount the Host
  // session service. Production Desktop always does; when it is absent there is
  // no session authority to validate against, so keep the existing handler.
  if (typeof sessions?.get !== 'function') return;
  const context = payload.context || {};
  const sessionId = String(payload.sessionId || context.sessionId || '');
  // Cold persisted sessions are validated by the domain handler's own
  // readPentestSession() lease. This scope gate only adds project checks when a
  // live Host session is available; it must not consume a second lease.
  const live = sessionId ? sessions.get(sessionId) : null;
  if (sessionId && !live) return;
  if (!sessionId || !sessionWorkspaceIdentity(live)) return;
  const resolved = scopeResolveQuery(ctx, store, {
    context: { sessionId, workspaceId: payload.workspaceId || context.workspaceId },
  }).data;
  if (payload.projectKey && String(payload.projectKey) !== resolved.projectKey) {
    throw scopeError('该记录不属于当前项目');
  }
  if (payload.workspaceKey && String(payload.workspaceKey) !== resolved.workspaceKey) {
    throw scopeError('工作区不属于当前会话');
  }
  if (payload.scopeRevision && String(payload.scopeRevision) !== resolved.scopeRevision) {
    throw scopeError('项目范围已变化，请刷新后重试');
  }
}
function referenceKnowledgeState(store, sessionId) {
  const scene = readSceneContext(store, sessionId);
  return settingsView(store, sessionId, { sceneId: scene?.sceneId }).effective.knowledge;
}
function webService(ctx) {
  try { return ctx.web || ctx.get?.('web') || null; } catch { return null; }
}
function referenceAdapters(ctx, store, sessionId) {
  const { projectKey, rootSession } = knowledgeScope(store, sessionId, ctx, { migrate: false });
  const projectMigrationKey = rootSession + '\0' + projectKey;
  const migrateProject = rootSession !== projectKey && !migratedKnowledgeProjects.has(projectMigrationKey);
  const legacyKey = legacyKnowledgeKey(store, rootSession, projectKey);
  const migrateLegacy = !legacyKnowledgeIndexed.has(legacyKey);
  const web = webService(ctx);
  function runWorkerSearch(request, signal) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL('./knowledge-search-worker.js', import.meta.url), {
        workerData: { projectKey, sourceSessionId: rootSession, request, storePath: store.dbPath || '',
          migrateProject, migrateLegacy },
      });
      let done = false;
      const finish = (error, value) => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve(value);
      };
      const onAbort = () => { try { worker.terminate(); } catch { /* already gone */ }
        finish(Object.assign(new Error('local knowledge search cancelled'), { code: 'cancelled' })); };
      signal?.addEventListener('abort', onAbort, { once: true });
      worker.once('message', message => {
        if (message?.ok) {
          if (message.projectMigrated) migratedKnowledgeProjects.add(projectMigrationKey);
          if (message.legacyMigrated) legacyKnowledgeIndexed.add(legacyKey);
          finish(null, { ...message.result, workerSearch: true });
        }
        else finish(new Error(message?.error || 'local knowledge search failed'));
        try { worker.terminate(); } catch { /* exiting */ }
      });
      worker.once('error', error => finish(error));
      worker.once('exit', code => { if (!done) finish(new Error('local knowledge search worker exited ' + code)); });
    });
  }
  return {
    projectKey,
    localSearch(request, signal) {
      if (store.dbPath && store.dbPath !== ':memory:') return runWorkerSearch(request, signal).catch(error => {
        throw Object.assign(new Error('本地资料检索暂时不可用，请重试：' + String(error?.message || error)),
          { code: signal?.aborted ? 'cancelled' : 'index_unavailable' });
      });
      if (migrateProject) {
        ensureKnowledgeProjectMigrated(store, rootSession, projectKey);
      }
      if (migrateLegacy) {
        try {
          const legacyImport = importLegacyCompetitionKnowledge(store, rootSession, { destinationProjectKey: projectKey });
          if (!legacyImport.failed) legacyKnowledgeIndexed.add(legacyKey);
        } catch { /* the legacy table remains visible to the caller */ }
      }
      const current = searchKnowledgeIndex(projectKey, request);
      const usableCurrent = {
        ...current,
        rows: (current.rows || []).filter(row => row.lifecycle?.usable !== false),
      };
      let legacy = null;
      try { legacy = searchLegacyKnowledge(request.query, request); } catch { legacy = null; }
      return mergeKnowledgeSearch(usableCurrent, legacy);
    },
    webSearch(request, signal) {
      if (!web || typeof web.search !== 'function') throw new Error('宿主 web 搜索服务不可用');
      return web.search(request, signal);
    },
    webFetch(request, signal) {
      if (!web || typeof web.fetch !== 'function') throw new Error('宿主网页抓取服务不可用');
      return web.fetch(request, signal);
    },
  };
}
export async function referenceSearchForSession(ctx, store, sessionId, input, signal) {
  const knowledge = referenceKnowledgeState(store, sessionId);
  if (knowledge.enabled !== true) {
    recordKnowledgeAccess(store, sessionId, { channel: 'model', kind: 'search', outcome: 'blocked',
      detail: knowledge.corrupt ? 'corrupt' : knowledge.needsConfirmation ? 'unconfirmed' : 'knowledge_disabled' });
    return { ok: false, code: 'knowledge_disabled', status: 'disabled',
      error: '本会话知识查询已关闭', text: JSON.stringify({ ok: false, code: 'knowledge_disabled', error: '本会话知识查询已关闭' }) };
  }
  const adapters = referenceAdapters(ctx, store, sessionId);
  let result;
  try {
    result = await runReferenceSearch(adapters, {
      projectKey: adapters.projectKey,
      strategy: knowledge.strategy,
      query: input.query,
      limit: input.limit,
      cursor: input.cursor,
      product: input.product,
      version: input.version,
      fallbackReason: input.fallbackReason,
    }, signal);
  } catch (error) {
    recordKnowledgeAccess(store, sessionId, { channel: 'model', kind: 'search',
      outcome: signal?.aborted ? 'cancelled' : 'error', detail: 'search-failed' });
    throw error;
  }
  const latest = referenceKnowledgeState(store, sessionId);
  if (latest.enabled !== true || latest.revision !== knowledge.revision) {
    recordKnowledgeAccess(store, sessionId, { channel: 'model', kind: 'search', outcome: 'cancelled',
      detail: 'permission-changed' });
    return { ok: false, code: 'cancelled', status: 'cancelled',
      error: '知识查询已在执行中关闭或改变；迟到结果未交付',
      text: JSON.stringify({ ok: false, code: 'cancelled', error: '知识查询已在执行中关闭或改变；迟到结果未交付' }) };
  }
  recordKnowledgeAccess(store, sessionId, { channel: 'model', kind: 'search', outcome: 'returned',
    detail: 'search' });
  return { ...result, text: JSON.stringify(result) };
}
export async function referenceReadForSession(ctx, store, sessionId, input, signal) {
  const knowledge = referenceKnowledgeState(store, sessionId);
  if (knowledge.enabled !== true) {
    recordKnowledgeAccess(store, sessionId, { channel: 'model', kind: 'read', outcome: 'blocked',
      detail: knowledge.corrupt ? 'corrupt' : knowledge.needsConfirmation ? 'unconfirmed' : 'knowledge_disabled' });
    return { ok: false, code: 'knowledge_disabled', status: 'disabled',
      error: '本会话知识查询已关闭', text: JSON.stringify({ ok: false, code: 'knowledge_disabled', error: '本会话知识查询已关闭' }) };
  }
  const adapters = referenceAdapters(ctx, store, sessionId);
  const webRef = decodeWebRef(input.ref);
  if (webRef && knowledge.strategy === 'knowledge-only') {
    recordKnowledgeAccess(store, sessionId, { channel: 'model', kind: 'read', outcome: 'blocked',
      detail: 'knowledge_only_web_read_denied' });
    return { ok: false, code: 'knowledge_only_web_read_denied', status: 'error',
      error: '当前策略只查本地资料，不能读取网页正文', text: JSON.stringify({ ok: false,
        code: 'knowledge_only_web_read_denied', error: '当前策略只查本地资料，不能读取网页正文' }) };
  }
  let result;
  try {
    result = webRef
      ? await readWebReference(input.ref, { ...input, requireAuthorized: true, projectKey: adapters.projectKey,
        strategy: knowledge.strategy }, adapters, signal)
      : String(input.ref || '').startsWith('legacy:')
        ? readLegacyKnowledgeRef(input.ref, input)
        : readKnowledgeIndexRef(input.ref, input, { projectKey: adapters.projectKey });
  } catch (error) {
    recordKnowledgeAccess(store, sessionId, { channel: 'model', kind: 'read',
      outcome: signal?.aborted ? 'cancelled' : 'error', detail: 'read-failed' });
    throw error;
  }
  if (result?.lifecycle && result.lifecycle.usable === false) {
    recordKnowledgeAccess(store, sessionId, { channel: 'model', kind: 'read', outcome: 'blocked',
      detail: 'knowledge_not_current' });
    return { ok: false, code: 'knowledge_not_current', status: 'blocked',
      error: '所引资料已撤回、已被取代或尚未生效，不能作为当前依据',
      text: JSON.stringify({ ok: false, code: 'knowledge_not_current',
        error: '所引资料已撤回、已被取代或尚未生效，不能作为当前依据' }) };
  }
  const latest = referenceKnowledgeState(store, sessionId);
  if (latest.enabled !== true || latest.revision !== knowledge.revision) {
    recordKnowledgeAccess(store, sessionId, { channel: 'model', kind: 'read', outcome: 'cancelled',
      detail: 'permission-changed' });
    return { ok: false, code: 'cancelled', status: 'cancelled',
      error: '知识查询已在读取中关闭或改变；迟到内容未交付',
      text: JSON.stringify({ ok: false, code: 'cancelled', error: '知识查询已在读取中关闭或改变；迟到内容未交付' }) };
  }
  recordKnowledgeAccess(store, sessionId, { channel: 'model', kind: 'read', outcome: 'returned',
    detail: 'read' });
  return { ...result, text: JSON.stringify(result) };
}
function assistantTextOfEvent(event) {
  const blocks = event?.data?.message?.content ?? event?.data?.content ?? [];
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  return blocks.filter(block => block?.type === 'text').map(block => block.text || '').join('');
}
function latestAssistantAnswer(session) {
  let events = [];
  try {
    events = typeof session?.ownEvents === 'function' ? [...session.ownEvents()]
      : typeof session?.snapshotEvents === 'function' ? [...session.snapshotEvents()] : [];
  } catch { events = []; }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type !== 'assistant/message') continue;
    const text = assistantTextOfEvent(events[index]);
    if (text.trim()) return { text, event: events[index] };
  }
  return null;
}
function assistantAnswerById(session, messageId) {
  const wanted = String(messageId || '');
  if (!wanted) return null;
  let events = [];
  try {
    events = typeof session?.ownEvents === 'function' ? [...session.ownEvents()]
      : typeof session?.snapshotEvents === 'function' ? [...session.snapshotEvents()] : [];
  } catch { events = []; }
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type !== 'assistant/message') continue;
    const data = events[index].data || {};
    if (String(data.message?.id || data.id || '') !== wanted) continue;
    const text = assistantTextOfEvent(events[index]);
    if (text.trim()) return { text, event: events[index] };
  }
  return null;
}
function currentAgentModel(agent) {
  try {
    const direct = agent?.model?.current?.();
    if (direct?.provider && direct.model) return direct;
  } catch { /* fall back to the durable request header */ }
  try {
    const config = agent?.session?.requestHeader?.()?.config;
    if (config?.provider && config.model) return {
      provider: config.provider, model: config.model,
      ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
    };
  } catch { /* no recorded route */ }
  return null;
}
function curationModel(store, sessionId, agent, selected) {
  if (selected?.provider && selected?.model) return {
    provider: String(selected.provider), model: String(selected.model),
    ...(selected.reasoningEffort ? { reasoningEffort: String(selected.reasoningEffort) } : {}),
  };
  const configured = settingsView(store, sessionId).effective.reportModel;
  if (configured?.provider && configured?.model) return configured;
  return currentAgentModel(agent);
}
function curationGenerate(ctx) {
  const llm = (() => { try { return ctx.llm || ctx.get?.('llm') || null; } catch { return null; } })();
  if (!llm || typeof llm.stream !== 'function') return null;
  return async ({ text, evidence, model, signal, onWire }) => {
    let output = '', usage = null, finish = null, sawTool = false;
    const stream = llm.stream({
      provider: model.provider,
      model: model.model,
      ...(model.reasoningEffort ? { reasoningEffort: model.reasoningEffort } : {}),
      messages: [{ role: 'user', content: [{ type: 'text', text: curationUserPrompt(text, evidence) }] }],
      system: curationSystemPrompt(),
      maxTokens: 8192,
      temperature: 0,
      purpose: 'knowledge-curation',
      curationOnWire: onWire,
      signal,
    });
    for await (const chunk of stream) {
      if (chunk?.type === 'text-delta') output += String(chunk.text || '');
      else if (chunk?.type === 'usage') usage = chunk.usage || usage;
      else if (chunk?.type === 'finish') finish = chunk.reason || chunk;
      else if (chunk?.type === 'tool-call' || chunk?.type === 'tool_use') sawTool = true;
      if (Buffer.byteLength(output, 'utf8') > 256 * 1024) throw new Error('整理输出超过 256KiB，已停止接收');
      if (signal?.aborted) break;
    }
    if (sawTool) throw new Error('独立整理收到工具调用；已拒绝执行');
    if (finish?.kind === 'error') throw new Error(finish?.failure?.message || finish?.failure?.code || '整理生成失败');
    if (signal?.aborted) throw signal.reason || Object.assign(new Error('整理已取消'), { name: 'AbortError' });
    return { text: output, usage: normalizedModelUsage(usage) || usage };
  };
}

function legacySettingsPatch(endpoint, payload) {
  const p = payload || {};
  const patch = {};
  for (const key of ['interaction', 'reporting', 'explain', 'workers', 'executionMode', 'workerModel', 'reviewModel',
    'reportModel', 'target', 'scope', 'allowedOrigins', 'allowTargetNetwork', 'readOnly',
    'excludedPaths', 'requestRatePerMinute', 'requestConcurrency', 'modelConcurrency', 'knowledge']) {
    if (p[key] !== undefined) patch[key] = p[key];
  }
  if (p.direction !== undefined) patch.direction = p.direction;
  if (endpoint === 'task.mode' && p.mode !== undefined) patch.direction = p.mode;
  if (endpoint === 'task.choose' && p.mode !== undefined) patch.direction = p.mode;
  const budget = {};
  for (const key of ['minutes', 'toolCalls', 'modelCalls', 'tokens', 'unmeteredToolCalls']) {
    if (p[key] !== undefined) budget[key] = p[key];
    if (p.budget?.[key] !== undefined) budget[key] = p.budget[key];
  }
  if (Object.keys(budget).length) patch.budget = budget;
  return patch;
}

/**
 * Resolve the host-provided delivery authorization once, before any preview or
 * archive bytes are produced. A missing provider keeps the legacy route trust
 * model; a declared provider must return exactly true after any async work.
 */
async function resolveDeliveryAuthorization(ctx, sessionId) {
  let provider = null;
  let declared = false;
  if (ctx && typeof ctx.get === 'function') {
    try {
      provider = ctx.get('authorizeDelivery');
      declared = true;
    } catch (error) {
      throw Object.assign(new Error('交付读取权限检查失败'), {
        code: 'SCOPE_MISMATCH',
        reason: 'delivery-auth-unavailable',
        cause: error,
      });
    }
  } else if (ctx && Object.prototype.hasOwnProperty.call(ctx, 'authorizeDelivery')) {
    try {
      provider = ctx.authorizeDelivery;
      declared = true;
    } catch (error) {
      throw Object.assign(new Error('交付读取权限检查失败'), {
        code: 'SCOPE_MISMATCH',
        reason: 'delivery-auth-unavailable',
        cause: error,
      });
    }
  }
  if (!declared || provider === undefined || provider === null) return;
  if (typeof provider !== 'function') {
    throw Object.assign(new Error('交付读取权限未配置'), {
      code: 'SCOPE_MISMATCH',
      reason: 'delivery-auth-unknown',
    });
  }
  let timer = null;
  let verdict;
  try {
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('交付读取权限检查超时'), {
        code: 'SCOPE_MISMATCH',
        reason: 'delivery-auth-timeout',
      })), 10000);
      timer.unref?.();
    });
    verdict = await Promise.race([Promise.resolve(provider(sessionId)), timeout]);
  } catch (error) {
    if (error?.code === 'SCOPE_MISMATCH') throw error;
    throw Object.assign(new Error('交付读取权限检查失败'), {
      code: 'SCOPE_MISMATCH',
      reason: 'delivery-auth-unavailable',
      cause: error,
    });
  } finally {
    if (timer) clearTimeout(timer);
  }
  if (verdict !== true) {
    throw Object.assign(new Error('当前会话不可读取或读取权限已撤销'), {
      code: 'SCOPE_MISMATCH',
      reason: 'delivery-auth-denied',
    });
  }
}

const CATALOG_EVALUATORS = Object.freeze({
  'scope-attribution': evaluateScopeAttribution,
  'subdomain-discovery': evaluateSubdomainDiscovery,
  'service-discovery': evaluateServiceDiscovery,
  'web-liveness': evaluateWebLiveness,
  'content-discovery': evaluateContentDiscovery,
  'material-parse': evaluateMaterialParse,
  'api-contract-test': evaluateApiContractTest,
  'file-boundary-test': evaluateFileBoundary,
  'result-summary': evaluateResultSummary,
  'project-check': evaluateProjectCheck,
  'dns-origin-analysis': evaluateDnsOrigin,
  'surface-discovery': evaluateSurfaceDiscovery,
  'js-analysis': evaluateJsAnalysis,
  'api-schema-analysis': evaluateApiSchemaAnalysis,
  'public-source-research': evaluatePublicSourceResearch,
  'business-map': evaluateBusinessMap,
  'variant-research': evaluateVariantResearch,
  'template-check': evaluateTemplateCheck,
  'identity-compare': evaluateIdentityCompare,
  'auth-session-test': evaluateAuthSessionTest,
  'injection-test': evaluateInjectionTest,
  'client-side-test': evaluateClientSideTest,
  'server-fetch-test': evaluateServerFetch,
  'business-logic-test': evaluateBusinessLogic,
  'protocol-boundary-test': evaluateProtocolBoundary,
  'config-exposure-test': evaluateConfigExposure,
  'crypto-transport-test': evaluateCryptoTransport,
  'ai-app-test': evaluateAiApp,
  'targeted-verify': evaluateTargetedVerify,
  'impact-proof': evaluateImpactProof,
  'code-audit': evaluateCodeAudit,
  'ctf-solve': evaluateCtfSolve,
  'js-resource-discovery': evaluateJsResourceDiscovery,
  'js-chunk-discovery': evaluateJsChunkDiscovery,
  'sourcemap-recovery': evaluateSourceMapRecovery,
  'js-deobfuscation': evaluateJsDeobfuscation,
  'secret-assessment': evaluateSecretAssessment,
  'jwt-analysis': evaluateJwtAnalysis,
  'traffic-analysis': evaluateTrafficAnalysis,
  'ad-recon': evaluateAdRecon,
  'ad-path-review': evaluateAdPathReview,
  'host-posture': evaluateHostPosture,
  'internal-service-review': evaluateInternalServiceReview,
  'credential-policy-audit': evaluateCredentialPolicyAudit,
  'network-path-check': evaluateNetworkPathCheck,
  'asset-discovery': evaluateAssetDiscovery,
  fingerprint: evaluateFingerprint,
  'nday-match': evaluateNdayMatch,
  'component-applicability': evaluateComponentApplicability,
  'change-research': evaluateChangeResearch,
  'version-reproduction': evaluateVersionReproduction,
  'response-diff': evaluateResponseDiff,
  'evidence-review': evaluateEvidenceReview,
  'local-retest': evaluateLocalRetest,
  'patch-review-chain': evaluatePatchReviewChain,
});
function catalogEvaluatorFor(moduleId) {
  return CATALOG_EVALUATORS[String(moduleId || '')] || null;
}

function catalogEvaluation(st, payload = {}) {
  const moduleId = String(payload.moduleId || payload.moduleSnapshotRef?.id || '')
  const rootId = String(payload.rootId || '')
  let definition = null
  if (payload.moduleSnapshotRef && payload.moduleSnapshotRef.id) {
    definition = resolveModuleSnapshot(st, payload.moduleSnapshotRef, rootId)
  } else if ((payload.moduleOwnerKey || (payload.ownerKey && payload.ownerKey !== 'personal' ? payload.ownerKey : ''))
    && (payload.moduleOwnerKey || payload.ownerKey) !== 'builtin') {
    const ownerKey = payload.moduleOwnerKey || payload.ownerKey
    definition = resolveModuleSnapshot(st, {
      id: moduleId,
      ownerKey,
      version: payload.version || undefined,
      digest: payload.digest || undefined,
    }, rootId)
  } else if (!catalogEvaluatorFor(moduleId) && st?.db) {
    const personal = readModuleDefinition(st, 'personal', moduleId, payload.version || undefined)
    if (personal) definition = personal
  }
  if (definition) {
    const sourceModuleId = String(definition.sourceModuleId || definition.id)
    if (!catalogEvaluatorFor(sourceModuleId))
      throw Object.assign(new Error('该个人副本没有对应的本地判定能力：' + moduleId), { code: 'MISSING_PREREQUISITE' })
    const result = evaluateCatalogModule(sourceModuleId, payload.input || {}, definition.parameters || {})
    return {
      ...result,
      moduleId: definition.id,
      sourceModuleId,
      moduleRef: { id: definition.id, version: definition.version, digest: definition.digest, ownerKey: definition.ownerKey },
    }
  }
  if (!catalogEvaluatorFor(moduleId))
    throw Object.assign(new Error('该模块还没有本地判定器：' + moduleId), { code: 'MISSING_PREREQUISITE' })
  const result = evaluateCatalogModule(moduleId, payload.input || {}, {})
  return { ...result, moduleId, sourceModuleId: moduleId }
}

/** 通道端点分发（纯逻辑，供路由与测试复用）。 */
export async function dispatch(ctx, st, endpoint, payload) {
  const p = payload ?? {};
  if (endpoint === 'catalog.evaluate') {
    const moduleId = String(p.moduleId || '');
    const result = catalogEvaluation(st, p);
    return { ok: true, moduleId: result.moduleId || moduleId, result };
  }
  if (endpoint === 'catalog.case-save') {
    const moduleId = String(p.moduleId || p.moduleSnapshotRef?.id || '');
    const result = catalogEvaluation(st, p);
    const saved = saveCatalogCase(st, {
      ownerKey: p.ownerKey || 'personal', moduleId, name: p.name, input: p.input || {},
      result, ruleVersion: result.ruleVersion, id: p.id, expectedRevision: p.expectedRevision,
    });
    return { ok: true, case: saved, result };
  }
  if (endpoint === 'catalog.case-list') {
    const cases = listCatalogCases(st, { ownerKey: p.ownerKey || 'personal', moduleId: p.moduleId || '' })
      .map(row => {
        let currentRuleVersion = '';
        try {
          currentRuleVersion = catalogEvaluation(st, {
            moduleId: row.moduleId, moduleOwnerKey: p.moduleOwnerKey || p.ownerKey || '', input: row.input || {},
          }).ruleVersion || '';
        } catch { currentRuleVersion = '' }
        return { ...row, currentRuleVersion, stale: Boolean(currentRuleVersion && row.ruleVersion !== currentRuleVersion) };
      });
    return { ok: true, cases };
  }
  if (endpoint === 'catalog.case-get') {
    const stored = readCatalogCase(st, { ownerKey: p.ownerKey || 'personal', id: p.id });
    let recomputed = null
    try {
      recomputed = catalogEvaluation(st, {
        moduleId: stored.moduleId, moduleOwnerKey: p.moduleOwnerKey || p.ownerKey || '', input: stored.input || {},
      })
    } catch { recomputed = null }
    const currentRuleVersion = recomputed?.ruleVersion || '';
    return { ok: true, case: { ...stored, currentRuleVersion,
      stale: Boolean(currentRuleVersion && stored.ruleVersion !== currentRuleVersion) }, recomputed };
  }
  if (endpoint === 'catalog.case-delete')
    return { ok: true, ...deleteCatalogCase(st, { ownerKey: p.ownerKey || 'personal', id: p.id }) };
  if (endpoint === 'workbench.query' && String(p.kind || '') === 'scope.resolve') return scopeResolveQuery(ctx, st, p);
  if (endpoint === 'workbench.query') {
    assertWorkbenchEntryScope(ctx, st, p);
    return workbenchQuery(ctx, st, p);
  }
  if (endpoint === 'workbench.command') {
    const scope = assertWorkbenchEntryScope(ctx, st, p);
    if (String(p.kind || '') === 'root.start' && scope) {
      p.context = Object.assign({}, p.context || {}, {
        projectKey: scope.projectKey,
        workspaceKey: scope.workspaceKey,
        scopeRevision: scope.scopeRevision,
      });
    }
    return workbenchCommand(ctx, st, p, {
      roleRuntime: roleManagers.get(ctx),
      agentFor: id => (ctx.agents || ctx.get?.('agents'))?.get(id),
    });
  }
  await assertDomainEntryScope(ctx, st, endpoint, p);
  if (endpoint === 'scene.get') {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!sessionId || !session) return { ok: true, saker: false, scenes: SAKER_SCENES.map(scene => ({ ...scene })) };
    const presetId = presetOfSession(session, ctx);
    if (!isSakerPreset(presetId)) return { ok: true, saker: false, scenes: SAKER_SCENES.map(scene => ({ ...scene })) };
    const scene = readSceneContext(st, sessionId, presetId);
    if (!scene) throw new Error('Saker scene context unavailable');
    const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
    const boundary = readTurnBoundary(ctx, agent);
    const policy = readTaskPolicy(st, sessionId);
    const project = activeProjectRun(st, sessionId);
    const competition = presetId === 'ctf-solver' ? competitionSummary(st, sessionId) : null;
    const competitionImported = Number(competition?.challenges || 0) > 0
      || !!readCurrentCompetitionChallenge(st, sessionId);
    const content = [
      p.hasDraft === true,
      !!policy,
      !!project,
      competitionImported,
      Number(boundary?.lastTurn || 0) > 0,
      boundary?.openTurnStartSeq !== null && boundary?.openTurnStartSeq !== undefined,
      !!readTaskContext(st, sessionId),
    ].some(Boolean);
    return { ok: true, saker: true, ...scene, canSwitchInPlace: !content, boundary: boundary || null,
      task: policy ? {
        active: true, agentRunning: agent?.status === 'running', scenario: policy.scenario,
        cancelled: policy.cancelled === true, paused: !!policy.blocker,
        projectRunId: project?.runId || '', projectState: project?.state || '',
      } : { active: competitionImported, agentRunning: agent?.status === 'running',
        scenario: competitionImported ? 'competition' : '', competitionChallenges: Number(competition?.challenges || 0) } };
  }
  if (endpoint === 'scene.task-control') {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session || !isSakerPreset(presetOfSession(session, ctx))) throw new Error('Saker scene required');
    const action = String(p.action || '')
    if (!['continue', 'pause', 'cancel'].includes(action)) throw new Error('scene task action must be continue, pause or cancel')
    if (action === 'continue') {
      try { setSceneContinuation(st, sessionId, false) } catch { /* no stored competition scene */ }
      return { ok: true, action }
    }
    const policy = readTaskPolicy(st, sessionId)
    const competition = presetOfSession(session, ctx) === 'ctf-solver'
      ? competitionSummary(st, sessionId) : { challenges: 0 };
    const competitionWork = Number(competition.challenges || 0) > 0
      || !!readCurrentCompetitionChallenge(st, sessionId)
    if (!policy && !competitionWork) return { ok: true, action, noActiveTask: true }
    const project = activeProjectRun(st, sessionId)
    if (project) {
      const next = action === 'pause'
        ? pauseProjectRun(st, sessionId, project.runId, { code: 'needs-user', reason: '用户切换场景前暂停' }, project.controlRev)
        : setProjectRunState(st, sessionId, project.runId, 'cancelled', project.controlRev,
          { blocker: { code: 'cancelled', reason: '用户切换场景前取消' } })
      if (action === 'cancel' && !next) throw new Error('project task stop was not confirmed')
    }
    if (action === 'pause' && policy) pauseTaskPolicy(st, sessionId, {
      code: 'needs-user', reason: '用户切换场景前暂停', evidence: 'Desktop scene switch',
    }, 'desktop-user')
    else if (action === 'cancel' && policy) updateTaskProgress(st, sessionId, { cancelled: true })
    const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId)
    if (competitionWork && presetOfSession(session, ctx) === 'ctf-solver') {
      setSceneContinuation(st, sessionId, true, action === 'cancel' ? '用户切换场景前取消' : '用户切换场景前暂停')
      if (action === 'cancel') {
        if (agent?.status === 'running' && typeof agent.cancel !== 'function')
          throw new Error('旧任务无法确认停止；已阻止新场景导航')
        if (agent?.status === 'running') await agent.cancel({ kind: 'user' })
        stopAllCompetitionExecutions(st, sessionId)
        const running = st.db.prepare("SELECT record FROM competition_executions WHERE session_id=? AND state IN ('starting','running','stopping')")
          .all(sessionId).map(row => { try { return JSON.parse(row.record) } catch { return null } }).filter(Boolean)
        if (running.length) throw new Error('比赛进程停止未确认；已保持当前状态')
      }
    } else if (agent?.status === 'running') {
      if (typeof agent.cancel !== 'function') throw new Error('旧任务无法确认停止；已阻止新场景导航')
      await agent.cancel({ kind: 'user' })
    }
    return { ok: true, action }
  }
  if (endpoint === 'scene.select' || endpoint === 'scene.bind') {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!sessionId || !session) throw new Error('current session required');
    const presetId = presetOfSession(session, ctx);
    const targetScene = normalizeScene(p.scene);
    if (scenePreset(targetScene) !== presetId) {
      throw Object.assign(new Error('target scene preset does not match the current Agent'), {
        code: 'new-session-required',
        details: { presetId, targetPreset: scenePreset(targetScene) },
      });
    }
    if (endpoint === 'scene.select') {
      const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
      const boundary = readTurnBoundary(ctx, agent);
      const hasTurns = Number(boundary?.lastTurn || 0) > 0
        || (boundary?.openTurnStartSeq !== null && boundary?.openTurnStartSeq !== undefined);
      const competitionWork = presetId === 'ctf-solver' && competitionSummary(st, sessionId).challenges > 0
      if (p.hasDraft === true || hasTurns || competitionWork || readTaskPolicy(st, sessionId) || activeProjectRun(st, sessionId) || readTaskContext(st, sessionId)) {
        throw Object.assign(new Error('current session has content; create a new scene session'), { code: 'new-session-required' });
      }
    }
    const value = writeSceneContext(st, sessionId, targetScene, {
      presetId, expectedRevision: p.expectedRevision, requestId: p.requestId,
    });
    return { ok: true, ...value };
  }
  if (endpoint === 'scene.knowledge') {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session || presetOfSession(session, ctx) !== 'ctf-solver') throw new Error('competition scene required');
    legacySaveTaskSettings(st, sessionId, { knowledge: { enabled: p.enabled === true } }, settingsHost(ctx), p.requestId);
    const view = settingsView(st, sessionId, { sceneId: 'competition', host: settingsHost(ctx) });
    const value = { ...readSceneContext(st, sessionId, 'ctf-solver'),
      knowledgeEnabled: view.effective.knowledge.enabled };
    try { ctx.emit?.('tools/change') } catch { /* next inbox insertion still refreshes */ }
    return { ok: true, scene: value, settingsView: view };
  }
  if (endpoint === 'scene.continuation') {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session || !isSakerPreset(presetOfSession(session, ctx))) throw new Error('Saker scene required');
    return { ok: true, scene: setSceneContinuation(st, sessionId, p.paused === true, p.reason) };
  }
  if (String(endpoint).startsWith('product.docs.')) {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!sessionId || !session) throw Object.assign(new Error('请从当前会话打开交接文档'), { code: 'session_required' });
    const projectKey = knowledgeScope(st, sessionId, ctx, { migrate: true }).projectKey;
    if (endpoint === 'product.docs.list') return listProductDocuments(st, projectKey, p);
    if (endpoint === 'product.docs.read') return readProductDocument(st, projectKey, String(p.docId || ''), { revision: p.revision });
    if (endpoint === 'product.docs.create') return createProductDocument(st, projectKey, p);
    if (endpoint === 'product.docs.save') return saveProductDocument(st, projectKey, String(p.docId || ''), p);
    if (endpoint === 'product.docs.request') return reconcileProductDocumentRequest(st, projectKey, String(p.requestId || ''));
    if (endpoint === 'product.docs.access') return setProductDocumentAccess(st, projectKey, String(p.docId || ''), p);
    if (endpoint === 'product.docs.preview') return previewProductDocument(st, projectKey, String(p.docId || ''), {
      revision: p.revision, expectedDigest: p.expectedDigest,
    });
    if (endpoint === 'product.docs.download') return exportProductDocument(st, projectKey, String(p.docId || ''), {
      expectedDigest: p.expectedDigest,
    });
    throw Object.assign(new Error('unknown product document endpoint: ' + endpoint), { code: 'unknown_endpoint' });
  }
  if (endpoint === 'trace.audit' || endpoint === 'trace.audit-export') {
    const sessionId = String(p.sessionId || '');
    if (!sessionId) throw Object.assign(new Error('请选择要审计的会话'), { code: 'session_required' });
    const root = path.resolve(DSH_HOME);
    const inside = (value, fallback) => {
      const resolved = path.resolve(value || fallback);
      if (resolved !== root && !resolved.startsWith(root + path.sep))
        throw Object.assign(new Error('审计文件必须位于当前 dsh 数据目录内'), { code: 'path_forbidden' });
      return resolved;
    };
    const dbPath = inside(p.dbPath, path.join(DSH_HOME, 'trace-vault', 'traces.db'));
    let transcriptPath = p.transcriptPath ? inside(p.transcriptPath, '') : '';
    if (!transcriptPath) {
      const sessionsRoot = path.join(DSH_HOME, 'sessions');
      try {
        for (const entry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory()) continue;
          const candidate = path.join(sessionsRoot, entry.name, sessionId, 'session.v4.jsonl.zstd');
          if (fs.existsSync(candidate)) { transcriptPath = candidate; break; }
        }
      } catch { /* no local transcript */ }
    }
    let context = p.context && typeof p.context === 'object' && !Array.isArray(p.context) ? { ...p.context } : {};
    try {
      const contextFile = path.join(DSH_HOME, 'trace-vault', 'audit-context.json');
      if (fs.existsSync(contextFile)) {
        const saved = JSON.parse(fs.readFileSync(contextFile, 'utf8'));
        if (saved && typeof saved === 'object' && !Array.isArray(saved)) context = { ...saved, ...context };
      }
    } catch { /* optional audit context */ }
    if (!context.candidateClientSha256) {
      try {
        const clientFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'client.js');
        context.candidateClientSha256 = crypto.createHash('sha256').update(fs.readFileSync(clientFile)).digest('hex');
      } catch { /* keep unknown */ }
    }
    const audit = auditTraceSession({ dbPath, transcriptPath, sessionId, context });
    if (endpoint === 'trace.audit') return { ok: true, audit };
    return { ok: true, filename: 'trace-audit-' + sessionId.slice(0, 16) + '.md',
      mime: 'text/markdown;charset=utf-8', text: audit.markdown, projection: audit.projection, audit };
  }
  if (endpoint === 'session.ledger') {
    const sessionId = String(p.sessionId || '');
    const sessions = ctx.sessions || ctx.get?.('sessions');
    let session = sessionId ? sessions?.get?.(sessionId) : null;
    let listed = null;
    try { listed = sessionId ? sessions?.list?.getSnapshot?.()?.byId?.[sessionId] : null; } catch { listed = null; }
    if (!sessionId || (!session && !listed)) {
      throw Object.assign(new Error('当前会话不存在或无权读取'), { code: 'session_forbidden' });
    }
    const query = (() => {
      try { return ctx.sessionQuery || ctx.get?.('sessionQuery'); } catch { return null; }
    })();
    if (typeof query?.readSession !== 'function') {
      throw Object.assign(new Error('宿主会话读取服务尚未就绪，请重试'), { code: 'session_read_unavailable' });
    }
    const blank = sessionBlankState(session || listed);
    let snapshot
    try {
      snapshot = await query.readSession(sessionId)
    } catch (error) {
      const code = String(error?.code || error?.name || '')
      if (blank === true && /SESSION_QUERY_SESSION_NOT_FOUND|SESSION_NOT_FOUND|not found/i.test(code + ' ' + String(error?.message || ''))) {
        snapshot = { session: { id: sessionId, blank: true }, inheritedEventCount: 0, events: [] }
      } else if (/SESSION_QUERY_CORRUPT_SESSION|CORRUPT/i.test(code)) {
        throw Object.assign(new Error('当前会话记录无法读取，请保留记录并检查宿主错误'), { code: 'session_ledger_corrupt', cause: error });
      } else if (/SESSION_QUERY_SESSION_NOT_FOUND|NOT_FOUND/i.test(code)) {
        throw Object.assign(new Error('当前会话不存在或无权读取'), { code: 'session_forbidden', cause: error });
      } else {
        throw Object.assign(new Error('读取当前会话记录失败，请重试'), { code: 'session_read_failed', cause: error });
      }
    }
    const ledger = buildSessionLedger({
      sessionId,
      events: Array.isArray(snapshot?.events) ? snapshot.events : [],
      transcript: { source: 'session-query' },
      inheritedEventCount: Number(snapshot?.inheritedEventCount) || 0,
      timeZone: 'Asia/Shanghai',
    });
    return { ok: true, ledger };
  }
  if (String(endpoint).startsWith('competition.') || String(endpoint).startsWith('knowledge.')) {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    const knowledgeEndpoint = String(endpoint).startsWith('knowledge.');
    const publicKnowledgeDelete = endpoint === 'knowledge.delete'
      && (p.scope === 'public' || p.visibility === 'global');
    if (!session && !knowledgeEndpoint) throw new Error('请选择当前可用的 Saker 会话');
    if (session && !isSakerPreset(presetOfSession(session, ctx))) throw new Error('请选择当前可用的 Saker 会话');
    if (!session && !publicKnowledgeDelete && !['knowledge.list', 'knowledge.search', 'knowledge.read', 'knowledge.status', 'knowledge.legacy-list',
      'knowledge.import-text', 'knowledge.import-base64',
      'knowledge.lifecycle',
      'knowledge.package-preview', 'knowledge.package-import', 'knowledge.package-history',
      'knowledge.package-batches', 'knowledge.package-rollback-preview', 'knowledge.package-rollback',
      'knowledge.package-batch-resolve', 'knowledge.operation-status',
      'knowledge.pending'].includes(endpoint))
      throw new Error('请选择当前可用的 Saker 会话');
    const scene = session ? readSceneContext(st, sessionId, presetOfSession(session, ctx)) : null;
    if (!knowledgeEndpoint && scene?.sceneId !== 'competition') throw new Error('competition scene context required');
    const scope = session ? knowledgeScope(st, sessionId, ctx, { migrate: true }) : { rootSession: '', projectKey: '__public__' };
    const requestsProject = p.scope === 'project' || p.visibility === 'project' || p.packageScope === 'project';
    const requestsPublic = p.scope === 'public' || p.visibility === 'global' || p.packageScope === 'public';
    if (requestsProject && requestsPublic) {
      throw Object.assign(new Error('资料范围与可见性互相矛盾，请重新选择范围'), { code: 'scope_conflict' });
    }
    const scopedVisibility = requestsProject ? 'project' : requestsPublic ? 'global' : '';
    if (scopedVisibility === 'project' && !session) {
      throw Object.assign(new Error('项目资料必须由当前有效会话解析'), { code: 'scope_session_required' });
    }
    if (endpoint === 'competition.status') {
      const currentChallenge = readCurrentCompetitionChallenge(st, sessionId)
      return { ok: true, scene, summary: competitionSummary(st, sessionId),
        currentChallengeId: currentChallenge?.challengeId || '',
        challenges: listCompetitionChallenges(st, sessionId, p),
        knowledge: listKnowledgeEntries(knowledgeProjectKey(st, sessionId, ctx), {
          limit: p.knowledgeLimit ?? 20, offset: p.knowledgeOffset ?? 0, query: p.knowledgeQuery || '',
        }) };
    }
    if (endpoint === 'competition.create') {
      const challenge = createCompetitionChallenge(st, sessionId, p);
      setCurrentCompetitionChallenge(st, sessionId, challenge.challengeId);
      return { ok: true, challenge };
    }
    if (endpoint === 'competition.update') {
      const challenge = updateCompetitionChallenge(st, sessionId, String(p.challengeId || ''), p);
      return { ok: true, challenge };
    }
    if (endpoint === 'competition.detail') {
      const challenge = readCompetitionChallenge(st, sessionId, String(p.challengeId || ''));
      if (!challenge) throw new Error('competition challenge not found');
      return { ok: true, challenge, answers: listCompetitionAnswers(st, sessionId, challenge.challengeId),
        executions: listCompetitionExecutions(st, sessionId, challenge.challengeId) };
    }
    if (endpoint === 'competition.attachment') {
      const challenge = readCompetitionChallenge(st, sessionId, String(p.challengeId || ''));
      if (!challenge) throw new Error('competition challenge not found');
      const name = path.basename(String(p.name || p.path || 'attachment.bin'));
      let buffer
      if (typeof p.base64 === 'string' && p.base64) buffer = Buffer.from(p.base64, 'base64')
      else if (p.path) buffer = fs.readFileSync(path.resolve(String(p.path)))
      else throw new Error('attachment content required')
      if (buffer.length > 20 * 1024 * 1024) throw new Error('attachment exceeds 20MiB')
      const digest = crypto.createHash('sha256').update(buffer).digest('hex')
      const dirs = ensureDirs(sessionId, challenge.challengeId)
      const target = path.join(dirs.input, digest.slice(0, 12) + '-' + name.replace(/[^A-Za-z0-9._-]/g, '_'))
      fs.writeFileSync(target, buffer)
      const materialId = 'competition-attachment-' + crypto.createHash('sha256')
        .update(JSON.stringify([sessionId, challenge.challengeId, digest])).digest('hex').slice(0, 32)
      st.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?) '
        + 'ON CONFLICT(session_id,id) DO UPDATE SET record=excluded.record,digest=excluded.digest')
        .run(sessionId, materialId, target, digest, JSON.stringify({ id: materialId, name, path: target, digest, bytes: buffer.length,
          originalBase64: buffer.toString('base64'), role: 'input', source: 'competition-attachment' }))
      const attachment = { id: materialId, name, role: 'input', digest, bytes: buffer.length, materialId, readonly: true }
      const next = updateCompetitionChallenge(st, sessionId, challenge.challengeId, {
        expectedRevision: challenge.revision,
        attachments: undefined,
      })
      next.attachments = [...(next.attachments || []).filter(item => item.id !== materialId), attachment]
      st.db.prepare('UPDATE competition_challenges SET record=?,updated_at=? WHERE session_id=? AND challenge_id=?')
        .run(JSON.stringify(next), new Date().toISOString(), sessionId, next.challengeId)
      return { ok: true, challenge: next, attachment }
    }
    if (endpoint === 'competition.answer-add') {
      const challengeId = String(p.challengeId || '');
      const answer = addCompetitionAnswer(st, sessionId, challengeId,
        p.status === 'accepted' ? { ...p, confirmedBy: 'user' } : p);
      if (answer.status === 'accepted') updateCompetitionChallenge(st, sessionId, challengeId, { state: 'solved', confirmedBy: 'user' });
      return { ok: true, answer };
    }
    if (endpoint === 'competition.answer-update') {
      const challengeId = String(p.challengeId || '');
      const answer = updateCompetitionAnswer(st, sessionId, challengeId, String(p.answerId || ''),
        p.status === 'accepted' ? { ...p, confirmedBy: 'user' } : p);
      if (answer.status === 'accepted') updateCompetitionChallenge(st, sessionId, challengeId, { state: 'solved', confirmedBy: 'user' });
      return { ok: true, answer };
    }
    if (endpoint === 'competition.execution-run') {
      return { ok: true, execution: runCompetitionExecution(st, sessionId, String(p.challengeId || ''), p) };
    }
    if (endpoint === 'competition.execution-read') {
      return { ok: true, ...readCompetitionOutput(st, sessionId, String(p.challengeId || ''), String(p.executionId || ''), p) };
    }
    if (endpoint === 'competition.execution-write') {
      return { ok: true, ...writeCompetitionInput(st, sessionId, String(p.challengeId || ''), String(p.executionId || ''), p) };
    }
    if (endpoint === 'competition.execution-stop') {
      return stopCompetitionExecution(st, sessionId, String(p.challengeId || ''), String(p.executionId || ''));
    }
    if (endpoint === 'knowledge.import-path') {
      return { ok: true, source: await importKnowledgePath(st, sessionId, { ...p,
        visibility: 'project', projectKey: knowledgeProjectKey(st, sessionId, ctx) }) };
    }
    if (endpoint === 'knowledge.import-text') {
      const visibility = !session || p.visibility === 'global' || p.scope === 'public' ? 'global' : 'project'
      return { ok: true, source: await importKnowledgeText(st, sessionId, { ...p,
        visibility,
        defaultSourceLabel: p.sourceLabel || (visibility === 'global' ? 'Saker 知识库' : '项目资料'),
        projectKey: visibility === 'global' ? '__public__' : knowledgeProjectKey(st, sessionId, ctx) }) };
    }
    if (endpoint === 'knowledge.lifecycle') {
      const publicScope = p.scope === 'public' || p.visibility === 'global';
      if (!publicScope && !session) throw Object.assign(new Error('项目资料必须由当前有效会话解析'), { code: 'scope_session_required' });
      const targetProject = publicScope ? '__public__' : scope.projectKey;
      const visibility = publicScope ? 'global' : 'project';
      const sourceId = String(p.sourceId || '').trim();
      if (!sourceId) throw new Error('knowledge sourceId required');
      return { ok: true, ...updateKnowledgeLifecycle(targetProject, sourceId,
        p.patch && typeof p.patch === 'object' ? p.patch : p,
        { visibility, expectedRevision: p.expectedRevision }) };
    }
    if (endpoint === 'knowledge.import-base64') {
      const buffer = Buffer.from(String(p.base64 || ''), 'base64')
      if (!buffer.length) throw new Error('knowledge content is empty')
      const visibility = !session || p.visibility === 'global' || p.scope === 'public' ? 'global' : 'project'
      return { ok: true, source: await importKnowledgeBuffer(st, sessionId, { ...p,
        buffer, path: String(p.name || ''), title: p.title || p.name || '未命名文档', visibility,
        defaultSourceKind: p.sourceKind || 'local',
        defaultSourceLabel: p.sourceLabel || p.name || '本机文件',
        projectKey: visibility === 'global' ? '__public__' : knowledgeProjectKey(st, sessionId, ctx) }) };
    }
    if (endpoint === 'knowledge.list') {
      return { ok: true, ...listKnowledgeEntries(scope.projectKey, { ...p, visibility: scopedVisibility || p.visibility }) };
    }
    if (endpoint === 'knowledge.legacy-list') return { ok: true, ...listLegacyKnowledge(p) };
    if (endpoint === 'knowledge.search') {
      const current = searchKnowledgeIndex(scope.projectKey, { ...p, visibility: scopedVisibility || p.visibility },
        { strategy: 'management' });
      let legacy = null;
      try { legacy = searchLegacyKnowledge(p.query, p); } catch { legacy = null; }
      const value = mergeKnowledgeSearch(current, legacy, 3072, p.limit);
      if (sessionId) recordKnowledgeAccess(st, sessionId, { channel: 'ui', kind: 'search', outcome: 'returned', detail: 'management' });
      return { ok: true, ...value };
    }
    if (endpoint === 'knowledge.read') {
      const projectKey = scope.projectKey;
      let value;
      if (!p.ref && p.sourceId) {
        try {
          value = readKnowledgeSource(projectKey, p.sourceId, p, { projectKey });
        } catch (error) {
          if (!['source_not_found', 'source_empty'].includes(error?.code)) throw error;
          value = readKnowledge(st, sessionId, p);
        }
      } else if (String(p.ref || '').startsWith('legacy:')) value = readLegacyKnowledgeRef(p.ref, p);
      else value = readKnowledgeIndexRef(p.ref, p, { projectKey });
      if (sessionId) recordKnowledgeAccess(st, sessionId, { channel: 'ui', kind: 'read', outcome: 'returned', detail: 'management' });
      return { ok: true, ...value };
    }
    if (endpoint === 'knowledge.delete') {
      const publicScope = p.scope === 'public' || p.visibility === 'global';
      const projectKey = publicScope ? '__public__' : knowledgeProjectKey(st, sessionId, ctx);
      const visibility = publicScope ? 'global' : 'project';
      const sourceId = String(p.sourceId || '');
      if (!sourceId) throw new Error('knowledge sourceId required');
      const identity = knowledgeEntryIdentity(projectKey, sourceId, { visibility });
      const legacyRoot = String(identity?.metadata?.legacyRootSessionId || '');
      const legacySource = String(identity?.metadata?.legacySourceId || '');
      try {
        if (legacyRoot || sessionId) deleteKnowledgeSource(st, legacyRoot || sessionId, legacySource || sourceId);
      } catch (error) {
        if (!/not found/i.test(String(error?.message || error))) throw error;
      }
      return { ok: true, scope: publicScope ? 'public' : 'project',
        ...deleteKnowledgeEntry(projectKey, sourceId, { visibility }) };
    }
    if (endpoint === 'knowledge.toggle') {
      legacySaveTaskSettings(st, sessionId, { knowledge: { enabled: p.enabled === true } }, settingsHost(ctx), p.requestId);
      const updatedScene = readSceneContext(st, sessionId, presetOfSession(session, ctx));
      const view = settingsView(st, sessionId, { sceneId: updatedScene?.sceneId, host: settingsHost(ctx) });
      return { ok: true, scene: { ...updatedScene, knowledgeEnabled: view.effective.knowledge.enabled },
        settingsView: view };
    }
    if (endpoint === 'knowledge.status') {
      return { ok: true, ...knowledgeIndexStatus(scope.projectKey), legacy: legacyKnowledgeStatus() };
    }
    if (endpoint === 'knowledge.package-preview') {
      const buffer = p.base64 ? Buffer.from(String(p.base64), 'base64')
        : p.path ? fs.readFileSync(path.resolve(String(p.path))) : Buffer.alloc(0);
      return { ok: true, ...previewKnowledgePackage(buffer, {
        scope: p.packageScope === 'project' ? 'project' : 'public',
        projectKey: scope.projectKey,
      }) };
    }
    if (endpoint === 'knowledge.package-import') {
      const buffer = p.base64 ? Buffer.from(String(p.base64), 'base64')
        : p.path ? fs.readFileSync(path.resolve(String(p.path))) : Buffer.alloc(0);
      return { ok: true, ...importKnowledgePackage(buffer, {
        scope: p.packageScope === 'project' ? 'project' : 'public',
        projectKey: scope.projectKey,
        requireConfirmation: true,
        expectedTargetKey: p.expectedTargetKey,
        expectedPackageDigest: p.expectedPackageDigest,
        expectedIndexRevision: p.expectedIndexRevision,
        acknowledgeRejected: p.acknowledgeRejected === true,
        confirmRestoreDeleted: p.confirmRestoreDeleted === true,
      }) };
    }
    if (endpoint === 'knowledge.package-history') {
      const visibility = scopedVisibility === 'project' ? 'project' : 'global';
      if (visibility === 'project' && !session) throw new Error('请选择当前可用的 Saker 会话');
      const rows = knowledgePackageImports({
        limit: 5,
        visibility,
        ...(visibility === 'project' ? { projectKey: scope.projectKey } : {}),
      });
      return { ok: true, rows: visibility === 'global' ? rows.map(row => ({
        packageDigest: row.packageDigest, publisher: row.publisher, packageVersion: row.packageVersion,
        generatedAt: row.generatedAt, status: row.status, counts: row.counts,
        importedAt: row.importedAt, lastSuccessAt: row.lastSuccessAt, lastAttemptAt: row.lastAttemptAt,
      })) : rows };
    }
    if (endpoint === 'knowledge.package-batches') {
      const visibility = scopedVisibility === 'project' ? 'project' : 'global';
      if (visibility === 'project' && !session) throw new Error('请选择当前可用的 Saker 会话');
      return { ok: true, ...listKnowledgePackageBatchesPage(scope.projectKey, {
        visibility, limit: 20, cursor: p.cursor, state: p.state,
      }) };
    }
    if (endpoint === 'knowledge.package-rollback-preview' || endpoint === 'knowledge.package-rollback'
      || endpoint === 'knowledge.package-batch-resolve') {
      const batch = getKnowledgePackageBatch(String(p.batchId || ''));
      if (!batch) throw Object.assign(new Error('资料包批次不存在'), { code: 'batch_not_found' });
      const expectedProjectKey = batch.visibility === 'global' ? '__public__' : scope.projectKey;
      if (batch.projectKey !== expectedProjectKey) throw new Error('资料包批次不属于当前范围');
      if (batch.visibility === 'project' && !session) throw new Error('请选择当前可用的 Saker 会话');
      if (scopedVisibility && batch.visibility !== scopedVisibility) throw new Error('资料包批次不属于当前范围');
      if (endpoint === 'knowledge.package-rollback-preview') {
        return { ok: true, ...previewKnowledgePackageRollback(batch.batchId) };
      }
      if (endpoint === 'knowledge.package-batch-resolve') {
        return { ok: true, ...resolveKnowledgePackageBatch(batch.batchId, {
          action: p.action, operationId: p.operationId,
        }) };
      }
      return { ok: true, ...rollbackKnowledgePackageBatch(batch.batchId, {
        previewId: p.previewId,
        operationId: p.operationId,
        allowPartial: p.allowPartial === true,
        requirePreview: true,
      }) };
    }
    if (endpoint === 'knowledge.operation-status') {
      const batch = getKnowledgePackageBatch(String(p.batchId || ''), {});
      if (!batch) throw Object.assign(new Error('资料包批次不存在'), { code: 'batch_not_found' });
      const expectedProjectKey = batch.visibility === 'global' ? '__public__' : scope.projectKey;
      if (batch.projectKey !== expectedProjectKey) throw new Error('资料包批次不属于当前范围');
      if (batch.visibility === 'project' && !session) throw new Error('请选择当前可用的 Saker 会话');
      return { ok: true, receipt: knowledgeOperationReceipt(batch.projectKey, batch.visibility,
        String(p.operationId || '')) };
    }
    if (endpoint === 'knowledge.schema-audit') {
      return { ok: true, audit: knowledgeSchemaAudit() };
    }
    if (endpoint === 'knowledge.pending') {
      if (!session) return { ok: true, rows: [] };
      const rows = st.db.prepare(`SELECT request_id,state,draft_title,draft_body,draft_conditions,draft_sources,
        draft_product,draft_version,edit_revision,updated_at,error FROM knowledge_curations
        WHERE project_key=? AND state IN ('editing','failed') ORDER BY updated_at DESC LIMIT 50`).all(scope.projectKey)
        .map(row => ({
          requestId: row.request_id, state: row.state, title: row.draft_title || '未命名经验',
          body: row.draft_body || '', conditions: row.draft_conditions || '', sources: row.draft_sources || '',
          product: row.draft_product || '', version: row.draft_version || '', revision: row.edit_revision,
          updatedAt: row.updated_at, error: row.error || '',
        }));
      return { ok: true, rows };
    }
    throw new Error('unknown competition endpoint: ' + endpoint);
  }
  if (endpoint === 'finding.impact-review') {
    const sid = String(p.sessionId || ''), finding = getFinding(st, sid, String(p.id || ''));
    if (!finding || finding.mode !== 'pentest') throw new Error('current pentest finding required');
    st.db.exec('BEGIN IMMEDIATE');
    try {
      recordImpactReview(st, sid, finding, p, 'desktop-action');
      const updated = updateFinding(st, sid, 'pentest', finding.id, { status: 'verified', secondRating: p.secondRating, secondRatingNote: p.note, verifyNote: p.note });
      st.db.exec('COMMIT');
      return { ok: true, id: updated.id, review: getFinding(st, sid, finding.id).executionEvidence.effectEvidence };
    } catch (error) { st.db.exec('ROLLBACK'); throw error; }
  }
  if (endpoint === 'finding.evidence-review.save') {
    const sid = String(p.sessionId || '');
    if (!sid) throw new Error('sessionId required');
    return saveFindingEvidenceReview(st, sid, p, 'desktop-action');
  }
  if (endpoint === 'workers.findings') {
    const row = siteWorkerRows(st, String(p.sessionId || '')).find(worker => worker.childId === p.childId);
    if (!row) throw new Error('子任务不属于当前会话');
    return { ok: true, childId: row.childId, site: row.site, question: row.question,
      list: listFindings(st, row.childId, 'pentest', { page: p.page || 1, pageSize: 12, delivery: p.delivery || 'ready' }) };
  }
  if (endpoint === 'research.index' || endpoint === 'research.detail') {
    if (!p.sessionId) throw new Error('sessionId required');
    return { ok: true, ...(endpoint === 'research.index' ? researchIndex(st, p.sessionId, p.offset) : researchDetail(st, p.sessionId, p.id)) };
  }
  if (endpoint === 'methods.action') {
    const sessionId = String(p.sessionId || '');
    const session = ctx.sessions?.get(sessionId);
    if (!session || presetOfSession(session, ctx) !== 'pentest') throw new Error('请选择当前可用的Saker 会话');
    return { ok: true, ...methodAction(st, p, 'desktop-user') };
  }
  if (String(endpoint).startsWith('workflow.')) {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session || !isSakerPreset(presetOfSession(session, ctx))) throw new Error('请选择当前可用的 Saker 会话');
    const st = theStore();
    if (endpoint === 'workflow.catalog') {
      const selected = selectedWorkflow(st, sessionId, presetOfSession(session, ctx), { fallback: false });
      return { ok: true, workflows: listWorkflowDefinitions(st, sessionId),
        selected, run: latestWorkflowRun(st, sessionId) };
    }
    if (endpoint === 'workflow.detail') {
      const selected = selectedWorkflow(st, sessionId, presetOfSession(session, ctx), { fallback: false });
      const id = String(p.id || selected?.id || '');
      if (!id) throw new Error('请指定工作流');
      const workflow = readWorkflowDefinition(st, id, sessionId, p.version || '');
      if (!workflow) throw new Error('工作流不存在或已删除');
      return { ok: true, workflow, selected, run: latestWorkflowRun(st, sessionId) };
    }
    if (endpoint === 'workflow.select') {
      const selected = selectWorkflow(st, sessionId, p.workflowRef || { id: p.id, version: p.version, digest: p.digest });
      return { ok: true, selected, workflows: listWorkflowDefinitions(st, sessionId),
        run: latestWorkflowRun(st, sessionId) };
    }
    if (endpoint === 'workflow.save') {
      const scope = p.scope === 'session' ? 'session' : 'personal';
      const saved = saveWorkflowDefinition(st, p.workflow || {}, {
        scope, sessionId, requestedId: p.id || p.workflow?.id || '',
      });
      if (p.select !== false) {
        selectWorkflow(st, sessionId, { id: saved.id, version: saved.version, digest: saved.contentHash });
      }
      return { ok: true, workflow: saved, selected: selectedWorkflow(st, sessionId, presetOfSession(session, ctx), { fallback: false }),
        workflows: listWorkflowDefinitions(st, sessionId) };
    }
    if (endpoint === 'workflow.delete') {
      const removed = deleteWorkflowDefinition(st, p.id, { scope: p.scope === 'session' ? 'session' : 'personal',
        sessionId, mode: presetOfSession(session, ctx) });
      return { ok: true, ...removed, selected: selectedWorkflow(st, sessionId, presetOfSession(session, ctx), { fallback: false }),
        workflows: listWorkflowDefinitions(st, sessionId) };
    }
    throw new Error('unknown workflow endpoint: ' + endpoint);
  }
  if (['chat.settings', 'chat.defaults', 'chat.draft', 'chat.templates', 'chat.models'].includes(endpoint)) {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session) throw Error('请选择当前可用的会话');
    const presetId = presetOfSession(session, ctx);
    if (!isSakerPreset(presetId) && presetId !== 'standard' && presetId !== 'chat')
      throw Error('请选择当前可用的 Saker 会话');
    const scene = readSceneContext(st, sessionId, presetId);
    if (endpoint === 'chat.draft') return { ok: true, draft: promptDraft(st, sessionId, p.mode, p.draft) };
    if (endpoint === 'chat.templates') return { ok: true, templates: promptTemplates(st, p.template) };
    if (endpoint === 'chat.defaults') return { ok: true, defaults: saveChatDefaults(st, p) };
    // v6 5.5「给助手选择模型」：可选模型来自宿主自己的授权偏好，不在这里另造一份。
    if (endpoint === 'chat.models') {
      let enabled = false, models = [];
      try {
        const selection = (ctx.get?.('subagentModelSelection') ?? ctx.subagentModelSelection)?.current?.();
        if (selection?.enabled && Array.isArray(selection.allowedModels)) {
          enabled = true;
          models = selection.allowedModels
            .filter(row => row && typeof row.provider === 'string' && typeof row.model === 'string' && row.provider && row.model)
            .map(row => ({ provider: row.provider, model: row.model }));
        }
      } catch { enabled = false; models = []; }
      return { ok: true, enabled, models };
    }
    synchronizeStoppedProjectRun(st, sessionId);
    const state = taskPolicyStatus(st, sessionId), workers = siteWorkerView(st, sessionId);
    const competitionPreferences = scene?.sceneId === 'competition' ? scene.preferences || null : null;
    const selectedMethod = selectedWorkflow(st, sessionId, presetId,
      { fallback: scene?.sceneId !== 'free' });
    const latestRun = latestWorkflowRun(st, sessionId);
    const latestNodes = latestRun?.data?.nodes || [];
    const latestNode = latestNodes[latestRun?.current_index || 0];
    const workflowStatus = {
      selected: selectedMethod && !selectedMethod.snapshotMissing ? {
        id: selectedMethod.id,
        title: selectedMethod.title,
        version: selectedMethod.version,
        nodes: selectedMethod.nodes.length,
        source: selectedMethod.builtin ? 'builtin' : selectedMethod.source || 'personal',
      } : null,
      run: latestRun ? {
        id: latestRun.run_id,
        state: latestRun.state,
        currentIndex: latestRun.current_index,
        revision: latestRun.revision,
        outcome: latestRun.data?.outcome || '',
        total: latestNodes.length,
        stageTitle: latestNode?.title || '',
        updatedAt: latestRun.updated_at,
      } : null,
    };
    const fallbackExecutionMode = state.policy?.executionMode || state.options?.executionMode || chatDefaults(st)?.executionMode || 'normal';
    const planner = plannerRoleSummary(st, sessionId, { executionMode: fallbackExecutionMode });
    const hostWorkers = hostWorkerLimitInfo(ctx);
    const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
    const stopState = taskStopState(state.policy, { agent, workers });
    const host = settingsHost(ctx);
    return { ok: true, ...state, scene, ...(competitionPreferences ? { options: competitionPreferences, policy: null } : {}), overview: taskOverview(st, sessionId), active: workers.active,
      hostWorkerLimit: hostWorkers.limit, hostWorkerInfo: hostWorkers, defaults: chatDefaults(st),
      executionMode: planner.executionMode, planner,
      stopState,
      workerRows: workers.workers || [],
      browserTakeover: browserTakeoverView(projectBrowsers.get(sessionId)),
      attention: taskAttention(st, sessionId),
      currentAction: taskCurrentAction(st, sessionId),
      // 「暂停中」：已请求停止但代理还在收尾（v6 第 8.2 节）；收尾结束才是「已暂停」。
      phase: state.phase === 'paused' && agent?.status === 'running' ? 'pausing' : state.phase,
      agentRunning: agent?.status === 'running',
      settingsView: settingsView(st, sessionId, { sceneId: scene?.sceneId, phase: state.phase, host }),
      modelBudget: state.policy ? modelBudgetOverview(st, sessionId) : null,
      workflowStatus };
  }
  if (String(endpoint).startsWith('curation.')) {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session) throw new Error('请选择当前可用的会话');
    const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
    const knowledge = knowledgeScope(st, sessionId, ctx);
    const projectKey = knowledge.projectKey;
    const scope = { projectKey, rootSession: knowledge.rootSession };
    if (endpoint === 'curation.available') {
      const model = curationModel(st, sessionId, agent, p.model);
      const route = model ? (/(?:local|ollama|lmstudio|llama|vllm|llm-studio)/i.test(model.provider) ? 'local' : 'cloud') : '';
      return { ok: true, available: !!curationGenerate(ctx) && !!model, model,
        route, routeLabel: route === 'local' ? '本地模型' : route === 'cloud' ? '云端模型' : '',
        reason: curationGenerate(ctx) ? (model ? '' : '当前会话没有可用的模型路线') : '宿主没有可用的 llm.stream 服务' };
    }
    if (endpoint === 'curation.latest') {
      const latest = latestAssistantAnswer(session);
      if (!latest) return { ok: false, code: 'nothing_to_curate', error: '没有可整理的回答正文' };
      const digest = crypto.createHash('sha256').update(latest.text).digest('hex').slice(0, 24);
      return { ok: true, text: latest.text, sourceRef: 'assistant:' + digest,
        model: curationModel(st, sessionId, agent, p.model) };
    }
    if (endpoint === 'curation.message') {
      const found = assistantAnswerById(session, p.messageId);
      if (!found) return { ok: false, code: 'message_not_found', error: '这条回答已不可读取，请重新选择' };
      return { ok: true, text: found.text, sourceRef: 'assistant:' + String(p.messageId),
        model: curationModel(st, sessionId, agent, p.model) };
    }
    if (endpoint === 'curation.start') {
      const generate = curationGenerate(ctx);
      if (!generate) return { ok: false, code: 'curation_unavailable', error: '此桌面版本暂不支持独立 AI 整理；仍可手动编辑原文并保存' };
      const latest = p.selectedText ? null : latestAssistantAnswer(session);
      const selectedText = String(p.selectedText || latest?.text || '');
      if (!selectedText.trim()) throw new Error('请选择一段回答或发现正文');
      const model = curationModel(st, sessionId, agent, p.model);
      if (!model) throw new Error('当前会话没有可用的模型路线；请先选择模型');
      const sourceRef = String(p.sourceRef || (latest
        ? 'assistant:' + crypto.createHash('sha256').update(selectedText).digest('hex').slice(0, 24)
        : 'selection:' + crypto.createHash('sha256').update(selectedText).digest('hex').slice(0, 24)));
      return { ok: true, curation: startKnowledgeCuration(st, {
        requestId: p.requestId, sessionId, selectedText, evidenceText: p.evidenceText,
        sourceRef, model, projectKey,
      }, generate) };
    }
    if (endpoint === 'curation.manual') {
      const latest = p.selectedText ? null : latestAssistantAnswer(session);
      const selectedText = String(p.selectedText || latest?.text || '');
      if (!selectedText.trim()) throw new Error('请选择一段回答或发现正文');
      return { ok: true, curation: createManualKnowledgeCuration(st, {
        requestId: p.requestId, sessionId, selectedText, evidenceText: p.evidenceText,
        sourceRef: p.sourceRef || ('manual:' + crypto.createHash('sha256').update(selectedText).digest('hex').slice(0, 24)),
        projectKey,
      }) };
    }
    if (endpoint === 'curation.get') return { ok: true, curation: getKnowledgeCuration(st, String(p.requestId || ''), scope) };
    if (endpoint === 'curation.update') return { ok: true,
      curation: updateKnowledgeCuration(st, String(p.requestId || ''), p.draft || p.patch || {}, { ...scope,
        expectedEditRevision: p.expectedEditRevision }) };
    if (endpoint === 'curation.cancel') return { ok: true,
      curation: cancelKnowledgeCuration(st, String(p.requestId || ''), scope) };
    if (endpoint === 'curation.discard') return { ok: true,
      curation: discardKnowledgeCuration(st, String(p.requestId || ''), scope) };
    if (endpoint === 'curation.save') return { ok: true,
      curation: saveKnowledgeCuration(st, String(p.requestId || ''), p, { ...scope,
        expectedEditRevision: p.expectedEditRevision }) };
    throw new Error('unknown curation endpoint: ' + endpoint);
  }
  // v6 5.5「登录账号（可选）」：列表只给名称与状态，秘密单独保存、永不随列表返回。
  if (['account.list', 'account.save', 'account.remove'].includes(endpoint)) {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session || presetOfSession(session, ctx) !== 'pentest') throw Error('请选择当前可用的Saker 会话');
    if (endpoint === 'account.list') return { ok: true, accounts: listAccounts(st, sessionId), statuses: ACCOUNT_STATUSES };
    if (endpoint === 'account.save') return { ok: true, account: saveAccount(st, sessionId, p), accounts: listAccounts(st, sessionId) };
    return { ok: true, accounts: removeAccount(st, sessionId, p.id) };
  }
  if (['prompt.library', 'prompt.draft', 'prompt.render'].includes(endpoint)) {
    const sessionId = String(p.sessionId || '');
    if (endpoint !== 'prompt.render' && !sessionId) throw new Error('sessionId required');
    const promptSession = sessionId ? (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId) : null
    const action = p.action || 'list';
    const validPromptSession = !sessionId || !!(promptSession && isSakerPreset(presetOfSession(promptSession, ctx)));
    if (!validPromptSession) {
      // A brand-new Desktop session may not have a persisted Saker session yet.
      // Built-in templates and read-only draft lists stay usable in the composer;
      // mutations that need a real session are still rejected.
      if (endpoint === 'prompt.draft' && ['list', 'read'].includes(action)) {
        const reason = '当前会话尚未持久化，草稿仅本次窗口保留';
        return action === 'list'
          ? { ok: true, drafts: [], persistent: false, reason }
          : { ok: true, draft: null, template: null, templateState: 'unavailable', persistent: false, reason };
      }
      if (!(endpoint === 'prompt.library' && ['list', 'search'].includes(action))
        && endpoint !== 'prompt.render') {
        throw new Error('请选择当前可用的 Saker 会话');
      }
    }
    const sceneId = validPromptSession && sessionId
      ? readSceneContext(st, sessionId, presetOfSession(promptSession, ctx))?.sceneId || ''
      : String(p.scene || '');
    if (endpoint === 'prompt.library') {
      if (action === 'list') {
        const user = listUserTemplates(st, {
          offset: p.offset, limit: p.limit, cursor: p.cursor, scene: sceneId,
          query: p.query, scope: p.scope, favoriteIds: p.favoriteIds,
        });
        return { ok: true, scene: sceneId, builtin: builtinTemplates({ scene: sceneId }), fields: promptFields(), user };
      }
      if (action === 'search') {
        const user = searchUserTemplates(st, {
          scene: sceneId, query: p.query, scope: p.scope, favoriteIds: p.favoriteIds,
        });
        let builtins = builtinTemplates({ scene: sceneId });
        if (String(p.scope || '') === 'common') {
          const favorites = new Set(Array.isArray(p.favoriteIds) ? p.favoriteIds : []);
          builtins = builtins.filter(template => template.common === true || favorites.has(template.id));
        }
        const results = [...searchTemplates(p.query ?? '', builtins), ...user.templates];
        return { ok: true, query: String(p.query ?? ''), scene: sceneId,
          results, total: results.length, user: { total: user.total, libraryTotal: user.libraryTotal } };
      }
      if (action === 'get') {
        const template = readUserTemplate(st, String(p.id ?? ''));
        return { ok: true, template: template || null, state: template ? (template.archived ? 'archived' : 'active') : 'missing' };
      }
      if (action === 'upsert') {
        const saved = upsertUserTemplateWithDraftSync(st, { ...p.template, draftSync: p.draftSync });
        return { ok: true, template: saved.template, draftSync: saved.draftSync };
      }
      if (action === 'archive') return { ok: true, ...archiveUserTemplate(st, p.id, p.expectedRevision) };
      if (action === 'delete') return { ok: true, ...deleteUserTemplate(st, p.id, p.expectedRevision) };
      if (action === 'save-as') return { ok: true, template: saveAsTemplate(st, p.template, p.newId) };
      if (action === 'import') return { ok: true, ...importUserTemplates(st, p.document, {
        operationId: p.operationId, scene: sceneId,
      }) };
      if (action === 'export') return { ok: true, ...exportUserTemplates(st) };
      throw new Error('未知 prompt.library 动作：' + action);
    }
    if (endpoint === 'prompt.render') {
      const template = builtinTemplates({ scene: String(p.scene || '') }).find(t => t.id === p.templateId) || readUserTemplate(st, p.templateId);
      if (!template) throw new Error('模板不存在：' + (p.templateId ?? ''));
      const values = p.values && typeof p.values === 'object' ? p.values : {};
      return { ok: true, ...renderTemplate(template, values), missing: missingRequired(template, values) };
    }
    // prompt.draft
    if (action === 'read') {
      const templateId = String(p.templateId ?? '');
      const draft = readDraft(st, sessionId, templateId);
      let templateState = 'missing';
      let template = null;
      if (templateId === '__new_prompt__' || /^(?:__new_prompt__:|prompt-new:|draft:)/.test(templateId)) {
        templateState = 'draft_only';
      } else if (templateId) {
        const builtin = builtinTemplates().find(item => item.id === templateId);
        if (builtin) {
          templateState = 'active';
          template = { ...builtin, scene: [...(builtin.scene || [])] };
        } else {
          const stored = readUserTemplate(st, templateId);
          if (stored) {
            templateState = stored.archived ? 'archived' : 'active';
            if (!stored.archived) template = stored;
          }
        }
      }
      return { ok: true, draft, template, templateState, persistent: true };
    }
    if (action === 'list') return { ok: true, drafts: listDrafts(st, sessionId), persistent: true };
    if (action === 'save') return { ok: true, draft: saveDraft(st, sessionId, { ...p, templateId: p.templateId }), persistent: true };
    throw new Error('未知 prompt.draft 动作：' + action);
  }
  if (endpoint === 'materials.list') {
    const sessionId = String(p.sessionId || '');
    const session = await readPentestSession(ctx, sessionId);
    // 带上会话工作区：资料列表要把工作区资产账本里"已收集"的资产也列出来（第 7.2 节）。
    const workspace = sessionWorkingDirectory(ctx, session, '');
    return { ok: true, ...materialsList(st, sessionId, { ...p, workspace }) };
  }
  if (endpoint === 'materials.detail') {
    const sessionId = String(p.sessionId || '');
    await readPentestSession(ctx, sessionId);
    return { ok: true, detail: materialsDetail(st, sessionId, { kind: String(p.kind || ''), id: String(p.id || ''),
      offset: Number.isInteger(p.offset) ? p.offset : undefined, limit: Number.isInteger(p.limit) ? p.limit : undefined }) };
  }
  if (endpoint === 'materials.import') {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session || presetOfSession(session, ctx) !== 'pentest') throw Error('请选择当前可用的Saker 会话');
    const material = importPastedMaterial(st, sessionId, { name: p.name, text: p.text });
    // 资料更新后按 ID 唤醒依赖它的工作（v6 第 8.3 节）：只叫声明过这条资料的工作，不广播。
// 完全相同原文只是「合并来源」（第 5.4 节），不是新版本 —— 不能假称「有新版本」去唤醒工作。
const woken = material.reused ? [] : wakeWorkersForMaterial(ctx, st, sessionId, 'file:' + material.id);
    return { ok: true, material, woken };
  }
  if (endpoint === 'materials.remove') {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session || presetOfSession(session, ctx) !== 'pentest') throw Error('请选择当前可用的Saker 会话');
    return { ok: true, ...removeMaterial(st, sessionId, { id: p.id }) };
  }
  if (endpoint === 'materials.viewed') {
    const sessionId = String(p.sessionId || '');
    await readPentestSession(ctx, sessionId);
    // 本地查看是普通数据动作：只记本地状态，不创建模型回合、不增加模型输入（v6 第 5.4.1 节）。
    // 与 materials.detail 分开，读取详情保持纯读。
    const kind = String(p.kind || ''), id = String(p.id || '');
    if (!kind || !id) throw Error('记录本地查看需要材料类型与 id');
    return { ok: true, view: recordMaterialView(st, sessionId, { materialId: materialReadKey(kind, id) }) };
  }
  if (endpoint === 'execution.list') {
    const sessionId = String(p.sessionId || '');
    await readPentestSession(ctx, sessionId);
    return { ok: true, ...executionLedger(st, sessionId, p) };
  }
  if (endpoint === 'usage.get') {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!sessionId || (session && presetOfSession(session, ctx) !== 'pentest'))
      return { ok: true, configured: false, unavailable: '当前场景不提供渗透测试用量' };
    await readPentestSession(ctx, sessionId);
    synchronizeStoppedProjectRun(st, sessionId);
    const overview = taskOverview(st, sessionId);
    const sessionCost = taskCostOverview(ctx, st, sessionId);
    const policy = overview.policy;
    const roundCost = policy?.startedAt ? taskCostOverview(ctx, st, sessionId, policy.startedAt) : null;
    const view = settingsView(st, sessionId, { host: settingsHost(ctx) });
    const knowledge = view.effective.knowledge;
    const access = knowledgeAccessSummary(st, sessionId);
    const compactCost = value => value ? {
      modelCalls: value.modelCalls, attemptCalls: value.attemptCalls, auxiliaryCalls: value.auxiliaryCalls,
      toolCalls: value.toolCalls, unknownUsageCalls: value.unknownUsageCalls,
      totalTokens: value.totalTokens, inputTokens: value.inputTokens, outputTokens: value.outputTokens,
      cacheReadTokens: value.cacheReadTokens, cacheWriteTokens: value.cacheWriteTokens,
      elapsedModelMs: value.elapsedModelMs, unavailableSessions: value.unavailableSessions,
      dataUpdatedAt: value.dataUpdatedAt, unattributedCalls: value.unattributedCalls,
      usageBreakdown: value.usageBreakdown, billing: value.billing,
      sessions: value.sessions.map(row => ({ sessionId: row.sessionId, role: row.role, available: row.available,
        modelCalls: row.modelCalls, toolCalls: row.toolCalls, unknownUsageCalls: row.unknownUsageCalls,
        totalTokens: row.totalTokens })),
    } : null;
    const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
    const workers = siteWorkerView(st, sessionId);
    const mcpServers = (sessionCost.toolUsage?.mcpServers || []).map(item => ({
      server: item.server, status: 'unknown', called: item.called, returned: item.returned,
    }));
    const layers = {
      knowledge: {
        allowed: knowledge.enabled === true,
        available: knowledge.available === true,
        explicit: knowledge.explicit === true,
        provided: access.model.returned,
        called: access.model.searches + access.model.reads,
        returned: access.model.returned,
        blocked: access.model.blocked,
        referenced: null, referencedStatus: 'unknown',
        state: access.model.status,
      },
      tools: { allowed: null, provided: null, called: sessionCost.toolUsage?.called ?? null,
        returned: sessionCost.toolUsage?.returned ?? null, referenced: null, referencedStatus: 'unknown' },
      mcp: mcpServers.length ? { status: 'unknown', servers: mcpServers } : { status: 'unknown', servers: [] },
      note: '已调用与已返回来自只读事件计数；“已引用”没有可靠关联时保持未知，不把返回结果自动当成被答复采用。',
    };
    const snapshotAt = Math.max(Number(sessionCost.dataUpdatedAt) || 0, Number(access.lastAt) || 0) || null;
    return { ok: true, configured: overview.configured, roundId: view.roundId, roundApplicable: !!roundCost,
      dataUpdatedAt: snapshotAt, snapshotAt, elapsedSeconds: policy
        ? Math.max(0, Math.floor((Math.min(Date.now(), policy.finishedAt ?? Infinity, policy.budget.deadline ?? Infinity) - policy.startedAt) / 1000)) : 0,
      operations: policy ? { used: policy.used.toolCalls, budget: policy.budget.toolCalls } : null,
      unmetered: policy ? { used: policy.used.unmeteredToolCalls ?? 0, budget: policy.budget.unmeteredToolCalls ?? null } : null,
      // 网站回执数：宿主真正落库的目标执行回执。工具调用数不等于目标请求数——
      // 用宿主 shell 发的请求不会进这里，这一列让"请求发生了但没证据"看得见（第 8.2 节分列计量）。
      receipts: { total: Number(st.db.prepare('SELECT COUNT(*) AS n FROM execution_receipts WHERE session_id=?').get(sessionId)?.n ?? 0) },
      // 本地/规划类工具调用（status/context/research/读写/检索）：不占目标预算，但要如实显示。
      localTools: { used: policy?.used?.localToolCalls ?? 0 },
      modelBudget: modelBudgetOverview(st, sessionId),
      refused: modelBudgetOverview(st, sessionId)?.blocked ?? null,
      cost: compactCost(roundCost || sessionCost),
      roundCost: compactCost(roundCost), sessionCost: compactCost(sessionCost),
      costBasis: roundCost ? 'current-round-and-session' : 'session-only',
      layers, stopState: taskStopState(policy, { agent, workers }) };
  }
  if (endpoint.startsWith('knowledge.'))
    return { ok: false, code: 'feature_removed', error: '知识库功能已移除；项目文档和用户材料仍可按需读取。' };
  if (endpoint === 'diagnostics.request') {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session || presetOfSession(session, ctx) !== 'pentest') throw Error('请选择当前可用的Saker 会话');
    return { ok: true, ...requestDiagnosticsView(session, sessionId) };
  }
  if (endpoint === 'task.events') {
    const sessionId = String(p.sessionId || '');
    await readPentestSession(ctx, sessionId);
    return { ok: true, ...listTaskEvents(st, sessionId, { afterCursor: Number.isInteger(p.afterCursor) ? p.afterCursor : 0, limit: Number.isInteger(p.limit) ? p.limit : 50 }) };
  }
  if (endpoint === 'component.status') {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session || !['pentest', 'code-audit'].includes(presetOfSession(session, ctx)))
      throw new Error('请选择当前可用的 Saker 测试或代码审计会话');
    return { ok: true, ...componentStatus(st, sessionId) };
  }
  if (endpoint === 'test.content') {
    return { ok: false, code: 'feature_removed', error: '固定测试内容清单已移除；请直接用本轮问题说明测试重点。' };
  }
  if (endpoint === 'task.scenario') {
    const sessionId = String(p.sessionId || '');
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!session || presetOfSession(session, ctx) !== 'pentest') throw new Error('请选择当前可用的Saker 会话');
    if (readTaskPolicy(st, sessionId)) throw new Error('任务已开始，不能切换场景');
    let sceneId
    try { sceneId = normalizeScene(p.scenario, 'pentest') } catch { throw new Error('请选择自由会话或按清单检查'); }
    if (!['free', 'cases'].includes(sceneId)) throw new Error('请选择自由会话或按清单检查');
    const legacyScenario = sceneId === 'cases' ? 'project' : 'pentest'
    const row = st.db.prepare('SELECT record FROM task_flow_choice WHERE session_id=?').get(sessionId);
    const choice = { ...(row ? JSON.parse(row.record) : {}), scenario: legacyScenario, sceneId };
    st.db.prepare('INSERT INTO task_flow_choice(session_id,record) VALUES(?,?) ON CONFLICT(session_id) DO UPDATE SET record=excluded.record').run(sessionId, JSON.stringify(choice));
    writeSceneContext(st, sessionId, sceneId, { presetId: 'pentest', expectedRevision: p.expectedSceneRevision, requestId: p.requestId })
    return { ok: true, scenario: sceneId, legacyScenario };
  }
  if (endpoint === 'role.status') {
    const sessionId = String(p.sessionId || '');
    if (!sessionId) throw new Error('sessionId required');
    let sessions;
    try { sessions = ctx.sessions || ctx.get?.('sessions'); } catch { /* unavailable */ }
    const session = sessions?.get(sessionId);
    if (!session || !isSakerPreset(presetOfSession(session, ctx))) throw new Error('请选择当前可用的Saker 会话');
    const rootId = siteWorkerParent(st, sessionId) || sessionId;
    const manager = roleManagers.get(ctx);
    const agent = (ctx.agents || ctx.get?.('agents'))?.get(rootId);
    if (manager && agent) return manager.status(agent);
    return { ok: true, rootId, ...readRoleStatus(st, rootId), workers: siteWorkerView(st, rootId) };
  }
  if (['task.status', 'task.choose', 'task.settings', 'task.settings-result', 'task.start', 'task.cancel', 'task.resume', 'task.cleanup', 'task.new-round', 'task.interaction', 'task.workers', 'task.explain', 'task.limits', 'task.mode', 'task.budget', 'task.execution-mode', 'task.pending-apply', 'task.pending-cancel', 'task.continue', 'task.continue-current', 'task.takeover', 'task.takeover-resume', 'task.review'].includes(endpoint)) {
    const sessionId = String(p.sessionId || '');
    if (!sessionId) throw new Error('sessionId required');
    let sessions;
    try { sessions = ctx.sessions || ctx.get?.('sessions'); } catch { /* unavailable */ }
    const session = sessions?.get(sessionId);
    if (endpoint === 'task.status' && presetOfSession(session, ctx) === 'ctf-solver') {
      const scene = readSceneContext(st, sessionId, 'ctf-solver')
      const hostWorkers = hostWorkerLimitInfo(ctx);
      return { ok: true, configured: true, phase: 'ready', policy: null, options: scene?.preferences || {},
        scene, overview: null, active: false, hostWorkerLimit: hostWorkers.limit, hostWorkerInfo: hostWorkers,
        settingsView: settingsView(st, sessionId, { sceneId: 'competition', phase: 'ready', host: settingsHost(ctx) }) }
    }
    if (endpoint !== 'task.status') {
      const competitionSession = presetOfSession(session, ctx) === 'ctf-solver';
      if (!session || (!competitionSession && presetOfSession(session, ctx) !== 'pentest')) throw new Error('请选择当前可用的Saker 会话');
      if (endpoint !== 'task.settings-result' && typeof ctx.tools?.guard !== 'function') throw new Error('桌面宿主缺少任务预算守卫');
      if (endpoint === 'task.takeover') {
        const policy = readTaskPolicy(st, sessionId);
        if (!policy?.startedAt) throw new Error('当前没有可接管的测试任务');
        if (p.expectedPolicyRev !== undefined && Number(p.expectedPolicyRev) !== policy.policyRev)
          throw new Error('任务状态已变化，请刷新后重试');
        if (policy.manualTakeover?.active) {
          const browser = projectBrowsers.get(sessionId);
          return { ok: true, manualTakeover: policy.manualTakeover, browser: browserTakeoverView(browser), policy };
        }
        const currentState = taskPolicyStatus(st, sessionId);
        const terminal = policy.parentSession || policy.cancelled || policy.planComplete || [
          'cancelled', 'plan_complete', 'queue_complete', 'first_verified_rce', 'first_verified_high',
          'time_budget_exhausted', 'tool_budget_exhausted',
        ].includes(currentState.reason) || String(currentState.reason || '').startsWith('model_budget:')
          || (currentState.stopped && !['turn_ended', 'paused:needs-user'].includes(currentState.reason));
        if (terminal)
          throw new Error('本轮已经结束；请创建下一轮后再接管浏览器');
        const browser = projectBrowsers.get(sessionId);
        if (!browser || browser.closed)
          throw new Error('当前没有可显示的浏览器页面；请先让模型打开目标页面');
        let run = null;
        if (policy.scenario === 'project') {
          run = activeProjectRun(st, sessionId);
          if (!run || ['completed', 'cancelled', 'failed'].includes(run.state))
            throw new Error('当前项目运行不在可接管状态');
          run = pauseProjectRun(st, sessionId, run.runId, {
            code: 'needs-user', reason: '人工接管浏览器', at: new Date().toISOString(),
          }, p.expectedControlRev);
        } else {
          pauseTaskPolicy(st, sessionId, {
            code: 'needs-user', reason: '人工接管浏览器', evidence: 'desktop-user requested direct browser operation',
          }, 'manual-takeover');
        }
        const taken = setManualTakeover(st, sessionId, {
          runId: run?.runId,
          controlRev: run?.controlRev,
          identityRef: browser.identityRef,
        });
        browser.trafficSource = 'human-takeover';
        const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
        let controlWarning = '';
        if (agent?.status === 'running') {
          try {
            if (typeof agent.cancel !== 'function') controlWarning = '模型停止接口不可用；目标动作已被阻断';
            else agent.cancel({ kind: 'user' });
          } catch (error) {
            controlWarning = '模型停止请求未确认：' + (error.message || error);
          }
        }
        return {
          ok: true, manualTakeover: taken.manualTakeover, browser: browserTakeoverView(browser),
          policy: taken, ...(run ? { run } : {}), ...(controlWarning ? { warning: controlWarning } : {}),
        };
      }
      if (endpoint === 'task.takeover-resume') {
        const policy = readTaskPolicy(st, sessionId);
        if (!policy?.manualTakeover?.active) throw new Error('当前没有人工接管');
        if (p.expectedPolicyRev !== undefined && Number(p.expectedPolicyRev) !== policy.policyRev)
          throw new Error('任务状态已变化，请刷新后重试');
        const browser = projectBrowsers.get(sessionId);
        if (!browser || browser.closed)
          throw new Error('浏览器已关闭；请重新打开页面后再继续');
        if (String(browser.identityRef || '') !== String(policy.manualTakeover.identityRef || ''))
          throw new Error('当前浏览器身份与接管开始时不一致');
        const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
        if (typeof agent?.followup !== 'function' || agent.status === 'running')
          throw new Error('模型仍在收尾或不可用，请稍后继续');
        let page;
        try {
          page = await browser.observe();
        } catch (error) {
          throw new Error('无法读取接管后的页面，仍未继续：' + (error.message || error));
        }
        const current = readTaskPolicy(st, sessionId);
        if (!current?.manualTakeover?.active || current.policyRev !== policy.policyRev)
          throw new Error('人工接管状态已变化，请刷新后重试');
        const observationRef = saveHumanTakeoverObservation(st, sessionId, policy, page);
        let run = null;
        let resumedPolicy;
        try {
          clearManualTakeover(st, sessionId, observationRef);
          if (policy.scenario === 'project') {
            run = resumeProjectRun(st, sessionId, policy.manualTakeover.runId, p.expectedControlRev,
              modelAdmissions.get(ctx)?.runtimeId || '');
          }
          resumedPolicy = readTaskPolicy(st, sessionId);
          browser.trafficSource = 'agent';
          const target = page?.url ? '当前页面 ' + redactText(String(page.url)) : '当前浏览器页面';
          const text = policy.scenario === 'project'
            ? `继续当前文档测试。人工接管已结束，程序已重新观察${target}，观察引用 ${observationRef}。先核对最新页面和身份状态，再继续未完成项；不要重放人工已完成的业务动作，不重建运行、不重置额度。`
            : `继续当前自由会话。人工接管已结束，程序已重新观察${target}，观察引用 ${observationRef}。先核对最新页面和身份状态，再继续原任务；不要重放人工已完成的业务动作，不重置额度。`;
          // 注入安全：由同源 Desktop RPC 在人工接管结束后恢复空闲代理，不在 Session.append 临界区。
          await agent.followup({ id: `saker-takeover-resume-${sessionId}-${policy.policyRev}`,
            role: 'user', source: sakerNoticeSource('人工接管后恢复'), content: [{ type: 'text', text }] });
        } catch (error) {
          if (policy.scenario === 'project') {
            const currentRun = readProjectRun(st, sessionId, policy.manualTakeover.runId);
            if (currentRun && ['preparing', 'running', 'waiting'].includes(currentRun.state)) {
              run = pauseProjectRun(st, sessionId, currentRun.runId, {
                code: 'needs-user', reason: '人工操作已结束，但模型未能继续',
              }, currentRun.controlRev);
            }
          }
          const currentPolicy = readTaskPolicy(st, sessionId) || policy;
          writeTaskPolicy(st, sessionId, {
            ...currentPolicy,
            manualTakeover: policy.manualTakeover,
            blocker: { code: 'needs-user', reason: '人工操作已结束，但模型未能继续',
              source: 'manual-takeover', evidence: String(error.message || error), recordedAt: Date.now() },
          }, 'manual-takeover-resume-delivery-failed');
          browser.trafficSource = 'human-takeover';
          throw new Error('模型未能继续，已保留暂停状态：' + (error.message || error));
        }
        return {
          ok: true, manualTakeover: null, browser: browserTakeoverView(browser),
          policy: resumedPolicy, observationRef, page: redactValue(page), ...(run ? { run } : {}),
        };
      }
      if (endpoint === 'task.settings-result')
        return readSettingsRequest(st, sessionId, p.requestId, settingsHost(ctx));
      if (endpoint === 'task.review') {
        const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
        const manager = purposeManagers.get(ctx);
        if (!agent || !manager) throw new Error('当前会话或复核助手不可用；请刷新后再试');
        const state = taskPolicyStatus(st, sessionId);
        if (!state.configured || state.stopped) throw new Error('先启动当前测试任务，再请求独立复核');
        if (Number(state.policy.workerLimit || 0) < 1)
          throw new Error('当前协作人数为 0；先在“多助手”里至少启用 1 个，再请求独立复核');
        const result = await manager.run(agent, 'review', p.signal);
        if (!result.ok) throw new Error(result.error || '独立复核未完成');
        return { ok: true, childId: result.childId, purpose: 'review', model: result.model,
          output: result.output || '', stopReason: result.stopReason || 'completed',
          workers: siteWorkerView(st, sessionId) };
      }
      if (['task.choose', 'task.settings', 'task.interaction', 'task.workers', 'task.explain',
        'task.limits', 'task.mode', 'task.budget'].includes(endpoint)) {
        const patch = p.patch !== undefined ? p.patch : legacySettingsPatch(endpoint, p);
        const host = settingsHost(ctx);
        const request = p.patch !== undefined
          ? { requestId: p.requestId, expected: p.expected || {}, patch }
          : { requestId: p.requestId || ('legacy-settings-' + crypto.randomUUID()),
            expected: null, patch };
        const result = request.expected === null
          ? legacySaveTaskSettings(st, sessionId, patch, host, request.requestId)
          : saveTaskSettings(st, sessionId, request, host);
        return result;
      }
      else if (endpoint === 'task.pending-apply') applyPendingTaskChange(st, sessionId, 'desktop-user');
      else if (endpoint === 'task.pending-cancel') cancelPendingTaskChange(st, sessionId, 'desktop-user');
      else if (endpoint === 'task.execution-mode') {
        const currentPolicy = readTaskPolicy(st, sessionId);
        const hostWorkers = hostWorkerLimitInfo(ctx);
        const currentView = settingsView(st, sessionId, { host: settingsHost(ctx) });
        const currentMode = String(currentPolicy?.executionMode || currentView.effective?.executionMode || 'normal');
        if (p.expectedExecutionMode !== undefined) {
          if (String(p.expectedExecutionMode) !== currentMode)
            throw Object.assign(new Error('执行模式已被其他窗口修改，请刷新后重试'), { code: 'settings-conflict' });
        } else if (p.expectedPolicyRev !== undefined && Number(p.expectedPolicyRev) !== Number(currentPolicy?.policyRev)) {
          throw Object.assign(new Error('执行模式已被其他窗口修改，请刷新后重试'), { code: 'settings-conflict' });
        }
        if (p.expectedSettingsRevision !== undefined
          && Number(p.expectedSettingsRevision) !== Number(currentView.settingsRevision))
          throw Object.assign(new Error('执行模式已被其他窗口修改，请刷新后重试'), { code: 'settings-conflict' });
        const saved = setTaskExecutionMode(st, sessionId, p.executionMode ?? p.mode, 'desktop-user', {
          hostWorkerKnown: hostWorkers.known, hostWorkerLimit: hostWorkers.limit,
          preserveZeroWorkers: !currentPolicy && Number(currentView.effective.workers) === 0,
        });
        if (saved.executionMode === 'collaborative') scheduleCollaborationFor(ctx, sessionId, 0);
        else clearCollaborationFor(ctx, sessionId);
        const view = settingsView(st, sessionId, { host: settingsHost(ctx) });
        return { ok: true, ...saved, settingsView: view, settingsRevision: view.settingsRevision,
          planner: plannerRoleSummary(st, sessionId, { executionMode: saved.executionMode }) };
      }
      else if (endpoint === 'task.continue' || endpoint === 'task.continue-current') {
        if (readTaskPolicy(st, sessionId)?.manualTakeover?.active)
          throw new Error('人工接管进行中，请在状态行点击“继续测试”');
        if (p.note !== undefined && (typeof p.note !== 'string' || p.note.length > 2000)) throw Error('补充思路应为2000字以内文本');
        const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
        if (typeof agent?.followup !== 'function' || agent.status === 'running') throw new Error('请先等待当前回合结束，再确认继续');
        const state = taskPolicyStatus(st, sessionId);
        const before = state.policy;
        if (before?.pendingChange)
          throw new Error('还有待确认的任务变更；请先确认或取消该变更');
        const ordinaryContinuation = state.reason === 'turn_ended';
        const policy = ordinaryContinuation
          ? resumeTurnEndedTask(st, sessionId, 'desktop-continue')
          : confirmTaskCheckpoint(st, sessionId, 'desktop-user');
        if (!policy) throw new Error('当前任务不能按普通回合继续');
        try {
          // 注入安全：桌面确认 RPC 在空闲代理上追加，不在 Session.append 临界区内。
          await agent.followup({ id: `saker-continue-${sessionId}-${policy.policyRev}`, role: 'user', source: sakerNoticeSource('用户确认继续'),
            content: [{ type: 'text', text: `[Saker 用户确认${ordinaryContinuation ? '继续当前任务' : '继续'}] `+taskPrompt(taskPolicyStatus(st, sessionId))+(p.note?.trim()?'\n用户补充思路：'+p.note.trim()+'\n':'')+'沿用户指定的思路继续，保留原任务编号、预算、证据与未完成项。' }] });
        } catch (error) {
          if (ordinaryContinuation)
            writeTaskPolicy(st, sessionId, { ...policy, turnEndedAt: before.turnEndedAt, finishedAt: before.finishedAt }, 'continuation-delivery-failed');
          else
            writeTaskPolicy(st, sessionId, { ...policy, awaitingConfirmation: before.awaitingConfirmation }, 'confirmation-delivery-failed');
          throw new Error('未能投递继续消息，任务保持原状态：'+error.message);
        }
      }
      else if (endpoint === 'task.start') {
        const draftView = settingsView(st, sessionId, { host: settingsHost(ctx) });
        const startModelCalls = p.policy?.budget?.modelCalls??draftView.effective.budget.modelCalls;
        const startTokens = p.policy?.budget?.tokens??draftView.effective.budget.tokens;
        if((startModelCalls!==undefined&&startModelCalls!==null||startTokens!==undefined&&startTokens!==null) && !modelAdmissions.get(ctx)?.available)
          throw new Error('宿主缺少模型请求准入钩子，不能执行共享模型额度');
        if(startTokens!==undefined&&startTokens!==null && !modelTokenBudgetAvailable(ctx))
          throw new Error('宿主缺少可靠的模型输入计数钩子，不能执行严格 token 额度');
        const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
        if (typeof agent?.followup !== 'function') throw new Error('当前代理不可用，任务尚未开始；请打开该会话后重试');
        if (agent.status === 'running') throw new Error('当前模型仍在运行，请先停止或等待完成');
        const policyInput = { ...(p.policy || {}) };
        const hostWorkers = hostWorkerLimitInfo(ctx);
        const explicitWorkers = policyInput.budget && Object.prototype.hasOwnProperty.call(policyInput.budget, 'workers');
        const draftHost = settingsHost(ctx);
        const draftWorkers = Number(settingsView(st, sessionId, { host: draftHost }).effective.workers) || 0;
        const requestedWorkers = explicitWorkers ? Number(policyInput.budget.workers) : draftWorkers;
        if (!hostWorkers.known || hostWorkers.limit === 0) {
          if (requestedWorkers > 0)
            throw new Error(hostWorkers.known
              ? `宿主子代理上限为 0，不能按 ${requestedWorkers} 启动；请先调整宿主上限`
              : `宿主子代理上限未读取到（${hostWorkers.reason}），不能按 ${requestedWorkers} 启动`);
          policyInput.budget = { ...(policyInput.budget || {}), workers: 0 };
        } else if (requestedWorkers > hostWorkers.limit) {
          throw new Error(`worker limit exceeds host maxActiveSubagents (${hostWorkers.limit}); allowed 0 and ${hostWorkers.limit}`);
        } else if (!explicitWorkers) {
          policyInput.budget = { ...(policyInput.budget || {}), workers: Math.min(hostWorkers.limit, requestedWorkers) };
        }
        const policy = startTaskPolicy(st, sessionId, policyInput);
        reconcileSceneFromTask(st, sessionId, 'free', 'pentest')
        try {
          // 注入安全：由桌面 task.start RPC 在空闲代理上触发，不在 Session.append 临界区内。
          const startText = policy.plannerMode === 'internal-deterministic'
            ? `协作执行已开启：当前任务为“${policy.requestText || policy.question || policy.target}”。系统会自动拆分下一步、执行单次验证并核对回执；你只负责用户沟通和最终汇总，不要自行执行目标测试或重复创建任务。除非确需用户登录、验证码或外部凭据，否则继续推进。`
            : `请开始用户已经设置的任务：${policy.requestText || policy.question}。用户决定目标、范围、重点和硬限制；模型自行选择方法、工具与顺序，直接复用已有资料并执行范围内工作；不要重复开始任务或重置预算。缺少关键条件、遇到阻碍或当前路径结束时再向用户说明。`;
          agent.followup({ id: `saker-task-${sessionId}-${policy.startedAt}`, role: 'user',
            content: [{ type: 'text', text: startText }], source: sakerNoticeSource('任务开始') });
          if (policy.plannerMode === 'internal-deterministic') scheduleCollaborationFor(ctx, sessionId, 50);
        } catch (error) {
          updateTaskProgress(st, sessionId, { cancelled: true });
          try {
            const latest = readTaskPolicy(st, sessionId);
            if (latest) writeTaskPolicy(st, sessionId, {
              ...latest,
              stopRequest: { at: Date.now(), source: 'host-rejected', agentCancel: 'failed',
                reason: String(error?.message || error).slice(0, 200) },
              stopUnconfirmed: true,
            }, 'task-stop-requested', { source: 'host-rejected' });
          } catch { /* the failure remains visible as the cancelled policy */ }
          throw new Error(`模型未能开始，已停止本轮，请保留资料后重新选择问题：${error.message}`);
        }
      }
      else if (endpoint === 'task.resume') {
        if (readTaskPolicy(st, sessionId)?.manualTakeover?.active)
          throw new Error('人工接管进行中，请在状态行点击“继续测试”');
        resumeTaskPolicy(st, sessionId, p.note, 'desktop-user');
      }
      else if (endpoint === 'task.cancel') {
        const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
        const current = readTaskPolicy(st, sessionId);
        if (!current) throw new Error('当前没有可停止的任务');
        const at = Date.now();
        updateTaskProgress(st, sessionId, { cancelled: true });
        const mark = (agentCancel, extra = {}) => {
          const latest = readTaskPolicy(st, sessionId);
          if (!latest) return null;
          return writeTaskPolicy(st, sessionId, {
            ...latest,
            stopRequest: { at, source: 'desktop-user-stop', agentCancel },
            ...(agentCancel === 'failed' || agentCancel === 'unavailable' ? { stopUnconfirmed: true } : {}),
            ...extra,
          }, 'task-stop-requested', { source: 'desktop-user' });
        };
        if (typeof agent?.cancel !== 'function') {
          mark('unavailable');
          throw new Error('当前代理不可用，尚未确认模型停止；停止待确认，请打开该会话后重试');
        }
        try {
          const cancelled = agent.cancel({ kind: 'user' });
          mark('requested');
          if (cancelled && typeof cancelled.catch === 'function') {
            cancelled.catch(() => { try { mark('failed'); } catch { /* keep the visible unconfirmed stop */ } });
          }
        } catch (error) {
          mark('failed');
          throw new Error('停止请求未确认，停止待确认：' + (error?.message || error));
        }
      }
      else if (endpoint === 'task.new-round') {
        const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
        if (agent?.status === 'running') throw new Error('当前模型仍在运行，请先停止或等待完成');
        archiveTaskRound(st, sessionId, 'desktop-user');
      }
      if (endpoint === 'task.cancel' || endpoint === 'task.cleanup') {
        const manager = workerManagers.get(ctx), agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
        if (siteWorkerView(st, sessionId).active) {
          if (!manager || !agent) throw new Error('当前代理不可用；子代理释放尚未确认，请刷新或重启宿主后核对');
          const purposeManager = purposeManagers.get(ctx);
          if (!purposeManager) throw new Error('用途助手管理器尚未就绪，释放未确认');
          const retained = await purposeManager.cleanup(agent, p.childId);
          const roleManager = roleManagers.get(ctx);
          if (roleManager) await roleManager.stop(agent, {
            ...(p.childId ? { instanceId: p.childId } : { all: true }),
            reason: endpoint === 'task.cancel' ? 'desktop-user cancelled' : 'desktop-user cleanup',
          }, AbortSignal.timeout(15000));
          if (!p.childId || !readTaskPolicy(st, p.childId)?.purposeTask)
            await manager.cleanup(agent, p.childId, endpoint === 'task.cancel' ? 'desktop-user cancelled' : 'desktop-user cleanup');
          if (retained.length) throw new Error('部分助手释放未确认，名额已保留；请重试清理');
        }
      }
    }
    let workers = siteWorkerView(st, sessionId);
    const manager = workerManagers.get(ctx), agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
    if (manager && agent && workers.workers.length) workers = await manager.status(agent);
    synchronizeStoppedProjectRun(st, sessionId);
    let overview = taskOverview(st, sessionId), cost = taskCostOverview(ctx, st, sessionId);
    let stopState = taskStopState(overview.policy, { agent, workers });
    if (stopState.requested && stopState.confirmed && overview.policy && !overview.policy.stopConfirmedAt) {
      try {
        const confirmed = writeTaskPolicy(st, sessionId, {
          ...overview.policy,
          stopConfirmedAt: Date.now(),
          stopRequest: { ...(overview.policy.stopRequest || {}), agentCancel: 'confirmed' },
        }, 'task-stop-confirmed', { source: 'host-observation' });
        overview = { ...taskOverview(st, sessionId), policy: confirmed };
        stopState = taskStopState(overview.policy, { agent, workers });
      } catch { /* status still reports the observation if persistence fails */ }
    }
    const takeoverBrowser = projectBrowsers.get(sessionId);
    const planner = plannerRoleSummary(st, sessionId, {
      executionMode: overview.policy?.executionMode || overview.options?.executionMode
        || chatDefaults(st)?.executionMode || 'normal',
    });
    const hostWorkers = hostWorkerLimitInfo(ctx);
    return { ok: true, isPentest: presetOfSession(session, ctx) === 'pentest',
      hostWorkerLimit: hostWorkers.limit, hostWorkerInfo: hostWorkers, ...overview, ...workers, cost,
      stopState,
      executionMode: planner.executionMode, planner,
      browserTakeover: browserTakeoverView(takeoverBrowser),
      attention: taskAttention(st, sessionId),
      // 「暂停中」：已请求停止但代理还在收尾（v6 第 8.2 节）。
      phase: overview.phase === 'paused' && agent?.status === 'running' ? 'pausing' : overview.phase,
      roundCost: overview.policy ? taskCostOverview(ctx, st, sessionId, overview.policy.startedAt) : null,
      modelBudget: overview.policy ? modelBudgetOverview(st,sessionId) : null,
      settingsView: settingsView(st, sessionId, {
        phase: overview.phase === 'paused' && agent?.status === 'running' ? 'pausing' : overview.phase,
        host: settingsHost(ctx),
      }),
      previousRounds: st.db.prepare('SELECT count(*) AS n FROM task_rounds WHERE session_id=?').get(sessionId).n,
      elapsedSeconds: overview.policy ? Math.max(0, Math.floor((Math.min(Date.now(), overview.policy.finishedAt ?? Infinity, overview.policy.budget.deadline ?? Infinity) - overview.policy.startedAt) / 1000)) : 0 };
  }
  if (endpoint === 'context.assets') {
    const sessionId = String(p.sessionId || '');
    if (!sessionId) throw new Error('sessionId required');
    const context = readTaskContext(st, sessionId);
    const policy = readTaskPolicy(st, sessionId);
    const limits = policy ? effectivePolicy(st, policy) : null;
    const includeWorkspace = p.source === 'workspace';
    const session = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    let ledgerAssets = [];
    if (includeWorkspace) try {
      const workspace = sessionWorkingDirectory(ctx, session);
      ledgerAssets = readInventory(workspace).assets.map(asset => ({
        ...asset,
        id: 'inventory:' + asset.id,
        url: asset.target || asset.url,
        inScope: limits ? taskScopeAllowsAsset(limits, asset) : false,
        source: 'workspace-asset-inventory',
      }));
    } catch { /* session workspace unavailable: keep task references only */ }
    const identities = new Set();
    const combined = [...(context?.assets || []), ...ledgerAssets].map(row => ({
      ...row,
      inScope: limits ? taskScopeAllowsAsset(limits, row) : false,
    })).filter(row => {
      let identity = String(row.url || row.target || row.host || row.ip || row.id);
      try {
        const url = new URL(row.url || row.target);
        url.hash = '';
        identity = url.href;
      } catch { /* retain host/IP identity */ }
      if (identities.has(identity)) return false;
      identities.add(identity);
      return true;
    });
    const query = String(p.query || '').trim().toLowerCase();
    const offset = Math.max(0, Number(p.offset) || 0);
    const limit = Math.max(1, Math.min(100, Number(p.limit) || 30));
    const rows = combined.filter(row => !query
      || [row.id, row.url, row.host, row.ip, ...(row.sources || [])].join(' ').toLowerCase().includes(query));
    const page = rows.slice(offset, offset + limit);
    return { ok: true, source: includeWorkspace ? 'workspace' : 'task', rows: page, total: rows.length,
      offset, nextOffset: offset + page.length < rows.length ? offset + page.length : null };
  }
  if (endpoint === 'context.index' || endpoint === 'context.detail') {
    const sessionId = String(p.sessionId || '');
    if (!sessionId) throw new Error('sessionId required');
    const context = readTaskContext(st, sessionId);
    if (endpoint === 'context.detail' && p.version !== undefined && ['request', 'method'].includes(p.kind)) {
      const field = p.kind === 'request' ? 'requests' : 'methods';
      if (!context?.[field].some(row => row.id === p.id && (row.revision || row.version) === p.version)) {
        const item = readTaskRecord(st, sessionId, p.kind, p.id, p.version);
        if (!item) throw new Error('record not found in current session');
        return { ok: true, item, historical: true, text: '历史版本，须核对当前身份和基线后使用：\n' + JSON.stringify(item, null, 2) };
      }
    }
    return { ok: true, ...taskContextView(context, endpoint === 'context.index' ? { offset: p.offset } : p) };
  }
	if (endpoint === 'delivery.bundle') {
		const sessionId = String(p.sessionId ?? '');
		if (!sessionId) throw new Error('sessionId required');
		// 宿主可以显式提供交付读取授权钩子；不能让撤销权限后的旧预览继续凭
		// 历史快照取字节。历史轮和已归档会话不在活动会话表里，但仍允许只读
		// 导出；授权钩子缺失时沿用宿主路由已完成的等价判定。
		await resolveDeliveryAuthorization(ctx, sessionId);
		const policy = readTaskPolicy(st, sessionId) || {};
		const hasRound = Object.prototype.hasOwnProperty.call(p, 'roundId');
		const requestedRound = String(p.roundId ?? '').trim();
		if (hasRound && !requestedRound) throw new Error('roundId is invalid');
		let roundWindow = null;
		if (requestedRound) {
			const prefix = sessionId + ':';
			if (!requestedRound.startsWith(prefix)) throw new Error('roundId is invalid');
			const suffix = requestedRound.slice(prefix.length);
			const startedAt = Number(suffix);
			if (!Number.isSafeInteger(startedAt) || startedAt <= 0 || String(startedAt) !== suffix) throw new Error('roundId is invalid');
			if (Number(policy.startedAt) === startedAt) {
				roundWindow = { start: startedAt, end: Infinity };
			} else {
				const row = st.db.prepare('SELECT record FROM task_rounds WHERE session_id=? AND started_at=?').get(sessionId, startedAt);
				const record = row?.record ? JSON.parse(row.record) : null;
				if (!row || !record) throw new Error('该轮无可用报告');
				roundWindow = { start: startedAt, end: Number(record.endedAt) || Infinity };
			}
		}
		const timeOf = value => {
			const raw = value?.at ?? value?.updatedAt ?? value?.createdAt ?? value?.updated_at ?? value?.created_at;
			const numeric = Number(raw);
			if (Number.isFinite(numeric) && numeric > 0) return numeric;
			const parsed = Date.parse(String(raw || ''));
			return Number.isFinite(parsed) ? parsed : 0;
		};
		const inRound = value => !roundWindow || (() => {
			const at = timeOf(value);
			return at > 0 && at >= roundWindow.start && at < roundWindow.end;
		})();
		const reports = listOrdinaryReports(st, sessionId, {
			limit: 10000,
			startedAt: requestedRound && roundWindow ? roundWindow.start : 0,
			endedAt: requestedRound && roundWindow ? roundWindow.end : Infinity,
		}).filter(inRound);
		const findings = attachFindingSourceKinds(st, sessionId,
			allFindings(st, sessionId, 'pentest').filter(inRound));
		const checks = requestedRound
			? readChecks(st, sessionId, { roundId: requestedRound })
			: readChecks(st, sessionId);
		const bundle = buildDeliveryFiles(findings, checks, reports);
		let gaps = [];
		try { gaps = taskOverview(st, sessionId).gaps || []; } catch { gaps = []; }
		const rawIdentities = [...new Set([
			...findings.map(item => String(item.identity || '').trim()).filter(Boolean),
			...checks.map(item => String(item.authContext || '').trim()).filter(Boolean),
		])].sort().slice(0, 20);
		const identityAliases = new Map(rawIdentities.map((value, index) => [value, '身份 ' + (index + 1)]));
		const identities = rawIdentities.map(value => identityAliases.get(value));
		const fileIndex = Object.entries(bundle.files).map(([file, text]) => ({
			path: file, bytes: Buffer.byteLength(text, 'utf8'),
			sha256: crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
		}));
		// 报告索引追加引用质量摘要：同一批发现、同一版本计划导出时，引用定位或质量变化
		// 会让快照失效，避免用旧预览下载新证据；正文不在摘要里。
		const evidenceQualityAll = findings.flatMap(finding => (finding.evidenceRefQuality || []).map(ref => ({
			findingId: String(finding.id || ''), kind: String(ref.kind || ''), id: String(ref.id || ''),
			revision: String(ref.revision || ''), location: String(ref.location || ''),
			quality: String(ref.quality || ''), reasonCode: String(ref.reasonCode || ''),
		}))).filter(row => row.findingId && row.id)
			.sort((a, b) => a.findingId.localeCompare(b.findingId) || a.kind.localeCompare(b.kind)
				|| a.id.localeCompare(b.id) || a.revision.localeCompare(b.revision)
				|| a.quality.localeCompare(b.quality) || a.reasonCode.localeCompare(b.reasonCode));
		const evidenceQuality = evidenceQualityAll.slice(0, 500);
		const qualityCounts = evidenceQualityAll.reduce((counts, row) => {
			counts[row.quality || 'unknown'] = (counts[row.quality || 'unknown'] || 0) + 1;
			return counts;
		}, {});
		const userEvidenceReviews = findings.reduce((counts, finding) => {
			const review = finding.userEvidenceReview;
			if (!review || !review.decision) { counts.none += 1; return counts; }
			counts.total += 1;
			counts.records += Number(review.reviewTotal) || 0;
			counts[review.decision] = (counts[review.decision] || 0) + 1;
			if (review.current) counts.current += 1; else counts.stale += 1;
			return counts;
		}, { total: 0, records: 0, current: 0, stale: 0, none: 0, supported: 0, insufficient: 0, superseded: 0 });
		const checkRevisions = checks.map(row => ({
			roundId: String(row.roundId || ''), key: checkedKey(row), revision: Number(row.revision) || 0,
			attribution: String(row.attribution || ''), updatedAt: String(row.updatedAt || ''),
		})).sort((a, b) => a.roundId.localeCompare(b.roundId) || a.key.localeCompare(b.key) || a.revision - b.revision);
		const sourceRevisions = {
			checks: checkRevisions,
			findings: findings.map(row => [String(row.id || ''), String(row.updatedAt || row.updated_at || ''),
				String(row.status || ''), String(row.evidenceLevel || row.evidence_level || ''),
				String(row.secondRating || row.second_rating || ''), String(row.userEvidenceReview?.revision || '')])
				.sort((a, b) => a[0].localeCompare(b[0])),
			reports: reports.map(row => [String(row.id || row.seq || ''), String(row.updatedAt || row.at || ''),
				String(row.complete), String(row.truncated)]).sort((a, b) => a[0].localeCompare(b[0])),
		};
		const snapshot = crypto.createHash('sha256')
			.update(JSON.stringify({
				scope: { sessionId, roundId: requestedRound || '', projectKey: String(policy.projectKey || ''),
					environmentId: String(policy.environmentId || ''), wholeSession: !requestedRound },
				versions: { ...DELIVERY_SNAPSHOT_VERSIONS },
				files: fileIndex, evidenceQuality: evidenceQualityAll, userEvidenceReviews, sourceRevisions,
			})).digest('hex');
		if (requestedRound && p.preview !== true && !String(p.expectedSnapshot || '').trim())
			throw Object.assign(new Error('单轮下载需要先预览并提交非空凭证'), { code: 'delivery-preview-required' });
		if (p.expectedSnapshot && String(p.expectedSnapshot) !== snapshot) {
			throw Object.assign(new Error('导出内容已变化，请刷新预览后再下载'), { code: 'delivery-preview-stale' });
		}
		const previewCut = truncateUtf8Preview(bundle.files['delivery/findings.md'], 120000);
		const shared = {
			confirmedFindings: bundle.confirmedFindings, incompleteRecords: bundle.incompleteRecords,
			checkedCount: bundle.checkedCount, ordinaryReports: bundle.ordinaryReportCount,
			files: Object.keys(bundle.files), fileIndex, evidenceQuality, evidenceQualityTotal: evidenceQualityAll.length,
			qualityCounts, userEvidenceReviews, snapshot,
			scope: String(policy.primaryTarget || policy.target || '未记录'),
			roundId: requestedRound, projectKey: String(policy.projectKey || ''),
			environmentId: String(policy.environmentId || ''),
			identities,
			identityUnknown: findings.filter(item => !String(item.identity || '').trim()).length + checks.filter(item => !String(item.authContext || '').trim()).length,
			gaps: gaps.slice(0, 20),
			preview: previewCut.text,
			previewBytes: previewCut.bytes,
			previewTotalBytes: previewCut.totalBytes,
			previewLimit: previewCut.limit,
			previewTruncated: previewCut.truncated,
		};
		if (p.preview === true) return { ok: true, filename: 'saker-delivery.zip', archive: null, ...shared };
		return { ok: true, filename: 'saker-delivery.zip', archive: zipDelivery(bundle.files).toString('base64'), ...shared };
	}
	if (endpoint === 'checks.list' || endpoint === 'checks.export') {
		const sessionId = String(p.sessionId ?? '');
		const rows = Object.prototype.hasOwnProperty.call(p, 'roundId')
			? readChecks(st, sessionId, { roundId: p.roundId })
			: readChecks(st, sessionId);
		return endpoint === 'checks.list' ? { ok: true, rows: compactChecks(rows) }
			: { ok: true, text: renderCheckedTsv(rows), filename: 'checked.tsv' };
	}
	if (endpoint === "findings.list") {
		const mode = String(p.mode ?? "redteam");
		const attachList = (list, fallbackSessionId = "", historical = false) => {
			if (!list || !Array.isArray(list.rows)) return list;
			const rows = list.rows.map(row => ({ ...row, sessionId: row.sessionId || fallbackSessionId || "" }));
			return { ...list, rows: attachFindingPresentations(st, rows, { historical, rootId: fallbackSessionId || "" }) };
		};
		// 列表行带复测摘要（第 9.2 节）：三结论的最新一次 + 次数，不覆盖历史发现。
		// 同时带「复测中」标记（第 5.3 节）：复核消息已投递但还没有复测结论。
		const verifyCache = new Map();
		const verifyingFor = (sid) => { if (!verifyCache.has(sid)) verifyCache.set(sid, listVerifyStarted(st, sid)); return verifyCache.get(sid); };
		const attachRetests = (fallbackSessionId, list) => (list && Array.isArray(list.rows))
			? { ...list, rows: list.rows.map(row => { const sid = String(row.sessionId || fallbackSessionId || '');
				return { ...row, retest: retestSummary(st, sid, row.id), verifying: verifyingFor(sid).has(String(row.id)) }; }) }
			: list;
		if (mode === "pentest" && p.presentation === true) {
			const sessionId = String(p.sessionId ?? "");
			if (!sessionId && p.scope !== "all") throw new Error("sessionId required");
			const size = Math.max(1, Math.min(100, Number(p.pageSize) || 50));
			const pageNumber = Math.max(1, Number(p.page) || 1);
			const filter = {
				mode: String(p.mode || "pentest"),
				source: String(p.source || (p.scope === "sample" ? "sample" : "formal")),
				recordType: String(p.recordType || "issue"),
				reviewState: String(p.reviewState || p.status || ""),
				severity: String(p.severity || ""),
				ratingSystem: String(p.ratingSystem || ""),
				ruleVersion: String(p.ruleVersion || ""),
				evidence: String(p.evidence || ""),
				delivery: String(p.delivery || "all"),
				text: String(p.q || ""),
				from: String(p.from || ""), to: String(p.to || ""),
				verification: String(p.verification || ""),
			};
			const context = { rootId: p.scope === "all" ? "" : sessionId, scope: p.scope === "all" ? "all" : "current" };
			if (p.roundId) context.roundId = String(p.roundId);
			const result = workbenchQuery(ctx, st, { kind: "findings.list", context, filter,
				page: { limit: size, number: pageNumber } });
			if (!result || result.ok === false) throw Object.assign(new Error(result?.error || "发现列表查询失败"), { code: result?.code || "FINDING_QUERY_FAILED" });
			const verifyCache = new Map();
			const verifyingFor = (sid) => { if (!verifyCache.has(sid)) verifyCache.set(sid, listVerifyStarted(st, sid)); return verifyCache.get(sid); };
			const rows = (result.data || []).map(row => {
				const sid = String(row.sessionId || sessionId || "");
				return { ...row, id: row.id || row.findingId, sessionId: sid,
					retest: retestSummary(st, sid, row.findingId || row.id),
					verifying: verifyingFor(sid).has(String(row.findingId || row.id)) };
			});
			const summary = result.summary || {};
			const stats = { ...summary, total: summary.total || 0, formalIssues: summary.formalIssues ?? 0,
				bySeverity: summary.grades || {}, byStatus: summary.states || {},
				gradeComplete: summary.gradeComplete === true, incomplete: summary.incomplete === true,
				summary };
			return {
				list: { rows, total: result.page.total, page: result.page.page || pageNumber,
					pageSize: size, pages: result.page.pages || Math.max(1, Math.ceil((result.page.total || 0) / size)) },
				stats, summary,
				counts: p.scope === "all" ? modeCountsAll(st) : modeCounts(st, sessionId),
				meta: sessionId ? getMeta(st, sessionId) : undefined,
				ordinaryReports: (() => { try { return listOrdinaryReports(st, sessionId, { limit: 20 }) } catch { return [] } })(),
				query: { filter, context, revision: result.sourceRevision, at: result.updatedAt },
				completeness: { sourceComplete: summary.sourceComplete !== false, gradeComplete: summary.gradeComplete === true,
					incomplete: summary.incomplete === true, sourceReadFailed: summary.sourceReadFailed || 0,
					reviewReadFailed: summary.reviewReadFailed || 0 },
			};
		}
		if (p.scope === "all") {
			// 跨会话模式页：该模式全表 + created_at 范围过滤；counts=全时域侧栏计数；行带 sessionId；
			// meta 取请求会话（标签页所属会话）——模式页元数据栏不为空。
			const range = { from: String(p.from ?? ""), to: String(p.to ?? "") };
			const filter = nonPentestFilter({ ...p, ...range });
			const out = { list: attachList(attachRetests(String(p.sessionId ?? ''), listFindingsAll(st, mode, { ...p, ...range }))), stats: computeStatsAll(st, mode, range), counts: modeCountsAll(st), meta: p.sessionId ? getMeta(st, String(p.sessionId)) : undefined };
			return { ...out, query: {
				filter, context: { scope: "all", rootId: String(p.sessionId ?? "") },
				revision: nonPentestRevision(st, mode, "all", String(p.sessionId ?? ""), filter),
				at: new Date().toISOString(),
			} };
		}
		const sessionId = String(p.sessionId ?? "");
		if (!sessionId) throw new Error("sessionId required");
		const filter = nonPentestFilter(p);
		return { list: attachList(attachRetests(sessionId, listFindings(st, sessionId, mode, p)), sessionId), stats: computeStats(st, sessionId, mode),
			counts: modeCounts(st, sessionId), meta: getMeta(st, sessionId),
			ordinaryReports: listOrdinaryReports(st, sessionId, { limit: 20 }),
			query: { filter, context: { scope: "current", rootId: sessionId },
				revision: nonPentestRevision(st, mode, "session", sessionId, filter),
				at: new Date().toISOString() } };
	}
	if (endpoint === "findings.groups") {
		const mode = String(p.mode ?? "redteam");
		if (mode === "pentest") {
			const sessionId = String(p.sessionId ?? "");
			if (!sessionId && p.scope !== "all") throw new Error("sessionId required");
			const filter = {
				mode: String(p.mode || "pentest"),
				source: String(p.source || "formal"), recordType: String(p.recordType || "issue"),
				reviewState: String(p.reviewState || p.status || ""), severity: String(p.severity || ""),
				ratingSystem: String(p.ratingSystem || ""), ruleVersion: String(p.ruleVersion || ""),
				evidence: String(p.evidence || ""),
				delivery: String(p.delivery || "all"), text: String(p.q || ""),
				from: String(p.from || ""), to: String(p.to || ""), verification: String(p.verification || ""),
			};
			const context = { rootId: p.scope === "all" ? "" : sessionId, scope: p.scope === "all" ? "all" : "current" };
			if (p.roundId) context.roundId = String(p.roundId);
			const result = workbenchQuery(ctx, st, { kind: "findings.list", context, filter, page: { all: true } });
			if (!result || result.ok === false) throw Object.assign(new Error(result?.error || "发现分组查询失败"), { code: result?.code || "FINDING_QUERY_FAILED" });
			const grouped = new Map();
			for (const row of result.data || []) {
				const key = String(row.target || "未记录目标");
				if (!grouped.has(key)) grouped.set(key, { target: key, count: 0, items: [] });
				grouped.get(key).items.push(row);
				grouped.get(key).count += 1;
			}
			const summary = result.summary || {};
			const stats = {
				...summary, total: summary.total || 0, formalIssues: summary.formalIssues ?? 0,
				bySeverity: summary.grades || {}, byStatus: summary.states || {},
				gradeComplete: summary.gradeComplete === true, incomplete: summary.incomplete === true,
				summary,
			};
			return { groups: [...grouped.values()], stats, summary,
				meta: sessionId ? getMeta(st, sessionId) : undefined,
				ordinaryReports: p.scope === "all" ? undefined : (() => { try { return listOrdinaryReports(st, sessionId, { limit: 20 }) } catch { return [] } })(),
				query: { filter, context, revision: result.sourceRevision, at: result.updatedAt } };
		}
		const attachGroups = (groups, fallbackSessionId = "") => Array.isArray(groups)
			? groups.map(group => ({ ...group, items: attachFindingPresentations(st,
				(group.items || []).map(row => ({ ...row, sessionId: row.sessionId || fallbackSessionId || "" })),
				{ rootId: fallbackSessionId || "" }) })) : groups;
		if (p.scope === "all") {
			const range = { from: String(p.from ?? ""), to: String(p.to ?? "") };
			// 分组视图带统计（四档卡/状态 chips 在分组态不再全零）+ 请求会话 meta
			const filter = nonPentestFilter({ ...p, ...range });
			const out = { groups: attachGroups(groupByTargetAll(st, mode, { ...p, ...range })), stats: computeStatsAll(st, mode, range), meta: p.sessionId ? getMeta(st, String(p.sessionId)) : undefined };
			return { ...out, query: {
				filter, context: { scope: "all", rootId: String(p.sessionId ?? "") },
				revision: nonPentestRevision(st, mode, "all", String(p.sessionId ?? ""), filter),
				at: new Date().toISOString(),
			} };
		}
		const sessionId = String(p.sessionId ?? "");
		if (!sessionId) throw new Error("sessionId required");
		const filter = nonPentestFilter(p);
		return { groups: attachGroups(groupByTarget(st, sessionId, mode, p), sessionId), stats: computeStats(st, sessionId, mode), meta: getMeta(st, sessionId),
			ordinaryReports: listOrdinaryReports(st, sessionId, { limit: 20 }),
			query: { filter, context: { scope: "current", rootId: sessionId },
				revision: nonPentestRevision(st, mode, "session", sessionId, filter),
				at: new Date().toISOString() } };
	}
	if (endpoint === "counts.all") {
		return { counts: modeCountsAll(st) };
	}
	if (endpoint === "counts.session") {
		const sessionId = String(p.sessionId ?? "");
		if (!sessionId) throw new Error("sessionId required");
		return { counts: modeCounts(st, sessionId) };
	}
	if (endpoint === "ledger.overview") {
		if (p.scope === "all") {
			// 跨会话全局大屏：按登记时间（created_at）过滤，from/to 为 ISO 字符串（可空）
			return { overview: ledgerOverviewAll(st, { from: String(p.from ?? ""), to: String(p.to ?? "") }) };
		}
		const sessionId = String(p.sessionId ?? "");
		if (!sessionId) throw new Error("sessionId required");
		return { overview: ledgerOverview(st, sessionId), meta: getMeta(st, sessionId) };
	}
	if (endpoint === "meta.set") {
		const sessionId = String(p.sessionId ?? "");
		if (!sessionId) throw new Error("sessionId required");
		return { ok: true, meta: setMeta(st, sessionId, p) };
	}
  if (String(endpoint).startsWith('project.')) {
    const sessionId = String(p.sessionId || '');
    if (!sessionId) throw new Error('sessionId required');
    const projectReadOnlyEndpoints = new Set(['project.status', 'project.check-detail', 'project.export']);
    const liveSession = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
    if (!projectReadOnlyEndpoints.has(endpoint) && !liveSession)
      throw new Error('请选择当前可用的Saker 会话');
    const session = await readPentestSession(ctx, sessionId);
    if (!session || presetOfSession(session, ctx) !== 'pentest') throw new Error('请选择当前可用的Saker 会话');
    const requestedRunId = String(p.runId || '');
    if (endpoint === 'project.status') {
      synchronizeStoppedProjectRun(st, sessionId);
      const run = requestedRunId ? readProjectRun(st, sessionId, requestedRunId)
        : activeProjectRun(st, sessionId) || listProjectRuns(st, sessionId, { limit: 1 })[0] || null;
      if (requestedRunId && !run) return { ok: false, error: '未找到该项目运行' };
      const allChecks = run ? listProjectChecks(st, sessionId, run.runId) : [];
      const runActions = run ? listProjectActions(st, sessionId, run.runId) : [];
      const allCheckViews = allChecks.map(check => projectCheckView(check, { runState: run?.state, actions: runActions }));
      const checkOffset = Math.max(0, Number(p.checkOffset) || 0)
      const checkLimit = Math.max(1, Math.min(50, Number(p.checkLimit) || 50))
      const checks = allCheckViews.slice(checkOffset, checkOffset + checkLimit)
      const listedSources = run
        ? (run.sourceSnapshot || []).map(snapshot => readProjectSource(st, sessionId, snapshot.sourceId, snapshot.sourceRevision))
        : listProjectSources(st, sessionId);
      const latestSources = new Map();
      for (const source of listedSources.filter(Boolean)) if (!latestSources.has(source.sourceId)) latestSources.set(source.sourceId, source);
      const sources = [...latestSources.values()].map(source => ({
        sourceId: source.sourceId, sourceRevision: source.sourceRevision,
        displayName: source.displayName || '', kind: source.kind || 'text',
        parseState: source.parseState, sectionCount: (source.sections || []).length,
        unreadCount: (source.unread || []).length,
        preview: projectSourcePreview(source), sourceRole: source.sourceRole || '',
        preparation: source.preparation || null,
      }));
      const sourceDecisions = Object.values(run?.sectionDecisions || {});
      const sourceDecisionCounts = sourceDecisions.reduce((out, decision) => {
        const key = String(decision?.decision || 'pending');
        out[key] = (out[key] || 0) + 1;
        return out;
      }, {});
      return {
        ok: true, configured: !!run, run, checks, checkTotal: allChecks.length,
        checkOffset, nextCheckOffset: checkOffset + checks.length < allChecks.length ? checkOffset + checks.length : null,
        sources, sourceDecisionCounts, sourceDecisions: sourceDecisions.slice(-500), counts: projectCounts(allCheckViews),
        manualTakeover: readTaskPolicy(st, sessionId)?.manualTakeover || null,
        browserTakeover: browserTakeoverView(projectBrowsers.get(sessionId)),
        unknownActions: runActions.filter(action => action.sideEffectUnknown === true)
          .map(action => ({ actionId: action.actionId, checkId: action.checkId, method: action.method || '', targetUrl: redactText(action.targetUrl || ''), error: redactText(action.error || ''), startedAt: action.startedAt })),
        runs: listProjectRuns(st, sessionId, { limit: 50 }).map(item => ({
          runId: item.runId, state: item.state, updatedAt: item.updatedAt, question: item.question || '',
        })),
      };
    }
    if (endpoint === 'project.prepare') {
      if (activeProjectRun(st, sessionId)) throw new Error('本次运行已开始，来源准备结果已固定；请在下一轮重新添加文档');
      const source = readProjectSource(st, sessionId, p.sourceId, p.sourceRevision);
      if (!source) throw new Error('未找到该项目来源');
      const sourceRole = ['requirements', 'environment'].includes(p.sourceRole)
        ? p.sourceRole : (source.sourceRole || (source.kind === 'xlsx' ? 'requirements' : 'environment'));
      const regions = Array.isArray(p.regions) ? p.regions.slice(0, 20).map(region => ({
        sheet: String(region?.sheet || '').slice(0, 200),
        sheetIndex: Number.isSafeInteger(region?.sheetIndex) ? region.sheetIndex : undefined,
        fromRow: Number.isSafeInteger(region?.fromRow) ? region.fromRow : undefined,
        toRow: Number.isSafeInteger(region?.toRow) ? region.toRow : undefined,
        headerMode: ['auto', 'header', 'none'].includes(region?.headerMode) ? region.headerMode : 'auto',
        headerRow: Number.isSafeInteger(region?.headerRow) ? region.headerRow : undefined,
        includeHidden: region?.includeHidden === true,
      })) : [];
      if (regions.some(region => region.fromRow && region.toRow && region.fromRow > region.toRow))
        throw new Error('来源表区起始行不能大于结束行');
      const updated = upsertProjectSource(st, sessionId, {
        sourceId: source.sourceId, sourceRevision: source.sourceRevision,
        sourceRole, preparation: { sourceRole, regions, preparationRevision: (source.preparation?.preparationRevision || 0) + 1 },
      });
      return { ok: true, source: { sourceId: updated.sourceId, sourceRevision: updated.sourceRevision,
        sourceRole: updated.sourceRole, preparation: updated.preparation }, preview: projectSourcePreview(updated) };
    }
    if (endpoint === 'project.import') {
      reconcileSceneFromTask(st, sessionId, 'cases', 'pentest')
      const existingPolicy = readTaskPolicy(st, sessionId);
      if (existingPolicy && existingPolicy.scenario !== 'project') throw new Error('当前会话已有安全测试任务，请新建会话后添加项目文档');
      if (activeProjectRun(st, sessionId)) throw new Error('本次运行已开始，来源快照已固定；请在下一轮重新添加文档');
      const imported = await importProjectSource(st, sessionId, p);
      return { ok: true, ...imported };
    }
    if (endpoint === 'project.start') {
      const started = startProjectFromSources(st, sessionId, {
        ...p,
        runtimeId: modelAdmissions.get(ctx)?.runtimeId || '',
      });
      const run = started.run;
      if (started.existing) {
        return { ok: true, existing: true, run, counts: projectCounts(listProjectChecks(st, sessionId, run.runId)) };
      }
      // 先把“当前检查”落到 run 上：模型可能一次原生工具都不调，
      // 没有 currentCheckId 时后续答复无法归属到任何检查项。
      try { selectProjectCheck(st, sessionId, run.runId); } catch { /* 无检查时保持原状 */ }
      if (p.autoStart !== false) {
        const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
        if (typeof agent?.followup !== 'function' || agent.status === 'running') {
          setProjectRunState(st, sessionId, run.runId, 'failed', run.controlRev, { blocker: { code: 'needs-user', reason: '当前代理不可用或仍在运行' } });
          throw new Error('当前代理不可用或仍在运行，任务尚未开始');
        }
        try {
          const firstCheck = projectExecutableChecks(st, sessionId, run.runId)[0];
          // 注入安全：由同源 Desktop RPC 触发，不在 Session.append 发布临界区内。
          await agent.followup({ id: `saker-project-${sessionId}-${run.runId}`, role: 'user', source: sakerNoticeSource('项目清单开始'),
            content: [{ type: 'text', text: '请开始按清单检查：'
              + (firstCheck ? '当前检查「' + firstCheck.requirement + '」。只完成这一项列出的实际读取或执行，在正常答复中说明观察、结论和缺口，不要提前处理后续检查。' : '直接读取当前项并执行。')
              + '不要为登记、领取或补录另调用管理工具；缺条件的项写清原因并继续独立项。不要重复开始任务或重置预算。' }] });
        } catch (error) {
          setProjectRunState(st, sessionId, run.runId, 'failed', run.controlRev, { blocker: { code: 'needs-user', reason: '模型未能开始', evidence: String(error.message || error) } });
          throw new Error('模型未能开始，已停止本次运行：' + error.message);
        }
      }
      return { ok: true, existing: false, run, counts: projectCounts(listProjectChecks(st, sessionId, run.runId)),
        autoChecks: started.autoChecks, ...(started.autoCheckError ? { autoCheckError: started.autoCheckError } : {}) };
    }
    const run = requestedRunId ? readProjectRun(st, sessionId, requestedRunId) : activeProjectRun(st, sessionId);
    if (!run) return { ok: false, error: '没有活动的项目运行' };
    if (endpoint === 'project.pause' || endpoint === 'project.stop') {
      const next = endpoint === 'project.pause'
        ? pauseProjectRun(st, sessionId, run.runId, { code: 'needs-user', reason: '用户暂停', at: new Date().toISOString() }, p.expectedControlRev)
        : setProjectRunState(st, sessionId, run.runId, 'cancelled', p.expectedControlRev ?? run.controlRev, {
          blocker: { code: 'cancelled', reason: '用户停止' },
          completedSummary: { ...(run.completedSummary || {}), coverageComplete: false, endedByUser: true },
        });
      const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
      let controlError = null;
      if (agent?.status === 'running') {
        if (typeof agent.cancel !== 'function') controlError = new Error('已阻止新项目动作，但当前模型停止接口不可用，请核对在途状态');
        else agent.cancel({ kind: 'user' });
      }
      const browser = projectBrowsers.get(sessionId);
      if (endpoint === 'project.stop' && browser) {
        try { await browser.close(); } finally { projectBrowsers.delete(sessionId); }
      }
      if (controlError) throw controlError;
      return { ok: true, run: next };
    }
    if (endpoint === 'project.resume') {
      if (readTaskPolicy(st, sessionId)?.manualTakeover?.active)
        throw new Error('人工接管进行中，请在状态行点击“继续测试”');
      const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
      if (typeof agent?.followup !== 'function' || agent.status === 'running') throw new Error('模型仍在收尾或不可用，请稍后继续');
      const resumed = resumeProjectRun(st, sessionId, run.runId, p.expectedControlRev, modelAdmissions.get(ctx)?.runtimeId || '');
      try { selectProjectCheck(st, sessionId, resumed.runId); } catch { /* 无检查时保持原状 */ }
      try {
        // 注入安全：由同源 Desktop RPC 恢复空闲代理，不在 Session.append 临界区内。
        await agent.followup({ id: `saker-project-resume-${resumed.runId}-${resumed.controlRev}`, role: 'user', source: sakerNoticeSource('项目继续'),
          content: [{ type: 'text', text: '继续当前文档测试。先核对影响当前项的环境和身份，读取已保存的要求、进度与缺口，继续未完成项；不重建运行、不重置额度、不重复已完成检查。' }] });
      } catch (error) {
        pauseProjectRun(st, sessionId, run.runId, { code: 'needs-user', reason: '模型未能恢复', evidence: String(error.message || error) });
        throw new Error('模型未能恢复，已保留暂停状态：' + error.message);
      }
      return { ok: true, run: resumed };
    }
    if (endpoint === 'project.check-detail') {
      const check = readProjectCheck(st, sessionId, run.runId, String(p.checkId || ''));
      if (!check) return { ok: false, error: '未找到该检查' };
      const actions = listProjectActions(st, sessionId, run.runId).filter(action => (check.actionRefs || []).includes(action.actionId));
      const evidence = (check.evidenceRefs || []).map(id => {
        const row = st.db.prepare('SELECT record FROM business_materials WHERE session_id=? AND id=?').get(sessionId, id);
        try { return row ? { id, ...JSON.parse(row.record) } : null; } catch { return null; }
      }).filter(Boolean);
      return { ok: true, run, check: projectCheckView(check, { runState: run.state, actions }), evidence, actions };
    }
    if (endpoint === 'project.action-reconcile') {
      if (p.expectedControlRev !== run.controlRev) throw new Error('项目状态已变化，请刷新后重新核对');
      const action = reconcileProjectAction(st, sessionId, run.runId, String(p.actionId || ''), p);
      return { ok: true, action };
    }
    if (endpoint === 'project.define-checks') {
      const checks = defineProjectChecks(st, sessionId, run.runId, Array.isArray(p.checks) ? p.checks : []);
      return { ok: true, checks, counts: projectCounts(listProjectChecks(st, sessionId, run.runId)) };
    }
    if (endpoint === 'project.retry') {
      const check = reopenProjectCheck(st, sessionId, run.runId, String(p.checkId || ''), p);
      return { ok: true, check, counts: projectCounts(listProjectChecks(st, sessionId, run.runId)) };
    }
    if (endpoint === 'project.continuation') {
      const updated = p.paused === false
        ? resumeProjectContinuation(st, sessionId, p.expectedControlRev)
        : pauseProjectContinuation(st, sessionId, p.reason, p.expectedControlRev);
      setSceneContinuation(st, sessionId, p.paused !== false, p.reason);
      return { ok: true, run: updated };
    }
    if (endpoint === 'project.retest') {
      if (p.expectedControlRev !== undefined && Number(p.expectedControlRev) !== run.controlRev)
        throw new Error('项目状态已变化，请刷新后重新选择');
      const value = startProjectRetest(st, sessionId, { ...p, parentRunId: run.runId });
      reconcileSceneFromTask(st, sessionId, 'cases', 'pentest');
      const agent = (ctx.agents || ctx.get?.('agents'))?.get(sessionId);
      if (!value.needsStart || typeof agent?.followup !== 'function' || agent.status === 'running') {
        const latest = readProjectRun(st, sessionId, value.run.runId);
        if (latest && ['preparing', 'running'].includes(latest.state)) {
          setProjectRunState(st, sessionId, latest.runId, 'paused', latest.controlRev, {
            blocker: { code: 'needs-user', reason: '重测已建立但当前代理不可用或仍在运行，请确认后继续' },
          });
        }
        throw new Error('重测已建立但当前代理不可用；请先确认正在运行的任务，再点击继续');
      }
      try {
        // 注入安全：由同源 Desktop RPC 启动新重测，并已确认代理空闲，不在 Session.append 临界区。
        await agent.followup({ id: `saker-project-retest-${value.run.runId}-${Date.now()}`, role: 'user', source: sakerNoticeSource('项目重测'),
          content: [{ type: 'text', text: '请只重测用户刚选择的检查项：' + value.checks.map(check => check.checkId).join('、')
            + '。使用当前活动尝试的新 attemptId，重新读取所需事实并执行；旧依据只能作为参考，不能冒充本次观察。不要重建或改写父运行的其他检查。' }] });
      } catch (error) {
        const latest = readProjectRun(st, sessionId, value.run.runId);
        if (latest && ['preparing', 'running'].includes(latest.state)) {
          await setProjectRunState(st, sessionId, latest.runId, 'paused', latest.controlRev, {
            blocker: { code: 'needs-user', reason: '重测模型未能开始', evidence: String(error.message || error) },
          });
        }
        throw new Error('模型未能开始重测，已保留选择：' + error.message);
      }
      return { ok: true, ...value, counts: projectCounts(value.checks) };
    }
    if (endpoint === 'project.export') {
      const filename = 'saker-project-' + run.runId + '.zip';
      const files = buildProjectDeliveryFiles(st, sessionId, run.runId);
      const fileIndex = Object.entries(files.files).map(([path, text]) => ({
        path, bytes: Buffer.byteLength(text, 'utf8'),
        sha256: crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
      })).sort((left, right) => left.path.localeCompare(right.path));
      const snapshot = crypto.createHash('sha256').update(JSON.stringify({
        runId: run.runId, files: fileIndex, counts: files.counts, missing: files.missing,
        sourceSnapshot: run.sourceSnapshot || [],
      })).digest('hex');
      if (p.expectedSnapshot && String(p.expectedSnapshot) !== snapshot)
        throw Object.assign(new Error('项目导出内容已变化，请刷新预览后再下载'), { code: 'delivery-preview-stale' });
      if (p.preview === true) return {
        ok: true, filename, archive: null, snapshot, fileIndex,
        files: fileIndex.map(item => item.path), counts: files.counts, missing: files.missing,
      };
      const bundle = zipProjectDelivery(st, sessionId, run.runId, files);
      return { ok: true, filename, archive: bundle.archive.toString('base64'), counts: bundle.counts,
        snapshot, fileIndex };
    }
    return { ok: false, error: '未知的项目操作：' + endpoint };
  }
	if (endpoint === "finding.delete") {
		const sessionId = String(p.sessionId ?? "");
		if (!sessionId) throw new Error("sessionId required");
		removeFinding(st, sessionId, String(p.id ?? ""));
		return { ok: true, counts: modeCounts(st, sessionId) };
	}
	if (endpoint === 'finding.delivery') {
		const sessionId = String(p.sessionId ?? '');
		if (!sessionId) throw new Error('sessionId required');
		const finding = getFinding(st, sessionId, String(p.id ?? ''));
		if (!finding || finding.mode !== 'pentest') return { ok: false, error: 'pentest finding not found' };
		return { ok: true, text: renderFindingDelivery(finding), filename: finding.id + '-reproduction.md' };
	}
	if (endpoint === 'finding.retest') {
		// 复测：新建版本记录，引用原发现与本次 execution；三结论（第 9.2 节）。不覆盖历史发现。
		const sessionId = String(p.sessionId ?? '');
		if (!sessionId) throw new Error('sessionId required');
		if (String(p.action ?? 'list') === 'record') return { ok: true, retest: recordRetest(st, sessionId, p) };
		return { ok: true, retests: listRetests(st, sessionId, String(p.id ?? ''), { limit: Number.isInteger(p.limit) ? p.limit : 20 }) };
	}
	if (endpoint === "finding.verify") {
		const sessionId = String(p.sessionId ?? "");
		const finding = getFinding(st, sessionId, String(p.id ?? ""));
		if (!finding) return { ok: false, error: "finding 不存在" };
		// 防重：同条 finding 10 分钟窗口内不重复注入复核消息（连点保护）。
		const vkey = `${sessionId}:${finding.id}`;
		const last = VERIFY_SENT.get(vkey) ?? 0;
		if (Date.now() - last < VERIFY_WINDOW_MS) return { ok: false, error: "复核请求已在此前 10 分钟内发送——请到原会话查看处理进展；确需重发请稍后再试" };
		const agents = resolveAgents(ctx);
		const agent = agents?.get?.(sessionId);
		if (!agent || typeof agent.followup !== "function") return { ok: false, unreachable: true, error: "原会话不可达（会话可能已删除或代理未运行）——可人工复核后使用「标记验证结果」兜底" };
		// 注入安全：本调用在 RPC 端点处理器内（UI 点「复核」触发），不在 Session.append 临界区里。
		agent.followup({ id: `rtr-${Date.now()}-${finding.seq}`, role: "user", content: [{ type: "text", text: verifyMessage(finding) }], source: sakerNoticeSource('复核请求') });
		// 登记「复测中」（v6 第 5.3 节）：详情据此显示状态和运行记录入口；
		// 写入复测结论或人工标记后由 clearVerifyStarted 清掉。
		markVerifyStarted(st, sessionId, finding.id);
		VERIFY_SENT.set(vkey, Date.now());
		if (VERIFY_SENT.size > 500) for (const [k, t] of VERIFY_SENT) if (Date.now() - t >= VERIFY_WINDOW_MS) VERIFY_SENT.delete(k);
		return { ok: true };
	}
	if (endpoint === "finding.mark") {
		// 原会话已删/不可达时的人工复核兜底：直接回写状态与复核注记（UI 动作，不经模型工具）。
		const sessionId = String(p.sessionId ?? "");
		const id = String(p.id ?? "");
		const finding = getFinding(st, sessionId, id);
		if (!finding) return { ok: false, error: "finding 不存在" };
		// 状态词表按 finding 的模式取（产物型=各自本体词、redteam=台账词表）——与 register/update 同源。
		const allowed = statusesOf(finding.mode);
		if (!allowed.includes(p.status)) return { ok: false, error: `status 必须是 ${allowed.join("/")}` };
		// 人工复核兜底同样受「二次复核成对校验」约束：转 verified 必须同一次调用给齐独立评级 + 依据。
		// 依据同时写入 secondRatingNote（评级依据）与 verifyNote（既有视图读的复核记录字段）；
		// 调用方只给 verifyNote 时自动镜像——避免 UI 多一个输入框就与模型工具路径行为不一致。
		const reviewNote = String(p.secondRatingNote ?? "").trim() || String(p.verifyNote ?? "").trim();
		const updated = updateFinding(st, sessionId, finding.mode, id, {
			status: p.status,
			verifyNote: String(p.verifyNote ?? "") || undefined,
			secondRating: p.secondRating !== undefined && String(p.secondRating) !== "" ? String(p.secondRating) : undefined,
			secondRatingNote: reviewNote || undefined,
		});
		// 人工标记已经有结论，不再显示「复测中」（v6 第 5.3 节）。
		clearVerifyStarted(st, sessionId, id);
		return { ok: true, id: updated.id, status: updated.status, verifyNote: updated.verifyNote, secondRating: updated.secondRating, verdict: secondReviewVerdict(updated) };
	}
	throw new Error(`unknown endpoint ${endpoint}`);
}

//#endregion

//#region host wiring

/** 「需要你处理」的单条事项（v6 第 5.2 节）：目前只有账号失效一类，不替用户猜原因。 */
function taskAttention(store, sessionId) {
  return listAccounts(store, sessionId)
    .filter((account) => account.status === 'expired')
    .map((account) => ({ kind: 'account-expired', accountId: account.id, accountName: account.name,
      message: account.name + ' 已失效，相关验证暂停' }));
}

/**
 * 标题栏的「当前动作」（v6 第 5.1 节）：取最近一条真实执行回执，不额外调用模型生成口号。
 * 没有回执时返回空串，界面就不显示，避免堆零指标。
 */
function taskCurrentAction(store, sessionId) {
  try {
    const row = store.db.prepare('SELECT record FROM execution_receipts WHERE session_id=? ORDER BY rowid DESC LIMIT 1').get(sessionId);
    if (!row) return '';
    const record = JSON.parse(row.record || '{}');
    const endpoint = String(record.endpoint || '').trim();
    if (!endpoint) return '';
    return '最近动作：' + endpoint;
  } catch { return ''; }
}

/**
 * 资料更新后唤醒依赖它的工作（v6 第 8.3 节）：只给声明过该 materialId 的子代理投递一条具体说明，
 * 不广播给无关工作；投递失败的工作保持原状，不伪造唤醒。
 */
function wakeWorkersForMaterial(ctx, store, sessionId, materialId) {
  const dependent = listWorkDependingOnMaterial(store, sessionId, materialId);
  if (!dependent.length) return [];
  let agents; try { agents = ctx.agents || ctx.get?.('agents'); } catch { agents = null; }
  const woken = [];
  for (const work of dependent) {
    if (work.state !== 'claimed') continue;
    const child = agents?.get?.(work.worker);
    if (!child || typeof child.followup !== 'function') continue;
    try {
      // 注入安全：资料更新由同源 RPC 处理，不在 Session.append 发布临界区内。
      child.followup({ id: 'saker-material-wake-' + work.workKey + '-' + Date.now(), role: 'user',
        content: [{ type: 'text', text: '[Saker 资料更新] 你依赖的资料 ' + materialId + ' 有新版本；请重新读取后再下结论，不要沿用旧版本。' }],
        source: sakerNoticeSource('资料更新') });
      woken.push({ workKey: work.workKey, worker: work.worker });
    } catch { /* 投递失败的工作保持原状，不假装已唤醒 */ }
  }
  return woken;
}

function projectSourcePreview(source) {
  const kind = String(source?.kind || 'text');
  const sourceRole = ['requirements', 'environment'].includes(source?.sourceRole)
    ? source.sourceRole : ['requirements', 'environment'].includes(source?.preparation?.sourceRole)
      ? source.preparation.sourceRole : kind === 'xlsx' ? 'requirements' : 'environment';
  const workbook = new Map();
  for (const section of source?.sections || []) {
    const location = section.location || {};
    if (location.kind !== 'row' || !Array.isArray(section.cells)) continue;
    const key = [location.sheetIndex ?? '', location.sheet || ''].join('|');
    if (!workbook.has(key)) workbook.set(key, {
      sheet: location.sheet || '', sheetIndex: Number.isSafeInteger(location.sheetIndex) ? location.sheetIndex : workbook.size,
      hiddenSheet: location.sheetState && location.sheetState !== 'visible', rows: [], hiddenRows: new Set(), hiddenColumns: new Set(),
    });
    const sheet = workbook.get(key);
    if (location.hidden) sheet.hiddenRows.add(Number(location.row) || 0);
    for (const column of location.hiddenColumns || []) sheet.hiddenColumns.add(Number(column) || column);
    sheet.rows.push({
      row: Number(location.row) || 0, hidden: location.hidden === true,
      values: section.cells.map(cell => String(cell?.value || '').trim()).filter(Boolean),
    });
  }
  const headerWords = new Set(['编号', '序号', '检查项', '测试项', '测试内容', '验证项', '用例', '用例编号',
    '要求', '预期', '预期结果', '检查内容', 'case', 'case id', 'test', 'test case', 'expected',
    'expected result', 'requirement', 'check', 'id']);
  const sheets = [...workbook.values()].sort((left, right) => left.sheetIndex - right.sheetIndex).map(sheet => {
    const rows = sheet.rows.sort((left, right) => left.row - right.row);
    const first = rows.find(row => row.values.length);
    const headerKnown = !!first && first.values.some(value => headerWords.has(String(value).trim().toLowerCase()));
    return {
      sheet: sheet.sheet, sheetIndex: sheet.sheetIndex, rows: rows.length,
      fromRow: rows[0]?.row || null, toRow: rows.at(-1)?.row || null,
      hiddenRows: sheet.hiddenRows.size, hiddenColumns: [...sheet.hiddenColumns],
      hiddenSheet: sheet.hiddenSheet, firstNonEmptyRow: first?.row || null, firstValues: first?.values.slice(0, 12) || [],
      headerMode: 'auto', headerRow: headerKnown ? first.row : null,
      headerAmbiguous: !!first && !headerKnown, includeHidden: false,
    };
  });
  const preparedRegions = Array.isArray(source?.preparation?.regions) ? source.preparation.regions : [];
  const regions = sheets.map((sheet, index) => {
    const stored = preparedRegions.find(region => String(region?.sheet || '') === sheet.sheet && Number(region?.sheetIndex ?? index) === sheet.sheetIndex)
      || preparedRegions[index] || {};
    return {
      sheet: sheet.sheet, sheetIndex: sheet.sheetIndex,
      fromRow: Number(regionApplies(stored) ? stored.fromRow : sheet.fromRow) || sheet.fromRow,
      toRow: Number(stored.toRow ?? sheet.toRow) || sheet.toRow,
      headerMode: ['auto', 'header', 'none'].includes(stored.headerMode) ? stored.headerMode : sheet.headerMode,
      headerRow: Number(stored.headerRow ?? sheet.headerRow) || sheet.headerRow,
      includeHidden: stored.includeHidden === true,
    };
  });
  return {
    sourceId: source?.sourceId || '', sourceRevision: source?.sourceRevision || '',
    displayName: source?.displayName || '', kind, sourceRole,
    format: kind, sheets, regions,
    needsConfirmation: kind === 'xlsx' && sheets.some(sheet => sheet.headerAmbiguous),
    note: sourceRole === 'environment' ? '环境说明只作为背景，不自动生成测试项。' : '测试要求会按所选工作表、表头和隐藏区生成执行项。',
  };
}

function regionApplies(region) {
  return region && typeof region === 'object' && !Array.isArray(region);
}

async function importProjectSource(store, sessionId, input = {}) {
  const displayName = String(input.name || input.displayName || '未命名文档').trim().slice(0, 300) || '未命名文档';
  const base64 = String(input.base64 || '').trim();
  const plainText = typeof input.text === 'string' ? input.text : '';
  if (base64 && !/^[A-Za-z0-9+/=\r\n]+$/.test(base64)) throw new Error('文档 base64 内容无效');
  const buffer = base64 ? Buffer.from(base64, 'base64') : Buffer.from(plainText, 'utf8');
  if (!buffer.length) throw new Error('文档内容为空');
  if (buffer.length > 20 * 1024 * 1024) throw new Error('单个项目文档不能超过 20MB');
  const digest = crypto.createHash('sha256').update(buffer).digest('hex');
  const snapshotMaterialId = 'project-source-' + digest;
  const parsed = await parseDocumentIsolated(buffer, { displayName });
  // Parsing yields to other RPCs. Recheck before saving a now-fixed run snapshot.
  if (activeProjectRun(store, sessionId)) throw new Error('文档读取期间任务已开始，请在下一轮重新添加文档');
  const currentPolicy = readTaskPolicy(store, sessionId);
  if (currentPolicy && currentPolicy.scenario !== 'project') throw new Error('当前会话已有安全测试任务，请新建会话后添加项目文档');
  const existingSources = listProjectSources(store, sessionId)
    .filter(source => source.displayName === displayName)
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  const sameContent = existingSources.find(source => source.snapshotRef === digest);
  const sourceId = sameContent?.sourceId || existingSources[0]?.sourceId
    || 'project-source-' + crypto.createHash('sha256').update(displayName).digest('hex').slice(0, 20);
  const sourceRevision = sameContent?.sourceRevision || 'r' + (existingSources.reduce((max, source) => {
    const match = /^r(\d+)$/.exec(String(source.sourceRevision || ''));
    return Math.max(max, match ? Number(match[1]) : 0);
  }, 0) + 1);
  return taskTransaction(store, () => {
    const source = upsertProjectSource(store, sessionId, {
      sourceId,
      sourceRevision,
      displayName,
      kind: parsed.kind || 'text',
      parseState: (parsed.unread || []).length ? 'partial' : (parsed.parseState || 'ready'),
      snapshotRef: digest,
      snapshotMaterialId,
      sections: parsed.sections || [],
      unread: parsed.unread || [],
    });
    const material = {
      id: snapshotMaterialId, kind: 'project-source', sourceId, sourceRevision,
      displayName, digest, bytes: buffer.length, originalBase64: buffer.toString('base64'),
      indexedAt: new Date().toISOString(),
    };
    store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?) '
      + 'ON CONFLICT(session_id,id) DO UPDATE SET record=excluded.record,digest=excluded.digest')
      .run(sessionId, snapshotMaterialId, 'https://project-source.invalid/' + digest, digest, JSON.stringify(material));
    const safeSource = {
      sourceId: source.sourceId, sourceRevision: source.sourceRevision,
      displayName: source.displayName, kind: source.kind, parseState: source.parseState,
      sourceRole: source.sourceRole, preparation: source.preparation,
      snapshotMaterialId,
    };
    return {
      source: {
        sourceId: source.sourceId, sourceRevision: source.sourceRevision,
        displayName: source.displayName, kind: source.kind, parseState: source.parseState,
        sourceRole: source.sourceRole,
        snapshotMaterialId,
      },
      sections: (source.sections || []).length,
      unread: (source.unread || []).length,
      parseState: source.parseState,
      preview: projectSourcePreview(safeSource),
    };
  });
}

function autoChecksFromStructuredSources(sources) {
  const headerWords = new Set(['编号', '序号', '检查项', '测试项', '测试内容', '验证项', '用例', '用例编号',
    '要求', '预期', '预期结果', '检查内容', 'case', 'case id', 'test', 'test case', 'expected',
    'expected result', 'requirement', 'check', 'id']);
  const metadataWords = new Set(['项目名称', '系统名称', '联系人', '负责人', '测试人员', '分组说明',
    '测试说明', '版本', '日期', '客户名称', '单位名称']);
  const checks = [];
  const sourceDecisions = [];
  const columnReference = index => {
    let value = Math.max(1, Number(index) || 1), result = '';
    while (value) {
      value -= 1;
      result = String.fromCharCode(65 + value % 26) + result;
      value = Math.floor(value / 26);
    }
    return result;
  };
  const normalizedText = value => String(value || '').trim().toLowerCase();
  const fieldLike = item => {
    const text = String(item.value || '').trim();
    if (!text || text.length > 40 || /[\r\n]/.test(text)) return false;
    if (/[。！？!?；;]/.test(text)) return false;
    if (/^(?:https?:\/\/|\\\\|[A-Za-z]:[\\/]|\.{0,2}\/)/i.test(text)) return false;
    return true;
  };
  const headerSignature = values => values.filter(item => item.value)
    .map(item => item.column + ':' + normalizedText(item.value)).join('|');
  const looksLikeHeader = (values, rows, rowPosition, headerByColumn) => {
    const populated = values.filter(item => item.value);
    if (!populated.length) return false;
    const exact = populated.filter(item => headerWords.has(normalizedText(item.value)));
    if (headerByColumn.size) {
      const sameColumns = [...headerByColumn].every(([column, text]) =>
        populated.some(item => item.column === column && normalizedText(item.value) === normalizedText(text)));
      if (sameColumns && populated.every(item => headerByColumn.has(item.column) && fieldLike(item))) return true;
      return exact.length > 0 && populated.every(fieldLike);
    }
    if (populated.length === 1) return exact.length === 1 && rows.slice(rowPosition + 1).some(row => row.cells.length);
    if (!populated.every(fieldLike)) return false;
    const later = rows.slice(rowPosition + 1).find(row => row.cells.length);
    if (!later) return false;
    const sameShape = later.cells.filter(cell => populated.some(item => item.column === cell.column)).length
      >= Math.min(populated.length, later.cells.length);
    if (!sameShape) return false;
    if (exact.length) return true;
    // 没有明确字段词就是歧义，不凭“短行 + 下一行更长”删除首行；
    // 用户可在导入预览明确选择“首行是表头”。
    return false;
  };
  const isMetadata = values => {
    const populated = values.filter(item => item.value);
    if (!populated.length) return false;
    const first = String(populated[0].value).trim();
    const keyValue = /^([^：:]{1,20})[：:]\s*\S/.exec(first);
    if (keyValue && metadataWords.has(normalizedText(keyValue[1]))) return true;
    if (populated.length < 2 || populated.length > 4) return false;
    let keyIndex = 0;
    while (keyIndex < populated.length && fieldLike(populated[keyIndex])
      && metadataWords.has(normalizedText(populated[keyIndex].value).replace(/[：:]$/, ''))) {
      if (!populated[keyIndex + 1]) return false;
      keyIndex += 2;
    }
    return keyIndex > 0 && keyIndex >= populated.length;
  };
  for (const source of sources) {
    const preparation = source.preparation && typeof source.preparation === 'object' ? source.preparation : {};
    const sourceRole = ['requirements', 'environment'].includes(preparation.sourceRole)
      ? preparation.sourceRole : ['requirements', 'environment'].includes(source.sourceRole)
        ? source.sourceRole : source.kind === 'xlsx' ? 'requirements' : 'environment';
    if (sourceRole === 'environment') {
      for (const section of source.sections || []) sourceDecisions.push({
        sourceId: source.sourceId, sourceRevision: source.sourceRevision, sectionId: section.sectionId,
        decision: 'reference', rationale: '用户将来源标记为环境说明，仅保留背景，不生成执行项。', checkIds: [],
      });
      continue;
    }
    const groups = new Map();
    for (const [sectionIndex, section] of (source.sections || []).entries()) {
      const location = section.location || {};
      if (source.kind === 'xlsx' && (location.kind === 'worksheet' || section.kind === 'worksheet-note')) {
        sourceDecisions.push({
          sourceId: source.sourceId, sourceRevision: source.sourceRevision, sectionId: section.sectionId,
          decision: 'reference',
          rationale: '程序保留工作表、隐藏区域、筛选或合并范围等元信息，用作原表核对；不作为独立测试要求。',
          checkIds: [],
        });
        continue;
      }
      if (location.kind === 'row' && Array.isArray(section.cells)) {
        const groupKey = [location.sheetIndex ?? '', location.sheet || ''].join('|');
        if (!groups.has(groupKey)) groups.set(groupKey, {
          sheet: location.sheet || '', sheetIndex: Number.isSafeInteger(location.sheetIndex) ? location.sheetIndex : groups.size,
          hiddenSheet: location.sheetState && location.sheetState !== 'visible', rows: [],
        });
        const cells = section.cells
          .map((cell, cellIndex) => ({
            ref: String(cell?.ref || ''),
            column: columnNumber(cell?.ref) || cellIndex + 1,
            value: String(cell?.value || '').trim(),
            formulaNoResult: cell?.formulaNoResult === true,
            hiddenColumn: (location.hiddenColumns || []).map(Number)
              .includes(columnNumber(cell?.ref) || cellIndex + 1),
          }))
          .filter(cell => cell.value || cell.formulaNoResult)
          .sort((left, right) => left.column - right.column);
        groups.get(groupKey).rows.push({
          sheet: location.sheet || '', row: location.row || 0, hidden: location.hidden === true,
          cells, sectionIds: [section.sectionId], sectionIndex,
          mergedRanges: Array.isArray(section.mergedRanges) ? section.mergedRanges : [],
        });
      } else if (location.kind === 'table-cell') {
        const table = location.table || '';
        if (!groups.has(table)) groups.set(table, {
          sheet: location.table ? '表格 ' + location.table : '表格',
          sheetIndex: groups.size, rows: [],
        });
        const group = groups.get(table);
        let row = group.rows.find(item => item.row === (location.row || 0));
        if (!row) {
          row = { sheet: group.sheet, row: location.row || 0, hidden: false, cells: [],
            sectionIds: [], sectionIndex };
          group.rows.push(row);
        }
        const column = Math.max(1, Number(location.column) || 1);
        row.cells = row.cells.filter(cell => cell.column !== column);
        row.cells.push({ ref: columnReference(column) + row.row, column,
          value: String(section.text || '').trim(), formulaNoResult: false });
        row.cells.sort((left, right) => left.column - right.column);
        row.sectionIds.push(section.sectionId);
      }
    }
    const orderedGroups = [...groups.values()].sort((left, right) =>
      left.sheetIndex - right.sheetIndex || left.rows[0]?.sectionIndex - right.rows[0]?.sectionIndex);
    for (const group of orderedGroups) {
      const storedRegions = Array.isArray(preparation.regions) ? preparation.regions : [];
      const matchingRegions = storedRegions.filter(region =>
        String(region?.sheet || '') === group.sheet
        && (region?.sheetIndex === undefined || Number(region.sheetIndex) === group.sheetIndex));
      const regions = (matchingRegions.length ? matchingRegions : [{}]).map(region => ({
        fromRow: Number.isSafeInteger(region.fromRow) ? region.fromRow : null,
        toRow: Number.isSafeInteger(region.toRow) ? region.toRow : null,
        headerMode: ['auto', 'header', 'none'].includes(region.headerMode) ? region.headerMode : 'auto',
        headerRow: Number.isSafeInteger(region.headerRow) ? region.headerRow : null,
        includeHidden: region.includeHidden === true,
      }));
      const headerMaps = new Map(regions.map((_, index) => [index, new Map()]));
      const firstEligibleSeen = new Set();
      const regionForRow = row => regions.findIndex(region =>
        (region.fromRow === null || row.row >= region.fromRow) && (region.toRow === null || row.row <= region.toRow));
      const rows = group.rows.sort((left, right) => left.row - right.row || left.sectionIndex - right.sectionIndex);
      for (let rowPosition = 0; rowPosition < rows.length; rowPosition++) {
        const row = rows[rowPosition];
        const sourceRefs = row.sectionIds.map(sectionId => ({
          sourceId: source.sourceId, sourceRevision: source.sourceRevision, sectionId,
        }));
        if (!row.cells.length) {
          for (const ref of sourceRefs) sourceDecisions.push({
            ...ref, decision: 'not-applicable',
            rationale: '该行没有可识别的单元格内容，保留在原表位置但不生成测试项。', checkIds: [],
          });
          continue;
        }
        const regionIndex = regionForRow(row);
        if (regionIndex < 0) {
          for (const ref of sourceRefs) sourceDecisions.push({
            ...ref, decision: 'reference',
            rationale: '该行不在用户选择的表区范围内；内容和位置仍保留。', checkIds: [],
          });
          continue;
        }
        const region = regions[regionIndex];
        const headerByColumn = headerMaps.get(regionIndex);
        if (isMetadata(row.cells)) {
          for (const ref of sourceRefs) sourceDecisions.push({
            ...ref, decision: 'reference',
            rationale: '程序识别为明确的键值元信息；完整要求语句仍作为测试项保留。', checkIds: [],
          });
          continue;
        }
        const firstEligible = !firstEligibleSeen.has(regionIndex);
        const configuredHeader = region.headerMode === 'header'
          && (region.headerRow === null ? firstEligible : row.row === region.headerRow);
        const autoHeader = region.headerMode === 'auto'
          && looksLikeHeader(row.cells, rows, rowPosition, headerByColumn);
        if (configuredHeader || autoHeader) {
          firstEligibleSeen.add(regionIndex);
          headerByColumn.clear();
          for (const cell of row.cells) if (cell.value) headerByColumn.set(cell.column, cell.value);
          for (const ref of sourceRefs) sourceDecisions.push({
            ...ref, decision: 'reference',
            rationale: '程序按首行字段结构建立本工作表列映射；后续数据不会因词句中出现相同关键词而重置表头。', checkIds: [],
          });
          continue;
        }
        if ((row.hidden || group.hiddenSheet) && !region.includeHidden) {
          for (const ref of sourceRefs) sourceDecisions.push({
            ...ref, decision: 'excluded',
            rationale: group.hiddenSheet
              ? '隐藏工作表中的行默认不进入执行范围；内容和位置已保留，用户可在导入预览中明确选择纳入。'
              : '隐藏行默认不进入执行范围；内容和位置已保留，用户可在导入预览中明确选择纳入。', checkIds: [],
          });
          continue;
        }
        const pairs = [];
        for (const cell of row.cells) {
          if (cell.hiddenColumn && !region.includeHidden) continue;
          const column = columnReference(cell.column);
          const header = headerByColumn.get(cell.column) || ('第' + cell.column + '列（' + column + '列）');
          if (cell.value) pairs.push(header + '：' + cell.value);
          if (cell.formulaNoResult) pairs.push(column + row.row + ' 公式无缓存结果，需核对原文件');
        }
        if (row.mergedRanges.length) pairs.push('合并区域：' + row.mergedRanges.join('、'));
        if (!pairs.length) continue;
        const requirement = pairs.join('；').slice(0, 4000);
        const digest = crypto.createHash('sha256')
          .update(JSON.stringify([source.sourceId, source.sourceRevision, row.sheet, row.row, requirement]))
          .digest('hex').slice(0, 20);
        const checkId = 'auto-' + digest;
        checks.push({
          checkId,
          requirement,
          sourceLocation: [source.displayName || source.sourceId, row.sheet, '第' + row.row + '行',
            row.cells.map(cell => cell.ref).filter(Boolean).join(',') ? '单元格 ' + row.cells.map(cell => cell.ref).filter(Boolean).join(',') : '']
            .filter(Boolean).join(' / ').slice(0, 1000),
          sourceRefs,
          order: checks.length,
        });
        for (const ref of sourceRefs) sourceDecisions.push({
          ...ref, decision: 'requirements',
          rationale: '程序按原工作表顺序、该表表头和真实列号建立检查。',
          checkIds: [checkId],
        });
      }
    }
  }
  // 纯文本/Markdown 要求没有表格单元格：按编号或项目符号逐行生成检查项，
  // 否则粘贴文本启动的项目运行会 0 个 project_checks（2026-11-16 实测）。
  if (!checks.length) {
    for (const source of sources) {
      if (source.kind === 'xlsx') continue;
      const preparation = source.preparation && typeof source.preparation === 'object' ? source.preparation : {};
      const role = preparation.sourceRole || source.sourceRole || '';
      if (role === 'environment') continue;
      for (const section of source.sections || []) {
        const lines = String(section.text || '').split(/\r?\n/);
        for (const [lineIndex, line] of lines.entries()) {
          const match = /^\s*(?:\d+[.、)]|[-*•])\s*(.{6,})$/.exec(line);
          if (!match) continue;
          const requirement = match[1].trim().slice(0, 4000);
          const digest = crypto.createHash('sha256')
            .update(JSON.stringify([source.sourceId, source.sourceRevision, section.sectionId, requirement]))
            .digest('hex').slice(0, 20);
          const checkId = 'auto-' + digest;
          const sourceRefs = [{ sourceId: source.sourceId, sourceRevision: source.sourceRevision, sectionId: section.sectionId }];
          checks.push({
            checkId,
            requirement,
            sourceLocation: [source.displayName || source.sourceId, '第' + (lineIndex + 1) + '行', '文本要求']
              .filter(Boolean).join(' / ').slice(0, 1000),
            sourceRefs,
            order: checks.length,
          });
          for (const ref of sourceRefs) sourceDecisions.push({
            ...ref, decision: 'requirements',
            rationale: '文本中的编号/项目符号行按出现顺序生成检查项。', checkIds: [checkId],
          });
        }
      }
    }
  }
  if (checks.length) {
    const decided = new Set(sourceDecisions.map(item => [item.sourceId, item.sourceRevision, item.sectionId].join('|')));
    for (const source of sources) {
      if (source.kind === 'xlsx') continue;
      for (const section of source.sections || []) {
        const key = [source.sourceId, source.sourceRevision, section.sectionId].join('|');
        if (decided.has(key)) continue;
        sourceDecisions.push({
          sourceId: source.sourceId, sourceRevision: source.sourceRevision, sectionId: section.sectionId,
          decision: 'reference', checkIds: [],
          rationale: '已选中结构化表格作为检查来源；该文本、Word 或附件作为环境背景保留，不要求逐段人工登记。',
        });
      }
    }
  }
  return { checks, sourceDecisions };
}

function startProjectFromSources(store, sessionId, input = {}) {
  const existing = activeProjectRun(store, sessionId);
  if (existing) return { existing: true, run: existing, autoChecks: 0, autoCheckError: '' };
  const latestSources = new Map();
  for (const source of listProjectSources(store, sessionId)) {
    if (!latestSources.has(source.sourceId)) latestSources.set(source.sourceId, source);
  }
  const sourceSnapshot = [...latestSources.values()].map(source => ({
    sourceId: source.sourceId,
    sourceRevision: source.sourceRevision,
    displayName: source.displayName || '',
    snapshotRef: source.snapshotRef || '',
    snapshotMaterialId: source.snapshotMaterialId || '',
  }));
  const policy = { ...(input.policy || {}) };
  if (!policy.target) {
    const origins = new Set();
    for (const source of latestSources.values()) for (const section of source.sections || []) {
      const targetText = [
        section.text || '',
        ...(Array.isArray(section.cells) ? section.cells.map(cell => cell?.value || '') : []),
      ].join('\n');
      for (const match of targetText.matchAll(/https?:\/\/[^\s<>"'`，。；）)\]]+/gi)) {
        try {
          const url = new URL(match[0].replace(/[.,;]+$/, ''));
          if (!url.username && !url.password) origins.add(url.origin);
        } catch { /* Ignore malformed source URLs. */ }
      }
    }
    if (origins.size) policy.target = [...origins].join('\n');
    const choiceRow = store.db.prepare('SELECT record FROM task_flow_choice WHERE session_id=?').get(sessionId);
    const allowNetwork = policy.allowTargetNetwork !== false
      && (!choiceRow || JSON.parse(choiceRow.record).allowTargetNetwork !== false);
    if (!policy.target && allowNetwork)
      throw new Error('请在测试设置里指定本次测试范围；文档没有可用网址。只分析文档时，先关闭“允许访问网站”。');
  }
  const run = startProjectTask(store, sessionId, {
    ...input,
    policy,
    sourceSnapshot,
    runtimeId: input.runtimeId || '',
  });
  let autoCheckError = '';
  const autoPlan = autoChecksFromStructuredSources([...latestSources.values()]);
  if (autoPlan.checks.length) {
    try {
      defineProjectChecks(store, sessionId, run.runId, autoPlan.checks, autoPlan.sourceDecisions,
        { programmaticSourceDecisions: true });
    } catch (error) {
      autoCheckError = String(error.message || error);
    }
  }
  reconcileSceneFromTask(store, sessionId, 'cases', 'pentest');
  return { existing: false, run, autoChecks: autoPlan.checks.length, autoCheckError };
}

function apply(ctx) {
  try {
    recoverKnowledgeCurations(theStore());
  } catch (error) {
    ctx.logger?.warn?.('knowledge curation recovery: %s', error?.message || error);
  }
  // Tool visibility needs the product scenario before a task policy exists.
  // Read the same persisted choice used by the UI instead of inferring it from
  // preset name (both free and document scenarios share the pentest preset).
  ctx.provide?.('sakerTaskScenario', {
    get(sessionId) {
      const id = String(sessionId || '');
      if (!id) return '';
      try {
        const session = (ctx.sessions || ctx.get?.('sessions'))?.get(id);
        const presetId = presetOfSession(session, ctx);
        if (!isSakerPreset(presetId)) return '';
        return readSceneContext(theStore(), id, presetId)?.sceneId || '';
      } catch { /* before store init or during shutdown */ }
      return '';
    },
  });
  ctx.provide?.('sakerSceneContext', {
    get(sessionId) {
      try {
        const session = (ctx.sessions || ctx.get?.('sessions'))?.get(String(sessionId || ''));
        const presetId = presetOfSession(session, ctx);
        return isSakerPreset(presetId) ? readSceneContext(theStore(), String(sessionId), presetId) : null;
      } catch { return null; }
    },
    knowledgeEnabled(sessionId) {
      try {
        const session = (ctx.sessions || ctx.get?.('sessions'))?.get(String(sessionId || ''));
        const preset = presetOfSession(session, ctx);
        if (!isSakerPreset(preset)) return false;
        return settingsView(theStore(), String(sessionId), { sceneId: readSceneContext(theStore(), String(sessionId), preset)?.sceneId })
          .effective.knowledge.enabled === true;
      } catch { return false; }
    },
    continuationPaused(sessionId) {
      try {
        const session = (ctx.sessions || ctx.get?.('sessions'))?.get(String(sessionId || ''));
        const preset = presetOfSession(session, ctx);
        return isSakerPreset(preset)
          ? readSceneContext(theStore(), String(sessionId), preset)?.continuationPaused === true
          : false;
      } catch { return false; }
    },
  });
  const competitionSession = exec => {
    const session = sessionOf(ctx, exec);
    if (!session || session.mode !== 'ctf-solver') throw new Error('仅做比赛题可用于赛题记录');
    const scene = readSceneContext(theStore(), session.id, 'ctf-solver');
    if (!scene || scene.sceneId !== 'competition') throw new Error('当前比赛场景上下文不可用');
    return { ...session, id: scene.contextId || scene.rootSession || session.id, childId: session.id };
  };
  registerWorkflowTools(ctx, {
    sessionOf: exec => sessionOf(ctx, exec),
    store: theStore,
    defineTool,
    liveTools: () => {
      try {
        const tools = typeof ctx.tools.schemas === 'function' ? ctx.tools.schemas()
          : typeof ctx.tools.getAll === 'function' ? ctx.tools.getAll() : [];
        return tools.map(item => item.name)
      } catch { return [] }
    },
  });
  ctx.tools.register(defineTool({
    name: 'competition_challenge',
    description: '读取或保存赛题；候选答案不结束比赛。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'create', 'update', 'detail'] },
      challengeId: { type: 'string', description: '赛题ID；detail/update 必填' },
      title: { type: 'string', description: '题名；可空' },
      prompt: { type: 'string', description: '题面原文' },
      state: { type: 'string', enum: ['open', 'solving', 'blocked'], description: '模型不可设 solved' },
      expectedRevision: { type: 'integer', description: 'update 时用于冲突检测' },
      limit: { type: 'integer' },
      offset: { type: 'integer' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.ok ? JSON.stringify(value.challenge || value.page || { ok: true }) : value.error }],
    },
    execute(args, exec) {
      try {
        const session = competitionSession(exec), store = theStore();
        if (args.action === 'list') return Promise.resolve({ ok: true, page: listCompetitionChallenges(store, session.id, args) });
        if (args.action === 'create') {
          const challenge = createCompetitionChallenge(store, session.id, args);
          setCurrentCompetitionChallenge(store, session.id, challenge.challengeId);
          return Promise.resolve({ ok: true, challenge });
        }
        if (args.action === 'update') return Promise.resolve({ ok: true,
          challenge: updateCompetitionChallenge(store, session.id, String(args.challengeId || ''), args) });
        const challenge = readCompetitionChallenge(store, session.id, String(args.challengeId || ''));
        if (!challenge) throw new Error('competition challenge not found');
        setCurrentCompetitionChallenge(store, session.id, challenge.challengeId);
        return Promise.resolve({ ok: true, challenge,
          answers: listCompetitionAnswers(store, session.id, challenge.challengeId),
          executions: listCompetitionExecutions(store, session.id, challenge.challengeId) });
      } catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
    },
  }));
  ctx.tools.register(defineTool({
    name: 'competition_answer',
    description: '候选答案原文与来源；不得标为通过。',
    parameters: {
      action: { type: 'string', required: true, enum: ['add', 'list', 'reject', 'unknown'] },
      challengeId: { type: 'string', required: true },
      value: { type: 'string', description: '保留原始 flag/答案，不裁剪、不改码' },
      source: { type: 'string', description: '具体输出、文件位置或实例来源' },
      evidenceRef: { type: 'string' },
      answerId: { type: 'string' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.ok ? JSON.stringify(value.answer || value.answers || { ok: true }) : value.error }],
    },
    execute(args, exec) {
      try {
        const session = competitionSession(exec), store = theStore(), challengeId = String(args.challengeId || '');
        if (args.action === 'list') return Promise.resolve({ ok: true, answers: listCompetitionAnswers(store, session.id, challengeId) });
        if (args.action === 'add') return Promise.resolve({ ok: true,
          answer: addCompetitionAnswer(store, session.id, challengeId, { ...args, status: 'pending' }) });
        if (args.action === 'reject' || args.action === 'unknown') return Promise.resolve({ ok: true,
          answer: updateCompetitionAnswer(store, session.id, challengeId, String(args.answerId || ''),
            { status: args.action === 'reject' ? 'rejected' : 'unknown' }) });
        throw new Error('invalid competition answer action');
      } catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
    },
  }));
  ctx.tools.register(defineTool({
    name: 'competition_execution',
    description: '运行、读取、写入或停止受管命令。',
    parameters: {
      action: { type: 'string', required: true, enum: ['run', 'read', 'write', 'stop', 'list'] },
      challengeId: { type: 'string', required: true },
      executionId: { type: 'string' },
      command: { type: 'string', description: 'run：交给当前环境执行的命令' },
      text: { type: 'string', description: 'write：原样写入 stdin' },
      offset: { type: 'integer' },
      maxBytes: { type: 'integer' },
      requestId: { type: 'string', description: 'run：同一次操作重试的稳定键' },
      stdoutOffset: { type: 'integer' }, stderrOffset: { type: 'integer' },
      environment: { type: 'string', enum: ['host', 'docker'] },
      image: { type: 'string' },
      newline: { type: 'boolean' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.ok ? JSON.stringify(value.execution || value) : value.error }],
    },
    execute(args, exec) {
      try {
        const session = competitionSession(exec), store = theStore(), challengeId = String(args.challengeId || '');
        if (args.action === 'list') return Promise.resolve({ ok: true, executions: listCompetitionExecutions(store, session.id, challengeId) });
        if (args.action === 'run') {
          const current = readCurrentCompetitionChallenge(store, session.id);
          if (current && current.challengeId !== challengeId)
            throw new Error('competition challenge is not the current UI selection; select it in Desktop before running');
          return Promise.resolve({ ok: true, execution: runCompetitionExecution(store, session.id, challengeId, args) });
        }
        const executionId = String(args.executionId || '');
        if (args.action === 'read') return Promise.resolve({ ok: true, ...readCompetitionOutput(store, session.id, challengeId, executionId, args) });
        if (args.action === 'write') return Promise.resolve({ ok: true, ...writeCompetitionInput(store, session.id, challengeId, executionId, args) });
        if (args.action === 'stop') return stopCompetitionExecution(store, session.id, challengeId, executionId);
        throw new Error('invalid competition execution action');
      } catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
    },
  }));
  ctx.tools.register(defineTool({
    name: 'competition_knowledge',
    description: '旧比赛资料入口；先查统一开关。',
    parameters: {
      action: { type: 'string', required: true, enum: ['search', 'read'] },
      query: { type: 'string' },
      ref: { type: 'string' },
      sourceId: { type: 'string' },
      revision: { type: 'integer' },
      cursor: { type: 'string' },
      limit: { type: 'integer' },
      maxBytes: { type: 'integer' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.ok
        ? (typeof value.text === 'string' ? value.text : JSON.stringify(value, null, 2)) : value.error }],
    },
    async execute(args, exec) {
      try {
        const session = competitionSession(exec), store = theStore();
        if (args.action === 'search') return await referenceSearchForSession(ctx, store, session.id, args, exec.signal);
        if (!args.ref) throw new Error('旧入口读取需要 ref；先执行 search');
        return await referenceReadForSession(ctx, store, session.id, args, exec.signal);
      } catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
    },
  }));
  const modelAdmission=registerModelAdmission(ctx,theStore,{countInput:options=>{
    let counter;try{counter=ctx.get?.('sakerInputCounter');}catch{ /* optional certified provider counter is unavailable */ }
    return counter?.countInput?.(options);
  },providerBaseUrl:provider=>{
    try {
      const namespace=readSettingsSection(ctx.settings,'llm-pi-ai',{});
      const value=namespace?.providers?.[provider]?.baseURL;
      return typeof value==='string'?value:'';
    } catch { return ''; }
  }});
  try { repairLegacyAutoTaskScopes(theStore()); }
  catch (error) { ctx.logger?.warn?.('legacy auto task scope repair: %s', error.message); }
  modelAdmissions.set(ctx,modelAdmission);
  ctx.on?.('session/event', (session, event) => {
    if (!isSakerPreset(presetOfSession(session, ctx)) && !siteWorkerParent(theStore(), session?.id || '')
      && !readTaskPolicy(theStore(), session?.id || '')?.purposeTask) return;
    captureTaskCost(theStore(), session, event);
    const rawTurn = ['raw', 'chat-only'].includes(lastAnalysisTurn(theStore(), session?.id || '')?.selection?.mode);
    if (event?.type === 'turn/end' && event.data?.reason?.kind === 'aborted' && !rawTurn
      && readTaskPolicy(theStore(), session?.id || '')?.scenario !== 'project') {
      try { pauseRootForNativeStop(theStore(), session?.id || ''); }
      catch (error) { ctx.logger?.warn?.('native stop persistence: %s', error.message); }
    }
    if (event?.type === 'turn/end' && session?.id)
      try { finishAnalysisTurn(theStore(), session.id, event.data?.reason?.kind || event.data?.reason?.message || 'turn-end'); }
      catch (error) { ctx.logger?.warn?.('analysis method turn close: %s', error.message); }
    try { captureProjectNativeEvent(theStore(), session?.id || '', event); }
    catch (error) { ctx.logger?.warn?.('project native fact association: %s', error.message); }
  });
  ctx.on?.('agent/inbox/claimed', ({ agent, message, turn }) => {
    const session = sessionOf(ctx, { agent });
    if (!session || session.mode !== 'pentest' || !isHumanUserMessage(message)) return;
    try {
      const text = (message.content || []).filter(block => block?.type === 'text').map(block => String(block.text || '')).join('\n').trim();
      if (text) claimedRequestText.set(agent, text);
    } catch {}
    try {
      const sceneId = readSceneContext(theStore(), session.id, session.mode)?.sceneId || 'free';
      if (sceneId === 'free') lockAnalysisSelection(theStore(), session.id, { messageId: message.id, turn });
    } catch (error) { ctx.logger?.warn?.('analysis method turn lock: %s', error.message); }
  });
  ctx.on?.('agent/turn-stopping', ({ agent, signal }) => {
    const session = sessionOf(ctx, { agent });
    if (!session || session.mode !== 'pentest') return;
    const store = theStore();
    const analysisTurn = lastAnalysisTurn(store, session.id);
    if (['raw', 'chat-only'].includes(analysisTurn?.selection?.mode)) return;
    if (signal?.aborted) {
      // 原生“停止生成”走的是 agent.cancel；turn-stopping 带 aborted signal。
      // 对受管 root 立即持久化暂停，防止下一轮/后台继续沿着旧许可执行。
      try { pauseRootForNativeStop(store, session.id); }
      catch (error) { ctx.logger?.warn?.('native stop persistence: %s', error.message); }
      return;
    }
    const currentPolicy = readTaskPolicy(store, session.id);
    if (currentPolicy?.scenario === 'project') {
      if (typeof agent.steer !== 'function') return;
      try {
        const latestUserText = latestExplicitUserText(agent);
        if (/只回复|只解释|不要使用工具|不要调用工具|查看状态|状态如何|停止|暂停/.test(latestUserText)) {
          const current = readProjectRun(store, session.id, activeProjectRun(store, session.id)?.runId || '');
          if (current && current.state === 'running') pauseProjectContinuation(store, session.id, '用户本轮只要求状态或解释', current.controlRev);
          return;
        }
        const decision = projectTurnDecision(store, session.id);
        if (decision.action === 'continue') {
          const continuation = decision.continuation;
          const current = readProjectRun(store, session.id, decision.run.runId);
          if (current?.state === decision.run.state && current.controlRev === decision.run.controlRev && !signal?.aborted
            && !taskPolicyStatus(store, session.id).stopped) {
            // 注入安全：turn-stopping 在 Session.append 临界区外派发；投递前重核本次控制版本。
            agent.steer({ id: 'saker-project-continue-' + crypto.randomUUID(), role: 'user', source: sakerNoticeSource('项目自动衔接'),
              content: [{ type: 'text', text: continuation.text }] });
            markProjectContinuation(store, session.id, decision.run.runId, continuation.fingerprint, continuation.attempts, continuation.controlRev);
          }
          return;
        }
        if (decision.action === 'waiting') {
          setProjectRunState(store, session.id, decision.run.runId, 'waiting', decision.run.controlRev, { blocker: decision.blocker });
          return;
        }
        if (decision.action === 'completed') {
          completeProjectRun(store, session.id, decision.run.runId);
          const browser = projectBrowsers.get(session.id);
          if (browser) void browser.close().finally(() => projectBrowsers.delete(session.id));
          return;
        }
        return;
      } catch (error) {
        const run = activeProjectRun(store, session.id);
        if (run && ['preparing', 'running'].includes(run.state))
          pauseProjectRun(store, session.id, run.runId, { code: 'needs-user', reason: '自动衔接未能继续', evidence: String(error.message || error) });
      }
      return;
    }
    const isWorkerSession = Boolean(siteWorkerParent(store, session.id));
    if (!isWorkerSession && currentPolicy?.plannerMode === 'internal-deterministic' && !currentPolicy.parentSession) {
      // A Supervisor turn ending is not a task stop. Keep the policy running so
      // the next Worker remains admissible and the collaboration scheduler can
      // immediately propose another TypedTask.
      scheduleCollaboration(session.id, 0);
      return;
    }
    const latest = latestAssistantAnswer(agent.session);
    const directive = autoTaskResponseDirective(latest?.text || '');
    const currentState = taskPolicyStatus(store, session.id);
    if (currentState.configured && !currentState.policy.parentSession && currentState.policy.scenario !== 'project'
      && currentState.policy.interaction === 'auto' && !currentState.stopped
      && !hasUnreleasedWorker(store, session.id)) {
      if (directive === 'complete') {
        try { updateTaskProgress(store, session.id, { planComplete: true }); }
        catch (error) { pauseTaskPolicy(store, session.id, { code: 'needs-user', reason: '自动收口失败', evidence: String(error.message || error) }, 'host-completion-failure'); }
        return;
      }
      if (directive === 'paused') {
        try { finishTaskOnTurnEnd(store, session.id); }
        catch (error) { pauseTaskPolicy(store, session.id, { code: 'needs-user', reason: '回合结束收口失败', evidence: String(error.message || error) }, 'host-turn-end-failure'); }
        return;
      }
    }
    try { finishTaskOnTurnEnd(store, session.id); }
    catch (error) { pauseTaskPolicy(store, session.id, { code: 'needs-user', reason: '回合结束收口失败', evidence: String(error.message || error) }, 'host-turn-end-failure'); }
  });
  // An ordinary end-of-turn is idle, not a permission stop. Any real human
  // message lifts the idle marker; the model still decides whether to answer,
  // inspect or execute. Plugin-generated continuations do not clear it here.
  ctx.on?.('session/event', (session, event) => {
    if (event?.type !== 'user/message' || !isHumanUserMessage(event.data)) return;
    const sessionId = String(session?.id ?? session?.header?.id ?? '');
    if (!sessionId) return;
    try {
      const target = (ctx.sessions || ctx.get?.('sessions'))?.get(sessionId);
      if (target && presetOfSession(target, ctx) !== 'pentest') return;
      resumeTurnEndedTask(theStore(), sessionId, 'user-message');
    } catch (error) {
      ctx.logger?.warn?.('task continuation: %s', error.message);
    }
  });
  const siteWorkers = createSiteWorkers(ctx, theStore);
  workerManagers.set(ctx, siteWorkers);
  const purposeTasks = createPurposeTasks(ctx, theStore);
  purposeManagers.set(ctx, purposeTasks);
  const roleRuntime = createRoleOrchestrator({
    ctx,
    getStore: theStore,
    siteWorkers,
    taskStatus: taskPolicyStatus,
    siteParent: siteWorkerParent,
  });
  roleManagers.set(ctx, roleRuntime);
  const collaborationAdvancing = new Set();
  const collaborationTimers = new Map();
  const collaborationFailures = new Map();
  const clearCollaboration = sessionId => {
    clearTimeout(collaborationTimers.get(sessionId));
    collaborationTimers.delete(sessionId);
    collaborationFailures.delete(sessionId);
  };
  function scheduleCollaboration(sessionId, delay = 0) {
    const id = String(sessionId || '');
    if (!id) return;
    const previous = collaborationTimers.get(id);
    if (previous) clearTimeout(previous);
    const timer = setTimeout(() => {
      collaborationTimers.delete(id);
      void advanceCollaboration(id);
    }, Math.max(0, Number(delay) || 0));
    timer.unref?.();
    collaborationTimers.set(id, timer);
  }
  collaborationControls.set(ctx, {
    schedule: scheduleCollaboration,
    clear: clearCollaboration,
    dispose() {
      for (const timer of collaborationTimers.values()) clearTimeout(timer);
      collaborationTimers.clear();
      collaborationFailures.clear();
      collaborationAdvancing.clear();
    },
  });
  async function advanceCollaboration(sessionId) {
    if (collaborationAdvancing.has(sessionId)) return;
    collaborationAdvancing.add(sessionId);
    try {
      const store = theStore();
      const agent = (ctx.agents || ctx.get?.('agents'))?.get?.(sessionId);
      if (!agent) return;
      let state = taskPolicyStatus(store, sessionId);
      if (state.configured && state.reason === 'turn_ended') {
        resumeTurnEndedTask(store, sessionId, 'collaboration-scheduler');
        state = taskPolicyStatus(store, sessionId);
      }
      const policy = state.policy;
      if (!state.configured || state.stopped || !policy || policy.parentSession || policy.plannerMode !== 'internal-deterministic') return;
      const workerView = siteWorkerView(store, sessionId);
      if (workerView.workers.some(worker => ['starting', 'running', 'idle', 'closing'].includes(worker.state))) return;
      let snapshot = buildPlannerSnapshot(store, sessionId);
      let task = snapshot.activeTask;
      if (task && !OPEN_TASK_STATUSES.includes(task.status)) task = null;
      if (!task) {
        const planned = createPlannedTask(store, sessionId);
        if (!planned.planned) {
          if (planned.reason === 'execution-mode-normal' || planned.reason === 'task-not-configured') return;
          const failures = Number(collaborationFailures.get(sessionId) || 0) + 1;
          collaborationFailures.set(sessionId, failures);
          scheduleCollaboration(sessionId, Math.min(30000, 500 * 2 ** Math.min(6, failures - 1)));
          return;
        }
        task = planned.task;
      } else if (task.status !== 'planned') return;
      try {
        const admission = new AbortController();
        await siteWorkers.startTypedWorker(agent, task, admission.signal);
        collaborationFailures.set(sessionId, 0);
      } catch (error) {
        const reason = String(error?.message || error);
        try { markPlannerTaskStatus(store, sessionId, task.taskId, 'failed', { error: reason }); }
        catch { /* task may already be settled by a concurrent cleanup */ }
        if (/scope|target|no saved asset|typed_task_rejected/i.test(reason)) {
          try { rotateTarget(store, sessionId, reason.slice(0, 500), 'blocked'); } catch { /* next Planner round will choose another target */ }
        }
        const failures = Number(collaborationFailures.get(sessionId) || 0) + 1;
        collaborationFailures.set(sessionId, failures);
        scheduleCollaboration(sessionId, Math.min(30000, 500 * 2 ** Math.min(6, failures - 1)));
      }
    } catch (error) {
      ctx.logger?.warn?.('collaboration planner: %s', error?.message || error);
    } finally {
      collaborationAdvancing.delete(sessionId);
    }
  }
  siteWorkers.setSettledHandler((row, workerState) => {
    try { roleRuntime.settleWorker(row, workerState); }
    catch (error) { ctx.logger?.warn?.('role settle: %s', error?.message || error); }
    if (row?.taskId && row?.parentId) scheduleCollaboration(row.parentId, 0);
  });
  // A Desktop restart drops the in-memory Host agents before the durable
  // role/worker ledger is settled. Reconcile after the root agent has had a
  // moment to restore its child sessions. A child that is genuinely running is
  // left alone; a missing/idle child is recorded as unknown and never replayed.
  const restartReconcileTimers = new Map();
  ctx.on?.('agent/created', ({ agent }) => {
    const sessionId = String(agent?.session?.id || '');
    if (!sessionId || siteWorkerParent(theStore(), sessionId)) return;
    clearTimeout(restartReconcileTimers.get(sessionId));
    restartReconcileTimers.set(sessionId, setTimeout(() => {
      try {
        const agents = resolveAgents(ctx);
        const isLive = childId => {
          const child = agents?.get?.(childId);
          return !!child && child.status === 'running';
        };
        const roles = reconcileOrphanedRoles(theStore(), sessionId, isLive);
        const workers = reconcileOrphanedSiteWorkers(theStore(), sessionId, isLive);
        if (roles.changed || workers.changed) {
          pauseTaskPolicy(theStore(), sessionId, {
            code: 'needs-user',
            reason: 'Desktop restarted while managed child agents were active; outcomes unknown',
            evidence: 'roles=' + roles.changed + ';workers=' + workers.changed,
          }, 'restart-reconcile');
        }
      } catch (error) {
        ctx.logger?.warn?.('restart reconcile: %s', error?.message || error);
      } finally {
        restartReconcileTimers.delete(sessionId);
      }
    }, 1500));
  });
  // 受控工具面（效果基准或宿主限制）只暴露 exercise_request/exercise_submit 时，
  // 常驻提示必须跟着实际工具面走，不能继续引用被隐藏的 Saker 工具。
  const controlledInterface = agent => {
    try {
      const names = new Set((ctx.tools?.schemas?.(agent) || []).map(tool => tool.name));
      return names.has('exercise_request') && !names.has('redteam_context');
    } catch { return false; }
  };
  const materialIndexPrompt = (store, sessionId, limit = 6, { includeKnowledge = false } = {}) => {
    const wanted = Math.max(1, Math.min(20, limit));
    const rows = store.db.prepare('SELECT id,digest,record FROM business_materials WHERE session_id=? ORDER BY rowid DESC LIMIT ?')
      .all(sessionId, 80).map(row => {
        try {
          const record = JSON.parse(row.record);
          if (!includeKnowledge && record.source === 'local-knowledge-snapshot') return null;
          return {
            id: String(row.id),
            name: String(record.name || record.displayName || row.id).slice(0, 120),
            format: String(record.summary?.format || record.kind || record.source || 'file').slice(0, 40),
            bytes: Number(record.bytes) || 0,
          };
        } catch { return null; }
      }).filter(Boolean).slice(0, wanted);
    if (!rows.length) return '';
    return '\n可用本地资料（只读索引，不含秘密）：'
      + rows.map(row => '[' + row.id + '] ' + row.name + ' / ' + row.format + ' / ' + row.bytes + 'B').join('；')
      + '。用 saker_material 的 list/search/read 读取所需片段。';
  };
  registerTaskPrompt(ctx, assembly => sessionOf(ctx, { agent: assembly?.agent })?.mode === 'pentest',
    assembly => {
      const session = sessionOf(ctx, { agent: assembly?.agent });
      if (!session || session.mode !== 'pentest') return '';
      try {
        const store = theStore();
        const state = taskPolicyStatus(store, session.id);
        const knowledge = referenceKnowledgeState(store, session.id);
        const sceneId = readSceneContext(store, session.id, session.mode)?.sceneId || 'free';
        return taskPromptStable(state, { controlledInterface: controlledInterface(assembly?.agent) })
          + materialIndexPrompt(store, session.id, 6, { includeKnowledge: knowledge.enabled === true })
          + '\n' + (sceneId === 'free'
            ? analysisMethodPrompt(store, session.id, { requestText: claimedRequestText.get(assembly?.agent) || '' })
            : selectedWorkflowPrompt(store, session.id, 'pentest'))
          + '\n参考资料查询=' + (knowledge.enabled ? '开（' + knowledge.strategy + '；用 saker_material source=reference）' : '关。不查询索引、缓存或正文。');
      }
      catch { return '本会话任务状态无法读取，停止目标操作并报告原因；不要重建或重置历史。'; }
    });
  registerTaskPrompt(ctx, assembly => sessionOf(ctx, { agent: assembly?.agent })?.mode === 'ctf-solver',
    assembly => {
      const session = sessionOf(ctx, { agent: assembly?.agent });
      if (!session || session.mode !== 'ctf-solver') return '';
      try {
        const store = theStore();
        const scene = readSceneContext(store, session.id, 'ctf-solver');
        if (!scene || scene.sceneId !== 'competition') return '';
        const state = competitionPromptState(store, session.id);
        const knowledge = referenceKnowledgeState(store, session.id);
        return state.state
          + '；参考资料查询=' + (knowledge.enabled ? '开（' + knowledge.strategy + '）' : '关') + '。'
          + state.promptLine
          + state.instanceLine
          + state.attachmentLine
          + (knowledge.enabled ? materialIndexPrompt(store, session.id, 6, { includeKnowledge: true }) : '')
          + '\n' + selectedWorkflowPrompt(store, session.id, 'ctf-solver')
          + '候选答案只保存原文和来源，不等于判题通过；实例变化时增加版本；恢复会话先核对遗留进程。';
      } catch { return '比赛状态无法读取；停止派发新动作并报告原因。'; }
    }, {
      sectionName: 'saker-competition-task',
      contextName: 'saker-competition-task-state',
      stableRule: 'Saker 做比赛题以当前题面、附件、实例和保存的过程为准。先核对用户提供的数据身份，再选择工具；候选答案不等于判题通过，不得自动结束整场比赛。交互程序使用 competition_execution，读取原始输出和进程状态；本地资料只在开关开启时按需查询。',
    });
  registerTaskPrompt(ctx, assembly => sessionOf(ctx, { agent: assembly?.agent })?.mode === 'code-audit',
    assembly => {
      const session = sessionOf(ctx, { agent: assembly?.agent });
      if (!session || session.mode !== 'code-audit') return '';
      try {
      const store = theStore();
        const knowledge = referenceKnowledgeState(store, session.id);
        return taskPromptStable(taskPolicyStatus(store, session.id), { controlledInterface: controlledInterface(assembly?.agent) })
          + materialIndexPrompt(store, session.id, 6, { includeKnowledge: knowledge.enabled === true })
          + '\n' + selectedWorkflowPrompt(store, session.id, 'code-audit')
          + '；先读真实源码和版本，再决定复现或验证。';
      } catch { return '本会话任务状态无法读取，停止目标操作并报告原因；不要重建或重置历史。'; }
    }, {
      sectionName: 'saker-code-audit-task',
      contextName: 'saker-code-audit-task-state',
      stableRule: 'Saker 代码审计以当前源码、版本、构建条件和证据为准。先从实际入口和调用链判断可达性，再做受管复现；本地复现与目标影响分开记录。',
    });
  const enforcementAvailable = typeof ctx.tools.guard === 'function';
  if (enforcementAvailable) ctx.tools.guard(exec => {
    // Workflow planning/state is not a target operation and may run before
    // the first agent/task policy exists. Target tools below still pass the
    // task guard; do not probe exec.agent for this meta tool.
    const session = sessionOf(ctx, exec);
    if (session?.mode === 'pentest') {
      try {
        const method = analysisMethodSelection(theStore(), session.id).selection;
        if (method.mode === 'raw' || method.mode === 'chat-only') {
          if (exec.name === 'saker_material'
            && ['list', 'search', 'read'].includes(String(exec.arguments?.action || ''))) return undefined;
          const sakerManaged = /^(?:saker_|redteam_|project_|competition_)/.test(String(exec.name || ''));
          if (!sakerManaged) return undefined;
          return 'raw_mode：本轮是“通用对话”，不自动注入方法、不启动 Saker 任务、不自动加载模块或查询知识。'
            + 'dsh 原生工具仍可用；如需 Saker 测试记录，请在输入框上方显式切换到“Web 安全测试”。';
        }
      } catch { /* the normal guard below reports an unreadable state */ }
    }
    if (exec.name === 'saker_workflow') return undefined;
    if (!session || session.mode !== 'pentest') return undefined;
    try {
      const projectEntryTools = new Set(['project_request', 'project_document', 'project_check',
        'project_evidence', 'saker_browser']);
      if (projectEntryTools.has(exec.name) && readTaskPolicy(theStore(), session.id)?.scenario !== 'project') {
        const scene = readSceneContext(theStore(), session.id, session.mode);
        if (scene?.sceneId === 'cases') {
          const question = latestExplicitUserText(exec.agent) || '按已导入案例逐项执行';
          startProjectFromSources(theStore(), session.id, {
            policy: { question, userRequest: question },
            runtimeId: modelAdmissions.get(ctx)?.runtimeId || '',
          });
        }
      }
      // Resolve the current workspace before reserving the operation. A missing
      // directory is a pre-dispatch failure and must not consume the final
      // allowed tool call.
      if (exec.name === 'project_evidence'
        && String(exec.arguments?.action || '').trim() === 'command'
        && !exec.arguments?.cwd) {
        const fallback = sessionWorkingDirectory(ctx, session, '');
        return ensureWorkingDirectory(ctx, exec.agent, exec.signal, fallback || undefined)
          .then(directory => {
            if (typeof directory !== 'string' || !directory)
              return 'working_directory_unavailable：未取得当前会话工作目录，本次命令没有派发，也没有消耗操作额度。';
            exec.__sakerWorkingDirectory = directory;
            return taskExecutionGuard(theStore(), session.id, exec.name, Date.now(), {
              args: exec.arguments,
              onReserve: () => { exec.__sakerReservation = { name: exec.name, at: Date.now() } },
            });
          })
          .catch(error => 'working_directory_unavailable：' + error.message + '；本次命令没有派发，也没有消耗操作额度。');
      }
      return taskExecutionGuard(theStore(), session.id, exec.name, Date.now(), {
        args: exec.arguments,
        onReserve: () => { exec.__sakerReservation = { name: exec.name, at: Date.now() } },
      });
    }
    catch (error) { return '任务策略无法读取，停止目标操作：' + error.message; }
  });
	// 插件卸载时释放库句柄。句柄悬着会锁住 -wal/-shm —— Windows 上表现为这个库文件
	// 既删不掉也改不了名（备份/迁移/损坏自愈都要 rename 它）。
	// 对照 campaign-memory：它一直有这条 ctx.effect，其余插件此前都缺，
	// 插件重载/HMR 会因此留下永不回收的句柄（实测同进程二次 openStore 会 EBUSY）。
  async function disposeTaskRuntime() {
    collaborationControls.get(ctx)?.dispose?.();
    collaborationControls.delete(ctx);
    if (store) {
      for (const recovered of recoverInterruptedProjectRuns(store, { runtimeId: modelAdmission.runtimeId, shutdown: true })) {
      const browser = projectBrowsers.get(recovered.sessionId);
      if (browser) { await browser.close(); projectBrowsers.delete(recovered.sessionId); }
      }
      stopAllCompetitionExecutions(store)
    }
    await purposeTasks.dispose();
    await siteWorkers.dispose();
    workerManagers.delete(ctx);
    purposeManagers.delete(ctx);
    roleManagers.delete(ctx);
    await modelAdmission.dispose();
    modelAdmissions.delete(ctx);
    if (store) recoverModelRuntime(store, modelAdmission.runtimeId);
  }
	ctx.effect(() => async () => { await disposeTaskRuntime(); try { store?.close?.(); } catch { /* 已关或句柄失效 */ } store = undefined; }, "dsh-redteam-results: store handle");
	//#region 模型工具（宿主平面，三种安全模式可见）
	ctx.tools.register(defineTool({
		name: "redteam_finding_register",
		description: "登记成果。",
		parameters: {
			title: { type: "string", required: true, description: "名称（简短）" },
			severity: { type: "string", enum: SEVERITIES, description: "等级；漏洞型必填，默认 medium" },
			target: { type: "string", required: true, description: "地址/目标/位置" },
			summary: { type: "string", required: true, description: "一句话简介" },
			type: { type: "string", description: "类型" },
			description: { type: "string", description: "描述（影响与成因）" },
			poc: { type: "string", description: "测试过程/EXP" },
			proofKind: { type: "string", enum: PROOF_KINDS, description: "证据类型" },
			reproduction: { type: "string", description: "旧方法JSON；优先 comparisonId" },
			evidenceRefs: { type: "string", description: 'JSON：[{kind:"request"|"file",id}]，引用原文' },
      comparisonId: { type: 'string', description: '对照记录ID。' },
			chain: { type: "string", description: "调用链 entry→sink；每行一链" },
			chainTracer: { type: "string", description: "追踪员独立重追链（双链另一侧）" },
			chainVerdict: { type: "string", description: "双链结论：一致 / 不一致+差异" },
			snippetEntry: { type: "string", description: "entry 关键代码片段" },
			snippetSink: { type: "string", description: "sink 关键代码片段" },
			cwe: { type: "string", description: "CWE 编号" },
			patch: { type: "string", description: "修复 diff 建议（可选）" },
			sourceOrigin: { type: "string", enum: SOURCE_ORIGINS, description: "来源" },
			sampleHash: { type: "string", description: "样本 SHA256（二进制）" },
			family: { type: "string", description: "家族/变种（二进制）" },
			packer: { type: "string", description: "壳/保护（二进制）" },
			iocs: { type: "string", description: "IOC 清单（二进制）" },
			detectionRule: { type: "string", description: "检测规则（二进制）" },
			baseline: { type: "string", description: "对照三件套①基线" },
			diffEvidence: { type: "string", description: "对照三件套②差分" },
			markerEcho: { type: "string", description: "对照三件套③marker 回显" },
			impact: { type: "string", description: "影响证明" },
			cvss: { type: "string", description: "CVSS 向量+评分" },
			requestPkt: { type: "string", description: "完整请求包（渗透）" },
			responsePkt: { type: "string", description: "关键响应（渗透）" },
			evidence: { type: "string", description: "证据引用（编号/产物路径）" },
			fix: { type: "string", description: "修复建议（每条 finding 必填）" },
			timelineAt: { type: "string", description: "时间节点（应急）" },
			entry: { type: "string", description: "入口身份（云）" },
			identity: { type: "string", description: "利用身份（云）" },
			permission: { type: "string", description: "权限（云）" },
			resource: { type: "string", description: "目标资源（云）" },
			status: { type: "string", enum: REGISTER_STATUSES, description: "状态" },
			evidenceLevel: { type: "string", enum: EVIDENCE_LEVELS, description: "证据等级" },
			auditMode: { type: "string", enum: ["static", "dynamic"], description: "static|dynamic" }
		},
		output: {
			schema: {
				type: "object",
				additionalProperties: true,
				properties: {
					ok: { type: "boolean", required: true },
					id: { type: "string", required: true }
				}
			},
			render: (_a, v) => [{ type: "text", text: v.ok ? `已登记成果 #${v.seq} ${v.title}（${v.mode}，${v.severity}）——本会话「redteam 成果」页可见` : `登记失败：${v.error}${v.recovery ? '\n' + v.recovery : ''}` }]
		},
		async execute(args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session) return { ok: false, id: "", error: "无法解析当前会话（工具需在会话内调用）" };
      try {
        const input = args.comparisonId ? comparisonFindingInput(theStore(), session.id, args) : args;
        const mode = findingModeOf(theStore(), session);
        const policyError = findingAdmissionError(mode, input);
        if (policyError) return { ok: false, id: '', error: policyError };
        if (input.reproduction) {
          try { parseReproduction(input.reproduction); }
          catch (error) { return { ok: false, id: '', error: error.message,
            recovery: 'reproduction须为JSON方法对象，不能填编号文本。一次补齐：kind="method"；mechanism/methodVersion/endpoint/successCriterion/reviewSteps/recovery为非空字符串；prerequisites/dependencies/parameters/steps为字符串数组（steps须含实际可操作步骤）；verification为嵌套对象，含status="verified"或"not-run"及evidenceIds字符串数组。verified必须有实际复现依据，不得补造；宿主执行及独立影响复核仍另行校验。普通步骤文本放poc；已有run-pair用comparisonId。无法补齐时保留原始依据并停止登记重试。' }; }
        }
        if (args.comparisonId) {
          const saved = allFindings(theStore(), session.id, mode).find(row => row.reproduction === input.reproduction);
          if (saved) return { ok: true, id: saved.id, seq: saved.seq, title: saved.title, mode: saved.mode, severity: saved.severity, reused: true };
        }
        const finding = registerFinding(theStore(), session.id, mode, findingWithProjectEvidence(theStore(), session.id, input));
        return { ok: true, id: finding.id, seq: finding.seq, title: finding.title, mode: finding.mode, severity: finding.severity };
      } catch (error) { return { ok: false, id: '', error: error.message }; }
		}
	}));

	ctx.tools.register(defineTool({
		name: 'saker_component',
		description: '组件事实、公告与上游；命中非漏洞。',
		parameters: {
			action: { type: 'string', required: true, enum: ['observe', 'advisory', 'evaluate', 'upstream', 'research_upstream', 'upstreams', 'status'] },
			document: { type: 'string', description: 'JSON 参数。' },
		},
		output: {
			schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
			render: (_args, value) => [{ type: 'text', text: value.ok ? JSON.stringify(value, null, 2) : '错误：' + value.error }],
		},
		execute(args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session || !['pentest', 'code-audit'].includes(session.mode))
				return Promise.resolve({ ok: false, error: '仅当前 Saker 测试或代码审计会话可记录组件事实' });
			try {
				const input = args.document ? JSON.parse(args.document) : {};
				if (args.action === 'observe') return Promise.resolve(observeComponent(theStore(), session.id, input));
				if (args.action === 'advisory') return Promise.resolve(importComponentAdvisory(theStore(), session.id, input));
				if (args.action === 'evaluate') return Promise.resolve(evaluateComponent(theStore(), session.id, input));
				if (args.action === 'upstream') return mapComponentUpstream(theStore(), session.id, input);
				if (args.action === 'research_upstream') return researchComponentUpstream(theStore(), session.id, input);
				if (args.action === 'upstreams') return Promise.resolve(componentUpstreamStatus(theStore(), session.id, input.factId));
				if (args.action === 'status') return Promise.resolve(componentStatus(theStore(), session.id));
				throw new Error('invalid component action');
			} catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
		},
	}));

	ctx.tools.register(defineTool({
		name: 'saker_test_module',
		description: '模块说明、矩阵与本地试算。',
		parameters: {
			action: { type: 'string', required: true, enum: ['list', 'describe', 'define', 'revise', 'begin', 'status', 'finish', 'cancel', 'evaluate', 'save_case', 'list_cases', 'get_case'] },
			document: { type: 'string', description: 'JSON 参数。' },
		},
		output: {
			schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
			render: (_args, value) => [{ type: 'text', text: value.ok ? JSON.stringify(value, null, 2) : '错误：' + value.error }],
		},
		async execute(args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session) return { ok: false, error: '仅当前 Saker 会话可调用测试模块' };
			try {
				const input = args.document ? JSON.parse(args.document) : {};
				const st = theStore();
				const context = {
					rootId: session.id,
					generation: Number(input.generation || 0) || 0,
					sessionId: session.id,
					workspaceKey: String(input.workspaceKey || ''),
					projectKey: String(input.projectKey || ''),
				};
				if (args.action === 'list') {
					const response = workbenchQuery(ctx, st, { kind: 'modules.list', context,
						filter: input.filter || { text: input.text || '', categoryId: input.categoryId || '', family: input.family || '' },
						page: input.page || {} });
					return { ok: true, modules: response.data.items, taxonomy: response.data.taxonomy,
						facetCounts: response.data.facetCounts, aliasIndex: response.data.aliasIndex, page: response.data.page };
				}
				if (args.action === 'describe') {
					const response = workbenchQuery(ctx, st, { kind: 'modules.detail', context: { ...context, moduleId: input.id || input.moduleRef?.id,
						version: input.version || input.moduleRef?.version, ownerKey: input.ownerKey || input.moduleRef?.ownerKey }, moduleRef: input.moduleRef });
					return { ok: true, module: response.data };
				}
				if (args.action === 'status') {
					if (input.invocationId || input.invocationRef?.id) {
						const response = workbenchQuery(ctx, st, { kind: 'modules.invocations.detail',
							context: { ...context, invocationId: input.invocationId || input.invocationRef?.id } });
						return { ok: true, invocation: response.data };
					}
					const response = workbenchQuery(ctx, st, { kind: 'modules.invocations.list', context,
						filter: input.filter || {}, page: input.page || {} });
					return { ok: true, invocations: response.data.items, page: response.data.page };
				}
				if (args.action === 'evaluate') {
					const response = await dispatch(ctx, st, 'catalog.evaluate', { ...input, rootId: session.id });
					return { ok: true, moduleId: response.moduleId, result: response.result };
				}
				if (args.action === 'save_case') {
					return await dispatch(ctx, st, 'catalog.case-save', { ...input, ownerKey: input.ownerKey || 'personal', rootId: session.id });
				}
				if (args.action === 'list_cases') {
					return await dispatch(ctx, st, 'catalog.case-list', { ...input, ownerKey: input.ownerKey || 'personal', rootId: session.id });
				}
				if (args.action === 'get_case') {
					return await dispatch(ctx, st, 'catalog.case-get', { ...input, ownerKey: input.ownerKey || 'personal', rootId: session.id });
				}
				const kinds = { define: 'module.define', revise: 'module.revise', begin: 'module.begin', finish: 'module.finish', cancel: 'module.cancel' };
				const kind = kinds[args.action];
				if (!kind) return { ok: false, error: 'invalid module action' };
				const response = await workbenchCommand(ctx, st, {
					commandId: input.commandId || 'cmd-module-' + crypto.randomUUID(),
					kind,
					context,
					expected: input.expected || {},
					subjectRef: input.subjectRef || null,
					payload: input.payload || input,
				});
				return { ok: true, commandId: response.commandId, result: response.result };
			} catch (error) {
				return { ok: false, error: String(error?.message || error), code: error?.code || 'MODULE_ERROR',
					...(error?.details ? { details: error.details } : {}) };
			}
		},
	}));

	ctx.tools.register(defineTool({
		name: "redteam_finding_update",
		description: "更新成果。",
		parameters: {
			id: { type: "string", required: true, description: "finding id（如 pentest-3）" },
			status: { type: "string", enum: ALL_STATUSES, description: "新状态；终态规则见 finding-fields.md" },
			verifyNote: { type: "string", description: "复核注记（结论+依据，简短）" },
			evidenceRefs: { type: "string", description: 'JSON：[{kind:"request"|"file",id}]，引用原文' },
			secondRating: { type: "string", enum: SECOND_RATINGS, description: "可选复核评级。" },
			secondRatingNote: { type: "string", description: "可选复核依据。" },
			severity: { type: "string", enum: SEVERITIES },
			title: { type: "string" },
			type: { type: "string" },
			target: { type: "string" },
			summary: { type: "string" },
			description: { type: "string" },
			poc: { type: "string" },
			proofKind: { type: "string", enum: PROOF_KINDS },
			reproduction: { type: "string" },
			chain: { type: "string" },
			chainTracer: { type: "string" },
			chainVerdict: { type: "string" },
			snippetEntry: { type: "string" },
			snippetSink: { type: "string" },
			cwe: { type: "string" },
			patch: { type: "string" },
			sourceOrigin: { type: "string", enum: SOURCE_ORIGINS },
			sampleHash: { type: "string" },
			family: { type: "string" },
			packer: { type: "string" },
			iocs: { type: "string" },
			detectionRule: { type: "string" },
			baseline: { type: "string" },
			diffEvidence: { type: "string" },
			markerEcho: { type: "string" },
			impact: { type: "string" },
			cvss: { type: "string" },
			requestPkt: { type: "string" },
			responsePkt: { type: "string" },
			retestNote: { type: "string", description: "复测注记（结论+依据）" },
			retestVerdict: { type: "string", enum: RETEST_VERDICTS, description: "复测结论。" },
			retestExecutionId: { type: "string", description: "本次复测的执行回执 ID" },
			retestControlExecutionId: { type: "string", description: "「本次未复现」必填：正常对照回执ID" },
			evidence: { type: "string" },
			fix: { type: "string" },
			timelineAt: { type: "string", description: "攻击时间节点（ISO 或 YYYY-MM-DD HH:MM）" },
			entry: { type: "string" },
			identity: { type: "string" },
			permission: { type: "string" },
			resource: { type: "string" },
			evidenceLevel: { type: "string", enum: EVIDENCE_LEVELS },
			auditMode: { type: "string", enum: ["static", "dynamic"] }
		},
		output: {
			schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean", required: true } } },
			render: (_a, v) => {
				if (!v.ok) return [{ type: "text", text: `更新失败：${v.error}` }];
				const review = v.secondRating
					? ` ｜ 二次评级 ${v.secondRating}${v.verdict === "downgrade" ? `（低于首次 ${v.severity}，报告会标注不一致）` : v.verdict === "upgrade" ? `（高于首次 ${v.severity}）` : "（与首次一致）"}`
					: "";
				const delivery = v.delivery ? (v.delivery.ready ? ' ｜ 可交付' : ' ｜ 待验证／不可交付：' + v.delivery.gaps.join(', ')) : '';
				return [{ type: "text", text: `成果已更新：${v.id} → ${v.status ?? "字段修订"}${v.verifyNote ? `（${v.verifyNote}）` : ""}${review}${delivery}` }];
			}
		},
		execute(args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session) return Promise.resolve({ ok: false, error: "无法解析当前会话" });
			const store = theStore();
			const mode = findingModeOf(store, session);
			if (args.severity !== undefined) {
				const current = getFinding(store, session.id, args.id);
				const policyError = findingAdmissionError(mode, { ...(current || {}), ...args });
				if (policyError) return Promise.resolve({ ok: false, error: policyError });
			}
			let finding, retest;
			store.db.exec('BEGIN IMMEDIATE');
			try {
				if (args.retestVerdict !== undefined) {
					retest = recordRetest(store, session.id, { findingId: args.id, verdict: args.retestVerdict,
						note: args.retestNote || args.verifyNote || '', executionId: args.retestExecutionId,
						controlExecutionId: args.retestControlExecutionId });
				}
				finding = updateFinding(store, session.id, mode, args.id, findingWithProjectEvidence(store, session.id, args, getFinding(store, session.id, args.id)));
				if (finding === undefined) {
					store.db.exec('ROLLBACK');
					return Promise.resolve({ ok: false, error: "finding " + args.id + " 不存在（本会话 " + mode + " 页）" });
				}
				store.db.exec('COMMIT');
			} catch (error) {
				try { store.db.exec('ROLLBACK'); } catch { /* 事务可能已因错误结束 */ }
				return Promise.resolve({ ok: false, id: args.id,
					error: '本次更新与复测均未生效：' + error.message + '（可补齐依据后重试，或改走 finding.retest）' });
			}
			return Promise.resolve({ ok: true, id: finding.id, status: finding.status, verifyNote: finding.verifyNote, secondRating: finding.secondRating, severity: finding.severity, verdict: secondReviewVerdict(finding),
				...(retest ? { retest: { verdict: retest.verdict, verdictLabel: retest.verdictLabel, id: retest.id } } : {}),
        ...(finding.delivery ? { delivery: { ready: finding.delivery.ready, executionVerified: finding.delivery.executionVerified, gaps: finding.delivery.gaps } } : {}) });
		}
	}));

	ctx.tools.register(defineTool({
		name: "redteam_finding_delete",
		description: "删除本会话 finding；统计同步更新。",
		parameters: { id: { type: "string", required: true, description: "finding id" } },
		output: {
			schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean", required: true } } },
			render: (_a, v) => [{ type: "text", text: v.ok ? `已删除成果 ${v.id}` : `删除失败：${v.error}` }]
		},
		execute(args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session) return Promise.resolve({ ok: false, error: "无法解析当前会话" });
				if (typeof args.id !== "string" || !args.id.trim()) return Promise.resolve({ ok: false, error: "finding id required" });
			removeFinding(theStore(), session.id, args.id);
			return Promise.resolve({ ok: true, id: args.id });
		}
	}));
	//#endregion

	//#region Web 通道路由（better-sidebar 同款：webServer 自注册 + 同源栅栏）
  ctx.tools.register(defineTool({
    name: 'redteam_method',
    description: '方法包读取、激活与回退。',
    parameters: {
      action: { type: 'string', required: true, enum: ['list', 'detail', 'active', 'stage', 'review', 'verify'], description: '方法资料操作，契约见README' },
      digest: { type: 'string', description: '固定版本SHA256摘要' },
      id: { type: 'string', description: 'active读取的方法ID' },
      document: { type: 'string', description: 'stage方法包或review/verify记录的JSON' },
      offset: { type: 'integer', description: '索引偏移，每页20条' }
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
      render: (_args, value) => [{ type: 'text', text: value.ok ? JSON.stringify(value, null, 2) : value.error }]
    },
    execute(args, exec) {
      const session = sessionOf(ctx, exec);
      if (!session || session.mode !== 'pentest') return Promise.resolve({ ok: false, error: '仅当前Saker 会话可管理方法资料' });
      try { return Promise.resolve({ ok: true, ...methodAction(theStore(), args, 'model:' + session.id) }); }
      catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
    }
  }));
  ctx.tools.register(defineTool({
    name: 'redteam_execution',
    description: '执行已存请求与对照；回执非漏洞。',
    parameters: {
      action: { type: 'string', required: true, enum: ['direct', 'run', 'detail', 'run-pair', 'pair-detail', 'run-effect', 'job-detail', 'verify-effect', 'effect-detail', 'oob-issue', 'oob-check', 'browser-run'] },
      document: { type: 'string', description: 'direct/run派生/pair/effect/verify 参数 JSON' },
      url: { type: 'string', description: 'direct：完整 HTTP(S) URL' },
      method: { type: 'string', description: 'direct：HTTP方法，默认GET' },
      headers: { type: 'object', additionalProperties: true, description: 'direct：请求头对象' },
      body: { type: 'string', description: 'direct：请求正文' },
      identityRef: { type: 'string', description: 'direct/run：身份引用；不填使用default' },
      authSource: { type: 'string', enum: ['request', 'account'], description: 'run：认证来源' },
      label: { type: 'string', description: 'oob-check：issue 的 label' },
      host: { type: 'string', description: 'oob-check：载荷回调域名' },
      hypothesisId: { type: 'string', description: 'run：当前验证方向ID' },
      requestId: { type: 'string', description: 'run：redteam_context中已保存的请求ID' },
      requestRevision: { type: 'string', description: 'run：已保存请求版本' },
      purpose: { type: 'string', enum: ['baseline', 'first-contact', 'exploration'], description: '复查或直接执行已保存请求' },
      methodId: { type: 'string', description: 'run：已审阅方法 ID' },
      methodVersion: { type: 'string', description: 'run：与 methodId 配套的版本' },
      id: { type: 'string', description: 'detail：宿主生成的回执ID' },
      timeoutMs: { type: 'integer', description: 'run：100到15000，默认5000' },
      maxBytes: { type: 'integer', description: 'run：响应体上限64到65536，默认65536' }
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
      render: (args, value) => [{ type: 'text', text: value.ok ? JSON.stringify(['direct', 'run'].includes(args.action) ? { ok: true, ...executionReceiptSummary(value) } : value) : '错误：' + value.error }]
    },
    async execute(args, exec) {
      const session = sessionOf(ctx, exec);
      if (!session || session.mode !== 'pentest') return { ok: false, error: '仅当前Saker 会话可执行已保存请求' };
      try {
        const store = theStore();
        const readId = purposeReadSessionId(store, session);
        if (args.action === 'direct') {
          const doc = args.document ? JSON.parse(args.document) : {};
          const merged = { ...doc, ...Object.fromEntries(['url', 'method', 'headers', 'body', 'identityRef', 'authSource'].filter(key => args[key] !== undefined).map(key => [key, args[key]])) };
          return { ok: true, ...await executeDirectRequest(store, session.id, { ...merged, timeoutMs: args.timeoutMs, maxBytes: args.maxBytes, callId: exec.callId }, exec.signal) };
        }
        if (args.action === 'run') {
          const doc = args.document ? JSON.parse(args.document) : {};
          const sourceRequestId = doc.sourceRequestId || args.requestId || doc.requestId;
          const wantsDerivation = doc.sourceRequestId || doc.sourceRequestRef || doc.query || doc.endpoint || doc.method !== undefined || doc.body !== undefined;
          if (wantsDerivation && sourceRequestId) {
            const derived = deriveRequest(store, session.id, {
              ...doc,
              sourceRequestId,
              sourceRequestRevision: doc.sourceRequestRevision || args.requestRevision || doc.requestRevision,
            });
            return { ok: true, derived,
              ...await executeRecordedRequest(store, session.id, {
                ...doc, requestId: derived.requestId, requestRevision: derived.requestRevision,
                authSource: doc.authSource || args.authSource, timeoutMs: doc.timeoutMs || args.timeoutMs,
                maxBytes: doc.maxBytes || args.maxBytes, callId: exec.callId,
              }, undefined, exec.signal) };
          }
          if (wantsDerivation)
            return { ok: false, error: '派生请求需要外层 requestId/requestRevision，或 document.sourceRequestId/sourceRequestRevision' };
          return { ok: true, ...await executeRecordedRequest(store, session.id, { ...args, callId: exec.callId }, undefined, exec.signal) };
        }
        if (args.action === 'run-pair') return { ok: true, ...await runComparisonJob(store, session.id, { ...JSON.parse(args.document), callId: exec.callId }, exec.signal) };
        if (args.action === 'pair-detail') return { ok: true, ...readComparisonJob(store, readId, args.id) };
        if (args.action === 'detail') {
          // 按 ID 前缀读宿主回执：execution-* 是 HTTP 回执，interaction-* 是回连记录，browser-* 是浏览器执行。
          const id = String(args.id || '');
          if (id.startsWith('interaction-')) return { ok: true, ...redactValue(readInteractionRecord(store, readId, id)) };
          if (id.startsWith('browser-')) return { ok: true, ...redactValue(readBrowserReceipt(store, readId, id)) };
          const receipt = readExecutionReceipt(store, readId, args.id);
          const publicReceipt = { ...receipt };
          delete publicReceipt.responseBodyBase64;
          return { ok: true, ...redactValue({ ...publicReceipt, responseBodyText: responseBodyText(receipt).text }) };
        }
        if (args.action === 'run-effect') return { ok: true, ...await runEffectJob(store, session.id, { ...JSON.parse(args.document), callId: exec.callId }, exec.signal) };
        if (args.action === 'job-detail') return { ok: true, ...readEffectJob(store, readId, args.id) };
        if (args.action === 'verify-effect') return { ok: true, ...verifyEffect(store, session.id, JSON.parse(args.document)) };
        if (args.action === 'effect-detail') return { ok: true, ...readEffectVerification(store, readId, args.id) };
        if (args.action === 'oob-issue') {
          const issued = issueCallbackHost(readOobConfig(ctx.settings), { label: args.label });
          return { ok: true, ...issued, note: '把该域名注入载荷；目标回连后用 oob-check 回查（回连只证明服务端发起过访问，不等于漏洞影响）。' };
        }
        if (args.action === 'oob-check') {
          const config = readOobConfig(ctx.settings);
          const rows = (await fetchOobRecords({ base: config.base, token: config.token, filter: args.label || args.host })).rows;
          const record = recordInteraction(store, session.id, { label: args.label, host: args.host, rows, provider: 'dnslog' });
          return { ok: true, ...interactionSummary(record), note: '命中由宿主回查平台后落库；回连只证明载荷被处理并触发外连，不能当权限或影响。' };
        }
        if (args.action === 'browser-run') {
          // 动作限制：关闭“允许访问网站”后，浏览器执行同样是目标网络操作，必须在开浏览器前拒绝。
          // 缩范围沿任务树传播（v6 第 8.3 节）：子代理同样受主任务当前限制约束。
          const ownPolicy = readTaskPolicy(store, session.id);
          const browserDenial = targetTrafficDenial(ownPolicy ? effectivePolicy(store, ownPolicy) : ownPolicy);
          if (browserDenial) return { ok: false, error: browserDenial };
          const doc = JSON.parse(args.document);
          const denied = taskExecutionGuard(store, session.id, 'recorded-browser-execution', Date.now(), { args: { url: doc.url } });
          if (denied) return { ok: false, error: denied };
          const receipt = await runBrowserExecution({ url: doc.url, marker: doc.marker, executablePath: doc.executablePath, timeoutMs: doc.timeoutMs });
          receipt.identityRef = String(doc.identityRef ?? args.identityRef ?? '').trim();
          const stored = recordBrowserReceipt(store, session.id, receipt);
          return { ok: true, ...stored, note: '宿主真开浏览器留下的回执；仅回显、被转义或被 CSP 拦下都不会让 probe 生效。执行现象不等于权限或 RCE。' };
        }
        throw new Error('invalid execution action');
      } catch (error) { return { ok: false, error: error.message }; }
    }
  }));
  ctx.tools.register(defineTool({
    name: 'redteam_research',
    description: '研究具体问题并保留对照；结论须独立复核。',
    parameters: {
      action: { type: 'string', required: true, enum: ['groups', 'list', 'detail', 'create', 'observe', 'assess', 'close'], description: '契约见README' },
      id: { type: 'string', description: '方向ID（非观察id）。' },
      document: { type: 'string', description: 'observe/assess/close 的参数 JSON' },
      observationId: { type: 'string', description: 'assess：run-pair返回的观察ID，不重发请求' },
      outcome: { type: 'string', enum: ['support', 'counterevidence', 'no-information'], description: 'assess：支持、反证或无新信息。' },
      interpretation: { type: 'string', description: 'assess：效果支持或反驳。' },
      nextInformation: { type: 'string', description: 'assess：下一项必要信息或待独立复核' },
      restriction: { type: 'string', enum: ['safety-policy', 'tool-policy'], description: '仅close：安全/工具中断；不伪造报文' },
      offset: { type: 'integer', description: 'list索引偏移，每页20条' }
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
      render: (args, value) => [{ type: 'text', text: value.ok ? JSON.stringify(args.action === 'detail' ? value : { ok: true, ...compactResearchResult(value) }, null, 2) : value.error }]
    },
    execute(args, exec) {
      const session = sessionOf(ctx, exec);
      if (!session || session.mode !== 'pentest') return Promise.resolve({ ok: false, error: '仅当前Saker 会话可管理研究记录' });
      try {
        if (args.restriction !== undefined && args.action !== 'close') throw new Error('restriction is only valid for close');
        if (['detail', 'observe', 'assess', 'close'].includes(args.action) && !args.id) throw new Error('outer id=<hypothesis ID> is required; assess uses observationId for the comparison ID, observe uses document.id');
        const store = theStore();
        let result;
        if (args.action === 'groups') result = researchGroups(store, session.id);
        else if (args.action === 'list') result = researchIndex(store, session.id, args.offset);
        else if (args.action === 'detail') result = researchDetail(store, session.id, args.id);
        else if (args.action === 'create') result = createResearch(store, session.id, JSON.parse(args.document));
        else if (args.action === 'observe') result = observeResearch(store, session.id, args.id, JSON.parse(args.document));
        else if (args.action === 'assess') result = assessResearch(store, session.id, args.id, args.document ? JSON.parse(args.document) : { observationId: args.observationId, outcome: args.outcome, interpretation: args.interpretation, nextInformation: args.nextInformation });
        else if (args.action === 'close') result = closeResearch(store, session.id, args.id, args.document, args.restriction);
        else throw new Error('invalid research action');
        return Promise.resolve({ ok: true, ...result });
      } catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
    }
  }));
	ctx.tools.register(defineTool({
		name: 'saker_role',
		description: '按障碍定义角色与工作，root 启动真实实例。',
		parameters: {
			action: { type: 'string', enum: ['propose', 'start', 'message', 'handoff', 'stop', 'resume', 'status', 'save'], required: true },
			document: { type: 'string', description: 'JSON：角色与工作参数。' },
		},
		output: {
			schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
			render: (_args, value) => {
				let body
				if (value.ok) {
					body = _args.action === 'status'
						? {
							ok: true,
							workItems: (value.workItems || []).slice(0, 50).map(work => ({ workId: work.workId, state: work.state, title: work.title, executionState: work.executionState, releaseState: work.releaseState, instance: work.instance && { childId: work.instance.childId, state: work.instance.state, releaseState: work.instance.releaseState }, queue: work.queue && { queueRef: work.queue.queueRef, state: work.queue.state } })),
							instances: (value.instances || []).slice(0, 50).map(instance => ({ childId: instance.childId, roleId: instance.roleId, workId: instance.workId, state: instance.state, releaseState: instance.releaseState, releaseAttempt: instance.releaseAttempt, releaseError: instance.releaseError, stopIntentId: instance.stopIntentId, generation: instance.generation, startedAt: instance.startedAt, settlement: instance.settlement, worker: instance.worker && { state: instance.worker.state } })),
							messages: (value.messages || []).slice(-30).map(message => ({ messageId: message.messageId, fromInstance: message.fromInstance, toInstance: message.toInstance, kind: message.kind, state: message.state, text: String(message.text || '').slice(0, 200) })),
							queue: value.queue || [],
							settlementPending: value.settlementPending,
						}
						: { ok: true, queued: value.queued, status: value.status, role: value.role && { roleId: value.role.roleId, version: value.role.version, title: value.role.title }, work: value.work && { workId: value.work.workId, state: value.work.state, executionState: value.work.executionState, releaseState: value.work.releaseState }, instance: value.instance && { childId: value.instance.childId, state: value.instance.state, releaseState: value.instance.releaseState, logicalParent: value.instance.logicalParent }, message: value.message && { messageId: value.message.messageId, state: value.message.state, kind: value.message.kind }, resumed: value.resumed, stopped: value.stopped?.map(item => ({ childId: item.childId, state: item.state, releaseState: item.releaseState })), pending: value.pending?.map(item => ({ childId: item.childId, state: item.state, releaseState: item.releaseState, releaseAttempt: item.releaseAttempt, releaseError: item.releaseError, workState: item.workState })), already: value.already, alreadyCompleted: value.alreadyCompleted, releaseAttempts: value.releaseAttempts }
				} else if (value.pending?.length) {
					body = { ok: false, pending: value.pending.map(item => ({ childId: item.childId, state: item.state, releaseState: item.releaseState, releaseAttempt: item.releaseAttempt, releaseError: item.releaseError, workState: item.workState })), message: '停止尚未确认；保留占用，可显式重试同一停止意图' }
				} else {
					return [{ type: 'text', text: `角色编排失败：${value.error || '未知错误'}` }]
				}
				return [{ type: 'text', text: JSON.stringify(body, null, 2) }]
			}
		},
		async execute(args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session || !isSakerPreset(session.mode)) return { ok: false, error: '仅当前Saker 会话可使用动态角色' };
			try {
				const manager = roleManagers.get(ctx);
				if (!manager) throw new Error('角色运行时尚未初始化');
				const input = args.document ? JSON.parse(args.document) : {};
				if (args.action === 'propose') return await manager.propose(exec.agent, input);
				if (args.action === 'start') {
					const store = theStore();
					const state = taskPolicyStatus(store, session.id);
					if (!state.configured) {
						startTaskPolicy(store, session.id, {
							mode: 'regular', scenario: 'pentest',
							question: '按当前会话中的用户要求工作',
							scopeAuthority: 'model',
							budget: { workers: 2 },
						});
					}
					return await manager.start(exec.agent, input, exec.signal);
				}
				if (args.action === 'message') return await manager.message(exec.agent, input, exec.signal);
				if (args.action === 'handoff') {
					const sent = await manager.message(exec.agent, { ...input, kind: 'handoff' }, exec.signal);
					if (input.stopSource === true) {
						const stopped = await manager.stop(exec.agent, { instanceId: input.fromInstance || session.id, reason: input.reason || 'handoff completed' }, exec.signal);
						return { ...sent, stopped: stopped.stopped };
					}
					return sent;
				}
				if (args.action === 'stop') return await manager.stop(exec.agent, input, exec.signal);
				if (args.action === 'resume') return await manager.resumeQueued(exec.agent, input, exec.signal);
				if (args.action === 'status') return await manager.status(exec.agent);
				if (args.action === 'save') {
					if (siteWorkerParent(theStore(), session.id)) throw new Error('只有根会话可以保存可复用角色');
					const role = createRoleSpec(theStore(), session.id, { ...(input.role || input), scope: input.scope || 'root', source: input.source || 'user' }).role;
					return { ok: true, status: 'saved', role };
				}
				throw new Error('invalid role action');
			} catch (error) {
				return { ok: false, error: error?.message || String(error) };
			}
		},
	}));
	ctx.tools.register(defineTool({
		name: 'saker_assist',
		description: '执行具体独立工作并自动交回。',
		parameters: {
			goal: { type: 'string', required: true, description: '具体工作，≤1800字符。' },
			purpose: { type: 'string', enum: ['investigate', 'analyze', 'verify', 'review'], description: '工作用途；review=独立复核。' },
			why: { type: 'string', description: '为何需要独立上下文。' },
			materialIds: { type: 'array', items: { type: 'string' }, description: '可选：父任务材料ID。' },
			assetIds: { type: 'array', items: { type: 'string' }, description: '可选：父任务资产ID。' },
			target: { type: 'string', description: '可选目标；本地文件放goal。' },
			modelTier: { type: 'string', enum: ['worker', 'review'], description: '模型档。' },
			tools: { type: 'array', items: { type: 'string' }, description: '可选：补充最多12个可用工具。' }
		},
		output: {
			schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
			render: (_args, value) => [{ type: 'text', text: value.ok
				? `已启动独立工作 ${value.childId || ''}；完成时会由宿主自动交回，不需要轮询。`
				: `无法启动独立工作：${value.error}` }]
		},
		async execute(args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session || !isSakerPreset(session.mode))
				return { ok: false, error: '仅当前Saker 会话可使用协作' };
			try {
				const store = theStore();
				let state = taskPolicyStatus(store, session.id);
				let scene = ctx.sakerSceneContext?.get?.(session.id)
					|| readSceneContext(store, session.id, session.mode);
				if (!scene?.sceneId) throw new Error('当前任务未运行；请先在场景中填写目标');
				if (!state.configured) {
					let workers = 0;
					try {
						const choiceRow = store.db.prepare('SELECT record FROM task_flow_choice WHERE session_id=?').get(session.id);
						workers = Math.max(0, Number(JSON.parse(choiceRow?.record || '{}').workers) || 0);
					} catch { workers = 0; }
					if (scene.sceneId === 'competition') workers = Math.max(0, Number(scene.preferences?.workers) || 0);
					if (workers < 1) throw new Error('当前任务的协作人数为0；先在“协作”中明确启用');
					startTaskPolicy(store, session.id, { mode: 'regular',
						scenario: 'pentest',
						question: scene.sceneId === 'competition' ? '按当前比赛题目和用户消息完成解题' : '按当前会话中的用户要求工作',
						scopeAuthority: 'model',
						workerModel: scene.preferences?.workerModel,
						reviewModel: scene.preferences?.reviewModel,
						reportModel: scene.preferences?.reportModel,
						budget: { workers } });
					state = taskPolicyStatus(store, session.id);
				}
				if (!state.configured || state.stopped) throw new Error('当前任务未运行或已停止');
				if ((state.policy.workerLimit ?? 0) < 1) throw new Error('当前任务的协作人数为0；先在“协作”中明确启用');
				scene = ctx.sakerSceneContext?.get?.(session.id)
					|| readSceneContext(store, session.id, session.mode);
				if (scene?.sceneId === 'competition') {
					const rootSession = scene.contextId || scene.rootSession || session.id;
					const challenge = readCurrentCompetitionChallenge(store, rootSession);
					const work = {
						...state.policy, sceneRootSession: rootSession, sceneId: 'competition', sceneRevision: scene.sceneRevision,
						competitionChallengeId: challenge?.challengeId || '', competitionChallengeRevision: challenge?.revision || 0,
					};
					if (work.sceneRootSession !== state.policy.sceneRootSession || work.sceneRevision !== state.policy.sceneRevision
						|| work.competitionChallengeId !== state.policy.competitionChallengeId
						|| work.competitionChallengeRevision !== state.policy.competitionChallengeRevision) {
						writeTaskPolicy(store, session.id, work, 'worker-scene-bound', { childId: session.id });
						state = taskPolicyStatus(store, session.id);
					}
				}
				const started = await siteWorkers.assist(exec.agent, args, exec.signal);
				return { ok: true, childId: started.childId, workers: started.workers,
					resultDelivery: '宿主在子任务结束时自动交回一次结果；不要轮询' };
			} catch (error) {
				return { ok: false, error: error?.message || String(error) };
			}
		}
	}));
	ctx.tools.register(defineTool({
		name: 'saker_material',
    description: '附件、按需参考资料与当前题目。',
		parameters: {
			action: { type: 'string', required: true, enum: ['list', 'search', 'read', 'current'] },
      source: { type: 'string', enum: ['attachment', 'reference'], description: 'attachment（默认）或 reference。' },
			id: { type: 'string', description: '读取资料时的材料 ID。' },
      ref: { type: 'string', description: '搜索返回的不透明引用。' },
			query: { type: 'string', description: '搜索关键词。' },
      product: { type: 'string', description: '可选产品或版本约束。' },
      version: { type: 'string', description: '版本文本；未知标 unknown。' },
      fallbackReason: { type: 'string', description: '首来源不适用时补查另一来源一次。' },
      cursor: { type: 'string', description: '分页游标。' },
			offset: { type: 'integer' },
			limit: { type: 'integer' },
      maxBytes: { type: 'integer', description: '正文上限，默认和最大 8192 字节。' },
		},
		output: {
			schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
			render: (_args, value) => [{ type: 'text', text: value.ok ? value.text : value.error }],
		},
        async execute(args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session || !isSakerPreset(session.mode))
				return { ok: false, error: '仅当前 Saker 会话可读取资料' };
			try {
				const store = theStore();
				const action = String(args.action || '');
        const source = args.source === 'reference' ? 'reference' : 'attachment';
        if (source === 'reference') {
          if (action === 'search') return await referenceSearchForSession(ctx, store, session.id, args, exec.signal);
          if (action === 'read') {
            if (!args.ref) return { ok: false, code: 'ref_required', error: 'reference read 需要 search 返回的 ref' };
            return await referenceReadForSession(ctx, store, session.id, {
              ref: args.ref, cursor: args.cursor, maxBytes: args.maxBytes,
            }, exec.signal);
          }
          if (action === 'list') {
            const knowledge = referenceKnowledgeState(store, session.id);
            if (!knowledge.enabled) return { ok: false, code: 'knowledge_disabled', error: '本会话知识查询已关闭',
              text: JSON.stringify({ ok: false, code: 'knowledge_disabled', error: '本会话知识查询已关闭' }) };
            const value = listKnowledgeEntries(knowledgeProjectKey(store, session.id, ctx), {
              offset: Math.max(0, Number(args.offset) || 0), limit: Math.max(1, Math.min(20, Number(args.limit) || 20)),
            });
            return { ok: true, ...value, text: JSON.stringify(value) };
          }
          return { ok: false, error: 'reference 资料不支持 current；题面与附件仍用 source=attachment' };
        }
				const scene = readSceneContext(store, session.id, session.mode);
				const ownerSessionId = scene?.contextId || scene?.rootSession || session.id;
				if (action === 'list') {
					const value = materialsList(store, ownerSessionId, {
						type: 'all', sort: 'recent', offset: Math.max(0, Number(args.offset) || 0),
						pageSize: Math.max(1, Math.min(20, Number(args.limit) || 20)),
					});
					const rows = value.rows.filter(row => row.meta?.materialSource !== 'local-knowledge-snapshot').map(row => ({ kind: row.kind, id: row.id, title: row.title,
						bytes: row.meta?.bytes ?? null, format: row.meta?.format || row.meta?.kind || '',
						source: row.meta?.source || row.meta?.host || row.meta?.endpoint || '' }));
					return { ok: true, rows, total: value.total, nextOffset: value.nextOffset, text: JSON.stringify(rows) };
				}
				if (action === 'search') {
					const value = searchMaterials(store, ownerSessionId, { query: args.query,
						offset: Math.max(0, Number(args.offset) || 0) });
					return { ok: true, ...value };
				}
				if (action === 'read') {
					const value = readMaterialExcerpt(store, ownerSessionId, { id: args.id,
						offset: Math.max(0, Number(args.offset) || 0), limit: Number(args.limit) || undefined });
					recordMaterialRead(store, ownerSessionId, { materialId: 'file:' + String(args.id),
						bytes: value.bytes || 0, offset: Number(args.offset) || 0 });
					return { ok: true, ...value };
				}
				if (action === 'current') {
					const preset = session.mode;
					if (preset === 'ctf-solver' || scene?.sceneId === 'competition') {
						const challenge = readCurrentCompetitionChallenge(store, ownerSessionId);
						if (!challenge) return { ok: false, error: '当前没有活动题目' };
						const prompt = String(challenge.prompt || '');
						const cursor = Math.max(0, Number(args.offset) || 0);
						const page = readDocumentSection({ sections: [{ sectionId: 'current-prompt', text: prompt }] },
							'current-prompt', { cursor, limit: args.limit || 8192 });
						const value = {
							challengeId: challenge.challengeId, title: challenge.title, state: challenge.state,
							challengeRevision: challenge.revision,
							instanceRevision: challenge.instance?.revision || 1,
							instance: { url: challenge.instance?.url || '', connection: challenge.instance?.connection || '' },
							prompt: page.text, promptBytes: Buffer.byteLength(prompt), offset: page.range.start,
							range: page.range, nextOffset: page.nextCursor, complete: !page.more,
							attachments: (challenge.attachments || []).map(item => ({ id: item.materialId || item.id,
								name: item.name, bytes: item.bytes, digest: item.digest, role: item.role })),
						};
						return { ok: true, ...value, text: JSON.stringify(value) };
					}
					const run = activeProjectRun(store, ownerSessionId);
					if (preset === 'pentest' && run?.currentCheckId) {
						const check = readProjectCheck(store, ownerSessionId, run.runId, run.currentCheckId);
						return { ok: true, check, text: JSON.stringify(check || {}) };
					}
					return { ok: false, error: '当前场景没有可读取的题面或检查' };
				}
				throw new Error('未知资料操作');
			} catch (error) { return { ok: false, error: error?.message || String(error) }; }
		},
	}));
	ctx.tools.register(defineTool({
		name: 'redteam_task',
		description: '管理任务进度、助手和收尾。',
		parameters: {
			action: { type: 'string', enum: ['start', 'status', 'next', 'progress', 'checkpoint', 'cancel', 'pause', 'delegate', 'workers', 'send', 'report', 'review', 'report-draft', 'cleanup', 'update'], required: true },
			mode: { type: 'string', enum: ['regular', 'nday', '0day'] },
			target: { type: 'string', description: 'URL、域名或 IP/CIDR，每行一项' },
			question: { type: 'string', description: '用户原始任务和问题，不超过 64000 字符' },
			toolCalls: { type: 'integer', description: '整轮共享工具上限1–10000' },
			modelCalls: { type: 'integer', description: '主/子代理、重试、压缩、标题共享上限。' },
			minutes: { type: 'integer', description: '时间上限1–10080分钟' },
			workers: { type: 'integer', description: '0–16，受桌面和任务上限。' },
			unmeteredToolCalls: { type: 'integer', description: '未计量工具调用上限，0–1000' },
			stop: { type: 'string', enum: ['budget', 'queue', 'first-high', 'first-rce'] },
			policy: { type: 'string', description: '旧JSON，与独立字段互斥' },
			progress: { type: 'string', description: '进度JSON：完成标记和note' },
      planComplete: { type: 'boolean' },
      queueComplete: { type: 'boolean' },
      document: { type: 'string', description: '助手动作的参数 JSON' }
		},
		output: {
			schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
			// update 的变更摘要放在最前面：这一行就是「消息旁显示的变更摘要」（v6 第 4.2 节）。
			render: (_args, value) => [{ type: 'text', text: value.ok
				? (value.summary ? `设置已更新：${value.summary}\n` : '') + JSON.stringify(value, null, 2)
				: `错误：${value.error}${value.recovery ? '\n' + value.recovery : ''}` }]
		},
		async execute(args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session || session.mode !== 'pentest') return Promise.resolve({ ok: false, error: '仅当前Saker 会话可管理任务策略' });
			try {
        const collaborativeRoot = () => {
          const current = readTaskPolicy(theStore(), session.id);
          return current?.plannerMode === 'internal-deterministic' && !current.parentSession;
        };
				if (args.action === 'start') {
					if (!enforcementAvailable) throw new Error('宿主缺少tools.guard，不能启动有预算保证的任务；请使用受支持桌面版本');
          const input=taskStartInput(args);
          if((input.budget?.modelCalls!==undefined || input.budget?.tokens!==undefined) && !modelAdmission.available)
            throw new Error('宿主缺少模型请求准入钩子，不能执行共享模型额度');
          if(input.budget?.tokens!==undefined && !modelTokenBudgetAvailable(ctx))
            throw new Error('宿主缺少可靠的模型输入计数钩子，不能执行严格 token 额度');
					startTaskPolicy(theStore(), session.id, input);
				} else if (args.action === 'progress') {
          const progress = taskProgressInput(args);
          if (collaborativeRoot()
            && (progress.cancelled || progress.planComplete || progress.queueComplete || progress.regularComplete || progress.ndayComplete))
            throw new Error('协作执行由 Planner/Reconciler 持续推进，主会话不能自动标记完成或停止；只有用户手动停止才结束。');
          if (lastAnalysisTurn(theStore(), session.id)?.selection?.mode === 'recommend'
            && (progress.cancelled || progress.planComplete || progress.queueComplete || progress.regularComplete || progress.ndayComplete))
            throw new Error('智能判断模式持续运行，模型不能自动标记完成或停止；遇到卡点请换目标继续，只有用户手动停止才结束。');
          updateTaskProgress(theStore(), session.id, progress);
        }
        // 聊天里明确要求改设置（v6 第 4.2 节）：只允许收紧，放宽返回具体缺项。
        else if (args.action === 'update') {
          const updated = updateTaskFromChat(theStore(), session.id, JSON.parse(args.document));
          const state = taskPolicyStatus(theStore(), session.id);
          return { ok: true, ...updated, phase: state.phase, stopped: state.stopped, reason: state.reason };
        }
        else if (args.action === 'checkpoint') {
          if (collaborativeRoot())
            throw new Error('协作执行由 Planner/Reconciler 持续推进，不能自动停下等待确认。');
          if (lastAnalysisTurn(theStore(), session.id)?.selection?.mode === 'recommend')
            throw new Error('智能判断模式持续运行，不能自动停下等待确认；遇到卡点请换目标继续，只有用户手动停止才结束。');
          checkpointTask(theStore(), session.id, JSON.parse(args.document).note);
        }
        else if (args.action === 'pause') {
          if (collaborativeRoot())
            throw new Error('协作执行由 Planner/Reconciler 持续推进，模型不能自动暂停；只有用户手动停止才结束。');
          if (lastAnalysisTurn(theStore(), session.id)?.selection?.mode === 'recommend')
            throw new Error('智能判断模式持续运行，模型不能自动暂停；遇到卡点请换目标继续，只有用户手动停止才结束。');
          pauseTaskPolicy(theStore(), session.id, JSON.parse(args.document));
        }
        else if (args.action === 'delegate') return { ok: true, ...await siteWorkers.delegate(exec.agent, JSON.parse(args.document), exec.signal) };
        else if (args.action === 'workers') return { ok: true, ...await siteWorkers.status(exec.agent, exec.signal) };
        else if (args.action === 'send') return { ok: true, ...await siteWorkers.send(exec.agent, JSON.parse(args.document), exec.signal) };
        else if (args.action === 'report') return { ok: true, ...await siteWorkers.report(exec.agent, JSON.parse(args.document), exec.signal) };
        else if (args.action === 'review') return { ok: true, ...await purposeTasks.run(exec.agent, 'review', exec.signal) };
        else if (args.action === 'report-draft') return { ok: true, ...await purposeTasks.run(exec.agent, 'report', exec.signal) };
        else if (args.action === 'cleanup') {
          const input = args.document ? JSON.parse(args.document) : {};
          const purpose = input.childId && readTaskPolicy(theStore(), input.childId)?.purposeTask;
          const remainingPurposeTasks = await purposeTasks.cleanup(exec.agent, input.childId);
          return { ok: remainingPurposeTasks.length === 0, remainingPurposeTasks,
            ...(!purpose ? await siteWorkers.cleanup(exec.agent, input.childId, input.reason || 'task ended') : {}) };
        }
				else if (args.action === 'cancel') {
          if (collaborativeRoot())
            throw new Error('协作执行只能由用户手动停止，模型不能自行取消任务。');
          updateTaskProgress(theStore(), session.id, { cancelled: true });
          if (siteWorkerParent(theStore(), session.id)) await siteWorkers.report(exec.agent, { state: 'blocked', summary: '子任务已取消；保留实际证据并释放子代理。' }, exec.signal);
          else { await purposeTasks.cleanup(exec.agent); await roleRuntime.stop(exec.agent, { all: true, reason: 'cancelled' }, exec.signal); await siteWorkers.cleanup(exec.agent, undefined, 'cancelled'); }
        }
				else if (!['status', 'next'].includes(args.action)) throw new Error('invalid task action');
				const state = taskPolicyStatus(theStore(), session.id);
				return Promise.resolve({ ok: true, enforcementAvailable, ...state, ...(args.action === 'next' && state.configured && !state.stopped ? { next: researchNext(theStore(), session.id) } : {}) });
      } catch (error) { return Promise.resolve({ ok: false, error: error?.message ?? String(error),
        ...(args.action === 'start' ? { recovery: '使用start独立字段：mode=当前研究重点，target=完整URL/域名/IP/CIDR/资产清单，question=用户完整要求；预算均可选。已有任务不能重启或重置预算。' } : {}),
        ...(args.action === 'update' ? { recovery: 'update 可立即应用收紧项；任务范围尚未由用户锁定时，target/scope 修改会立即生效；用户已锁定范围或扩大预算/权限时仍会生成待用户确认的变更。' } : {}) }); }
		}
	}));
	ctx.tools.register(defineTool({
		name: 'redteam_context',
		description: '资产、请求、方法与原始请求导入。',
		parameters: {
			context: { type: 'string', description: '旧快照JSON；assets/requests增量；省略读索引' },
      assets: { type: 'array', items: { type: 'object', additionalProperties: true, properties: {
        id: { type: 'string', required: true }, url: { type: 'string', required: true },
        inScope: { type: 'boolean' }, reachable: { type: 'boolean' }
      } } },
      requests: { type: 'array', items: { type: 'object', additionalProperties: true, properties: {
        id: { type: 'string', required: true }, revision: { type: 'string', required: true },
        endpoint: { type: 'string', required: true }, authContext: { type: 'string', required: true },
        method: { type: 'string' }, headers: { type: 'object', additionalProperties: true },
        body: { type: 'string' }, request: { type: 'string' }, valid: { type: 'boolean' }, responseReceiptId: { type: 'string' }
      } } },
      importRequest: { type: 'string', description: '已导入 .http 材料 ID' },
      identityRef: { type: 'string', description: '可选账号名' },
			kind: { type: 'string', description: '按kind和id读取上下文详情。' },
      materials: { type: 'string', description: 'JSON：site、files[{path,url}]' },
			id: { type: 'string', description: '详情记录ID，仅本会话' },
			version: { type: 'string', description: '请求revision或方法version；多版本时必填' },
			search: { type: 'string', description: '在测试资料中按关键词定位' },
			read: { type: 'integer', description: '正文UTF-8偏移；续读用nextOffset。' },
			offset: { type: 'integer', description: '索引偏移；search 时是下一页游标' }
		},
		output: {
			schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
			render: (_args, value) => [{ type: 'text', text: value.ok ? value.text : '错误：' + value.error }]
		},
		execute(args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session || session.mode !== 'pentest') return Promise.resolve({ ok: false, error: '仅当前Saker 会话可读写共享上下文' });
		try {
        if (args.importRequest !== undefined) {
          if ([args.context, args.assets, args.requests, args.materials, args.search, args.importRequest === undefined ? undefined : args.id, args.version]
            .some(value => value !== undefined))
            throw new Error('importRequest 只传已导入材料 ID，可附 identityRef；不要和快照、资产、搜索或详情混用');
          const result = importRequestMaterial(theStore(), session.id, { materialId: args.importRequest, identityRef: args.identityRef });
          return Promise.resolve({ ...result, text: JSON.stringify(result) });
        }
        if (args.assets !== undefined || args.requests !== undefined) {
          if (args.context !== undefined) throw new Error('assets/requests 与旧 context 不可同时提供');
          const patch = { ...(readTaskContext(theStore(), session.id) || {}) };
          for (const field of ['assets', 'requests']) {
            if (args[field] === undefined) continue;
            if (!Array.isArray(args[field])) throw new Error(field + ' 必须是数组');
            const key = row => JSON.stringify(field === 'requests' ? [row?.id, row?.revision] : [row?.id]);
            const incoming = new Set(), rows = new Map((patch[field] || []).map(row => [key(row), row]));
            for (const row of args[field]) {
              const identity = key(row);
              if (incoming.has(identity)) throw new Error('duplicate ' + field + ' identity');
              incoming.add(identity);
              rows.set(identity, { ...rows.get(identity), ...row });
            }
            patch[field] = [...rows.values()];
          }
          args = { ...args, context: JSON.stringify(patch) };
        }
        const readId = purposeReadSessionId(theStore(), session);
        if (args.kind === 'finding') {
          if ([args.context, args.materials, args.search, args.version].some(value => value !== undefined)) throw new Error('发现查询只传kind、id和offset；详情支持read字节偏移');
          return Promise.resolve({ ok: true, ...findingReadView(theStore(), readId, args) });
        }
        if (args.materials !== undefined && ([args.context, args.id, args.version].some(value => value !== undefined)
          || (args.kind !== undefined && args.kind !== 'material') || (args.offset !== undefined && args.offset !== 0)))
          throw new Error('索引只传materials；可附kind=material和offset=0。不要context/id/version；files需要选定文件的path和url。');
        // 模型侧资料搜索（v6 第 5.4.1 节）：最多 5 条短结果 + 下一页游标，和快照/索引/详情分开调用。
        if (args.search !== undefined && [args.context, args.materials, args.kind, args.id, args.version].some(value => value !== undefined))
          throw new Error('搜索测试资料只传search（可附offset游标）；不要和快照、索引或详情混在一起。');
        if (args.search !== undefined) return Promise.resolve({ ok: true, ...searchMaterials(theStore(), readId, { query: args.search, offset: args.offset ?? 0, workspace: sessionWorkingDirectory(ctx, exec.agent.session) }) });
        if (args.materials === undefined && args.kind === 'material' && [args.context, args.version, args.offset].some(value => value !== undefined)) throw new Error('材料详情不能与快照或版本查询混用');
        if (args.materials !== undefined) {
          // 站点材料更新同样是「资料事件」（v6 第 8.3 节）：同一 URL 换了内容会写回同一 id 的新版本，
          // 这里按更新过的 id 唤醒依赖它的工作；只被复用、内容没变的材料不算事件。
          const indexed = indexBusinessMaterials(theStore(), session.id, sessionWorkingDirectory(ctx, exec.agent.session), JSON.parse(args.materials));
          const woken = (indexed.updatedIds || []).flatMap(id => wakeWorkersForMaterial(ctx, theStore(), session.id, 'file:' + id));
          return Promise.resolve({ ok: true, ...indexed, woken });
        }
        // 模型读原文：kind=material + id + read=字节偏移；默认每段 8192 字节，代码 ≤80 行，HTTP 分头/体。
        if (args.read !== undefined && (args.kind !== 'material' || !args.id))
          throw new Error('读材料原文要 kind=material、id 和 read=字节偏移，不要和索引或搜索混用。');
        if (args.read !== undefined) {
          const excerpt = readMaterialExcerpt(theStore(), readId, { id: args.id, offset: args.read });
          // 模型真的读了原文才记「已读过」（v6 第 5.4 节）：本地浏览详情、引用到输入框都不算。
          if (!excerpt.missing) {
            const bytes = (excerpt.kind === 'code' || excerpt.kind === 'text')
              ? Buffer.byteLength(excerpt.content || '', 'utf8')
              : Buffer.byteLength((excerpt.head || '') + (excerpt.body || ''), 'utf8');
            recordMaterialRead(theStore(), session.id, { materialId: materialReadKey('file', args.id), bytes, offset: excerpt.offset });
          }
          return Promise.resolve({ ok: true, ...excerpt });
        }
        if (args.kind === 'material') return Promise.resolve({ ok: true, ...businessMaterialView(theStore(), readId, { id: args.id }) });
				if (args.context !== undefined && (args.kind !== undefined || args.id !== undefined || args.version !== undefined)) throw new Error('保存快照与详情查询应分开调用');
				const context = args.context === undefined ? readTaskContext(theStore(), readId) : saveTaskContext(theStore(), session.id, JSON.parse(args.context));
				if (args.version !== undefined && ['request', 'method'].includes(args.kind)) {
					const field = args.kind === 'request' ? 'requests' : 'methods';
					if (!context?.[field].some(row => row.id === args.id && (row.revision || row.version) === args.version)) {
						const item = readTaskRecord(theStore(), readId, args.kind, args.id, args.version);
						if (!item) throw new Error('record not found in current session');
						return Promise.resolve({ ok: true, item, historical: true, text: '历史版本，须核对当前身份和基线后使用：\n' + JSON.stringify(item, null, 2) });
					}
				}
				// 模型读请求原文也算「已读过」（v6 第 5.4 节）：本地浏览详情与引用到输入框都不算。
				if (args.kind === 'request' && args.id) {
					const row = (context?.requests || []).find(item => item.id === args.id && (!args.version || item.revision === args.version));
					if (row) recordMaterialRead(theStore(), session.id, { materialId: materialReadKey('request', row.id + ':' + row.revision),
						bytes: Buffer.byteLength(String(row.request || '') + String(row.response || ''), 'utf8') });
				}
				return Promise.resolve({ ok: true, context, ...taskContextView(context, args) });
			} catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
		}
	}));
	//#region 项目测试工具（scenario=project）
	const projectScopeOf = exec => {
		const session = sessionOf(ctx, exec);
		if (!session || session.mode !== 'pentest') return { error: '仅当前Saker 会话可用' };
		const store = theStore();
		let policy = readTaskPolicy(store, session.id);
		if (policy?.scenario !== 'project') {
			const scene = readSceneContext(store, session.id, session.mode);
			if (scene?.sceneId !== 'cases') return { error: '仅「按清单检查」场景可用' };
			try {
				const question = latestExplicitUserText(exec.agent) || '按已导入案例逐项执行';
				startProjectFromSources(store, session.id, {
					policy: { question, userRequest: question },
					runtimeId: modelAdmissions.get(ctx)?.runtimeId || '',
				});
				policy = readTaskPolicy(store, session.id);
			} catch (error) {
				return { error: '案例任务尚未建立：' + redactText(error.message || error) };
			}
		}
		if (policy?.scenario !== 'project') return { error: '仅「按清单检查」场景可用' };
		const run = activeProjectRun(store, session.id);
		if (!run) return { error: '当前没有活动的项目运行' };
		return { scenario: 'project', session, policy, run, store };
	};
  const browserScopeOf = exec => {
    const session = sessionOf(ctx, exec);
    if (!session || session.mode !== 'pentest') return { error: '仅当前Saker 会话可用' };
    const store = theStore();
    const policy = readTaskPolicy(store, session.id);
    if (!policy?.startedAt) return { error: '请先开始自由会话或按清单检查，再打开受管浏览器' };
    if (policy.scenario === 'project') return projectScopeOf(exec);
    return { scenario: 'pentest', session, policy, store };
  };
	const projectBrowserGuardOf = (scope, identityRef) => async ({ url, method, resourceType }) => {
		const currentRun = readProjectRun(scope.store, scope.session.id, scope.run.runId);
		const currentPolicy = readTaskPolicy(scope.store, scope.session.id);
		const manual = currentPolicy?.manualTakeover?.active === true
			&& currentPolicy.manualTakeover.runId === scope.run.runId;
		if (!currentRun || currentRun.runId !== scope.run.runId
			|| (!manual && currentRun.state !== 'running'))
			return { denial: '项目已暂停或停止，浏览器请求不能继续派发' };
		if (listProjectActions(scope.store, scope.session.id, scope.run.runId).some(action => action.sideEffectUnknown === true))
			return { denial: '原写入结果未知，浏览器请求已暂停，需先核对原动作' };
		if (currentPolicy?.scenario !== 'project') return { denial: '当前会话已不是按清单检查场景' };
		const limits = effectivePolicy(scope.store, currentPolicy);
		const identity = resolveTaskIdentity(scope.store, scope.session.id, identityRef);
		const identityReason = identityDenial(identity, { explicit: !!String(identityRef || '').trim() });
		if (identityReason) return { denial: identityReason };
		let parsed;
		try { parsed = new URL(String(url || '')); } catch { return { denial: '浏览器请求地址无效' }; }
		const denial = targetTrafficDenial(limits, { method })
			|| excludedPathDenial(limits, { url: parsed.href });
		if (denial) return { denial };
		if (!taskScopeAllowsUrl(limits, parsed) && !isPassiveBrowserDependency({ url: parsed.href, method, resourceType }))
      return { denial: '浏览器主动请求不在本次授权范围；公开静态依赖可由 GET 正常加载，但不会因此成为测试对象' };
        return { ...(!manual ? { policy: limits } : { manual: true }), revision: crypto.createHash('sha256').update(JSON.stringify([
          currentRun.runId, currentRun.controlRev, currentPolicy.policyRev, limits, taskIdentityRevision(identity),
          manual ? currentPolicy.manualTakeover.startedAt : null,
        ])).digest('hex') };
	};
  const freeBrowserGuardOf = (scope, identityRef) => async ({ url, method, resourceType }) => {
    const currentPolicy = readTaskPolicy(scope.store, scope.session.id);
    const state = taskPolicyStatus(scope.store, scope.session.id);
    const manual = currentPolicy?.manualTakeover?.active === true;
    if (!currentPolicy || (!manual && state.stopped)) return { denial: '当前任务已停止，浏览器请求不能继续派发' };
    const limits = effectivePolicy(scope.store, currentPolicy);
    const identity = resolveTaskIdentity(scope.store, scope.session.id, identityRef);
    const identityReason = identityDenial(identity, { explicit: !!String(identityRef || '').trim() });
    if (identityReason) return { denial: identityReason };
    let parsed;
    try { parsed = new URL(String(url || '')); } catch { return { denial: '浏览器请求地址无效' }; }
    const denial = targetTrafficDenial(limits, { method })
      || excludedPathDenial(limits, { url: parsed.href });
    if (denial) return { denial };
    if (!taskScopeAllowsUrl(limits, parsed) && !isPassiveBrowserDependency({ url: parsed.href, method, resourceType }))
      return { denial: '浏览器主动请求不在本次授权范围；公开静态依赖可由 GET 正常加载，但不会因此成为测试对象' };
    return { ...(!manual ? { policy: limits } : { manual: true }), revision: crypto.createHash('sha256').update(JSON.stringify([
      currentPolicy.startedAt, currentPolicy.policyRev, limits, taskIdentityRevision(identity),
      manual ? currentPolicy.manualTakeover.startedAt : null,
    ])).digest('hex') };
  };
	ctx.tools.register(defineTool({
		name: 'project_document',
		description: '项目文档：列出、搜索或分段读取。',
		parameters: {
			action: { type: 'string', required: true, enum: ['list', 'search', 'read'] },
			query: { type: 'string' }, sourceId: { type: 'string' }, sourceRevision: { type: 'string' },
			sectionId: { type: 'string' },
      sectionIds: { type: 'array', description: '读取同源1–20段；与sectionId/cursor互斥。', items: { type: 'string' } },
      cursor: { type: 'integer', description: '续读起点，UTF-8字节偏移。' },
      limit: { type: 'integer', description: 'UTF-8字节数。' }
		},
		output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } }, render: (_args, value) => [{ type: 'text', text: value.ok ? value.text : value.error }] },
		execute(args, exec) {
			const scope = projectScopeOf(exec);
			if (scope.error) return Promise.resolve({ ok: false, error: scope.error });
			try {
				const sources = listProjectSources(scope.store, scope.session.id);
				if (args.action === 'list') {
					const entries = [];
					for (const source of sources) {
						const sections = source.sections || [];
						const candidates = sections.length ? sections : [{ sectionId: '#source', location: null, kind: 'source' }];
						for (const section of candidates) entries.push({
							sourceId: source.sourceId, sourceRevision: source.sourceRevision,
							displayName: source.displayName || '', parseState: source.parseState,
							sectionId: section.sectionId, location: section.location ?? null, kind: section.kind || '',
						});
					}
					const offset = Math.max(0, Number(args.cursor) || 0);
					const limit = Math.max(1, Math.min(200, Number(args.limit) || 80));
					const page = entries.slice(offset, offset + limit);
					const header = sources.map(source => source.sourceId + ' ' + (source.displayName || '') + ' ' + source.sourceRevision
						+ ' ' + source.parseState + '；段落 ' + (source.sections || []).length
						+ (source.unread?.length ? '；不可读区域 ' + source.unread.length : '')).join('\n');
					const text = (header ? header + '\n' : '') + (page.length
						? '目录 ' + (offset + 1) + '-' + (offset + page.length) + '/' + entries.length + '\n'
							+ page.map(item => item.sourceId + ' ' + item.sourceRevision + ' ' + item.sectionId
								+ (item.location ? ' @' + JSON.stringify(item.location) : '')).join('\n')
						: '没有可显示的文档段落');
					return Promise.resolve({ ok: true, text, sources: sources.map(source => ({
						sourceId: source.sourceId, sourceRevision: source.sourceRevision, displayName: source.displayName,
						parseState: source.parseState, sectionCount: (source.sections || []).length, unreadCount: (source.unread || []).length,
					})), entries: page, nextCursor: offset + page.length < entries.length ? offset + page.length : null, more: offset + page.length < entries.length });
				}
				if (args.action === 'search') {
					const query = String(args.query || '').toLowerCase();
					if (!query) throw new Error('search 需要 query');
					const hits = [];
					for (const source of sources) for (const section of source.sections || []) {
						const index = String(section.text || '').toLowerCase().indexOf(query);
            if (index >= 0) {
              const sourceText = String(section.text || '');
              const snippetStart = Math.max(0, index - 60);
              hits.push({ sourceId: source.sourceId, sourceRevision: source.sourceRevision, sectionId: section.sectionId,
                location: section.location ?? null, offset: Buffer.byteLength(sourceText.slice(0, snippetStart), 'utf8'),
                snippet: sourceText.slice(snippetStart, index + 140) });
            }
					}
					const shown = hits.slice(0, 20);
          for (const hit of shown) {
            recordMaterialRead(scope.store, scope.session.id, { materialId: 'project:' + hit.sourceId + '@' + hit.sourceRevision + ':' + hit.sectionId, bytes: Buffer.byteLength(hit.snippet, 'utf8'), offset: hit.offset });
            recordProjectDocumentRead(scope.store, scope.session.id, scope.run.runId, { ...hit, cursor: hit.offset, text: hit.snippet, controlRev: scope.run.controlRev });
          }
					return Promise.resolve({ ok: true, text: shown.length ? shown.map(hit => hit.sourceId + ' ' + hit.sourceRevision + ' ' + hit.sectionId + '：' + hit.snippet).join('\n') : '没有命中：' + args.query, hits: shown });
				}
				if (args.action === 'read') {
					const source = sources.find(item => item.sourceId === args.sourceId && (!args.sourceRevision || item.sourceRevision === args.sourceRevision));
					if (!source) throw new Error('未找到该来源：' + args.sourceId);
          if (args.sectionIds !== undefined) {
            if (args.sectionId !== undefined || args.cursor !== undefined) throw new Error('批量读取使用 sectionIds；续读长段时改用 sectionId 和 cursor');
            const batch = readDocumentSections({ sections: source.sections || [] }, args.sectionIds, { limit: args.limit });
            for (const result of batch.entries) {
              recordMaterialRead(scope.store, scope.session.id, { materialId: 'project:' + source.sourceId + '@' + source.sourceRevision + ':' + result.sectionId, bytes: Buffer.byteLength(result.text, 'utf8'), offset: 0 });
              recordProjectDocumentRead(scope.store, scope.session.id, scope.run.runId, { sourceId: source.sourceId, sourceRevision: source.sourceRevision, sectionId: result.sectionId, cursor: 0, text: result.text, controlRev: scope.run.controlRev });
            }
            const text = '来源：' + (source.displayName || source.sourceId) + ' · 修订：' + source.sourceRevision + '\n'
              + batch.entries.map(result => '段落：' + result.sectionId + ' · 范围：[' + result.range.start + ',' + result.range.end + ')'
                + (result.more ? ' · 后续：有，改用 sectionId=' + result.sectionId + ' cursor=' + result.nextCursor + ' 续读' : ' · 后续：无') + '\n' + result.text).join('\n\n')
              + (batch.unreadSectionIds.length ? '\n未返回、仍未读的段落：' + batch.unreadSectionIds.join('、') : '');
            return Promise.resolve({ ok: true, text, sourceId: source.sourceId, sourceRevision: source.sourceRevision, ...batch });
          }
					const result = readDocumentSection({ sections: source.sections || [] }, String(args.sectionId || ''), { cursor: args.cursor, limit: args.limit });
          recordMaterialRead(scope.store, scope.session.id, { materialId: 'project:' + source.sourceId + '@' + source.sourceRevision + ':' + result.sectionId, bytes: result.bytes, offset: result.range.start });
          recordProjectDocumentRead(scope.store, scope.session.id, scope.run.runId, { sourceId: source.sourceId, sourceRevision: source.sourceRevision, sectionId: result.sectionId, cursor: result.range.start, text: result.text, controlRev: scope.run.controlRev });
					const range = '[' + result.range.start + ',' + result.range.end + ')';
					const text = '来源：' + (source.displayName || source.sourceId) + ' · 修订：' + source.sourceRevision + ' · 段落：' + result.sectionId
						+ ' · 范围：' + range + ' · 后续：' + (result.more ? '有，nextCursor=' + result.nextCursor : '无')
						+ '\n\n' + result.text;
					return Promise.resolve({ ok: true, text, sourceId: source.sourceId, sourceRevision: source.sourceRevision, sectionId: result.sectionId, location: result.location ?? null, nextCursor: result.nextCursor, more: result.more });
				}
				throw new Error('未知的文档操作：' + args.action);
			} catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
		}
	}));
	ctx.tools.register(defineTool({
		name: 'project_check',
		description: '项目检查：定义、领取、查看、记录。',
		parameters: {
			action: { type: 'string', required: true, enum: ['define', 'next', 'detail', 'record'] },
			checks: { type: 'array', description: 'define 时提供从文档整理的检查项。', items: { type: 'object', additionalProperties: false, properties: {
        requirement: { type: 'string', required: true, description: '本项实际要检查什么。' },
        sourceLocation: { type: 'string', description: '来源位置文本' },
        sourceRefs: { type: 'array', description: '本次固定来源引用', items: { type: 'object', additionalProperties: false, properties: {
          sourceId: { type: 'string', required: true }, sourceRevision: { type: 'string', required: true }, sectionId: { type: 'string', required: true },
        } } },
        checkId: { type: 'string' }, order: { type: 'integer' },
        dependencies: { type: 'array', items: { type: 'string' } },
        provides: { type: 'array', description: '本检查可向前项提供的事实名', items: { type: 'string' } },
        requiresFacts: { type: 'array', description: '要求依赖项实际提供的事实名', items: { type: 'string' } },
      } } },
      batchId: { type: 'string', description: '幂等键；丢响应后重试复用。' },
      sectionDecisions: { type: 'array', description: '来源整理决定', items: { type: 'object', additionalProperties: false, properties: {
        sourceId: { type: 'string', required: true }, sourceRevision: { type: 'string', required: true },
        sectionId: { type: 'string', required: true, description: '来源段落 ID；无段落用 #source。' },
        decision: { type: 'string', required: true, enum: ['requirements', 'reference', 'pending', 'unreadable'] },
        rationale: { type: 'string', description: '参考/不可读依据' },
        checkIds: { type: 'array', description: '关联本批 checkId', items: { type: 'string' } },
      } } },
      document: { type: 'string', description: '兼容旧 JSON；新调用用 checks' }, checkId: { type: 'string' },
			verdict: { type: 'string', enum: ['expectation_met', 'not_found', 'issue', 'needs_check', 'blocked', 'not_applicable'] },
			checkedContent: { type: 'string', description: '实际检查、观察及其他说明。' },
      gaps: { type: 'string', description: '未完成部分或缺少条件；无缺口留空。' },
			findingRefs: { type: 'array', items: { type: 'string' } },
      evidenceRefs: { type: 'array', description: 'project_evidence 的文件/命令/源码依据ID', items: { type: 'string' } },
			reusedObservations: { type: 'array', description: '复用已有动作观察时提供 actionId 和具体理由', items: {
				type: 'object', additionalProperties: false, properties: {
					actionId: { type: 'string', required: true }, reason: { type: 'string', required: true },
				},
			} }
		},
		output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } }, render: (_args, value) => [{ type: 'text', text: value.ok ? value.text : value.error }] },
		execute(args, exec) {
			const scope = projectScopeOf(exec);
			if (scope.error) return Promise.resolve({ ok: false, error: scope.error });
			try {
        if (['define', 'next', 'record'].includes(args.action) && !['preparing', 'running'].includes(scope.run.state))
          throw new Error('项目已暂停，继续后再修改检查');
				if (args.action === 'define') {
          let input = args.checks, decisions = args.sectionDecisions;
          if (input === undefined && args.document) {
            try { const legacy = JSON.parse(String(args.document)); input = legacy.checks; decisions = legacy.sectionDecisions; }
            catch { throw new Error('define 需要 checks 数组，例如 [{"requirement":"检查内容","sourceLocation":"文档段落或表格行"}]'); }
          }
          if (!Array.isArray(input)) input = [];
          if (!Array.isArray(decisions)) decisions = [];
          if (input.some(check => typeof check?.requirement !== 'string' || !check.requirement.trim()))
            throw new Error('checks 每项必须填写 requirement（检查内容）');
          if (!input.length && !decisions.length)
            throw new Error('define 需要 checks 或 sectionDecisions；纯参考资料也要保存明确的 reference 决定');
					const checks = defineProjectChecks(scope.store, scope.session.id, scope.run.runId, input, decisions, { batchId: args.batchId });
          const latestRun = readProjectRun(scope.store, scope.session.id, scope.run.runId);
					return Promise.resolve({ ok: true, ...(args.batchId ? { batchId: String(args.batchId) } : {}), text: (checks.length ? '已定义 ' + checks.length + ' 项检查：\n' + checks.map(check => check.checkId + ' ' + check.requirement).join('\n') : '未新增检查')
            + (decisions.length ? '\n已整理 ' + decisions.length + ' 个来源区域。' : '') + (Object.keys(latestRun?.sectionDecisions || {}).length ? ' 本次累计 ' + Object.keys(latestRun.sectionDecisions).length + ' 个区域。' : '')
            + (checks.length ? '\n用 project_check action=next 领取当前检查，再执行并记录结果。' : ''),
            checks: checks.map(check => ({ checkId: check.checkId, requirement: check.requirement, sourceLocation: check.sourceLocation, sourceRefs: check.sourceRefs })),
            sectionDecisions: decisions.map(item => ({ sourceId: item.sourceId, sourceRevision: item.sourceRevision, sectionId: item.sectionId, decision: item.decision })) });
				}
				if (args.action === 'next') {
          const check = selectProjectCheck(scope.store, scope.session.id, scope.run.runId);
					if (!check) return Promise.resolve({ ok: true, text: '没有可执行的未完成检查', check: null });
          const actions = listProjectActions(scope.store, scope.session.id, scope.run.runId)
            .filter(a => a.checkId === check.checkId).slice(-10).map(projectActionSummary);
					return Promise.resolve({ ok: true, text: '当前检查：' + check.requirement + '（' + (check.sourceLocation || '未记录来源') + '）；checkId=' + check.checkId
            + (actions.length ? '\n已保存的动作（先核对，已确认生效的写入不要重复提交）：' + JSON.stringify(actions) : ''), actions,
            check: { checkId: check.checkId, requirement: check.requirement, sourceLocation: check.sourceLocation, dependencies: check.dependencies } });
				}
				if (args.action === 'detail') {
					const check = readProjectCheck(scope.store, scope.session.id, scope.run.runId, String(args.checkId || ''));
					if (!check) throw new Error('当前运行 ' + scope.run.runId + ' 没有该检查；用 project_check action=next 获取当前项，不沿用历史编号');
          const actions = listProjectActions(scope.store, scope.session.id, scope.run.runId)
            .filter(a => a.checkId === check.checkId).slice(-10).map(projectActionSummary);
					return Promise.resolve({ ok: true, text: JSON.stringify({ check, actions }, null, 2), check, actions });
				}
				if (args.action === 'record') {
					const findingRefs = Array.isArray(args.findingRefs) ? args.findingRefs.map(value => String(value)) : [];
					for (const findingId of findingRefs) if (!getFinding(scope.store, scope.session.id, findingId))
						throw new Error('未找到关联 finding：' + findingId);
					const currentCheck = readProjectCheck(scope.store, scope.session.id, scope.run.runId, String(args.checkId || ''));
					if (!currentCheck) throw new Error('当前运行 ' + scope.run.runId + ' 没有该检查；用 project_check action=next 获取当前项，不沿用历史编号');
					const check = recordProjectCheck(scope.store, scope.session.id, scope.run.runId, String(args.checkId || ''), {
						executionState: 'ended', verdict: args.verdict, checkedContent: args.checkedContent, gaps: args.gaps, findingRefs,
            evidenceRefs: Array.isArray(args.evidenceRefs) ? args.evidenceRefs.map(String) : [],
						reusedObservations: args.reusedObservations, controlRev: scope.run.controlRev,
						checkRevision: currentCheck.checkRevision,
					});
					return Promise.resolve({ ok: true, text: '已记录：' + check.requirement + ' → ' + check.verdict
						+ (check.findingRefs?.length ? '（关联 ' + check.findingRefs.join('、') + '）' : ''), check });
				}
				throw new Error('未知的检查操作：' + args.action);
			} catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
		}
	}));
	ctx.tools.register(defineTool({
		name: 'project_evidence',
			description: '执行并记录命令；读文件或引用。',
			parameters: {
				action: { type: 'string', required: true, enum: ['file', 'source', 'command', 'reference', 'list'] },
			checkId: { type: 'string' },
			path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' },
			sourceId: { type: 'string' }, sourceRevision: { type: 'string' }, sectionId: { type: 'string' }, text: { type: 'string' },
			command: { type: 'string' }, cwd: { type: 'string' }, timeoutMs: { type: 'integer' },
				executionId: { type: 'string', description: 'reference：已有执行回执 ID' },
				operationId: { type: 'string', description: '同一次 command 重试的稳定键' },
		},
		output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
			render: (_args, value) => [{ type: 'text', text: value.ok ? value.text : value.error }] },
		async execute(args, exec) {
			const scope = projectScopeOf(exec);
			if (scope.error) return { ok: false, error: scope.error };
			try {
				const checkId = String(args.checkId || scope.run.currentCheckId || '');
				const check = readProjectCheck(scope.store, scope.session.id, scope.run.runId, checkId);
				if (!check) throw new Error('请先领取当前案例检查');
				if (args.action === 'list') {
					const allRefs = [...new Set([
						...(check.evidenceRefs || []),
						...scope.store.db.prepare(`SELECT id FROM business_materials
							WHERE session_id=? AND json_extract(record,'$.projectRunId')=?
							AND json_extract(record,'$.projectCheckId')=?
							AND json_extract(record,'$.attemptId')=?
							ORDER BY rowid`).all(scope.session.id, scope.run.runId, check.checkId,
								check.activeAttempt?.attemptId || '').map(row => row.id),
					])]
					const evidence = allRefs.map(id => {
						const row = scope.store.db.prepare('SELECT record FROM business_materials WHERE session_id=? AND id=?').get(scope.session.id, id);
						try { const value = row && JSON.parse(row.record); return value ? { id, kind: value.kind, sourceType: value.sourceType, attemptId: value.attemptId, path: value.path, digest: value.digest, observedAt: value.observedAt } : null; }
						catch { return null; }
					}).filter(Boolean);
					return { ok: true, text: JSON.stringify(evidence), evidence };
				}
				if (args.action === 'reference') {
					const executionId = String(args.executionId || '');
					const action = listProjectActions(scope.store, scope.session.id, scope.run.runId)
						.find(candidate => candidate.checkId === check.checkId && candidate.requestRef === executionId);
					const materialRow = scope.store.db.prepare(
						"SELECT id,record FROM business_materials WHERE session_id=? AND json_extract(record,'$.executionId')=? LIMIT 1",
					).get(scope.session.id, executionId);
					if (!action && materialRow) {
						const material = JSON.parse(materialRow.record);
						if (material.projectRunId !== scope.run.runId || material.projectCheckId !== check.checkId)
							throw new Error('referenced command does not belong to the current check');
						return { ok: true, evidenceId: materialRow.id, kind: material.kind, historical: true,
							text: JSON.stringify({ ...material, originalBase64: undefined }),
							evidence: { ...material, originalBase64: undefined },
							note: '已引用原执行；保留原 attempt 和观察时间。' };
					}
					if (!action) throw new Error('referenced execution does not belong to the current check');
					const receipt = readExecutionReceipt(scope.store, scope.session.id, executionId);
					const saved = saveProjectEvidence(scope.store, scope.session.id, scope.run.runId, checkId, {
						kind: 'http', executionId, actionId: action.actionId,
						attemptId: action.attemptId, instanceRevision: action.instanceRevision,
						observedAt: action.endedAt || action.startedAt, historical: true,
						status: receipt.status, outcome: receipt.outcome,
						request: receipt.request, responseHead: receipt.responseHead,
						responseBodyBase64: receipt.responseBodyBase64,
						sha256: receipt.responseSha256,
					});
					return { ok: true, evidenceId: saved.id, kind: saved.kind, text: JSON.stringify(saved),
						evidence: saved, note: '已引用原执行；没有再次派发请求。' };
				}
				let evidenceInput;
				if (args.action === 'file') {
					const file = path.resolve(String(args.path || ''));
					const stat = fs.statSync(file);
					if (!stat.isFile()) throw new Error('path is not a file');
					const offset = Math.max(0, Math.trunc(Number(args.offset) || 0));
					const limit = Math.max(1, Math.min(32768, Number(args.limit) || 8192));
					const range = readFileRange(file, offset, limit);
					const decoded = range.buffer.toString('utf8');
					if (typeof args.text === 'string' && args.text && !decoded.includes(args.text))
						throw new Error('provided text does not match the actual file range');
					const fileHash = hashFileInChunks(file);
					evidenceInput = { kind: 'file', path: file, offset, bytes: range.buffer.length, text: decoded,
						sha256: fileHash.sha256, complete: range.complete };
				} else if (args.action === 'source') {
					const source = readProjectSource(scope.store, scope.session.id, String(args.sourceId || ''), String(args.sourceRevision || ''));
					if (!source) throw new Error('source revision not found');
					if (!(scope.run.sourceSnapshot || []).some(snapshot =>
						snapshot.sourceId === source.sourceId && snapshot.sourceRevision === source.sourceRevision))
						throw new Error('source revision is not part of the current project run');
					const section = (source.sections || []).find(item => item.sectionId === String(args.sectionId || ''));
					if (!section) throw new Error('source section not found');
					const offset = Math.max(0, Math.trunc(Number(args.offset) || 0));
					const limit = Math.max(1, Math.min(32768, Number(args.limit) || 8192));
					const actual = String(section.text || '').slice(offset, offset + limit);
					if (!actual) throw new Error('source evidence range is empty');
					if (typeof args.text === 'string' && args.text && args.text !== actual)
						throw new Error('provided source text does not match the stored range');
					const covered = (scope.run.progressDocumentCoverage?.[
						projectDocumentKey(source.sourceId, source.sourceRevision, section.sectionId)
					] || []).some(interval => interval[0] <= offset && interval[1] >= offset + actual.length)
					if (!covered) throw new Error('source evidence range has not been read in the current project run');
					evidenceInput = { kind: 'source', sourceId: source.sourceId, sourceRevision: source.sourceRevision,
						sectionId: section.sectionId, offset, bytes: Buffer.byteLength(actual), text: actual,
						sha256: crypto.createHash('sha256').update(JSON.stringify([source.sourceId, source.sourceRevision, section.sectionId, actual])).digest('hex'),
						complete: offset + actual.length >= String(section.text || '').length };
				} else if (args.action === 'command') {
					const command = String(args.command || '');
					if (!command.trim()) throw new Error('command required');
					const operationId = String(args.operationId || '').trim();
					if (operationId) {
						const prior = scope.store.db.prepare(
							"SELECT id,record FROM business_materials WHERE session_id=? AND json_extract(record,'$.projectRunId')=? AND json_extract(record,'$.projectCheckId')=? AND json_extract(record,'$.attemptId')=? AND json_extract(record,'$.operationId')=? LIMIT 1",
						).get(scope.session.id, scope.run.runId, checkId, check.activeAttempt?.attemptId || '', operationId);
						if (prior) {
							const material = JSON.parse(prior.record);
							return { ok: material.outcome === 'completed', evidenceId: prior.id, kind: material.kind,
								attemptId: material.attemptId, reused: true,
								text: String(material.stdout || '') + (material.stderr ? '\n[stderr]\n' + material.stderr : ''),
								observation: { stdout: material.stdout || '', stderr: material.stderr || '',
									exitCode: material.exitCode, outcome: material.outcome },
								evidence: { ...material, originalBase64: undefined },
								note: '同一 operationId 已存在，返回原执行结果，没有再次派发。' };
						}
					}
					const denied = taskExecutionGuard(scope.store, scope.session.id, 'project_evidence', Date.now(), {
						args: { ...args, command }, reserve: false,
						admitted: exec.__sakerReservation?.name === 'project_evidence',
					});
					if (denied) throw new Error(denied);
					const cwd = args.cwd ? path.resolve(String(args.cwd)) : null;
					const headerDirectory = exec.agent?.session?.header?.cwd || exec.agent?.session?.cwd
						|| scope.session?.header?.cwd || scope.session?.cwd;
					let working = cwd || exec.__sakerWorkingDirectory || '';
					if (!working) {
						try {
							const fallback = headerDirectory || sessionWorkingDirectory(ctx, scope.session, '');
							working = await ensureWorkingDirectory(ctx, exec.agent, exec.signal, fallback || undefined);
						} catch {
							working = fallback || '';
						}
					}
					if (typeof working !== 'string' || !working)
						throw new Error('working_directory_unavailable：未取得当前会话工作目录，本次命令没有派发。');
					const startedAt = new Date().toISOString();
					const dispatchAttempt = scope.store.db.prepare('SELECT record FROM project_checks WHERE session_id=? AND run_id=? AND check_id=?')
						.get(scope.session.id, scope.run.runId, checkId);
					const dispatchCheck = dispatchAttempt?.record ? JSON.parse(dispatchAttempt.record) : check;
					const result = await runManagedEvidenceCommand(command, working,
						Math.max(1000, Math.min(60000, Number(args.timeoutMs) || 30000)), exec.signal);
					const completedAt = new Date().toISOString();
					evidenceInput = { kind: 'command', sourceType: 'host-command-execution', command, cwd: working,
						operationId, attemptId: dispatchCheck.activeAttempt?.attemptId,
						instanceRevision: dispatchCheck.activeAttempt?.instanceRevision,
						historical: true,
						observedAt: completedAt,
						executionId: 'command-' + crypto.randomUUID(), outcome: result.outcome,
						exitCode: result.exitCode, signal: result.signal,
						stdout: result.stdout, stderr: result.stderr,
						stdoutBytes: result.stdoutBytes, stderrBytes: result.stderrBytes,
						timedOut: result.timedOut, cancelled: result.cancelled,
						error: result.error || '', startedAt, completedAt,
						sha256: crypto.createHash('sha256').update(JSON.stringify([command, result.outcome,
							result.stdout, result.stderr, result.exitCode])).digest('hex') };
					if (result.cancelled && exec.signal?.aborted) {
						const saved = saveProjectEvidence(scope.store, scope.session.id, scope.run.runId, checkId, {
							...evidenceInput, historical: true,
						});
						return { ok: false, cancelled: true, evidenceId: saved.id, kind: saved.kind,
							error: '命令已取消；原始观察已保存，不能记作成功。' };
					}
					if (result.timedOut) {
						const saved = saveProjectEvidence(scope.store, scope.session.id, scope.run.runId, checkId, {
							...evidenceInput, historical: true,
						});
						return { ok: false, timedOut: true, evidenceId: saved.id, kind: saved.kind,
							error: '命令超时；原始观察已保存，不能记作成功。' };
					}
				} else throw new Error('unknown evidence action');
				const existingOperation = evidenceInput?.operationId
					? scope.store.db.prepare("SELECT id,record FROM business_materials WHERE session_id=? AND json_extract(record,'$.projectRunId')=? AND json_extract(record,'$.projectCheckId')=? AND json_extract(record,'$.attemptId')=? AND json_extract(record,'$.operationId')=? LIMIT 1")
						.get(scope.session.id, scope.run.runId, checkId, check.activeAttempt?.attemptId || '', evidenceInput.operationId)
					: null;
				const saved = existingOperation
					? { ...JSON.parse(existingOperation.record), id: existingOperation.id }
					: saveProjectEvidence(scope.store, scope.session.id, scope.run.runId, checkId, evidenceInput);
				const observation = evidenceInput.kind === 'command'
					? { stdout: evidenceInput.stdout, stderr: evidenceInput.stderr, exitCode: evidenceInput.exitCode,
						outcome: evidenceInput.outcome, timedOut: evidenceInput.timedOut === true, cancelled: evidenceInput.cancelled === true }
					: null;
				return { ok: evidenceInput.outcome !== 'failed' && evidenceInput.outcome !== 'cancelled',
					evidenceId: saved.id, kind: saved.kind, attemptId: saved.attemptId,
					text: observation
						? `命令已${evidenceInput.outcome === 'completed' ? '完成' : '结束'}（exitCode=${String(evidenceInput.exitCode)}）。\n`
							+ `stdout：${String(observation.stdout || '').slice(0, 4000)}\nstderr：${String(observation.stderr || '').slice(0, 4000)}\n`
							+ `evidenceId=${saved.id} attemptId=${saved.attemptId}`
						: JSON.stringify(saved),
					observation, evidence: saved,
					note: '本次调用已经执行并保存；同一 operationId 重试会返回这条结果。' };
			} catch (error) { return { ok: false, error: redactText(error.message) }; }
		},
	}));
	ctx.tools.register(defineTool({
		name: 'saker_browser',
		description: '受管 CfT 浏览器操作。',
		parameters: {
			action: { type: 'string', required: true, enum: ['open', 'observe', 'act', 'requests', 'request-detail', 'close'] },
			url: { type: 'string' }, checkId: { type: 'string' }, selector: { type: 'string' },
			actType: { type: 'string', enum: ['click', 'type', 'select', 'navigate', 'upload', 'download', 'dialog'] },
			text: { type: 'string' }, value: { type: 'string' },
			files: { type: 'array', items: { type: 'string' } },
			requestId: { type: 'string' }, screenshot: { type: 'boolean' }, identityRef: { type: 'string' },
			accept: { type: 'boolean' }, promptText: { type: 'string' },
			cursor: { type: 'integer' }, limit: { type: 'integer' }, directory: { type: 'string' }
		},
		output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } }, render: (_args, value) => [{ type: 'text', text: value.ok ? value.text : value.error }] },
		async execute(args, exec) {
			const scope = browserScopeOf(exec);
			if (scope.error) return { ok: false, error: scope.error };
			const isProject = scope.scenario === 'project';
			let begun;
			try {
				const action = String(args.action || '');
				const targetAction = ['open', 'act'].includes(action);
				let browser = projectBrowsers.get(scope.session.id);
				const identityRef = String(args.identityRef ?? browser?.identityRef ?? '').trim();
				if (targetAction) {
					const identity = resolveTaskIdentity(scope.store, scope.session.id, identityRef);
					const identityReason = identityDenial(identity, { explicit: !!identityRef });
					if (identityReason) throw new Error(identityReason);
					if (exec.signal?.aborted) throw new Error('浏览器动作已取消');
					let denied;
					if (isProject) {
						if (scope.run.state !== 'running') throw new Error('项目运行当前不可派发浏览器动作');
						const checkId = String(args.checkId || scope.run.currentCheckId
							|| projectExecutableChecks(scope.store, scope.session.id, scope.run.runId)[0]?.checkId || '');
						if (!checkId) throw new Error('当前没有可执行的案例检查；程序不会要求调用登记工具');
						denied = taskExecutionGuard(scope.store, scope.session.id, 'recorded-project-execution', Date.now(), {
							args: { url: args.url || '' },
							onReserve: () => { begun = beginProjectAction(scope.store, scope.session.id, scope.run.runId, checkId, {
								actionId: exec.callId,
								identityRef, identityRevision: taskIdentityRevision(identity), controlRev: scope.run.controlRev,
								scopeFingerprint: crypto.createHash('sha256').update(JSON.stringify([action, args.actType || '', args.url || '', args.selector || '', args.text || '', args.value || '', identityRef])).digest('hex'),
							}); },
						});
					} else {
						denied = taskExecutionGuard(scope.store, scope.session.id, 'recorded-http-execution', Date.now(), {
							args: { url: args.url || '' },
							reserve: false,
						});
					}
					if (denied) throw new Error(denied);
				}
				if (browser && browser.identityRef !== identityRef) {
					await browser.close();
					projectBrowsers.delete(scope.session.id);
					browser = null;
				}
				if (action === 'close') {
					if (browser) { await browser.close(); projectBrowsers.delete(scope.session.id); }
					return { ok: true, text: '浏览器会话已关闭' };
				}
				if (!browser) {
					if (!targetAction) throw new Error('请先打开浏览器页面，再读取已有观察或请求');
					browser = await startBrowserSession({
						identity: scope.session.id, identityRef,
						requestGuard: isProject ? projectBrowserGuardOf(scope, identityRef) : freeBrowserGuardOf(scope, identityRef),
						pacingSessionId: scope.session.id,
					});
					projectBrowsers.set(scope.session.id, browser);
				}
				try {
					let result;
					if (action === 'open') result = await browser.open(String(args.url || ''));
					else if (action === 'act') result = await browser.act({ type: args.actType, url: args.url, selector: args.selector, text: args.text, value: args.value, files: args.files, directory: args.directory, accept: args.accept, promptText: args.promptText });
					else if (action === 'observe') result = await browser.observe({ selector: args.selector, screenshot: args.screenshot === true });
					else if (action === 'requests') result = browser.listRequestsPage({ cursor: args.cursor, limit: args.limit });
					else if (action === 'request-detail') result = await browser.requestDetail(String(args.requestId || ''));
					else throw new Error('未知的浏览器操作：' + action);
					if (action === 'open') {
						const page = redactValue(result);
						const observationRef = isProject
							? saveProjectBrowserObservation(scope.store, scope.session.id, scope.run.runId, begun.action.actionId, result)
							: saveFreeBrowserRecord(scope.store, scope.session.id, 'browser-observation', '浏览器页面观察', result);
						return { ok: true, text: JSON.stringify({ title: page.title, url: page.url, executionId: begun?.action?.actionId || null, observationRef }), page, actionId: begun?.action?.actionId || null, observationRef };
					}
					if (action === 'act') {
						if (result.state === 'failed') {
							if (isProject) await finishProjectAction(scope.store, scope.session.id, scope.run.runId, begun?.action?.actionId, {
								executionState: 'failed', error: result.error || 'browser-action-failed',
							});
							return { ok: false, error: result.error || '浏览器动作失败', result, actionId: begun?.action?.actionId || null };
						}
						let attachmentRef = '';
						if (result.completed === true && result.file) {
							try {
								const bytes = fs.readFileSync(result.file);
								const digest = crypto.createHash('sha256').update(bytes).digest('hex');
								attachmentRef = 'project-attachment-' + digest;
								const material = {
									id: attachmentRef, kind: 'download', displayName: result.filename || path.basename(result.file),
									digest, bytes: bytes.length, originalBase64: bytes.toString('base64'),
									relativeRef: 'materials/' + attachmentRef, indexedAt: new Date().toISOString(),
								};
								scope.store.db.prepare('INSERT INTO business_materials(session_id,id,source_url,digest,record) VALUES(?,?,?,?,?) '
									+ 'ON CONFLICT(session_id,id) DO UPDATE SET record=excluded.record,digest=excluded.digest')
									.run(scope.session.id, attachmentRef, 'https://project-attachment.invalid/' + digest,
										digest, JSON.stringify(material));
								result = { ...result, attachmentRef };
							} catch (error) {
								result = { ...result, state: 'failed', completed: false, error: 'download-file-unreadable: ' + redactText(error.message) };
							}
						}
						if (isProject) await finishProjectAction(scope.store, scope.session.id, scope.run.runId, begun?.action?.actionId, {
							executionState: result.state === 'failed' ? 'failed' : 'completed',
							error: result.state === 'failed' ? result.error : undefined,
							attachmentRef,
						});
						const actionRef = isProject ? begun?.action?.actionId || null
							: saveFreeBrowserRecord(scope.store, scope.session.id, 'browser-action', '浏览器操作', {
								action, actType: args.actType || '', selector: args.selector || '', result,
							});
						const safeResult = redactValue(result);
						return { ok: result.state !== 'failed', text: JSON.stringify(safeResult), ...(result.state === 'failed' ? { error: result.error } : {}), result: safeResult, actionId: actionRef };
					}
					if (action === 'observe' && (!isProject || scope.run.state === 'running')) {
						const checkId = isProject ? String(args.checkId || scope.run.currentCheckId || '') : '';
						if (isProject && checkId) {
							begun = beginProjectAction(scope.store, scope.session.id, scope.run.runId, checkId, {
								actionId: exec.callId, controlRev: scope.run.controlRev, identityRef,
								identityRevision: taskIdentityRevision(resolveTaskIdentity(scope.store, scope.session.id, identityRef)),
							});
							const observationRef = saveProjectBrowserObservation(scope.store, scope.session.id, scope.run.runId, begun.action.actionId, result);
							const page = redactValue(result);
							return { ok: true, text: JSON.stringify(page), page, actionId: begun.action.actionId, observationRef };
						}
						if (!isProject) {
							const observationRef = saveFreeBrowserRecord(scope.store, scope.session.id, 'browser-observation', '浏览器页面观察', result);
							const page = redactValue(result);
							return { ok: true, text: JSON.stringify(page), page, actionId: null, observationRef };
						}
					}
					const safeResult = redactValue(result);
					return { ok: true, text: action === 'request-detail' ? String(safeResult.responseBody || '').slice(0, 2000) : JSON.stringify(safeResult), [action === 'request-detail' ? 'request' : action === 'observe' ? 'page' : 'requests']: safeResult };
				} catch (error) {
					if (begun && isProject) {
						const sideEffectUnknown = action === 'act' && ['click', 'type', 'select', 'upload', 'dialog'].includes(String(args.actType || ''));
						await finishProjectAction(scope.store, scope.session.id, scope.run.runId, begun.action.actionId, {
							executionState: sideEffectUnknown ? 'unknown' : 'failed', error: redactText(error.message), sideEffectUnknown,
						});
					}
					throw error;
				}
				} catch (error) {
					if (begun && isProject) {
						const pending = listProjectActions(scope.store, scope.session.id, scope.run.runId).find(item => item.actionId === begun.action.actionId);
						if (['queued', 'dispatched'].includes(pending?.executionState))
							finishProjectAction(scope.store, scope.session.id, scope.run.runId, begun.action.actionId, { executionState: 'failed', error: redactText(error.message) });
					}
					return { ok: false, error: redactText(error.message) };
				}
		}
	}));
	ctx.tools.register(defineTool({
		name: 'project_request',
		description: '项目 HTTP 请求，自动绑定检查与范围。',
		parameters: {
			method: { type: 'string' }, url: { type: 'string', required: true },
			headers: { type: 'object', additionalProperties: true }, body: { type: 'string' },
			identityRef: { type: 'string', description: '要使用的已绑定身份；与 authContext 二选一。' },
			authContext: { type: 'string' }, authSource: { type: 'string', enum: ['request', 'account'], description: '认证冲突时使用原请求或账号' },
			timeoutMs: { type: 'integer' }, checkId: { type: 'string' }
		},
		output: { schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } }, render: (_args, value) => [{ type: 'text', text: value.ok ? value.text : value.error }] },
		async execute(args, exec) {
			const scope = projectScopeOf(exec);
			if (scope.error) return { ok: false, error: scope.error };
			try {
				const checkId = String(args.checkId || scope.run.currentCheckId || projectExecutableChecks(scope.store, scope.session.id, scope.run.runId)[0]?.checkId || '');
				if (!checkId) throw new Error('请先用 project_check 选择当前检查');
        const result = await executeProjectHttp(scope.store, scope.session.id, scope.run.runId, checkId,
          { ...args, callId: exec.callId }, exec.signal);
				return { ok: true, text: result.summary, ...result };
			} catch (error) { return { ok: false, error: redactText(error.message) }; }
		}
	}));
	//#endregion
	ctx.tools.register(defineTool({
		name: 'redteam_delivery',
		description: '导出已复核成果、复现材料与脱敏证据。',
		parameters: {},
		output: {
			schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
			render: (_args, value) => [{ type: 'text', text: value.ok ? `交付包：${value.path}；有效漏洞 ${value.confirmedFindings}，检查 ${value.checkedCount}，待补齐 ${value.incompleteRecords}` : value.error }]
		},
		async execute(_args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session || session.mode !== 'pentest') return Promise.resolve({ ok: false, error: '仅当前Saker 会话可生成交付包' });
			try {
				const readId = purposeReadSessionId(theStore(), session);
				let cwd = await ensureWorkingDirectory(ctx, exec.agent, exec.signal);
				if (typeof cwd !== 'string' || !cwd) throw new Error('会话工作目录缺失');
				if (cwd.startsWith('file:')) cwd = fileURLToPath(cwd);
				if (!path.isAbsolute(cwd)) throw new Error('会话工作目录必须为绝对路径');
				cwd = fs.realpathSync(cwd);
				const bundle = buildDeliveryFiles(attachFindingSourceKinds(theStore(), readId,
					allFindings(theStore(), readId, 'pentest')), readChecks(theStore(), readId),
					listOrdinaryReports(theStore(), readId, { limit: 50 }));
				const target = path.join(cwd, 'saker-delivery-' + crypto.randomUUID() + '.zip');
				fs.writeFileSync(target, zipDelivery(bundle.files), { flag: 'wx' });
				return Promise.resolve({ ok: true, path: target, confirmedFindings: bundle.confirmedFindings, incompleteRecords: bundle.incompleteRecords, checkedCount: bundle.checkedCount });
			} catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
		}
	}));
	ctx.tools.register(defineTool({
		name: 'redteam_checks',
		description: '保存或读取本会话检查。',
		parameters: { records: { type: 'string', description: '省略读取；JSON数组，状态见README。' } },
		output: {
			schema: { type: 'object', additionalProperties: true, properties: { ok: { type: 'boolean', required: true } } },
			render: (_args, value) => [{ type: 'text', text: value.ok ? value.text : value.error }]
		},
		execute(args, exec) {
			const session = sessionOf(ctx, exec);
			if (!session || session.mode !== 'pentest') return Promise.resolve({ ok: false, error: '仅当前Saker 会话可读写检查记录' });
			try {
				const readId = purposeReadSessionId(theStore(), session);
				const rows = args.records === undefined ? readChecks(theStore(), readId) : saveChecks(theStore(), session.id, JSON.parse(args.records));
				return Promise.resolve({ ok: true, rows, text: renderCheckedTsv(rows) });
			} catch (error) { return Promise.resolve({ ok: false, error: error.message }); }
		}
	}));
	const trustedHosts = () => {
		try { return ctx.webRuntime?.trustedHosts ?? []; } catch { return []; }
	};
	const registerWebRoute = (webCtx) => {
		const webServer = webCtx?.webServer ?? ctx.get?.('webServer') ?? ctx.webServer;
		if (!webServer?.register) return;
		ctx.effect(() => webServer.register({
		kind: "prefix",
		path: ROUTE_PATH,
		handler: async (req, res) => {
			// 统一返回契约（v6 第 9.3 节）：旧字段保持兼容，另补 data / revision / requestId。
			const requestId = "rtr-" + crypto.randomUUID();
			const send = (code, body) => {
				const payload = contractEnvelope(body, requestId);
				const text = JSON.stringify(payload);
				res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
				res.end(text);
			};
			if (!isTrustedRequest(req, trustedHosts())) { send(403, { ok: false, code: "route-untrusted-host", error: "请求来源不是受信主机", hint: recoverableHint("route-untrusted-host") }); return; }
			let csrfPath = "";
			try { csrfPath = new URL(req.url ?? "/", "http://x").pathname; } catch { csrfPath = ""; }
			if (req.method === "GET" && csrfPath === ROUTE_PATH + "/csrf") { send(200, { token: CSRF_TOKEN }); return; }
			if (req.method !== "POST") { send(405, { ok: false, code: "route-method-not-allowed", error: "只接受 POST", hint: recoverableHint("route-method-not-allowed") }); return; }
			if (!checkCsrf(req, CSRF_TOKEN)) { send(403, { ok: false, code: "route-csrf", error: "csrf token missing or invalid", hint: recoverableHint("route-csrf") }); return; }
			let endpoint = "";
			try { endpoint = decodeURIComponent(new URL(req.url ?? "/", "http://x").pathname.slice(ROUTE_PATH.length)).replace(/^\/+/, ""); } catch { endpoint = ""; }
			if (endpoint === "") { send(404, { ok: false, code: "route-endpoint-missing", error: "not found", hint: recoverableHint("route-endpoint-missing") }); return; }
			try {
				const raw = await readBody(req);
				const payload = raw === "" ? {} : JSON.parse(raw);
				const result = await dispatch(ctx, theStore(), endpoint, payload);
				send(200, result);
			} catch (e) {
				// 版本冲突用 409（v6 第 9.3 节「版本冲突 409 语义」）：模板 CAS、任务策略 CAS、
				// 工作租约被别人持有都属于"现状和你手上的版本对不上"，客户端要能据此刷新重试，
				// 而不是当成普通的参数错误。其余业务错误仍是 400。
				const code = e?.code === undefined ? "" : String(e.code);
				const status = /-conflict$/.test(code) || /_CONFLICT$/.test(code) || code === "work-lease-held" ? 409 : 400;
				send(status, { ok: false, ...(code ? { code } : {}), error: e?.message ?? String(e),
					hint: recoverableHint(code), ...(e?.details ? { details: e.details } : {}) });
			}
		}
		}), "dsh-redteam-results: web route");
	};
	if (typeof ctx.inject === 'function') ctx.inject(['webServer'], registerWebRoute);
	else registerWebRoute(ctx);
	// 卸载时释放 atlas 互链句柄——否则 Windows 上库文件被占，插件重装/库迁移会失败。
	//#endregion
}

export { MODES, MODE_LABELS, SEVERITIES, STATUSES, EVIDENCE_LEVELS, ROUTE_PATH, apply, inject, name, openStore };

//#endregion
