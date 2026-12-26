
// ── 平台数据根（$DSH_HOME）────────────────────────────────────────────
// 宿主按 $DSH_HOME 装配 profiles/会话/存储；插件一律跟随，避免「一半落 A 一半落 B」。
// 未设置时等价于 ~/.dsh，故对既有用户是零行为变更。
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
// dsh-trace-vault — 过程库宿主插件（pentest / code-audit / ctf-solver）。
//
// 自动留痕：监听 session/event 的 tool/call + tool/result（callId 配对），把
// 三个安全模式会话的每一次工具调用落 SQLite——调用参数、结果文本、出局分类（ok/blocked/error）、
// 耗时。零行为改变：不拦截、不改写、不注入提示；模型与用户无感。
//
// 价值三连：
//   1) 跨 compaction 过程记忆——压缩后模型仍能 trace_search 检索历史轮次的调用与
//      响应片段（某个报错、WAF 拦截页、回显、响应头），不依赖「记得」；
//   2) 过程级信息交换——子会话/多轮之间「谁在哪个调用里见过 X」可检索；
//   3) 失败归因数据面——blocked 计数（WAF/403/429）是「换路径/降速」信号的程序来源
//      （信封渲染在后续批次接入，本批只落数据）。
//
// 边界：定位是索引不是归档——args/result 落库即截断（8K/32K），全文在会话
// transcript；仅安全模式会话入库（其余会话零捕获）；本地库不做脱敏（与战役记忆
// 同纪律：内网地址/指纹细节是过程证据的价值所在）。

import path from "node:path";
import os from "node:os";
import z from "@deepseek-ai/schemastery";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { openStore, insertTrace, beginTrace, finishTrace, appendResultEvent, heartbeatRunning, recoverStaleRunning, searchTraces, getTrace, listRecent, statsTraces, sessionStats, classifyOutcome, argsTextOf, resultTextOf } from "./store.js";
import { auditTraceSession, classifyMessageSource } from "./audit.js";

const name = "dsh-trace-vault";
const inject = ["tools", "agentPresets", "systemPrompt"];

export const MODE_IDS = ["pentest", "code-audit", "ctf-solver"];

const Config = z.object({
	capture: z.boolean().default(true),
	tools: z.boolean().default(true),
	envelope: z.boolean().default(true),
	retentionDays: z.natural().default(14),
	maxRows: z.natural().default(50000)
});

/** 失败归因信封（纯函数，供测试）：blocked 聚集时一行提示，否则空串。
 *  变化才投由 RuntimeContextProjection 保证（与 route-boost 同机制）——
 *  无信号/信号未变时零 token 成本。 */
export const ENVELOPE_TAG = "dsh-trace-vault";
export function buildOutcomeHint(stats, { windowMinutes = 30, threshold = 2 } = {}) {
	if (!stats) return "";
	const blocked = Number(stats.blocked) || 0;
	const interrupted = Number(stats.interrupted) || 0;
	if (blocked < threshold && interrupted < 1) return "";
	const parts = [];
	if (blocked >= threshold) parts.push(`拦截信号：blocked ${blocked} 次（403/WAF/429/验证码类）`);
	if (interrupted > 0) parts.push(`中断信号：interrupted ${interrupted} 次——先确认任务是否需要重试`);
	return `<${ENVELOPE_TAG}>近 ${windowMinutes} 分钟 ${parts.join("；")}。trace_search 可检索原始调用。</${ENVELOPE_TAG}>`;
}

const DB_PATH = path.join(DSH_HOME, "trace-vault", "traces.db");
/** 在途配对表上限：超过即整表清空（防事件风暴下内存无界；丢的是未完成调用的配对，非落库数据）。 */
const INFLIGHT_CAP = 4096;
/** 插件自注入 followup 的 id 前缀（这些"用户消息"不是真人介入，画像统计须排除）。 */
const PLUGIN_MSG_PREFIX = ["auto-kickoff-", "auto-advance-", "atlas-nudge-", "hunter-", "rtr-", "refusal-guard-", "t2-task-"];

let store;
function theStore() {
	if (store === undefined) store = openStore(process.env.DSH_TRACE_VAULT_DB || DB_PATH);
	return store;
}

/** 会话真实模式的权威源（与 attack-atlas 同法）：agents 注册表 → composedPreset，
 *  回落 header.agentPreset。任一源解析失败返回 ""（不入库）。 */
function modeOfSession(ctx, sessionId) {
	const agents = (() => {
		try { return ctx.get("agents"); } catch { /* 该 fiber 未声明 agents */ }
		try { return ctx.agents; } catch { /* 同上 */ }
		return undefined;
	})();
	const agent = agents?.get?.(sessionId);
	let mode = "";
	try { mode = String(ctx.agentPresets?.composedPreset?.(agent?.ctx) ?? ""); } catch { /* 组合未就绪 */ }
	if (!MODE_IDS.includes(mode)) {
		const header = agent?.session?.header?.agentPreset;
		mode = MODE_IDS.includes(header) ? header : "";
	}
	return mode;
}

/** 从 tool/result 事件提取 callId（两形态：message.source.callId 或 content 块的 toolCallId）。 */
export function callIdOfResult(event) {
	if (typeof event?.data?.subCallId === "string") return event.data.subCallId;
	const message = event?.data?.message ?? {};
	if (message.source?.kind === "tool" && typeof message.source.callId === "string") return message.source.callId;
	if (Array.isArray(message.content)) {
		const block = message.content.find((b) => typeof b?.toolCallId === "string");
		if (block) return block.toolCallId;
	}
	return undefined;
}

/** 从 tool/result 事件提取错误位：显式 error 字段或任一 content 块 isError。 */
export function isErrorResult(event) {
	if (event?.data?.isError === true) return true;
	if (event?.data?.error !== undefined) return true;
	const content = event?.data?.message?.content;
	return Array.isArray(content) && content.some((b) => b?.isError === true);
}

/** PTC cancellation is a control outcome, not a business failure. */
export function isCancelledResult(event) {
	const error = event?.data?.error;
	const code = String(error?.code ?? error?.info?.code ?? error?.name ?? "");
	return code === "ABORTED" || code === "ABORTED_BEFORE_DISPATCH";
}

/** 事件层装配（导出供测试）：返回 {onCall, onResult} 两个喂入口，配对后落库。 */
export function createCapture(ctx, st, modeResolver = modeOfSession) {
	const inflight = new Map();
	const onCall = (sessionId, event) => {
		const callId = event?.data?.callId ?? event?.data?.subCallId;
		const tool = event?.data?.name;
		if (typeof callId !== "string" || typeof tool !== "string") return;
		if (inflight.size >= INFLIGHT_CAP) inflight.clear();
		const key = `${sessionId}:${callId}`;
		const mode = modeResolver(ctx, sessionId);
		const rawArgs = typeof event.data.arguments === "string"
			? event.data.arguments
			: JSON.stringify(event.data.arguments ?? "");
		const entry = { tool, args: argsTextOf(rawArgs), t0: Date.now(), mode };
		inflight.set(key, entry);
		if (MODE_IDS.includes(mode)) beginTrace(st, { id: key, sessionId, mode, tool, args: entry.args });
	};
	const onResult = (sessionId, event) => {
		const callId = callIdOfResult(event);
		if (typeof callId !== "string") return;
		const key = `${sessionId}:${callId}`;
		const entry = inflight.get(key);
		if (!entry) {
			const resultId = String(event?.data?.message?.id || event?.data?.resultId || "");
			if (resultId) appendResultEvent(st, key, resultId);
			return;
		}
		inflight.delete(key);
		const mode = modeResolver(ctx, sessionId);
		if (!MODE_IDS.includes(mode)) return; // 仅安全模式入库
		const result = resultTextOf(event?.data?.content ?? event?.data?.message?.content);
		const cancelled = isCancelledResult(event);
		const resultId = String(event?.data?.message?.id || event?.data?.resultId || "");
		const patch = {
			id: key,
			result,
			isError: isErrorResult(event),
			...(cancelled ? { outcome: "interrupted" } : {}),
			durMs: Date.now() - entry.t0,
			tool: entry.tool,
			args: entry.args,
			resultId,
		};
		if (entry.mode && MODE_IDS.includes(entry.mode)) finishTrace(st, patch);
		else insertTrace(st, { ...patch, sessionId: String(sessionId ?? ""), mode });
	};
	// 消息来源画像：保留旧 '(intervention)' 行兼容，同时把系统消息与客户端标记分开。
	const onHuman = (sessionId, event) => {
		const msg = event?.data;
		const id = String(msg?.id ?? "");
		if (!id) return;
		const mode = modeResolver(ctx, sessionId);
		if (!MODE_IDS.includes(mode)) return;
		const text = Array.isArray(msg.content) ? msg.content.map((b) => (b?.type === "text" ? String(b.text ?? "") : "")).join("") : String(msg.content ?? "");
		const source = msg?.source && typeof msg.source === "object" ? msg.source : {};
		const sourceKind = classifyMessageSource(msg);
		const isLegacyIntervention = source.kind === "user" && !PLUGIN_MSG_PREFIX.some((p) => id.startsWith(p)) && !id.startsWith("saker");
		const at = Number.isFinite(Number(event?.time))
			? new Date(Number(event.time)).toISOString().replace("T", " ").slice(0, 19)
			: undefined;
		insertTrace(st, {
			id: `${sessionId}:human:${id}`, sessionId: String(sessionId ?? ""), mode,
			tool: isLegacyIntervention ? "(intervention)" : "(message)",
			args: text.slice(0, 2000), result: "", isError: false, outcome: "ok",
			createdAt: at,
			recordType: "message", sourceKind, sourceId: id,
			sourceMeta: { kind: source.kind || "", rpcId: source.rpcId || "", form: source.form || "",
				confirmedHuman: source.confirmedHuman === true },
		});
	};
	const heartbeat = () => heartbeatRunning(st, [...inflight.keys()]);
	return { onCall, onResult, onHuman, inflight, heartbeat };
}

function sessionKey(subject) {
	return String(subject?.id ?? subject?.header?.id ?? "?");
}

function sessionOfExec(ctx, exec) {
	const agent = exec?.agent;
	const id = agent?.session?.id;
	if (!id) return undefined;
	let preset;
	try { preset = ctx.agentPresets?.composedPreset?.(agent.ctx); } catch { /* 组合未就绪 */ }
	if (typeof preset !== "string") preset = agent?.session?.header?.agentPreset;
	return { id: String(id), mode: MODE_IDS.includes(preset) ? preset : undefined };
}

function apply(ctx, config) {
	// 插件卸载时释放库句柄。句柄悬着会锁住 -wal/-shm —— Windows 上表现为这个库文件
	// 既删不掉也改不了名（备份/迁移/损坏自愈都要 rename 它）。
	// 对照 campaign-memory：它一直有这条 ctx.effect，其余插件此前都缺，
	// 插件重载/HMR 会因此留下永不回收的句柄（实测同进程二次 openStore 会 EBUSY）。
	ctx.effect(() => () => { try { store?.close?.(); } catch { /* 已关或句柄失效 */ } store = undefined; }, "dsh-trace-vault: store handle");
	const cfg = { capture: true, tools: true, envelope: true, retentionDays: 14, maxRows: 50000, ...config };
	// 失败归因信封在**回合内冻结**：宿主 runtime-context 只要文本变化就替换整份快照，
	// 回合中途更新 blocked 计数会让缓存后缀失效。冻结到下一次 turn/start 再更新，
	// 信封功能保留，但不会在一次工具调用后把整段缓存打掉。
	const envelopeTurns = new Map();
	let capture;
	if (cfg.capture) {
		capture = createCapture(ctx, theStore());
		const recovered = recoverStaleRunning(theStore(), { staleMs: 120000 });
		if (recovered > 0) console.log(`[trace-vault] recovered ${recovered} stale running call(s) as interrupted`);
		const heartbeat = setInterval(() => capture.heartbeat(), 30000);
		const recover = setInterval(() => {
			const n = recoverStaleRunning(theStore(), { staleMs: 120000 });
			if (n > 0) console.log(`[trace-vault] marked ${n} stale running call(s) as interrupted`);
		}, 60000);
		ctx.effect(() => () => {
			clearInterval(heartbeat);
			clearInterval(recover);
		}, "dsh-trace-vault: running heartbeat");
		ctx.on("session/event", (subject, event) => {
			if (event?.type === "turn/start") envelopeTurns.set(sessionKey(subject), { turn: event.data?.turn ?? null, frozen: undefined });
			if (event?.type === "tool/call") {
				capture.onCall(sessionKey(subject), event);
			} else if (event?.type === "tool/ptc-dispatch-start") {
				capture.onCall(sessionKey(subject), event);
			} else if (event?.type === "tool/result") {
				capture.onResult(sessionKey(subject), event);
			} else if (event?.type === "tool/ptc-dispatch") {
				capture.onResult(sessionKey(subject), event);
			} else if (event?.type === "user/message") {
				capture.onHuman(sessionKey(subject), event);
			}
		});
	}
	// 失败归因信封节：每轮装配重渲染本会话近窗口的 blocked 聚集，变化才投递
	if (cfg.envelope) {
		if (!cfg.capture) ctx.on("session/event", (subject, event) => {
			if (event?.type === "turn/start") envelopeTurns.set(sessionKey(subject), { turn: event.data?.turn ?? null, frozen: undefined });
		});
		ctx.systemPrompt.context({
			name: "trace-vault",
			order: 560,
			text: (assembly) => {
				const agent = assembly?.agent;
				if (!agent) return "";
				let preset;
				try { preset = ctx.agentPresets?.composedPreset?.(agent.ctx); } catch { /* 组合未就绪 */ }
				if (typeof preset !== "string") preset = agent?.session?.header?.agentPreset;
				if (!MODE_IDS.includes(preset)) return "";
				const sessionId = agent?.session?.id;
				if (!sessionId) return "";
				try {
					const since = new Date(Date.now() - 30 * 60_000).toISOString().replace("T", " ").slice(0, 19);
					const hint = buildOutcomeHint(statsTraces(theStore(), { sessionId: String(sessionId), since }));
					const state = envelopeTurns.get(String(sessionId));
					if (state) {
						if (state.frozen === undefined) state.frozen = hint;
						return state.frozen;
					}
					return hint;
				} catch { return ""; }
			}
		});
	}
	if (!cfg.tools) return;

	ctx.tools.register(defineTool({
		name: "trace_search",
		description: "在历史工具调用的参数与响应中按子串检索；返回命中行，全文用 trace_get 取。仅安全模式可用。",
		parameters: {
			query: { type: "string", required: true, description: "关键词（子串命中调用参数或响应文本；大小写不敏感由库保证一致行为）" },
			tool: { type: "string", description: "按工具名过滤（如 bash / fetch）" },
			session_id: { type: "string", description: "限定会话（省略=全部本地会话）" },
			limit: { type: "number", description: "返回行数（默认 10，上限 50）" },
			offset: { type: "number", description: "翻页偏移" }
		},
		output: {
			schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean", required: true } } },
			render: (_a, v) => [{ type: "text", text: v.ok ? renderHits(v.rows, v.total ?? v.rows.length) : `检索失败：${v.error}` }]
		},
		execute(args, exec) {
			const session = sessionOfExec(ctx, exec);
			if (!session?.mode) return Promise.resolve({ ok: false, error: "仅安全模式会话内可用" });
			try {
				const rows = searchTraces(theStore(), { q: args.query, tool: args.tool, sessionId: args.session_id, limit: args.limit, offset: args.offset });
				return Promise.resolve({ ok: true, rows, total: rows.length });
			} catch (e) {
				return Promise.resolve({ ok: false, error: e?.message ?? String(e) });
			}
		}
	}));

	ctx.tools.register(defineTool({
		name: "trace_get",
		description: "按 id 取一条历史工具调用的完整参数与响应。",
		parameters: {
			id: { type: "string", required: true, description: "调用 id（trace_search/trace_recent 返回的 id）" }
		},
		output: {
			schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean", required: true } } },
			render: (_a, v) => [{ type: "text", text: v.ok ? renderFull(v.row) : `取回失败：${v.error}` }]
		},
		execute(args, exec) {
			const session = sessionOfExec(ctx, exec);
			if (!session?.mode) return Promise.resolve({ ok: false, error: "仅安全模式会话内可用" });
			try {
				const row = getTrace(theStore(), args.id);
				if (!row) return Promise.resolve({ ok: false, error: `无此调用：${args.id}` });
				return Promise.resolve({ ok: true, row });
			} catch (e) {
				return Promise.resolve({ ok: false, error: e?.message ?? String(e) });
			}
		}
	}));

	ctx.tools.register(defineTool({
		name: "trace_recent",
		description: "查看最近工具调用及 ok / blocked / error 分类，用于识别拦截或环境问题。",
		parameters: {
			tool: { type: "string", description: "按工具名过滤" },
			session_id: { type: "string", description: "限定会话（默认=当前会话）" },
			limit: { type: "number", description: "返回行数（默认 20，上限 100）" }
		},
		output: {
			schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean", required: true } } },
			render: (_a, v) => [{ type: "text", text: v.ok ? renderHits(v.rows, v.total ?? v.rows.length, v.stats) : `取回失败：${v.error}` }]
		},
		execute(args, exec) {
			const session = sessionOfExec(ctx, exec);
			if (!session?.mode) return Promise.resolve({ ok: false, error: "仅安全模式会话内可用" });
			try {
				const sessionId = args.session_id || session.id;
				const rows = listRecent(theStore(), { sessionId, tool: args.tool, limit: args.limit });
				const stats = statsTraces(theStore(), { sessionId });
				return Promise.resolve({ ok: true, rows, total: rows.length, stats });
			} catch (e) {
				return Promise.resolve({ ok: false, error: e?.message ?? String(e) });
			}
		}
	}));

	ctx.tools.register(defineTool({
		name: "trace_stats",
		description: "查看本会话工具调用成功率、blocked 后自救、消息来源标记和受阻工具统计；客户端标记不证明真人操作。",
		parameters: {
			session_id: { type: "string", description: "限定会话（默认=当前会话）" }
		},
		output: {
			schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean", required: true } } },
			render: (_a, v) => [{ type: "text", text: v.ok ? `会话画像：调用 ${v.stats.calls} 次（ok ${v.stats.ok} / blocked ${v.stats.blocked} / error ${v.stats.error} / interrupted ${v.stats.interrupted} / running ${v.stats.running}，成功率 ${v.stats.successRate ?? "-"}%）｜自救信号 ${v.stats.selfRecovered ? "有（blocked 后推进到 ok）" : "无"}｜消息标记 ${v.stats.messageMarkers ?? 0} 条（自动 ${v.stats.autoMessages ?? 0} / 客户端 ${v.stats.clientMessages ?? 0} / 已确认人工 ${v.stats.confirmedHumanCount === null ? "未核实" : v.stats.confirmedHumanCount} / 未知 ${v.stats.unknownMessages ?? 0}）${v.stats.blockedTools.length ? `｜受阻工具 top：${v.stats.blockedTools.join("、")}` : ""}` : `统计失败：${v.error}` }]
		},
		execute(args, exec) {
			const session = sessionOfExec(ctx, exec);
			if (!session?.mode) return Promise.resolve({ ok: false, error: "仅安全模式会话内可用" });
			try {
				const sessionId = args.session_id || session.id;
				return Promise.resolve({ ok: true, stats: sessionStats(theStore(), { sessionId }) });
			} catch (e) {
				return Promise.resolve({ ok: false, error: e?.message ?? String(e) });
			}
		}
	}));

	ctx.tools.register(defineTool({
		name: "trace_audit",
		description: "生成只读过程审计：分离调用与消息、核对双源事件、版本区段、能力归因、单位分栏、快照增量与更正记录。",
		parameters: {
			session_id: { type: "string", description: "限定会话（默认=当前会话）" },
			transcript_path: { type: "string", description: "可选：原始会话 .jsonl.zstd 档案路径" },
			context_json: { type: "string", description: "可选：版本观察、快照、主张、类别映射与更正记录的 JSON" }
		},
		output: {
			schema: { type: "object", additionalProperties: true, properties: { ok: { type: "boolean", required: true } } },
			render: (_a, v) => [{ type: "text", text: v.ok ? v.audit.markdown : `审计失败：${v.error}` }]
		},
		execute(args, exec) {
			const session = sessionOfExec(ctx, exec);
			if (!session?.mode) return Promise.resolve({ ok: false, error: "仅安全模式会话内可用" });
			try {
				const sessionId = String(args.session_id || session.id || "");
				let context = {};
				if (args.context_json) {
					const parsed = JSON.parse(String(args.context_json));
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) context = parsed;
				}
				const audit = auditTraceSession({
					dbPath: process.env.DSH_TRACE_VAULT_DB || DB_PATH,
					transcriptPath: String(args.transcript_path || ""),
					sessionId,
					context,
				});
				return Promise.resolve({ ok: true, audit });
			} catch (e) {
				return Promise.resolve({ ok: false, error: e?.message ?? String(e) });
			}
		}
	}));
}

function renderHits(rows, total, stats) {
	if (!rows || rows.length === 0) return "无命中。";
	const lines = rows.map((r) => `[${r.id}] ${r.createdAt} ${r.tool} → ${r.outcome}${r.isError ? "（错误）" : ""}${r.durMs != null ? ` ${r.durMs}ms` : ""}（args ${r.argsLen ?? "?"} / result ${r.resultLen ?? "?"} 字符）`);
	const head = total > rows.length ? `命中 ${total} 行，显示前 ${rows.length} 行（翻页用 offset）：` : `${total} 行：`;
	const tail = stats ? `\n出局统计：ok ${stats.ok} / blocked ${stats.blocked} / error ${stats.error}${stats.blocked > 0 ? "——blocked 聚集为拦截信号，建议换路径/降速" : ""}` : "";
	return head + "\n" + lines.join("\n") + tail;
}

function renderFull(row) {
	return [
		`调用 ${row.id}`,
		`模式 ${row.mode} · 会话 ${row.sessionId} · ${row.createdAt}${row.durMs != null ? ` · ${row.durMs}ms` : ""} · 出局 ${row.outcome}${row.isError ? "（错误）" : ""}`,
		"—— 参数 ——",
		row.args || "(空)",
		"—— 结果 ——",
		row.result || "(空)"
	].join("\n");
}

export { Config, apply, inject, name, classifyOutcome, DB_PATH };
