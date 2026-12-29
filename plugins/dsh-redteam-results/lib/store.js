// dsh-redteam-results store — SQLite 数据层（node:sqlite DatabaseSync，同步 API）。
//
// 单库 ~/.dsh/redteam-results/results.db：
//   findings 表以 (session_id, id) 为主键，所有读写恒带 session_id + mode 双键——
//   模式隔离由存储层强制（渗透成果物理上进不了代审的行，反之亦然）；
//   session_meta 表存会话级任务元数据（审计对象/渗透范围、版本、scope）。
// 测试注入 ":memory:"。

import fs, { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PROOF_KINDS, normalizeReproduction, findingDeliveryState, outcomeSummary } from './delivery.js';
import { METHOD_PACKAGE_SCHEMA } from './method-packages.js';
import { METHOD_CLASSIFICATION_SCHEMA } from './method-classification.js';
import { RESEARCH_SCHEMA } from './research.js';
import { EXECUTION_RECEIPT_SCHEMA } from './execution-receipts.js';
import { migrateExecutionReceiptIndex } from './execution-receipt-index.js';
import { FINDING_EVIDENCE_REVIEW_SCHEMA } from './finding-evidence-reviews.js';
import { FINDING_PRESENTATION_SCHEMA, writeFindingMeta, readFindingMeta } from './finding-presentation-store.js';
import { normalizeSourceKind } from './finding-presentation.js';
import { FINDING_BATCH_SCHEMA } from './finding-batch.js';
import { FINDING_NOTES_SCHEMA } from './finding-notes.js';
import { attachDeliveryEvidence } from './delivery-evidence.js';
import { EFFECT_VERIFICATION_SCHEMA } from './effect-verifications.js';
import { EFFECT_JOB_SCHEMA } from './effect-jobs.js';
import { SITE_WORKER_SCHEMA } from './site-workers.js';
import { PLANNER_WORKER_SCHEMA } from './planner.js';
import { BUSINESS_MATERIAL_SCHEMA } from './business-materials.js';
import { IMPACT_REVIEW_SCHEMA } from './impact-reviews.js';
import { TASK_COST_SCHEMA } from './task-cost.js';
import { CHAT_SETUP_SCHEMA } from './chat-setup.js';
import { ACCOUNTS_SCHEMA } from './accounts.js';
import { PROMPT_LIBRARY_SCHEMA } from './prompt-store.js';
import { WORK_LEASE_SCHEMA } from './work-lease.js';
import { WORKER_ADMISSION_SCHEMA } from './worker-admission.js';
import { MODEL_BUDGET_SCHEMA, MODEL_SERVICE_SCHEMA } from './model-budget.js';
import { RETEST_SCHEMA, requireCurrentRepairRetest } from './retest.js';
import { MATERIAL_READS_SCHEMA, MATERIAL_VIEWS_SCHEMA } from './material-reads.js';
import { INTERACTION_RECORD_SCHEMA } from './server-side-access.js';
import { BROWSER_RECEIPT_SCHEMA } from './browser-execution.js';
import { ROLE_ORCHESTRATION_SCHEMA } from './role-orchestration.js';
import { WORKBENCH_SCHEMA } from './workbench-schema.js';
import { PRODUCT_DOCUMENT_SCHEMA } from './product-documents.js';
import { ANALYSIS_METHOD_SCHEMA } from './analysis-methods.js';
import { CATALOG_CASE_SCHEMA } from './catalog-cases.js';
import { resumePendingPurgeFiles } from './purge-files.js';
import {
	backfillRoundAttributions, backfillRoundObjectIndexes, installRoundAttributionTriggers,
	repairRoundScopeAssociations,
} from './round-attribution.js';

const SEVERITIES = ["critical", "high", "medium", "low"];
const STATUSES = ["pending", "code-reviewed", "suspect", "verified", "false-positive", "fixed"];
/**
 * 登记（registerFinding）能接受的状态——**工具 schema 必须用它，不能用完整词表**。
 *
 * 为什么单独一份（2026-09-25 真机会话实测）：`verified` 在登记时被**无条件**拒绝
 * （它是「独立复核完成」的终态，须先登记 pending，再用 update/mark 同一次给出
 * secondRating + secondRatingNote）；但登记工具的 `status` 枚举当时透传了完整 STATUSES，
 * 于是 schema 里明摆着一个永远登不上的值——模型按 schema 选它必被拒，属于「schema 说谎」。
 * `fixed` 保留在枚举里：它在 redteam 台账模式下登记即合法（fixed=已路由），
 * 其余模式由实现按模式拒绝并给出可执行提示。
 */
const REGISTER_STATUSES = STATUSES.filter((s) => s !== "verified");
/** 分模式状态子集：漏洞生命周期词表=发现型（渗透/代审/应急）；
 *  产物型模式用各自本体词——免杀=在验/过检/被检出、CTF=未解/卡点/已解、二进制=分析中/疑似/已定论。
 *  verified 语义通用（各模式的"验证类终态"），verifiedAt 落库逻辑不变。 */
const MODE_STATUSES = {
	default: STATUSES,
	/** redteam light 通用模式=台账板式：fixed 语义为「已路由」（路由是收口的替代路径，
	 *  非「已修复」终态）——无「先 verified」前置；code-reviewed 不在台账词表。 */
	redteam: ["pending", "verified", "false-positive", "fixed"],
	/** attack-defense=战果清单（assets 板式）：fixed=已交付（须先 verified）；code-reviewed 不在战果词表。 */
	"attack-defense": ["pending", "verified", "false-positive", "fixed"],
	/** cloud-security=攻击路径板式（cloudpath）：fixed=已修复（须先 verified）；code-reviewed 不在路径词表。 */
	"cloud-security": ["pending", "verified", "false-positive", "fixed"],
	"av-evasion": ["pending", "verified", "detected"],
	"ctf-solver": ["pending", "stuck", "verified"],
	"binary-analysis": ["pending", "suspect", "verified"]
	};
const ALL_STATUSES = Array.from(new Set([].concat(...Object.values(MODE_STATUSES))));
/** fixed=「已修复/已处置」语义的模式：这些模式标记 fixed 必须有「本次未复现」的复测记录（第 9.2 节）。
 *  attack-defense（已交付）、redteam（已路由）等语义不同，不适用。 */
const REPAIR_FIXED_MODES = new Set(["pentest", "code-audit", "cloud-security", "incident-response"]);
const statusesOf = (mode) => MODE_STATUSES[mode] ?? STATUSES;
/** 证据等级四档（自高到低）：impact 影响已证（数据实际获取/业务动作实际达成）＞ confirmed 可复现（对照三件套齐）＞ partial 部分证据（工具输出/间接推断）＞ unknown 未知。 */
const EVIDENCE_LEVELS = ["impact", "confirmed", "partial", "unknown"];
const SOURCE_ORIGINS = ["manual", "scan-confirmed", "scan-false-positive"];
/** 二次评级词表：由复核者独立给出，**不复用首次 severity 的结论**。
 *  info=未能复现所声称的影响（保留记录但降为最低档，避免"疑似"混进结论）。 */
const SECOND_RATINGS = ["critical", "high", "medium", "low", "info"];
/** 严重度刻度（数字越大越严重）：用于比对两次评级。info 低于 low。 */
const RATING_SCALE = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };
/** 二次评级依据的最低字数——低于此视为"走流程"，判定不成立。 */
// Presence and concrete meaning are validated semantically; a fixed character
// count neither proves independent review nor fits every source/business issue.
const SECOND_REVIEW_MIN_NOTE = 1;
const DEFAULT_PAGE_SIZE = 10;
const MODES = ["pentest", "code-audit", "ctf-solver"];

// Build after module initialization: execution/policy/store references form a cycle.
function schema() { return `
${METHOD_PACKAGE_SCHEMA}
${METHOD_CLASSIFICATION_SCHEMA}
${RESEARCH_SCHEMA}
${EXECUTION_RECEIPT_SCHEMA}
${FINDING_EVIDENCE_REVIEW_SCHEMA}
${FINDING_PRESENTATION_SCHEMA}
${FINDING_BATCH_SCHEMA}
${FINDING_NOTES_SCHEMA}
${EFFECT_VERIFICATION_SCHEMA}
${EFFECT_JOB_SCHEMA}
${SITE_WORKER_SCHEMA}
${PLANNER_WORKER_SCHEMA}
${BUSINESS_MATERIAL_SCHEMA}
${IMPACT_REVIEW_SCHEMA}
${TASK_COST_SCHEMA}
${CHAT_SETUP_SCHEMA}
${ACCOUNTS_SCHEMA}
${PROMPT_LIBRARY_SCHEMA}
${WORK_LEASE_SCHEMA}
${WORKER_ADMISSION_SCHEMA}
${MODEL_BUDGET_SCHEMA}
${MODEL_SERVICE_SCHEMA}
${RETEST_SCHEMA}
${MATERIAL_READS_SCHEMA}
${MATERIAL_VIEWS_SCHEMA}
${INTERACTION_RECORD_SCHEMA}
${BROWSER_RECEIPT_SCHEMA}
${ROLE_ORCHESTRATION_SCHEMA}
${WORKBENCH_SCHEMA}
${PRODUCT_DOCUMENT_SCHEMA}
${ANALYSIS_METHOD_SCHEMA}
${CATALOG_CASE_SCHEMA}
CREATE TABLE IF NOT EXISTS task_rounds (
 session_id TEXT NOT NULL, started_at INTEGER NOT NULL, record TEXT NOT NULL,
 PRIMARY KEY(session_id,started_at)
);
CREATE TABLE IF NOT EXISTS findings (
	session_id TEXT NOT NULL,
	id         TEXT NOT NULL,
	seq        INTEGER NOT NULL,
	mode       TEXT NOT NULL,
	title      TEXT NOT NULL,
	severity   TEXT NOT NULL,
	status     TEXT NOT NULL,
	evidence_level TEXT NOT NULL,
	type       TEXT NOT NULL DEFAULT '',
	target     TEXT NOT NULL DEFAULT '',
	summary    TEXT NOT NULL DEFAULT '',
	description TEXT NOT NULL DEFAULT '',
	poc        TEXT NOT NULL DEFAULT '',
	chain      TEXT NOT NULL DEFAULT '',
	evidence   TEXT NOT NULL DEFAULT '',
	fix        TEXT NOT NULL DEFAULT '',
	verify_note TEXT NOT NULL DEFAULT '',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	verified_at TEXT NOT NULL DEFAULT '',
	baseline   TEXT NOT NULL DEFAULT '',
	diff_evidence TEXT NOT NULL DEFAULT '',
	marker_echo TEXT NOT NULL DEFAULT '',
	impact     TEXT NOT NULL DEFAULT '',
	cvss       TEXT NOT NULL DEFAULT '',
	retest_note TEXT NOT NULL DEFAULT '',
	retest_at  TEXT NOT NULL DEFAULT '',
	request_pkt TEXT NOT NULL DEFAULT '',
	response_pkt TEXT NOT NULL DEFAULT '',
	snippet_entry TEXT NOT NULL DEFAULT '',
	snippet_sink TEXT NOT NULL DEFAULT '',
	chain_tracer TEXT NOT NULL DEFAULT '',
	chain_verdict TEXT NOT NULL DEFAULT '',
	cwe        TEXT NOT NULL DEFAULT '',
	patch      TEXT NOT NULL DEFAULT '',
	source_origin TEXT NOT NULL DEFAULT '',
	sample_hash TEXT NOT NULL DEFAULT '',
	family    TEXT NOT NULL DEFAULT '',
	packer    TEXT NOT NULL DEFAULT '',
	iocs      TEXT NOT NULL DEFAULT '',
	detection_rule TEXT NOT NULL DEFAULT '',
	timeline_at  TEXT NOT NULL DEFAULT '',
	entry       TEXT NOT NULL DEFAULT '',
	identity    TEXT NOT NULL DEFAULT '',
	permission  TEXT NOT NULL DEFAULT '',
	resource    TEXT NOT NULL DEFAULT '',
	audit_mode  TEXT NOT NULL DEFAULT '',
	second_rating TEXT NOT NULL DEFAULT '',
	second_rating_note TEXT NOT NULL DEFAULT '',
	proof_kind TEXT NOT NULL DEFAULT '',
	reproduction TEXT NOT NULL DEFAULT '',
	evidence_refs TEXT NOT NULL DEFAULT '[]',
	PRIMARY KEY (session_id, id)
);
CREATE INDEX IF NOT EXISTS idx_findings_session_mode ON findings(session_id, mode, seq);
CREATE TABLE IF NOT EXISTS checked_items (
 session_id TEXT NOT NULL,
 context_key TEXT NOT NULL,
 record TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 PRIMARY KEY (session_id, context_key)
);
CREATE TABLE IF NOT EXISTS checked_legacy_migrations (
 session_id TEXT NOT NULL,
 context_key TEXT NOT NULL,
 state TEXT NOT NULL,
 round_id TEXT NOT NULL DEFAULT '',
 detail TEXT NOT NULL DEFAULT '',
 migrated_at TEXT NOT NULL,
 PRIMARY KEY(session_id, context_key)
);
CREATE TABLE IF NOT EXISTS checked_round_items (
 session_id TEXT NOT NULL,
 round_id TEXT NOT NULL,
 context_key TEXT NOT NULL,
 revision INTEGER NOT NULL,
 record TEXT NOT NULL,
 attribution TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 PRIMARY KEY (session_id, round_id, context_key)
);
CREATE INDEX IF NOT EXISTS idx_checked_round_items_scope
 ON checked_round_items(session_id, round_id, context_key);
CREATE TABLE IF NOT EXISTS checked_round_revisions (
 session_id TEXT NOT NULL,
 round_id TEXT NOT NULL,
 context_key TEXT NOT NULL,
 revision INTEGER NOT NULL,
 record TEXT NOT NULL,
 attribution TEXT NOT NULL DEFAULT '',
 created_at TEXT NOT NULL,
 PRIMARY KEY (session_id, round_id, context_key, revision)
);
CREATE INDEX IF NOT EXISTS idx_checked_round_revisions_scope
 ON checked_round_revisions(session_id, round_id, context_key, revision);
CREATE TABLE IF NOT EXISTS task_context (
 session_id TEXT NOT NULL PRIMARY KEY,
 record TEXT NOT NULL,
 updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_policy (
 session_id TEXT NOT NULL PRIMARY KEY,
 parent_session TEXT NOT NULL DEFAULT '',
 task_kind TEXT NOT NULL DEFAULT '',
 record TEXT NOT NULL,
 updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_choice (
 session_id TEXT NOT NULL PRIMARY KEY,
 mode TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_flow_choice (
 session_id TEXT NOT NULL PRIMARY KEY,
 record TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_settings_meta (
 session_id TEXT NOT NULL PRIMARY KEY,
 root_session_id TEXT NOT NULL DEFAULT '',
 revision INTEGER NOT NULL DEFAULT 0,
 round_sequence INTEGER NOT NULL DEFAULT 0,
 knowledge_revision INTEGER NOT NULL DEFAULT 0,
 knowledge_enabled INTEGER NOT NULL DEFAULT 0,
 reference_strategy TEXT NOT NULL DEFAULT 'web-first',
 knowledge_state TEXT NOT NULL DEFAULT '',
 knowledge_source TEXT NOT NULL DEFAULT '',
 knowledge_schema_version INTEGER NOT NULL DEFAULT 0,
 schema_version INTEGER NOT NULL DEFAULT 1,
 updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_settings_requests (
 session_id TEXT NOT NULL,
 request_id TEXT NOT NULL,
 payload_digest TEXT NOT NULL,
 result TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 PRIMARY KEY(session_id,request_id)
);
CREATE INDEX IF NOT EXISTS idx_task_settings_requests_age
 ON task_settings_requests(session_id,created_at);
CREATE TABLE IF NOT EXISTS knowledge_access_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT,
 session_id TEXT NOT NULL,
 channel TEXT NOT NULL,
 kind TEXT NOT NULL,
 outcome TEXT NOT NULL,
 at INTEGER NOT NULL,
 detail TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_knowledge_access_session
 ON knowledge_access_events(session_id,at);
CREATE TABLE IF NOT EXISTS knowledge_curations (
 request_id TEXT PRIMARY KEY,
 root_session TEXT NOT NULL,
 project_key TEXT NOT NULL,
 source_key TEXT NOT NULL,
 source_digest TEXT NOT NULL,
 intent_key TEXT NOT NULL DEFAULT '',
 retry_of TEXT NOT NULL DEFAULT '',
 model_snapshot TEXT NOT NULL,
 state TEXT NOT NULL,
 edit_revision INTEGER NOT NULL DEFAULT 0,
 selected_text TEXT NOT NULL DEFAULT '',
 evidence_text TEXT NOT NULL DEFAULT '',
 draft_title TEXT NOT NULL DEFAULT '',
 draft_body TEXT NOT NULL DEFAULT '',
 draft_conditions TEXT NOT NULL DEFAULT '',
 draft_sources TEXT NOT NULL DEFAULT '',
 draft_product TEXT NOT NULL DEFAULT '',
 draft_version TEXT NOT NULL DEFAULT '',
 draft_applicability TEXT NOT NULL DEFAULT 'unknown',
 entry_id TEXT NOT NULL DEFAULT '',
 usage TEXT NOT NULL DEFAULT '{}',
 wire_attempts INTEGER NOT NULL DEFAULT 0,
 error TEXT NOT NULL DEFAULT '',
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_knowledge_curations_session
 ON knowledge_curations(root_session,updated_at);
CREATE TABLE IF NOT EXISTS scene_contexts (
 session_id TEXT NOT NULL PRIMARY KEY,
 scene_id TEXT NOT NULL,
 preset_id TEXT NOT NULL,
 revision INTEGER NOT NULL,
 record TEXT NOT NULL,
 updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS competition_challenges (
 session_id TEXT NOT NULL, challenge_id TEXT NOT NULL, state TEXT NOT NULL,
 revision INTEGER NOT NULL, record TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id,challenge_id)
);
CREATE TABLE IF NOT EXISTS competition_answers (
 session_id TEXT NOT NULL, challenge_id TEXT NOT NULL, answer_id TEXT NOT NULL,
 record TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id,challenge_id,answer_id)
);
CREATE TABLE IF NOT EXISTS competition_executions (
 session_id TEXT NOT NULL, challenge_id TEXT NOT NULL, execution_id TEXT NOT NULL,
 state TEXT NOT NULL, record TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id,challenge_id,execution_id)
);
CREATE INDEX IF NOT EXISTS idx_competition_executions_state
 ON competition_executions(session_id,challenge_id,state);
CREATE TABLE IF NOT EXISTS competition_knowledge (
 session_id TEXT NOT NULL, source_id TEXT NOT NULL, revision INTEGER NOT NULL,
 record TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id,source_id,revision)
);
CREATE TABLE IF NOT EXISTS task_module_choices (
 session_id TEXT NOT NULL PRIMARY KEY, record TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_policy_events (
 id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, revision INTEGER NOT NULL,
 kind TEXT NOT NULL, record TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_task_policy_events_session ON task_policy_events(session_id,id);
CREATE TABLE IF NOT EXISTS task_context_records (
 session_id TEXT NOT NULL,
 kind TEXT NOT NULL,
 record_id TEXT NOT NULL,
 version TEXT NOT NULL,
 record TEXT NOT NULL,
 PRIMARY KEY (session_id, kind, record_id, version)
);
CREATE TABLE IF NOT EXISTS counters (
	session_id TEXT NOT NULL,
	mode       TEXT NOT NULL,
	last_seq   INTEGER NOT NULL,
	PRIMARY KEY (session_id, mode)
);
CREATE TABLE IF NOT EXISTS session_meta (
	session_id TEXT NOT NULL PRIMARY KEY,
	target_label TEXT NOT NULL DEFAULT '',
	version    TEXT NOT NULL DEFAULT '',
	scope      TEXT NOT NULL DEFAULT '',
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_runs (
 session_id TEXT NOT NULL, run_id TEXT NOT NULL, state TEXT NOT NULL,
 control_rev INTEGER NOT NULL, record TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id, run_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_runs_active ON project_runs(session_id)
 WHERE state IN ('preparing','running','waiting','paused');
CREATE TABLE IF NOT EXISTS project_sources (
 session_id TEXT NOT NULL, source_id TEXT NOT NULL, source_revision TEXT NOT NULL,
 record TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id, source_id, source_revision)
);
CREATE TABLE IF NOT EXISTS project_checks (
 session_id TEXT NOT NULL, run_id TEXT NOT NULL, check_id TEXT NOT NULL, check_revision INTEGER NOT NULL,
 record TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id, run_id, check_id)
);
CREATE TABLE IF NOT EXISTS project_actions (
 session_id TEXT NOT NULL, run_id TEXT NOT NULL, action_id TEXT NOT NULL, state TEXT NOT NULL,
 record TEXT NOT NULL, updated_at TEXT NOT NULL,
 PRIMARY KEY(session_id, run_id, action_id)
);
CREATE INDEX IF NOT EXISTS idx_project_actions_state ON project_actions(session_id, run_id, state);
`; }

const COLS = "session_id,id,seq,mode,title,severity,status,evidence_level,type,target,summary,description,poc,chain,evidence,fix,verify_note,created_at,updated_at,verified_at,baseline,diff_evidence,marker_echo,impact,cvss,retest_note,retest_at,request_pkt,response_pkt,snippet_entry,snippet_sink,chain_tracer,chain_verdict,cwe,patch,source_origin,sample_hash,family,packer,iocs,detection_rule,timeline_at,entry,identity,permission,resource,audit_mode,second_rating,second_rating_note,proof_kind,reproduction,evidence_refs";
const N_COLS = COLS.split(",").length;

/** 存量库新列（逐列 ALTER，已存在则忽略）。 */
const MIGRATION_COLUMNS = [
	"baseline", "diff_evidence", "marker_echo", "impact", "cvss", "retest_note", "retest_at",
	"request_pkt", "response_pkt", "snippet_entry", "snippet_sink", "chain_tracer", "chain_verdict",
	"cwe", "patch", "source_origin", "chain", "sample_hash", "family", "packer", "iocs", "detection_rule", "timeline_at",
	"entry", "identity", "permission", "resource"

	, "audit_mode", "second_rating", "second_rating_note", "proof_kind", "reproduction", "evidence_refs"
];

/** 库结构版本。写入 `PRAGMA user_version`，供后续迁移按版本排序与回退。 */
export const SCHEMA_VERSION = 17;

/**
 * 库比本构建新时的拒绝错误。
 *
 * 为什么不"顺手把版本号写回去"：旧构建不认识新表/新列，覆盖 `user_version` 会抹掉
 * "这份数据来自更新版本"这条唯一线索 —— 之后新构建再打开时会把它当成旧库，
 * 按旧结构去读新语义的列。真正危险的不是读不懂，而是**读不懂还照写**。
 * 真正的数据回退（把新结构降回旧结构）会丢数据，所以这里明确选择"拒绝 + 说清怎么办"。
 */
export class SchemaTooNewError extends Error {
	constructor(dbPath, storedVersion, supportedVersion) {
		super(`数据库结构版本 ${storedVersion} 高于本构建支持的 ${supportedVersion}（${dbPath}）。`
			+ '这份数据由更新的 Saker 写过；请升级到相应版本再打开，不要用旧版本继续写入。'
			+ '若确认要放弃新数据，请先备份该文件再删除。');
		this.name = 'SchemaTooNewError';
		this.code = 'schema-too-new';
		this.dbPath = dbPath;
		this.storedVersion = storedVersion;
		this.supportedVersion = supportedVersion;
	}
}

/**
 * 逐列迁移：**只有"列已存在"可以忽略**，其它错误必须带上下文抛出。
 *
 * 2026-10-11 修：原来是 `catch { /* 列已存在 *\/ }` 吞掉一切 —— 磁盘满、库被锁、
 * 结构损坏都会静默跳过，留下一个"半迁移"的库，直到下次查询才以 `no such column` 炸开，
 * 而那时已经看不到真正的原因了。
 * @returns {'added'|'existing'}
 */
export function applyColumnMigration(db, table, column, declaration = "TEXT NOT NULL DEFAULT ''") {
	try {
		db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${declaration}`);
		return 'added';
	} catch (error) {
		const message = String(error?.message ?? error);
		if (/duplicate column name/i.test(message)) return 'existing';
		throw new Error(`${table} 迁移列 ${column} 失败：${message}`);
	}
}

/**
 * 旧 checked_items 的第一次归属整理。
 *
 * 旧版只有 session_id + context_key，不能只凭 updated_at 或当前轮猜归属。
 * 这里只迁移能由记录内明确 roundId 唯一证明归属的行；其余留在旧表，
 * 由 readChecks 继续显示为未归属；坏 JSON 单列为隔离异常。映射表让
 * 第二次打开、并发打开和故障回滚后都不会把同一行重复迁移或重复计数。
 */
function migrateLegacyCheckedRows(db) {
	const count = { confirmed: 0, unattributed: 0, isolated: 0, skipped: 0 };
	const rows = db.prepare('SELECT session_id,context_key,record,updated_at FROM checked_items ORDER BY session_id,context_key').all();
	const mapped = db.prepare('SELECT state,round_id FROM checked_legacy_migrations WHERE session_id=? AND context_key=?');
	const knownRounds = new Map();
	const roundsFor = sessionId => {
		if (knownRounds.has(sessionId)) return knownRounds.get(sessionId);
		const rounds = new Set();
		const policy = db.prepare("SELECT record FROM task_policy WHERE session_id=? AND parent_session=''").get(sessionId);
		if (policy?.record) {
			try {
				const startedAt = Number(JSON.parse(policy.record)?.startedAt);
				if (Number.isSafeInteger(startedAt) && startedAt > 0) rounds.add(sessionId + ':' + startedAt);
			} catch { /* a damaged policy cannot prove a round */ }
		}
		for (const row of db.prepare('SELECT started_at FROM task_rounds WHERE session_id=?').all(sessionId)) {
			const startedAt = Number(row.started_at);
			if (Number.isSafeInteger(startedAt) && startedAt > 0) rounds.add(sessionId + ':' + startedAt);
		}
		knownRounds.set(sessionId, rounds);
		return rounds;
	};
	const recordMigration = db.prepare(`INSERT INTO checked_legacy_migrations(
		session_id,context_key,state,round_id,detail,migrated_at
	) VALUES(?,?,?,?,?,?) ON CONFLICT(session_id,context_key) DO UPDATE SET
		state=excluded.state,round_id=excluded.round_id,detail=excluded.detail,migrated_at=excluded.migrated_at`);
	const insertRound = db.prepare(`INSERT OR IGNORE INTO checked_round_items(
		session_id,round_id,context_key,revision,record,attribution,created_at,updated_at
	) VALUES(?,?,?,?,?,?,?,?)`);
	const insertRevision = db.prepare(`INSERT OR IGNORE INTO checked_round_revisions(
		session_id,round_id,context_key,revision,record,attribution,created_at
	) VALUES(?,?,?,?,?,?,?)`);
	const now = new Date().toISOString();
	for (const row of rows) {
		if (mapped.get(row.session_id, row.context_key)) { count.skipped += 1; continue; }
		let record;
		try { record = JSON.parse(row.record); }
		catch {
			recordMigration.run(row.session_id, row.context_key, 'isolated', '', 'legacy-corrupt', now);
			count.isolated += 1;
			continue;
		}
		const explicit = String(record?.roundId || '').trim();
		const known = explicit && roundsFor(row.session_id).has(explicit);
		if (known) {
			const serialized = JSON.stringify(record);
			insertRound.run(row.session_id, explicit, row.context_key, 1, serialized,
				'legacy-explicit-round', row.updated_at || now, row.updated_at || now);
			insertRevision.run(row.session_id, explicit, row.context_key, 1, serialized,
				'legacy-explicit-round', row.updated_at || now);
			recordMigration.run(row.session_id, row.context_key, 'confirmed', explicit, 'explicit-round', now);
			count.confirmed += 1;
		} else {
			const detail = explicit ? 'conflicting-round-binding' : 'missing-round-binding';
			recordMigration.run(row.session_id, row.context_key, 'unattributed', '', detail, now);
			count.unattributed += 1;
		}
	}
	return count;
}

function readMergeConflictGate(dbPath) {
	if (!dbPath || dbPath === ':memory:') return null
	const statePath = path.join(path.dirname(dbPath), 'merge-conflicts.json')
	if (!fs.existsSync(statePath)) return null
	try {
		const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
		if (!Array.isArray(state?.unresolved)) {
			return {
				path: statePath, count: null,
				reason: '桌面合并冲突状态无法解析，已按只读保护数据库；请人工核对后处理',
			}
		}
		if (state.unresolved.length === 0) return null
		return {
			path: statePath, count: state.unresolved.length, unresolved: state.unresolved,
			reason: `存在 ${state.unresolved.length} 项未人工确认的桌面合并冲突，数据库已临时只读`,
		}
	} catch (error) {
		return {
			path: statePath, count: null,
			reason: `桌面合并冲突状态损坏（${String(error?.message || error)}），数据库已临时只读`,
		}
	}
}

/** 打开（或创建）库并预编译语句。dbPath 传 ":memory:" 供测试。 */
export function openStore(dbPath) {
	// node:sqlite 不会自动创建父目录——首次运行（~/.dsh/redteam-results 尚不存在）
	// 会直接抛 "unable to open database file"，这里与 attack-atlas 对齐补齐。
	if (dbPath !== ":memory:") mkdirSync(path.dirname(dbPath), { recursive: true });
	// 库文件坏了（不是 SQLite 格式）时的自愈：备份原文件再重建空库。
	// 为什么不能直接抛："file is not a database" 会让插件的**全部功能**不可用，
	// 而磁盘满/强杀/网盘回写/误改名都会造成这个问题。数据已经读不出来，
	// 能做的是**保住原文件**（改名备份，不删）并让插件继续可用；
	// 备份路径打到 stderr（只此一次），用户能据此找回或求助。
	function healCorruptDb(dbPath, force = false) {
		if (dbPath === ':memory:') return;
		let head = '';
		try { head = fs.readFileSync(dbPath).subarray(0, 16).toString("latin1"); } catch { return; }
		// 正常库头直接放行；0 字节文件是"还没写过的新库"，不是坏库。
		if (!force && (head === "" || head.startsWith("SQLite format 3"))) return;
		let bak = dbPath + ".corrupt-" + Date.now();
		let n = 1;
		while (fs.existsSync(bak)) bak = dbPath + ".corrupt-" + Date.now() + "-" + n++;   // 绝不覆盖已有备份
		try {
			fs.renameSync(dbPath, bak);
			// WAL/SHM 属于**已损坏的那个库**：留在原路径会被回放到新库上，导致新库也打不开。
			// 但它们是未落盘的增量、可能是唯一能找回的数据，**不能删**（v6 第 9.2 节要求保留原件）。
			// 做法：跟着主库一起改名到备份旁边（`<bak>-wal` / `<bak>-shm`），既不污染新库又保住原件。
			for (const ext of ["-wal", "-shm"]) {
				try { if (fs.existsSync(dbPath + ext)) fs.renameSync(dbPath + ext, bak + ext); } catch { /* 被占用：留给下次启动 */ }
			}
			console.error("[存储] 数据库文件不是 SQLite 格式，已备份为 " + bak + "（含 -wal/-shm）并重建空库（原数据可从此文件找回）");
		} catch (e) {
			// EBUSY 最常见：同进程内旧句柄还没释放（本插件缓存了 store）。
			// 这时**不硬来**：原样让调用方抛，用户看到的是真实原因（文件被占用），
			// 比"备份失败但装作没事"更诚实。
			console.error("[存储] 数据库文件损坏且无法备份：" + (e && e.message ? e.message : e) + "（文件被占用时请关闭其它 dsh 实例后重启）");
			throw e;
		}
	}

	function openDatabase() {
		const deadline = Date.now() + 5000;
		let waitMs = 10;
		for (;;) {
			let db;
			try {
				db = new DatabaseSync(dbPath);
				// node:sqlite 在构造时不读文件头，坏库错误要到首条 SQL 才出现。
				db.exec("PRAGMA busy_timeout = 5000;");
				db.exec("PRAGMA journal_mode = WAL;");
				return db;
			} catch (error) {
				try { db?.close(); } catch { /* 打开失败时可能没有可关闭的句柄 */ }
				const message = String(error?.message ?? error);
				// journal_mode 首次切换在多进程首开时可能仍报 LOCKED；短退避后重试，不误判坏库。
				if (/database is locked|database is busy|SQLITE_BUSY|SQLITE_LOCKED/i.test(message) && Date.now() < deadline) {
					Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
					waitMs = Math.min(250, waitMs * 2);
					continue;
				}
				// 只有 SQLite 明确判为 NOTADB 时才备份重建；普通 BUSY/LOCKED 必须原样抛出。
				if (!/not a database|SQLITE_NOTADB/i.test(message)) throw error;
				healCorruptDb(dbPath, true);
				db = new DatabaseSync(dbPath);
				db.exec("PRAGMA busy_timeout = 5000;");
				db.exec("PRAGMA journal_mode = WAL;");
				return db;
			}
		}
	}

	// 打开前先看文件头：非 SQLite 头（且非空）时立刻备份主库与 -wal/-shm 再重建。
	// 不能等到 openDatabase 报 NOTADB 才处理——SQLite 打开坏库时已经把 -wal/-shm 当垃圾删了，
	// 那时再"保留原件"已经晚了（v6 第 9.2 节要求保留原件）。
	healCorruptDb(dbPath);
	const db = openDatabase(); // busy_timeout/WAL 已就绪；首开会与其他实例竞争
	// 回退保护：**先读版本再动手**。库比本构建新时立刻拒绝，
	// 连 schema()/列迁移/版本戳都不做（原实现无条件写 user_version，会把新库抹成旧库）。
	const storedVersion = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
	if (storedVersion > SCHEMA_VERSION) {
		try { db.close(); } catch { /* 拒绝时关不掉不影响结论 */ }
		throw new SchemaTooNewError(dbPath, storedVersion, SCHEMA_VERSION);
	}
	let store = null
	try {
		db.exec('BEGIN IMMEDIATE')
		db.exec(schema())
		const receiptIndexMigration = migrateExecutionReceiptIndex(db, { inTransaction: true })
		applyColumnMigration(db, 'prompt_user_templates', 'archived', 'INTEGER NOT NULL DEFAULT 0')
		// Existing work leases predate owner liveness tracking. An expired lease
		// with an unknown owner must not be silently taken over by a second worker.
		applyColumnMigration(db, 'work_leases', 'owner_pid', 'INTEGER NOT NULL DEFAULT 0')
		applyColumnMigration(db, 'work_leases', 'owner_runtime', "TEXT NOT NULL DEFAULT ''")
		applyColumnMigration(db, 'saker_command_records', 'owner_pid', 'INTEGER NOT NULL DEFAULT 0')
		applyColumnMigration(db, 'saker_command_records', 'owner_runtime', "TEXT NOT NULL DEFAULT ''")
		applyColumnMigration(db, 'saker_command_records', 'expires_at', 'INTEGER NOT NULL DEFAULT 0')
		// Work identity, not site identity, is the worker uniqueness key. Existing
		// databases still carry UNIQUE(parent_session,site), so rebuild that one table
		// while preserving every row and its serialized record.
		const siteWorkerSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='site_workers'").get()?.sql ?? '')
		if (/UNIQUE\s*\(\s*parent_session\s*,\s*site\s*\)/i.test(siteWorkerSql)
			&& !/work_key/i.test(siteWorkerSql)) {
			try {
				db.exec('ALTER TABLE site_workers RENAME TO site_workers_workkey_legacy')
				db.exec(SITE_WORKER_SCHEMA)
				db.exec("INSERT INTO site_workers(parent_session,child_id,site,work_key,record) SELECT parent_session,child_id,site,COALESCE(json_extract(record,'$.workKey'),''),record FROM site_workers_workkey_legacy")
				db.exec('DROP TABLE site_workers_workkey_legacy')
			} catch (error) {
				throw new Error('site_workers 工作键迁移失败：' + String(error?.message || error))
			}
		}
		applyColumnMigration(db, 'task_policy', 'parent_session')
		applyColumnMigration(db, 'task_policy', 'task_kind')
		applyColumnMigration(db, 'task_settings_meta', 'knowledge_state')
		applyColumnMigration(db, 'task_settings_meta', 'knowledge_source')
		applyColumnMigration(db, 'task_settings_meta', 'knowledge_schema_version', 'INTEGER NOT NULL DEFAULT 0')
		applyColumnMigration(db, 'saker_finding_names', 'substantive', 'INTEGER NOT NULL DEFAULT 1')
		applyColumnMigration(db, 'saker_finding_names', 'subject_proof', "TEXT NOT NULL DEFAULT ''")
		applyColumnMigration(db, 'saker_finding_access', 'can_edit', 'INTEGER NOT NULL DEFAULT 1')
		applyColumnMigration(db, 'saker_finding_presentation_batches', 'input_hash')
		applyColumnMigration(db, 'saker_round_scopes', 'binding_source')
		applyColumnMigration(db, 'saker_round_scopes', 'label_source')
		applyColumnMigration(db, 'saker_round_scopes', 'binding_revision', 'INTEGER NOT NULL DEFAULT 0')
		applyColumnMigration(db, 'saker_round_scopes', 'label_revision', 'INTEGER NOT NULL DEFAULT 0')
		applyColumnMigration(db, 'saker_round_scopes', 'binding_command_id')
		applyColumnMigration(db, 'saker_round_scopes', 'label_command_id')
		applyColumnMigration(db, 'saker_round_scopes', 'snapshot_revision')
		applyColumnMigration(db, 'saker_round_objects', 'sort_at')
		applyColumnMigration(db, 'saker_round_objects', 'display_status')
		applyColumnMigration(db, 'saker_round_objects', 'display_mode')
		applyColumnMigration(db, 'saker_round_objects', 'display_severity')
		applyColumnMigration(db, 'saker_round_objects', 'search_text')
		applyColumnMigration(db, 'saker_round_objects', 'primary_text')
		applyColumnMigration(db, 'knowledge_curations', 'intent_key')
		applyColumnMigration(db, 'knowledge_curations', 'retry_of')
		db.exec("UPDATE task_policy SET parent_session=COALESCE(json_extract(record,'$.parentSession'),''), task_kind=CASE WHEN json_extract(record,'$.purposeTask')=1 THEN 'purpose' ELSE '' END WHERE json_valid(record) AND parent_session=''")
		db.exec('CREATE INDEX IF NOT EXISTS idx_task_policy_parent ON task_policy(parent_session,task_kind)')
		const migration = { added: 0, existing: 0 }
		for (const col of MIGRATION_COLUMNS) migration[applyColumnMigration(db, 'findings', col)] += 1
		// 旧库升级：counters 从既有 findings 初始化（INSERT OR IGNORE——已有计数不回退）
		db.exec("INSERT OR IGNORE INTO counters (session_id, mode, last_seq) SELECT session_id, mode, MAX(seq) FROM findings GROUP BY session_id, mode")
		store = {
			dbPath,
			schemaVersion: SCHEMA_VERSION,
			migration,
			receiptIndexMigration,
			db,
			readOnly: false,
			insert: db.prepare(`INSERT INTO findings (${COLS}) VALUES (${"?,".repeat(N_COLS - 1)}?)`),
			get: db.prepare(`SELECT ${COLS} FROM findings WHERE session_id = ? AND id = ?`),
			counterGet: db.prepare("SELECT last_seq AS n FROM counters WHERE session_id = ? AND mode = ?"),
			counterSet: db.prepare("INSERT INTO counters (session_id, mode, last_seq) VALUES (?, ?, ?) ON CONFLICT(session_id, mode) DO UPDATE SET last_seq = excluded.last_seq"),
			update: db.prepare(`UPDATE findings SET title=?, severity=?, status=?, evidence_level=?, type=?, target=?, summary=?, description=?, poc=?, chain=?, evidence=?, fix=?, verify_note=?, updated_at=?, verified_at=?, baseline=?, diff_evidence=?, marker_echo=?, impact=?, cvss=?, retest_note=?, retest_at=?, request_pkt=?, response_pkt=?, snippet_entry=?, snippet_sink=?, chain_tracer=?, chain_verdict=?, cwe=?, patch=?, source_origin=?, sample_hash=?, family=?, packer=?, iocs=?, detection_rule=?, timeline_at=?, entry=?, identity=?, permission=?, resource=?, audit_mode=?, second_rating=?, second_rating_note=?, proof_kind=?, reproduction=?, evidence_refs=? WHERE session_id=? AND id=?`),
			remove: db.prepare("DELETE FROM findings WHERE session_id = ? AND id = ?"),
			listAll: db.prepare(`SELECT ${COLS} FROM findings WHERE session_id = ? AND mode = ? ORDER BY seq DESC`),
			listAllAll: db.prepare(`SELECT ${COLS} FROM findings WHERE session_id = ? ORDER BY updated_at DESC, seq DESC`),
			listGlobal: db.prepare(`SELECT ${COLS} FROM findings ORDER BY updated_at DESC, seq DESC`),
			listGlobalMode: db.prepare(`SELECT ${COLS} FROM findings WHERE mode = ? ORDER BY updated_at DESC, seq DESC`),
			countsAll: db.prepare("SELECT mode, COUNT(*) AS n FROM findings GROUP BY mode"),
			counts: db.prepare("SELECT mode, COUNT(*) AS n FROM findings WHERE session_id = ? GROUP BY mode"),
			metaGet: db.prepare("SELECT target_label, version, scope, updated_at FROM session_meta WHERE session_id = ?"),
			metaSet: db.prepare("INSERT INTO session_meta (session_id, target_label, version, scope, updated_at) VALUES (?,?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET target_label=excluded.target_label, version=excluded.version, scope=excluded.scope, updated_at=excluded.updated_at"),
			close: () => { try { db.close(); } catch { /* 已关闭 */ } }
		}
		if (storedVersion < SCHEMA_VERSION) {
			installRoundAttributionTriggers(store);
			backfillRoundAttributions(store);
			backfillRoundObjectIndexes(store);
			repairRoundScopeAssociations(store);
			const checkedMigration = migrateLegacyCheckedRows(db);
			const scopeCount = Number(db.prepare('SELECT COUNT(*) AS n FROM saker_round_scopes').get()?.n || 0);
			const objectCount = Number(db.prepare('SELECT COUNT(*) AS n FROM saker_round_objects').get()?.n || 0);
			db.prepare(`INSERT INTO saker_schema_migrations(
				migration_id,from_version,to_version,revision,applied_at,details
			) VALUES(?,?,?,?,?,?) ON CONFLICT(migration_id) DO UPDATE SET
				from_version=excluded.from_version,to_version=excluded.to_version,
				revision=excluded.revision,applied_at=excluded.applied_at,details=excluded.details`).run(
				'round_scope_repair_v1', storedVersion, SCHEMA_VERSION,
				'round-scope-repair-v1', new Date().toISOString(),
				JSON.stringify({ scopeCount, objectCount }),
			);
			const legacyChecked = Number(db.prepare('SELECT COUNT(*) AS n FROM checked_items').get()?.n || 0);
			db.prepare(`INSERT INTO saker_schema_migrations(
				migration_id,from_version,to_version,revision,applied_at,details
			) VALUES(?,?,?,?,?,?) ON CONFLICT(migration_id) DO UPDATE SET
				from_version=excluded.from_version,to_version=excluded.to_version,
				revision=excluded.revision,applied_at=excluded.applied_at,details=excluded.details`).run(
				'checked_round_items_v1', storedVersion, SCHEMA_VERSION,
				'checked-round-items-v1', new Date().toISOString(),
				JSON.stringify({ legacyUnattributed: legacyChecked,
					confirmed: checkedMigration.confirmed, unattributed: checkedMigration.unattributed,
					isolated: checkedMigration.isolated, skipped: checkedMigration.skipped }),
			);
			db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		}
		db.exec('COMMIT')
	}
	catch (error) {
		try { db.exec('ROLLBACK'); } catch { /* transaction may already be closed */ }
		if (store) store.roundAttributionError = String(error?.message || error);
		try { db.close(); } catch { /* migration failed before the handle could be returned */ }
		throw error;
	}
	const conflictGate = readMergeConflictGate(dbPath)
	if (conflictGate) {
		try { db.exec('PRAGMA query_only = ON') } catch { /* 读取冲突状态本身仍要继续暴露 */ }
		store.readOnly = true
		store.readOnlyReason = conflictGate.reason
		store.mergeConflictCount = conflictGate.count
		store.mergeConflictStatePath = conflictGate.path
	}
	// Permanent-purge receipts survive restarts. Retry managed-file recycling
	// after the database is fully open; a locked file stays queued for the next
	// launch or an explicit retry from the data-management page.
	if (!store.readOnly) {
		try { resumePendingPurgeFiles(store); } catch { /* the receipt stays pending */ }
	}
	return store;
	}

const nowIso = () => new Date().toISOString();
const cleanEnum = (v, allowed, fallback) => (allowed.includes(v) ? v : fallback);
const cleanOriginalSeverity = (v, fallback = "") => {
	if (v === undefined || v === null || String(v).trim() === "") return fallback;
	const normalized = String(v).trim().toLowerCase();
	if (!SEVERITIES.includes(normalized)) throw new Error(`severity 只能是 ${SEVERITIES.join("/")}；收到 ${JSON.stringify(v)}`);
	return normalized;
};
const cleanText = (v, max = 20000) => {
	const s = typeof v === "string" ? v.trim() : "";
	return s.length > max ? s.slice(0, max) : s;
	};
const cleanStatus = (value, mode, fallback) => {
	const allowed = statusesOf(mode);
	if (value === undefined || value === null || value === "") return fallback;
	if (!allowed.includes(value)) {
		throw new Error(`status ${JSON.stringify(value)} 不适用于 ${mode || "当前"} 模式；允许：${allowed.join("/")}`);
	}
	return value;
};

/**
 * 二次复核成对校验（纯函数，供测试与存储层共用）：返回错误文案，或 null 表示放行。
 *
 * 规则：自动验证是默认路径，独立复核是可选的额外能力。首次流转到 verified
 * 不强制二次评级；只要声称存在独立复核，二次评级与足量依据就必须成对完整。
 */
export function secondReviewError(mode, prev, patch) {
	const statusSet = statusesOf(mode);
	const next = cleanEnum(patch.status, statusSet, prev.status);
	if (next !== "verified" || prev.status === "verified") return null;
	const rating = cleanEnum(patch.secondRating, SECOND_RATINGS, "");
	const note = cleanText(patch.secondRatingNote);
	if (!rating && !note) return null;
	if (!rating) return `已填写二次评级依据时，必须同时给出 secondRating（${SECOND_RATINGS.join("/")}）并说明这与自动验证是两项不同工作`;
	if (!note || note.length < SECOND_REVIEW_MIN_NOTE) {
		return `二次评级的依据不完整（当前 ${note.length} 字，至少 ${SECOND_REVIEW_MIN_NOTE} 字）——写清独立复核方式与观察到的现象；不需要复核时留空即可`;
	}
	return null;
	}

/** 两次评级的比对结论（报告用）：unrated / match / downgrade / upgrade。 */
export function secondReviewVerdict(finding) {
	const second = finding.secondRating;
	if (typeof second !== "string" || !(second in RATING_SCALE)) return "unrated";
	if (!(finding.severity in RATING_SCALE)) return "unrated";
	const first = RATING_SCALE[finding.severity];
	const verified = RATING_SCALE[second];
	if (verified === first) return "match";
	return verified < first ? "downgrade" : "upgrade";
	}

/** 追加的可选富字段（camelCase → 列名映射）。 */
const EVIDENCE_REF_KINDS = new Set(["request", "file", "asset", "execution", "source", "command", "user-fact"]);
/**
 * 证据引用（v6 第 14 节「问题用 evidenceRefs 引用原始请求或文件」）：`[{kind,id}]`。
 * 接受数组或 JSON 字符串，最多 50 条；id 用资料行 id（请求是 `id:revision`，文件是材料 id）。
 */
export function normalizeEvidenceRefs(value) {
	if (value === undefined || value === null || value === "") return "[]";
	let list = value;
	if (typeof value === "string") {
		try { list = JSON.parse(value); }
		catch { throw new Error('evidenceRefs 需要 JSON 数组，例如 [{"kind":"request","id":"r1:v1"}]'); }
	}
	if (!Array.isArray(list)) throw new Error("evidenceRefs 需要数组");
	if (list.length > 50) throw new Error("evidenceRefs 最多 50 条");
	const out = [];
	for (const item of list) {
		if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("evidenceRefs 每条需要 {kind,id}");
		const kind = String(item.kind ?? "").trim();
		const id = String(item.id ?? "").trim();
		if (!EVIDENCE_REF_KINDS.has(kind)) throw new Error(`evidenceRefs 的 kind 只能是 ${[...EVIDENCE_REF_KINDS].join("/")}`);
		if (!id || id.length > 200) throw new Error("evidenceRefs 的 id 需要 1–200 字");
		out.push({ kind, id });
	}
	return JSON.stringify(out);
}

/** 读回 evidenceRefs：坏 JSON 按空数组处理（坏行隔离，不拖垮列表）。 */
export function parseEvidenceRefs(raw) {
	try { const list = JSON.parse(raw ?? "[]"); return Array.isArray(list) ? list : []; }
	catch { return []; }
}

const EXTRA_FIELDS = ["baseline", "diffEvidence", "markerEcho", "impact", "cvss", "retestNote", "retestAt", "requestPkt", "responsePkt", "snippetEntry", "snippetSink", "chainTracer", "chainVerdict", "cwe", "patch", "sampleHash", "family", "packer", "iocs", "detectionRule", "timelineAt", "entry", "identity", "permission", "resource", "auditMode"];
const COL_OF = {
	proofKind: 'proof_kind', reproduction: 'reproduction',
	baseline: "baseline", diffEvidence: "diff_evidence", markerEcho: "marker_echo", impact: "impact",
	cvss: "cvss", retestNote: "retest_note", retestAt: "retest_at", requestPkt: "request_pkt",
	responsePkt: "response_pkt", snippetEntry: "snippet_entry", snippetSink: "snippet_sink",
	chainTracer: "chain_tracer", chainVerdict: "chain_verdict", cwe: "cwe", patch: "patch",
	sampleHash: "sample_hash", family: "family", packer: "packer", iocs: "iocs", detectionRule: "detection_rule",
	timelineAt: "timeline_at", entry: "entry", identity: "identity", permission: "permission", resource: "resource", auditMode: "audit_mode"
	};

function rowToFinding(row, store) {
	const f = {
	id: row.id, seq: row.seq, mode: row.mode,
	title: row.title, severity: row.severity, status: row.status, evidenceLevel: row.evidence_level,
	type: row.type, target: row.target, summary: row.summary, description: row.description,
	poc: row.poc, chain: row.chain, evidence: row.evidence, fix: row.fix, verifyNote: row.verify_note,
	createdAt: row.created_at, updatedAt: row.updated_at, verifiedAt: row.verified_at,
	sourceOrigin: row.source_origin || "manual",
	secondRating: row.second_rating ?? "",
	secondRatingNote: row.second_rating_note ?? "",
	proofKind: row.proof_kind ?? '', reproduction: row.reproduction ?? '', evidenceRefs: parseEvidenceRefs(row.evidence_refs)
	};
	for (const k of EXTRA_FIELDS) f[k] = row[COL_OF[k]] ?? "";
	if (f.mode === 'pentest') {
    const derived = attachDeliveryEvidence(store, row.session_id, f);
    derived.delivery = findingDeliveryState(derived);
    return derived;
  }
	return f;
	}

function hiddenFindingKeys(store) {
	try {
		const out = new Set();
		for (const row of store.db.prepare('SELECT session_id,finding_id FROM saker_finding_access WHERE visible=0 OR authorized=0').all())
			out.add(String(row.session_id || '') + '\0' + String(row.finding_id || ''));
		return out;
	} catch { return null; }
}

function attachFindingSourceKind(store, finding, fallbackSessionId = '') {
	const explicit = finding?.sourceKind ?? finding?.presentation?.sourceKind;
	if (explicit !== undefined && explicit !== null && String(explicit).trim() !== '') {
		return { ...finding, sourceKind: normalizeSourceKind(explicit) };
	}
	const sessionId = String(finding?.sessionId || fallbackSessionId || '');
	if (!sessionId) return { ...finding, sourceKind: 'unverified' };
	try {
		return { ...finding, sourceKind: normalizeSourceKind(readFindingMeta(store, sessionId, finding.id)?.source_kind) };
	} catch {
		return { ...finding, sourceKind: 'unverified' };
	}
}

function attachFindingSourceKinds(store, rows, fallbackSessionId = '') {
	return (rows || []).map(finding => attachFindingSourceKind(store, finding, fallbackSessionId));
}
function findingIsVisible(store, sessionId, id) {
	try {
		const row = store.db.prepare('SELECT visible,authorized FROM saker_finding_access WHERE session_id=? AND finding_id=?')
			.get(String(sessionId || ''), String(id || ''));
		return !row || (Number(row.visible) !== 0 && Number(row.authorized) !== 0);
	} catch { return false; }
}

/** 登记一条 finding（会话内 mode 维度自增序号；mode 由宿主从会话推导，调用方不可指定他模式）。
 *  序号走 counters 独立计数器（永不复用——删除末尾行后新登记不回收 id，报告引用 finding id 不漂移）。 */
export function registerFinding(store, sessionId, mode, input) {
	if (input.proofKind !== undefined && input.proofKind !== '' && !PROOF_KINDS.includes(input.proofKind)) throw new Error('invalid proofKind');
	const reproduction = normalizeReproduction(input.reproduction);
	const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs);
	// 状态词表按模式取（产物型=各自本体词）——与 update/mark 同源。
	const status = cleanStatus(input.status, mode, "pending");
	// 漏洞生命周期模式：fixed=已修复终态，不可在登记时直接写入（先登记、验证成立后经 update 流转）；
	// redteam 台账语义 fixed=已路由——登记即已路由的任务合法。
	if (mode !== "redteam" && status === "fixed") throw new Error("fixed 不可在登记时直接写入——先登记（pending/verified），经 update 流转标记 fixed（渗透/代审=已修复（修复复测不成功）；攻防=已交付；应急=已处置）");
	// verified 是“独立复核完成”的终态，不允许登记时自带：
	// 登记工具原先透传完整状态词表，调用方可用 status=verified 绕过二次评级成对校验。
	if (status === "verified") throw new Error("verified 不可在登记时直接写入——先登记 pending，复核后用 update/mark 同一次给出 secondRating + secondRatingNote");
	const now = nowIso();
	const f = {
	id: "", seq: 0, mode,
	title: cleanText(input.title, 200) || "未命名发现",
	severity: cleanOriginalSeverity(input.severity, ""),
	status,
	evidenceLevel: cleanEnum(input.evidenceLevel, EVIDENCE_LEVELS, "unknown"),
	type: cleanText(input.type, 60),
	target: cleanText(input.target, 500),
	summary: cleanText(input.summary, 300),
	description: cleanText(input.description),
	poc: cleanText(input.poc),
	chain: cleanText(input.chain),
	evidence: cleanText(input.evidence),
	fix: cleanText(input.fix),
	verifyNote: "",
	createdAt: now, updatedAt: now, verifiedAt: "",
	sourceOrigin: cleanEnum(input.sourceOrigin, SOURCE_ORIGINS, "manual"),
	secondRating: "",
	secondRatingNote: "", proofKind: input.proofKind || '', reproduction, evidenceRefs: parseEvidenceRefs(evidenceRefs)
	};
	for (const k of EXTRA_FIELDS) f[k] = cleanText(input[k]);
	if (mode === "code-audit") f.auditMode = ["static", "dynamic"].includes(f.auditMode) ? f.auditMode : ""; // 枚举清洗：错值清空（Web 通道无 schema 闸）
	// 全部字段校验完成后才分配序号；计数器和业务写入置于同一保存点，
	// 任一步失败都回滚，失败请求不得在计数器里留下空洞。
	let savepoint = false;
	try {
		store.db.exec("SAVEPOINT register_finding");
		savepoint = true;
		const seq = (store.counterGet.get(sessionId, mode)?.n ?? 0) + 1;
		store.counterSet.run(sessionId, mode, seq);
		f.seq = seq;
		f.id = `${mode}-${seq}`;
		store.insert.run(
		sessionId, f.id, f.seq, mode, f.title, f.severity, f.status, f.evidenceLevel, f.type, f.target, f.summary,
		f.description, f.poc, f.chain, f.evidence, f.fix, f.verifyNote, f.createdAt, f.updatedAt, f.verifiedAt,
		f.baseline, f.diffEvidence, f.markerEcho, f.impact, f.cvss, f.retestNote, f.retestAt, f.requestPkt,
		f.responsePkt, f.snippetEntry, f.snippetSink, f.chainTracer, f.chainVerdict, f.cwe, f.patch, f.sourceOrigin,
		f.sampleHash, f.family, f.packer, f.iocs, f.detectionRule, f.timelineAt, f.entry, f.identity, f.permission, f.resource, f.auditMode,
		f.secondRating, f.secondRatingNote, f.proofKind, f.reproduction, evidenceRefs
		);
		// New business records carry an explicit source. Legacy rows without this
		// metadata are read as "source pending" rather than silently promoted.
		writeFindingMeta(store, sessionId, f.id, {
			sourceKind: input.sourceKind === undefined ? 'formal' : input.sourceKind,
			recordType: input.recordType,
		});
		store.db.exec("RELEASE register_finding");
		savepoint = false;
		return f;
	} catch (error) {
		if (savepoint) {
			try {
				store.db.exec("ROLLBACK TO register_finding");
				store.db.exec("RELEASE register_finding");
			} catch { /* preserve the original write error */ }
		}
		throw error;
	}
	}

/** 按 (sessionId, mode, id) 更新——跨模式 id 一律 undefined（隔离由存储层强制）。 */
export function updateFinding(store, sessionId, mode, id, patch = {}) {
	if (patch.proofKind !== undefined && patch.proofKind !== '' && !PROOF_KINDS.includes(patch.proofKind)) throw new Error('invalid proofKind');
	const reproduction = patch.reproduction === undefined ? undefined : normalizeReproduction(patch.reproduction);
	const row = store.get.get(sessionId, id);
	if (row === undefined || row.mode !== mode) return undefined;
	const prev = rowToFinding(row, store);
	const evidenceRefs = patch.evidenceRefs === undefined ? JSON.stringify(prev.evidenceRefs ?? []) : normalizeEvidenceRefs(patch.evidenceRefs);
	const statusSet = statusesOf(mode);
	// 状态是报告结论的一部分，不能像普通展示字段一样静默回落。旧实现把
	// 模型请求的 suspect 悄悄写成 pending，工具却返回成功，导致复核结论与
	// 台账不一致；这里在写库前显式拒绝不适用状态，让调用方修正而不是丢信息。
	cleanStatus(patch.status, mode, prev.status);
	// fixed 只接受"此前已验证真实存在"的流转：先 verified、修复后复测不成功才可标记——
	// 仅漏洞生命周期模式适用；redteam 台账语义 fixed=已路由（收口的替代路径），无此前置。
	// 显式提交 status=fixed 时校验（无论首次流转还是已经是 fixed）：这样后续追加
	// inconclusive/still-reproducible 不能与 fixed 状态共存；不写 status 的普通编辑不触发。
	const declaresFixed = mode !== "redteam" && statusSet.includes("fixed") && patch.status !== undefined
		&& cleanEnum(patch.status, statusSet, prev.status) === "fixed";
	const movingToFixed = declaresFixed && prev.status !== "fixed";
	if (movingToFixed && prev.status !== "verified") {
	throw new Error("fixed 仅可用于此前已验证（verified）真实存在的 finding——先验证成立再流转标记（渗透/代审=已修复（修复复测不成功）；攻防=已交付；应急=已处置）");
	}
	// 第 9.2 节：只有"可达且正常功能有效、修复条件明确并完成相应检查"才提出已修复建议。
	// 因此 fixed 还必须有本次"未复现"的复测记录——登录失败/不可达/接口迁移只能记"无法确认"，
	// 不能拿一次没打中冒充已修复（retest.js 已在录入时挡掉这类结论）。
	// 只有 fixed=「已修复/已处置」语义的模式才要求复测；attack-defense 的 fixed=已交付、
	// redteam 的 fixed=已路由都不走这条（它们不是"修好了"的结论）。
	const finalReproduction = reproduction !== undefined ? reproduction : prev.reproduction;
	const nextTarget = patch.target !== undefined ? cleanText(patch.target, 500) : prev.target;
	const nextIdentity = patch.identity !== undefined ? cleanText(patch.identity) : prev.identity;
	let nextEndpoint = "";
	try { nextEndpoint = String(JSON.parse(finalReproduction || "{}")?.endpoint || ""); } catch { nextEndpoint = ""; }
	if (declaresFixed && REPAIR_FIXED_MODES.has(mode)) requireCurrentRepairRetest(store, sessionId, id, {
		target: nextTarget, identity: nextIdentity, endpoint: nextEndpoint,
		identityChanged: patch.identity !== undefined && cleanText(patch.identity) !== prev.identity,
		endpointChanged: reproduction !== undefined
	});
	// 二次复核成对校验：首次流转到 verified 必须同时给出独立二次评级与足量依据。
	// 强制在"同一次调用"里给齐——分两次写等于把复核变成事后补笔记。
	const reviewError = secondReviewError(mode, prev, patch);
	if (reviewError !== null) throw new Error(reviewError);
	const nextStatus = cleanEnum(patch.status, statusSet, prev.status);
	// verifiedAt 是当前结论的验证时间，不是“历史上曾被验证过”的墓碑：
	// 复核把 verified 挑战为 suspect/false-positive/pending 时必须清空，
	// 否则报告会同时显示“疑似/误报”和旧的验证时间。fixed 是已修复的派生终态，
	// 保留原验证时间供追溯。
	const nextVerifiedAt = nextStatus === "verified"
		? (prev.status === "verified" ? prev.verifiedAt : nowIso())
		: nextStatus === "fixed"
			? prev.verifiedAt
			: "";
	const next = {
	title: cleanText(patch.title, 200) || prev.title,
	severity: patch.severity === undefined ? prev.severity : cleanOriginalSeverity(patch.severity, ""),
	status: nextStatus,
	evidenceLevel: cleanEnum(patch.evidenceLevel, EVIDENCE_LEVELS, prev.evidenceLevel),
	type: patch.type !== undefined ? cleanText(patch.type, 60) : prev.type,
	target: patch.target !== undefined ? cleanText(patch.target, 500) : prev.target,
	summary: patch.summary !== undefined ? cleanText(patch.summary, 300) : prev.summary,
	description: patch.description !== undefined ? cleanText(patch.description) : prev.description,
	poc: patch.poc !== undefined ? cleanText(patch.poc) : prev.poc,
	chain: patch.chain !== undefined ? cleanText(patch.chain) : prev.chain,
	evidence: patch.evidence !== undefined ? cleanText(patch.evidence) : prev.evidence,
	fix: patch.fix !== undefined ? cleanText(patch.fix) : prev.fix,
	verifyNote: patch.verifyNote !== undefined ? cleanText(patch.verifyNote) : prev.verifyNote,
	updatedAt: nowIso(),
	verifiedAt: nextVerifiedAt,
	sourceOrigin: cleanEnum(patch.sourceOrigin, SOURCE_ORIGINS, prev.sourceOrigin),
	secondRating: patch.secondRating !== undefined ? cleanEnum(patch.secondRating, SECOND_RATINGS, prev.secondRating) : prev.secondRating,
	secondRatingNote: patch.secondRatingNote !== undefined ? cleanText(patch.secondRatingNote) : prev.secondRatingNote,
	proofKind: patch.proofKind !== undefined ? patch.proofKind : prev.proofKind,
	reproduction: reproduction !== undefined ? reproduction : prev.reproduction,
	evidenceRefs: parseEvidenceRefs(evidenceRefs)
	};
	for (const k of EXTRA_FIELDS) next[k] = patch[k] !== undefined ? cleanText(patch[k]) : prev[k];
	if (mode === "code-audit") next.auditMode = ["static", "dynamic"].includes(next.auditMode) ? next.auditMode : "";
	store.update.run(
	next.title, next.severity, next.status, next.evidenceLevel, next.type, next.target, next.summary,
	next.description, next.poc, next.chain, next.evidence, next.fix, next.verifyNote, next.updatedAt, next.verifiedAt,
	next.baseline, next.diffEvidence, next.markerEcho, next.impact, next.cvss, next.retestNote, next.retestAt,
	next.requestPkt, next.responsePkt, next.snippetEntry, next.snippetSink, next.chainTracer, next.chainVerdict,
	next.cwe, next.patch, next.sourceOrigin, next.sampleHash, next.family, next.packer, next.iocs, next.detectionRule, next.timelineAt,
	next.entry, next.identity, next.permission, next.resource, next.auditMode, next.secondRating, next.secondRatingNote, next.proofKind, next.reproduction, evidenceRefs, sessionId, id
	);
	if (patch.sourceKind !== undefined || patch.recordType !== undefined)
		writeFindingMeta(store, sessionId, id, { sourceKind: patch.sourceKind, recordType: patch.recordType });
	return getFinding(store, sessionId, id);
	}

/** 按 (sessionId, id) 删除（行不存在则无操作）。 */
export function removeFinding(store, sessionId, id) {
	store.remove.run(sessionId, id);
	}

export function getFinding(store, sessionId, id) {
	const row = store.get.get(sessionId, id);
	return row === undefined || !findingIsVisible(store, sessionId, id) ? undefined : rowToFinding(row, store);
	}

export function allFindings(store, sessionId, mode) {
	return store.listAll.all(sessionId, mode)
		.filter(row => findingIsVisible(store, sessionId, row.id))
		.map(row => rowToFinding(row, store));
	}

/** 引用了某条资料原文的发现（v6 第 14 节：问题用 evidenceRefs 引用原文）：跨模式按会话查。 */
export function findingsReferencing(store, sessionId, kind, id) {
	const k = String(kind || ''), key = String(id || '');
	if (!k || !key) return [];
	return store.listAllAll.all(sessionId)
		.filter(row => findingIsVisible(store, sessionId, row.id))
		.map(row => rowToFinding(row, store))
		.filter(f => (f.evidenceRefs || []).some(ref => ref && ref.kind === k && ref.id === key))
		.map(f => ({ id: f.id, seq: f.seq, mode: f.mode, title: f.title, severity: f.severity, status: f.status }));
}

function matchesDelivery(finding, mode, filter) {
  if (!['all', 'ready', 'incomplete'].includes(filter)) throw new Error('invalid delivery filter');
  if (mode !== 'pentest' || filter === 'all') return true;
  if (normalizeSourceKind(finding?.sourceKind) !== 'formal') return false;
  const ready = findingDeliveryState(finding).ready;
  return filter === 'ready' ? ready : !ready;
}
function deliveryRows(rows, mode, filter) {
  return mode === 'pentest' && filter === 'ready' ? outcomeSummary(rows).outcomes.map(item => item.finding) : rows;
}
export function listFindings(store, sessionId, mode, { page = 1, pageSize = DEFAULT_PAGE_SIZE, severity = "", status = "", q = "", delivery = 'all' } = {}) {
	const needle = String(q ?? "").trim().toLowerCase();
	let rows = attachFindingSourceKinds(store, allFindings(store, sessionId, mode), sessionId)
	.filter((f) => matchesDelivery(f, mode, delivery))
	.filter((f) => (severity ? f.severity === severity : true))
	.filter((f) => (status ? f.status === status : true))
	.filter((f) => (needle ? `${f.title} ${f.summary} ${f.target} ${f.type} ${f.cwe}`.toLowerCase().includes(needle) : true));
	rows = deliveryRows(rows, mode, delivery);
	const size = Math.max(1, Math.min(100, Number(pageSize) || DEFAULT_PAGE_SIZE));
	const total = rows.length;
	const pages = Math.max(1, Math.ceil(total / size));
	const current = Math.min(pages, Math.max(1, Number(page) || 1));
	return { rows: rows.slice((current - 1) * size, current * size), total, page: current, pageSize: size, pages };
	}

/** 分组键（模式化）：binary-analysis 按关联样本聚合（sampleHash 为键——同一样本的产物归一组；
 *  未填 sampleHash 回落按 target 归组兼容旧行为）；cloud-security 按路径类型聚合（type 为键——
 *  与分组标签「按路径类型分组」一致；未填回落 target）；ctf-solver 按题目模块聚合（type 为键——
 *  与「按模块分组」标签一致；未填归「未分类」）；其余模式按 target。 */
const groupKeyOf = (mode, f) => mode === "binary-analysis"
	? (f.sampleHash ? f.sampleHash.slice(0, 16) : (f.target || "（未填）"))
	: mode === "cloud-security" || mode === "ctf-solver"
	? (f.type || "（未分类）")
	: (f.target || "（未填）");

/** 按目标/位置分组（渗透=资产分组，代审=文件分组共用；binary=按样本哈希分组）。 */
export function groupByTarget(store, sessionId, mode, { severity = "", status = "", q = "", delivery = 'all' } = {}) {
	const needle = String(q ?? "").trim().toLowerCase();
	let rows = attachFindingSourceKinds(store, allFindings(store, sessionId, mode), sessionId)
	.filter((f) => matchesDelivery(f, mode, delivery))
	.filter((f) => (severity ? f.severity === severity : true))
	.filter((f) => (status ? f.status === status : true))
	.filter((f) => (needle ? `${f.title} ${f.summary} ${f.target} ${f.type} ${f.cwe}`.toLowerCase().includes(needle) : true));
	rows = deliveryRows(rows, mode, delivery);
	const groups = new Map();
	for (const f of rows) {
	const key = groupKeyOf(mode, f);
	if (!groups.has(key)) groups.set(key, []);
	groups.get(key).push(f);
	}
	return [...groups.entries()].map(([target, items]) => ({ target, count: items.length, items }));
	}

/** 统计内核（会话版与全局版共用）：四档严重度、状态分布（词表按模式取，跨模式聚合取并集）、类型 top、CWE/来源/目标/家族/壳分布。 */
function statsOf(all, mode = "") {
	const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
	const byStatus = Object.fromEntries((mode ? statusesOf(mode) : ALL_STATUSES).map((s) => [s, 0]));
	const byEvidence = Object.fromEntries(EVIDENCE_LEVELS.map((s) => [s, 0]));
	const typeMap = new Map();
	const cweMap = new Map();
	const sourceMap = new Map();
	const auditModeMap = new Map();
	const familyMap = new Map();
	const packerMap = new Map();
	const targetMap = new Map();
	let lastAt = "";
	for (const f of all) {
	bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
	byStatus[f.status] = (byStatus[f.status] ?? 0) + 1;
	// 未登记等级归 unknown —— 旧版直接 `byEvidence[undefined] += 1`，
	// 结果多出一个 "undefined": null 的键，四个真实档位全是 0。
	byEvidence[f.evidenceLevel] = (byEvidence[f.evidenceLevel] ?? byEvidence.unknown ?? 0) + 1;
	typeMap.set(f.type || "未分类", (typeMap.get(f.type || "未分类") ?? 0) + 1);
	if (f.cwe) cweMap.set(f.cwe, (cweMap.get(f.cwe) ?? 0) + 1);
	if (f.family) familyMap.set(f.family, (familyMap.get(f.family) ?? 0) + 1);
	if (f.packer) packerMap.set(f.packer, (packerMap.get(f.packer) ?? 0) + 1);
	sourceMap.set(f.sourceOrigin || "manual", (sourceMap.get(f.sourceOrigin || "manual") ?? 0) + 1);
	if (f.auditMode) auditModeMap.set(f.auditMode, (auditModeMap.get(f.auditMode) ?? 0) + 1);
	targetMap.set(f.target || "（未填）", (targetMap.get(f.target || "（未填）") ?? 0) + 1);
	if (f.updatedAt > lastAt) lastAt = f.updatedAt;
	}
	const top = (m, n) => [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([key, count]) => ({ key, count }));
	return {
	total: all.length,
	...(mode === 'pentest' ? { delivery: (() => { const result = outcomeSummary(all); return { ready: result.confirmedFindings, rce: result.confirmedRce, incomplete: result.incompleteRecords }; })() } : {}),
	bySeverity,
	byStatus,
	byEvidence,
	byType: top(typeMap, 8).map(({ key, count }) => ({ type: key, count })),
	byCwe: top(cweMap, 8).map(({ key, count }) => ({ cwe: key, count })),
	bySource: top(sourceMap, 4).map(({ key, count }) => ({ source: key, count })),
	byAuditMode: top(auditModeMap, 2).map(({ key, count }) => ({ auditMode: key, count })),
	byTarget: top(targetMap, 8).map(({ key, count }) => ({ target: key, count })),
	byFamily: top(familyMap, 8).map(({ key, count }) => ({ family: key, count })),
	byPacker: top(packerMap, 6).map(({ key, count }) => ({ packer: key, count })),
	lastAt
	};
	}

/** 会话内统计（原语义保留；状态词表按模式取）。 */
export function computeStats(store, sessionId, mode) {
	return statsOf(attachFindingSourceKinds(store, allFindings(store, sessionId, mode), sessionId), mode);
	}

/** 跨会话统计：按登记时间（created_at）范围过滤后的全模式数据聚合。 */
export function computeStatsAll(store, mode, { from = "", to = "" } = {}) {
	const rows = store.listGlobalMode.all(mode)
	// 必须先过 rowToFinding：`COLS` 是 snake_case，而 statsOf 读的是 camelCase 字段。
	// 旧版直接把裸行喂进去，导致 evidenceLevel / sourceOrigin / auditMode / updatedAt
	// 全部读不到 —— 导出的 JSON 里 byEvidence 四档全 0、多一个 "undefined": null，
	// bySource 全算成 manual，byAuditMode 永远为空。
	.filter(row => findingIsVisible(store, row.session_id, row.id))
	.map(row => attachFindingSourceKind(store, { ...rowToFinding(row, store), sessionId: row.session_id }, row.session_id))
	.filter((f) => (from === "" || f.createdAt >= from) && (to === "" || f.createdAt <= to));
	return statsOf(rows, mode);
}

/** 跨会话模式计数（侧栏总数，全时域）。 */
export function modeCountsAll(store) {
	const out = Object.fromEntries(MODES.map((m) => [m, 0]));
	for (const row of store.listGlobal.all()) {
		if (out[row.mode] === undefined || !findingIsVisible(store, row.session_id, row.id)) continue;
		out[row.mode] += 1;
	}
	return out;
	}

/** 跨会话清单：按 mode 全表 + 筛选（severity/status/q）+ created_at 范围 + 分页；行带 sessionId。 */
export function listFindingsAll(store, mode, { page = 1, pageSize = DEFAULT_PAGE_SIZE, severity = "", status = "", q = "", from = "", to = "", all = false, delivery = 'all' } = {}) {
	const needle = String(q ?? "").trim().toLowerCase();
	let rows = store.listGlobalMode.all(mode)
	.filter(row => findingIsVisible(store, row.session_id, row.id))
	.map((row) => attachFindingSourceKind(store, { ...rowToFinding(row, store), sessionId: row.session_id }, row.session_id))
	.filter((f) => matchesDelivery(f, mode, delivery))
	.filter((f) => (severity ? f.severity === severity : true))
	.filter((f) => (status ? f.status === status : true))
	.filter((f) => (from === "" || f.createdAt >= from))
	.filter((f) => (to === "" || f.createdAt <= to))
	.filter((f) => (needle ? `${f.title} ${f.summary} ${f.target} ${f.type} ${f.cwe}`.toLowerCase().includes(needle) : true));
	rows = deliveryRows(rows, mode, delivery);
	if (all) return { rows, total: rows.length, page: 1, pageSize: rows.length, pages: 1 }; // 内部全量路径（分组/导出）——不受分页钳制
	const size = Math.max(1, Math.min(100, Number(pageSize) || DEFAULT_PAGE_SIZE));
	const total = rows.length;
	const pages = Math.max(1, Math.ceil(total / size));
	const current = Math.min(pages, Math.max(1, Number(page) || 1));
	return { rows: rows.slice((current - 1) * size, current * size), total, page: current, pageSize: size, pages };
	}

/** 跨会话按目标分组（平铺分组视图共享；binary=按样本哈希跨会话聚合同一样本产物）。 */
export function groupByTargetAll(store, mode, { severity = "", status = "", q = "", from = "", to = "", delivery = 'all' } = {}) {
	const list = listFindingsAll(store, mode, { severity, status, q, from, to, delivery, all: true });
	const groups = new Map();
	for (const f of list.rows) {
	const key = groupKeyOf(mode, f);
	if (!groups.has(key)) groups.set(key, []);
	groups.get(key).push(f);
	}
	return [...groups.entries()].map(([target, items]) => ({ target, count: items.length, items }));
	}


/** 大屏聚合：全会话跨模式——模式/状态/等级/证据分布 + 最近流水（全部模式倒序）。 */
export function ledgerOverview(store, sessionId) {
	const rows = (store.listAllAll ? store.listAllAll.all(sessionId) : [])
	.filter(row => findingIsVisible(store, row.session_id, row.id));
	const byMode = Object.fromEntries(MODES.map((m) => [m, 0]));
	const byStatus = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])); // 跨模式聚合：词表取并集（含产物型 detected/stuck/suspect）
	const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
	const byEvidence = Object.fromEntries(EVIDENCE_LEVELS.map((s) => [s, 0]));
	let lastAt = "";
	for (const row of rows) {
	if (byMode[row.mode] !== undefined) byMode[row.mode] += 1;
	byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
	if (bySeverity[row.severity] !== undefined) bySeverity[row.severity] += 1;
	if (byEvidence[row.evidence_level] !== undefined) byEvidence[row.evidence_level] += 1;
	if (row.updated_at > lastAt) lastAt = row.updated_at;
	}
	const recent = rows.slice(0, 120).map(row => rowToFinding(row, store));
	return { total: rows.length, byMode, byStatus, bySeverity, byEvidence, recent, lastAt };
	}

/** 全局作战大屏聚合：跨会话（全部安全模式），按登记时间（created_at）过滤范围。
 * from/to 为 ISO 字符串（闭区间，空串=该侧不限）；recent 每条带 sessionId 供跨会话定位。 */
export function ledgerOverviewAll(store, { from = "", to = "" } = {}) {
	const rows = store.listGlobal.all()
	.filter(row => findingIsVisible(store, row.session_id, row.id));
	const inRange = (row) => (from === "" || row.created_at >= from) && (to === "" || row.created_at <= to);
	const byMode = Object.fromEntries(MODES.map((m) => [m, 0]));
	const byStatus = Object.fromEntries(ALL_STATUSES.map((s) => [s, 0])); // 跨模式聚合：词表取并集（含产物型 detected/stuck/suspect）
	const bySeverity = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
	const byEvidence = Object.fromEntries(EVIDENCE_LEVELS.map((s) => [s, 0]));
	const sessions = new Set();
	let lastAt = "";
	let total = 0;
	for (const row of rows) {
	if (!inRange(row)) continue;
	total += 1;
	sessions.add(row.session_id);
	if (byMode[row.mode] !== undefined) byMode[row.mode] += 1;
	byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
	if (bySeverity[row.severity] !== undefined) bySeverity[row.severity] += 1;
	if (byEvidence[row.evidence_level] !== undefined) byEvidence[row.evidence_level] += 1;
	if (row.updated_at > lastAt) lastAt = row.updated_at;
	}
	const recent = rows.filter(inRange).slice(0, 120).map((row) => ({ ...rowToFinding(row, store), sessionId: row.session_id }));
	return { total, sessions: sessions.size, byMode, byStatus, bySeverity, byEvidence, recent, lastAt, range: { from, to } };
	}

export function modeCounts(store, sessionId) {
	const out = Object.fromEntries(MODES.map((m) => [m, 0]));
	for (const row of store.listAllAll.all(sessionId)) {
		if (out[row.mode] === undefined || !findingIsVisible(store, sessionId, row.id)) continue;
		out[row.mode] += 1;
	}
	return out;
	}

/** 会话任务元数据（审计对象/渗透范围、版本/commit、scope）。 */
export function getMeta(store, sessionId) {
	const row = store.metaGet.get(sessionId);
	return row === undefined ? { targetLabel: "", version: "", scope: "" } : { targetLabel: row.target_label, version: row.version, scope: row.scope };
	}

export function setMeta(store, sessionId, { targetLabel = "", version = "", scope = "" } = {}) {
	store.metaSet.run(sessionId, cleanText(targetLabel, 200), cleanText(version, 120), cleanText(scope, 500), nowIso());
	return getMeta(store, sessionId);
	}

export { SEVERITIES, STATUSES, REGISTER_STATUSES, MODE_STATUSES, ALL_STATUSES, EVIDENCE_LEVELS, SOURCE_ORIGINS, MODES, statusesOf, SECOND_RATINGS, RATING_SCALE, SECOND_REVIEW_MIN_NOTE };
