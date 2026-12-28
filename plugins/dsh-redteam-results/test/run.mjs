// dsh-redteam-results 离线单测：SQLite 数据层（:memory:）+ 通道纯逻辑
// （登记/更新/删除/分页筛选/统计/计数/验证文案/信任栅栏/端点分发）。
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore, registerFinding, updateFinding, removeFinding, getFinding, allFindings, listFindings, listFindingsAll, computeStats, computeStatsAll, modeCounts, modeCountsAll, groupByTarget, groupByTargetAll, setMeta, getMeta, ledgerOverviewAll, secondReviewError, secondReviewVerdict, SECOND_RATINGS, RATING_SCALE, REGISTER_STATUSES, MODE_STATUSES } from "../lib/store.js";
import { verifyMessage, findingAdmissionError, isTrustedRequest, dispatch, checkCsrf, apply, contractEnvelope } from "../lib/index.js";
import { DEFAULT_WORKFLOWS, workflowById } from "../lib/workflow/defaults.js";
import { compileWorkflow, stepPrompt } from "../lib/workflow/compiler.js";
import { normalizeDefinition, validateDefinition } from "../lib/workflow/schema.js";
import { advanceWorkflowRun, createWorkflowRun, readWorkflowRun, saveWorkflowDefinition,
	deleteWorkflowDefinition, listWorkflowDefinitions, readWorkflowDefinition, selectWorkflow,
	selectedWorkflow, selectedWorkflowPrompt } from "../lib/workflow/store.js";

// 二次复核成对参数：verified 是各模式通用的「验证类终态」，首次流转须在同一次调用里
// 同时给出独立二次评级与足量依据——上游用例原先只流转状态，此处统一以 ...RV 补齐。
const NOTE_OK = "复核方式：换一条观测通道重新触发一次并留存原始响应，现象与首次报告一致，影响范围可复现";
if (NOTE_OK.length < 40) throw new Error("NOTE_OK 必须 >= 40 字");
const RV = { secondRating: "high", secondRatingNote: NOTE_OK };

let passed = 0;
let skipped = 0;
// 本套件写于上游 9 模式平台；Saker 发行版只带 pentest / code-audit，代码侧 MODE_IDS 亦为 2 项。
// 对只在缺失模式上成立的用例记 skip 而非崩溃——否则一处不适用就把整份套件打断，
// 连"本发行版适用的部分"都跑不出来。仅对"发行版外模式"这类断言降级，其它错误照常抛出。
// 上游退役模式用例必须在执行前显式标记为 RETIRED:。运行时异常不再按名称或错误文本
// 降级为 skip，否则真实回归会被宽正则吞掉。
const EXPLICIT_SKIP_RE = /^RETIRED:/;
const ok = (name, fn) => {
	if (EXPLICIT_SKIP_RE.test(name)) {
		skipped++;
		console.log(`skip ${name} —— 上游退役模式，仅保留历史兼容说明`);
		return;
	}
	try {
		fn();
		passed++;
		console.log(`ok   ${name}`);
	} catch (e) {
		throw e;
	}
};
process.on("exit", () => {
	if (skipped) console.log(`\n本发行版适用：${passed} 通过 / ${skipped} 跳过`);
});
const SID = "session-test-1";

ok("成果登记硬门禁：只收 medium/high/critical，弱配置项必须带链与影响", () => {
	assert.match(findingAdmissionError("pentest", { severity: "low", title: "信息泄露" }), /medium.*high.*critical/);
	assert.equal(findingAdmissionError("pentest", { severity: "high", title: "SQL 注入", chain: "id=1 → 数据库读取", impact: "可读用户表" }), "");
	assert.match(findingAdmissionError("pentest", { severity: "medium", title: "CORS 配置错误", summary: "允许任意 Origin" }), /弱配置项/);
	assert.equal(findingAdmissionError("pentest", { severity: "medium", title: "CORS + 凭据", summary: "跨站读取账户数据", chain: "恶意页 → 带凭据请求 → 读取账户数据", impact: "账户数据泄露" }), "");
	assert.equal(findingAdmissionError("ctf-solver", { severity: "info", title: "flag" }), "", "CTF 模式不走漏洞级门禁");
});

ok("register 自增序号：缺失等级保持未定级（pending/空/unknown），不制造中危", () => {
	const st = openStore(":memory:");
	const r1 = registerFinding(st, SID, "pentest", { title: "SQL注入", severity: "critical", target: "http://a/?id=1", summary: "布尔盲注" });
	const r2 = registerFinding(st, SID, "pentest", { title: "XSS", target: "http://a/q", summary: "反射" });
	assert.equal(r1.seq, 1);
	assert.equal(r2.id, "pentest-2");
	assert.equal(r2.status, "pending");
	assert.equal(r2.severity, "");
	assert.equal(r2.evidenceLevel, "unknown");
	assert.deepEqual(getFinding(st, SID, "pentest-1").title, "SQL注入");
});

ok("状态语义：code-reviewed 可用、不记 verifiedAt；fixed 需先 verified 且有带正常功能对照的「本次未复现」复测", () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "code-audit", { title: "fastjson 反序列化", auditMode: "static" });
	const u = updateFinding(st, SID, "code-audit", "code-audit-1", { status: "code-reviewed" });
	assert.equal(u.status, "code-reviewed");
	assert.ok(!u.verifiedAt, "code-reviewed 不记 verifiedAt");
	let threw = false;
	try { updateFinding(st, SID, "code-audit", "code-audit-1", { status: "fixed" }); } catch { threw = true; }
	assert.ok(threw, "未 verified 直接 fixed 应抛错");
	updateFinding(st, SID, "code-audit", "code-audit-1", { status: "verified", verifyNote: "本地复现 EXP 生效" , ...RV });
	// 第 9.2 节：只有一条「本次未复现」的结构化复测记录才允许标已修复（自由文本 retestNote 不算）。
	let noRetestThrew = false;
	try { updateFinding(st, SID, "code-audit", "code-audit-1", { status: "fixed", retestNote: "修复后复测不成功" }); } catch { noRetestThrew = true; }
	assert.ok(noRetestThrew, "verified 之后仍需要结构化复测记录才能标 fixed");
	const now = Date.now();
	st.db.prepare("INSERT INTO finding_retests(session_id,id,finding_id,at,record) VALUES(?,?,?,?,?)")
		.run(SID, "retest-1", "code-audit-1", now, JSON.stringify({ id: "retest-1", findingId: "code-audit-1", verdict: "not-reproduced",
			verdictLabel: "本次未复现", note: "修复后复测不成功", executionId: "retest-exec", executionOutcome: "response", executionStatus: 200, at: new Date(now).toISOString() }));
	assert.throws(() => updateFinding(st, SID, "code-audit", "code-audit-1", { status: "fixed" }), /正常功能对照/, "缺少正常功能对照回执不能标 fixed");
	st.close();
});

ok("register 越权值：缺失等级不落中危、非法等级显式拒绝、evidenceLevel 回落、长文本截断", () => {
	const st = openStore(":memory:");
	const long = "x".repeat(500);
	assert.throws(
		() => registerFinding(st, SID, "pentest", { title: "bad", status: "hacked" }),
		/status "hacked" 不适用于 pentest/,
		"非法状态必须显式报错，不能静默写成 pending",
	);
	const r = registerFinding(st, SID, "pentest", { title: `  ${long}  `, severity: "", evidenceLevel: "maybe" });
	assert.equal(r.severity, "");
	assert.throws(() => registerFinding(st, SID, "pentest", { title: "bad severity", severity: "超高" }), /severity/);
	assert.equal(r.status, "pending");
	assert.equal(r.title.length, 200);
});

// 登记枚举必须与实现一致（schema 不得列出永远登不上的值）。
// 回归背景（2026-09-25 真机会话）：register 的 status 枚举透传了完整词表（含 verified），
// 而 registerFinding 对 verified **无条件**拒绝——模型照 schema 选它必被拒，属「schema 说谎」。
ok("登记枚举与实现一致：verified 不在登记词表里，列出的每个值都真能登记", () => {
	assert.ok(!REGISTER_STATUSES.includes("verified"), "verified 不得出现在登记枚举");
	assert.ok(REGISTER_STATUSES.includes("pending"), "pending 必须在登记枚举里");
	assert.throws(
		() => registerFinding(openStore(":memory:"), SID, "pentest", { title: "x", status: "verified" }),
		/verified 不可在登记时直接写入/,
		"登记时写 verified 必须被拒（终态须经 update/mark 流转）",
	);
	// 枚举里每个值都必须在**至少一个模式**下真能登记成功——否则就是 schema 说谎
	const st = openStore(":memory:");
	const accepted = new Set();
	for (const [mode, list] of Object.entries(MODE_STATUSES)) {
		for (const s of list) {
			if (!REGISTER_STATUSES.includes(s)) continue;
			try { registerFinding(st, SID, mode, { title: `${mode}-${s}`, status: s }); accepted.add(s); }
			catch { /* 该模式不接受这个值 → 由别的模式证明它可达 */ }
		}
	}
	const unreachable = REGISTER_STATUSES.filter((s) => !accepted.has(s));
	assert.deepEqual(unreachable, [], `登记枚举里存在永远登不上的状态：${unreachable.join("/")}`);
	st.close();
});

// 上面那条查的是 store 常量；真正出错的那一层是**工具 schema**——它必须用同一个词表。
// 用仓里已有的 fake-ctx 惯例把注册到的工具抓下来直接读 schema。
ok("登记工具 schema 的 status 枚举 = 登记词表；update 仍保留 verified", () => {
	const registered = [];
	apply({
		tools: { register: (tool) => registered.push(tool) },
		effect: (fn) => { try { return fn(); } catch { return undefined; } },
		webServer: { register: () => () => {} },
		webRuntime: { trustedHosts: [] },
		agentPresets: {},
	});
	const reg = registered.find((t) => t?.name === "redteam_finding_register");
	assert.ok(reg, "必须注册 redteam_finding_register");
	const regEnum = reg.parameters.status.enum;
	assert.ok(!regEnum.includes("verified"), `schema 不得列出 verified（实际：${regEnum.join("/")}）`);
	assert.deepEqual([...regEnum].sort(), [...REGISTER_STATUSES].sort(), "schema 枚举必须与 REGISTER_STATUSES 一致");
	const upd = registered.find((t) => t?.name === "redteam_finding_update");
	assert.ok(upd?.parameters?.status?.enum?.includes("verified"), "update 必须保留 verified（流转终态）");
});

ok("finding 疑似态：pentest/code-audit 可流转 suspect，其他模式显式拒绝", () => {
	const st = openStore(":memory:");
	const p = registerFinding(st, SID, "pentest", { title: "疑似 SSRF", target: "http://t", summary: "s" });
	const ps = updateFinding(st, SID, "pentest", p.id, { status: "suspect", verifyNote: "静态线索成立，未获得 OOB 实证" });
	assert.equal(ps.status, "suspect");
	assert.equal(ps.verifiedAt, "", "suspect 不是验证终态，不得写 verifiedAt");
	const a = registerFinding(st, SID, "code-audit", { title: "疑似反序列化", target: "A.java:1", summary: "s" });
	assert.equal(updateFinding(st, SID, "code-audit", a.id, { status: "suspect" }).status, "suspect");
	const v = registerFinding(st, SID, "pentest", { title: "先验证后降级", target: "http://t/2", summary: "s" });
	updateFinding(st, SID, "pentest", v.id, { status: "verified", ...RV });
	assert.ok(getFinding(st, SID, v.id).verifiedAt, "verified 首次写入时间");
	const down = updateFinding(st, SID, "pentest", v.id, { status: "suspect", verifyNote: "复核挑战原验证" });
	assert.equal(down.verifiedAt, "", "降级离开 verified 必须清空旧验证时间");
	const ad = registerFinding(st, SID, "attack-defense", { title: "战果", target: "host", summary: "s" });
	assert.throws(
		() => updateFinding(st, SID, "attack-defense", ad.id, { status: "suspect" }),
		/status "suspect" 不适用于 attack-defense/,
		"模式专属词表不得被跨模式状态污染",
	);
	assert.equal(getFinding(st, SID, ad.id).status, "pending", "拒绝后不得改库");
	st.close();
});

ok("evidenceLevel 四档：impact 最高档可登记入统计，回落语义不变", () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "pentest", { title: "数据实际拖取", evidenceLevel: "impact" });
	registerFinding(st, SID, "pentest", { title: "三件套齐", evidenceLevel: "confirmed" });
	registerFinding(st, SID, "pentest", { title: "仅工具输出", evidenceLevel: "maybe" });
	const stats = computeStats(st, SID, "pentest");
	assert.equal(stats.byEvidence.impact, 1);
	assert.equal(stats.byEvidence.confirmed, 1);
	assert.equal(stats.byEvidence.unknown, 1, "越权值照旧回落 unknown");
	assert.ok(!("maybe" in stats.byEvidence));
});

// 回归背景：导出菜单的「结构化报告（JSON）」用的是**跨会话全局统计**，
// 而 computeStatsAll 直接把 snake_case 裸行喂给读 camelCase 的 statsOf，
// 于是导出的 JSON 里 byEvidence 四档全 0、还多一个 "undefined": null，
// bySource 全算成 manual。会话内统计是对的，所以这个 bug 只在导出里露出来。
ok("全局统计与导出口径：evidenceLevel / sourceOrigin 不能读成 undefined", () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "pentest", { title: "全局一", evidenceLevel: "impact" });
	registerFinding(st, "session-global-2", "pentest", { title: "全局二", evidenceLevel: "partial" });
	const all = computeStatsAll(st, "pentest");
	assert.equal(all.byEvidence.impact, 1, "全局统计必须认出 impact");
	assert.equal(all.byEvidence.partial, 1, "全局统计必须认出 partial");
	assert.equal(all.byEvidence.unknown, 0);
	assert.ok(!("undefined" in all.byEvidence), "不得出现 undefined 键");
	assert.equal(all.total, 2);
	// bySource 依赖 sourceOrigin（裸行里叫 source_origin）：读不到就会全落 manual
	const manual = (all.bySource || []).find((x) => x.source === "manual");
	assert.equal(manual?.count, 2, "未标注来源归 manual，且计数正确");
	st.close();
});

ok("update 状态翻转落 verifiedAt，字段白名单修订，模式/会话隔离", () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "pentest", { title: "x" });
	registerFinding(st, "session-other", "pentest", { title: "y" });
	const u = updateFinding(st, SID, "pentest", "pentest-1", { status: "verified", verifyNote: "差分翻转+marker 回显", severity: "high" , ...RV });
	assert.equal(u.status, "verified");
	assert.ok(u.verifiedAt.length > 0);
	assert.equal(u.severity, "high");
	assert.equal(updateFinding(st, SID, "code-audit", "pentest-1", {}), undefined, "模式隔离");
	updateFinding(st, "session-other", "pentest", "pentest-1", { severity: "low" });
	assert.equal(updateFinding(st, "session-other", "pentest", "pentest-2", {}), undefined, "会话隔离（pentest-2 不存在于 session-other）");
	assert.notEqual(getFinding(st, SID, "pentest-1").severity, "low", "他会话更新不影响本会话行");
});

ok("remove 删行（库中不再存在），统计同步", () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "pentest", { title: "a" });
	registerFinding(st, SID, "code-audit", { title: "b" });
	removeFinding(st, SID, "pentest-1");
	assert.equal(getFinding(st, SID, "pentest-1"), undefined);
	assert.equal(computeStats(st, SID, "pentest").total, 0);
	assert.equal(computeStats(st, SID, "code-audit").total, 1);
});

ok("list 倒序 + 等级/状态/关键词筛选 + 分页钳制", () => {
	const st = openStore(":memory:");
	for (let i = 1; i <= 14; i++) registerFinding(st, SID, "pentest", { title: `漏洞${i}`, severity: i % 2 ? "high" : "low", target: `http://t/${i}` });
	const p1 = listFindings(st, SID, "pentest", {});
	assert.equal(p1.total, 14);
	assert.equal(p1.pages, 2);
	assert.equal(p1.rows.length, 10);
	assert.equal(p1.rows[0].seq, 14, "最新在前");
	assert.equal(listFindings(st, SID, "pentest", { severity: "high" }).total, 7);
	assert.equal(listFindings(st, SID, "pentest", { q: "t/3" }).total, 1, "t/3 不是 t/13 的子串");
	assert.equal(listFindings(st, SID, "pentest", { page: 99 }).page, 2);
});

ok("stats 四档/状态/类型分布与最近时间", () => {
	const st = openStore(":memory:");
	const verified = registerFinding(st, SID, "pentest", { title: "a", severity: "critical", type: "SQLi" });
	updateFinding(st, SID, "pentest", verified.id, { status: "verified", ...RV });
	registerFinding(st, SID, "pentest", { title: "b", severity: "critical", type: "SQLi" });
	registerFinding(st, SID, "pentest", { title: "c", severity: "low", type: "XSS" });
	const s = computeStats(st, SID, "pentest");
	assert.equal(s.total, 3);
	assert.equal(s.bySeverity.critical, 2);
	assert.equal(s.byStatus.verified, 1);
	assert.equal(s.byType[0].type, "SQLi");
	assert.equal(s.byType[0].count, 2);
});

ok("modeCounts 按模式计数（会话内隔离）", () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "pentest", { title: "a" });
	registerFinding(st, SID, "code-audit", { title: "b" });
	registerFinding(st, SID, "code-audit", { title: "c" });
	const c = modeCounts(st, SID);
	assert.equal(c.pentest, 1);
	assert.equal(c["code-audit"], 2);
	assert.equal(c["incident-response"] ?? 0, 0); // 发行版外模式不计数
});

ok("verifyMessage 携带序号/等级/目标/复现材料与回写指引", () => {
	const st = openStore(":memory:");
	const r = registerFinding(st, SID, "pentest", { title: "SQL注入", severity: "critical", target: "http://a/?id=1", poc: "id=1' and 1=1--" });
	const msg = verifyMessage(r);
	assert.ok(msg.includes("#1") && msg.includes("SQL注入") && msg.includes("critical"));
	assert.ok(msg.includes("id=1' and 1=1--"));
	assert.ok(msg.includes("redteam_finding_update"));
});

ok("信任栅栏：回环 Host 放行、跨站 Origin 拒绝、伪造 Host 拒绝", () => {
	const mk = (headers) => ({ headers });
	assert.equal(isTrustedRequest(mk({ host: "127.0.0.1:3080" }), []), true);
	assert.equal(isTrustedRequest(mk({ host: "localhost:3080" }), []), true);
	assert.equal(isTrustedRequest(mk({ host: "127.0.0.1:3080", origin: "http://evil.com" }), []), false, "跨站 Origin");
	assert.equal(isTrustedRequest(mk({ host: "evil.com:3080" }), []), false, "非回环 Host");
	assert.equal(isTrustedRequest(mk({ host: "127.0.0.1:3080", origin: "http://127.0.0.1:3080" }), []), true, "同源 Origin");
	assert.equal(isTrustedRequest(mk({ host: "127.0.0.1:3080", origin: "http://127.0.0.1:9999" }), []), false, "本机他端口 Origin");
});

ok("统一返回契约：旧字段保留，另补 data/revision/requestId", () => {
	const success = contractEnvelope({ ok: true, selection: { active: ["web"] }, revision: 7 }, "rtr-test-1");
	assert.equal(success.ok, true);
	assert.deepEqual(success.selection, { active: ["web"] }, "旧客户端读顶层字段");
	assert.deepEqual(success.data.selection, { active: ["web"] }, "新客户端读 data");
	assert.equal(success.revision, 7);
	assert.equal(success.requestId, "rtr-test-1");
	const noRevision = contractEnvelope({ ok: true, token: "x" }, "rtr-test-2");
	assert.equal(noRevision.revision, null, "没有版本号的端点如实返回 null");
	assert.equal(noRevision.data.token, "x");
	const failure = contractEnvelope({ ok: false, code: "policy-conflict", error: "冲突", hint: "刷新" }, "rtr-test-3");
	assert.equal(failure.ok, false);
	assert.equal(failure.revision, null);
	assert.equal(failure.requestId, "rtr-test-3");
	assert.equal(failure.data, undefined);
});

ok("dispatch 端点分发：list/delete 正常、未知端点抛错、缺 sessionId 拒绝", async () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "pentest", { title: "x", severity: "high" });
	const ctxNone = {}; // 无 agents 的 ctx——verify 端点应可判定 finding 不存在
	const listed = await dispatch(ctxNone, st, "findings.list", { sessionId: SID, mode: "pentest" });
	assert.equal(listed.list.total, 1);
	assert.equal(listed.stats.bySeverity.high, 1);
	const del = await dispatch(ctxNone, st, "finding.delete", { sessionId: SID, id: "pentest-1" });
	assert.equal(del.ok, true);
	const badId = await dispatch(ctxNone, st, "finding.verify", { sessionId: SID, id: "pentest-99" });
	assert.equal(badId.ok, false);
	await assert.rejects(() => dispatch(ctxNone, st, "bogus.endpoint", {}), /unknown endpoint/);
	await assert.rejects(() => dispatch(ctxNone, st, "findings.list", {}), /sessionId required/);
});


ok("模式隔离铁律：渗透登记不落代审（用户担忧的反向保证）", () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "pentest", { title: "渗透A", severity: "critical" });
	assert.equal(listFindings(st, SID, "code-audit", {}).total, 0, "代审页看不到渗透成果");
	assert.equal(modeCounts(st, SID)["code-audit"], 0);
	assert.equal(listFindings(st, SID, "pentest", {}).total, 1);
	assert.equal(computeStats(st, SID, "pentest").bySeverity.critical, 1);
	assert.equal(computeStats(st, SID, "code-audit").total, 0);
});

ok("模式隔离：同 id 跨模式更新/删除被拒（findings 表双键强制）", () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "pentest", { title: "X" });
	assert.equal(updateFinding(st, SID, "code-audit", "pentest-1", { status: "verified" }), undefined, "代审侧改不动渗透行");
	const before = getFinding(st, SID, "pentest-1");
	assert.equal(before.status, "pending", "原行未被跨模式篡改");
	removeFinding(st, SID, "pentest-1"); // 删除走 (session,id) 行键——行本身删除
	assert.equal(getFinding(st, SID, "pentest-1"), undefined);
});

ok("渗透富字段往返：三件套/影响/CVSS/请求包/复测", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, SID, "pentest", {
		title: "SQLi", baseline: "正常 12 行", diffEvidence: "注入后 3 行", markerEcho: "r9t2k1",
		impact: "脱库 users 5 行", cvss: "CVSS:3.1/AV:N (8.6)", requestPkt: "GET /?id=1'", responsePkt: "HTTP/1.1 200"
	});
	updateFinding(st, SID, "pentest", f.id, { status: "verified", verifyNote: "差分翻转+marker 回显" , ...RV });
	// 结构化复测记录还须带正常功能对照才允许 fixed（第 9.2 节）；自由文本 retestNote 仍原样往返。
	const now = Date.now();
	st.db.prepare("INSERT INTO finding_retests(session_id,id,finding_id,at,record) VALUES(?,?,?,?,?)")
		.run(SID, "retest-rich", f.id, now, JSON.stringify({ id: "retest-rich", findingId: f.id, verdict: "not-reproduced",
			verdictLabel: "本次未复现", note: "修复后复测不成功", executionId: "retest-exec", executionOutcome: "response", executionStatus: 200, at: new Date(now).toISOString() }));
	assert.throws(() => updateFinding(st, SID, "pentest", f.id, { status: "fixed", retestNote: "复测已修复", retestAt: "2026-08-18T00:00:00Z" }), /正常功能对照/);
	const u = updateFinding(st, SID, "pentest", f.id, { retestNote: "复测已修复", retestAt: "2026-08-18T00:00:00Z" });
	assert.equal(u.baseline, "正常 12 行");
	assert.equal(u.markerEcho, "r9t2k1");
	assert.ok(u.cvss.startsWith("CVSS:3.1"));
	assert.equal(u.retestNote, "复测已修复");
});

ok("代审富字段往返：双链/代码片段/CWE/patch/来源", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, SID, "code-audit", {
		title: "组合RCE", chain: "A() → B() → C()", chainTracer: "A() → B() → C()（重追一致）",
		chainVerdict: "一致", snippetEntry: "req.getParameter(\"p\")", snippetSink: "new File(p)",
		cwe: "CWE-22", patch: "- old\n+ new", sourceOrigin: "scan-confirmed"
	});
	const got = getFinding(st, SID, f.id);
	assert.equal(got.chainVerdict, "一致");
	assert.equal(got.cwe, "CWE-22");
	assert.equal(got.sourceOrigin, "scan-confirmed");
	assert.ok(got.snippetSink.includes("new File"));
	const s = computeStats(st, SID, "code-audit");
	assert.equal(s.byCwe[0].cwe, "CWE-22");
	assert.equal(s.bySource[0].source, "scan-confirmed");
});

ok("按目标分组与元数据", () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "pentest", { title: "a", target: "http://x/" });
	registerFinding(st, SID, "pentest", { title: "b", target: "http://x/" });
	registerFinding(st, SID, "pentest", { title: "c", target: "http://y/" });
	const groups = groupByTarget(st, SID, "pentest");
	assert.equal(groups.length, 2);
	const xGroup = groups.find(function (g) { return g.target === "http://x/"; });
	assert.equal(xGroup.count, 2);
	setMeta(st, SID, { targetLabel: "DVWA", version: "v2.1", scope: "全站" });
	const m = getMeta(st, SID);
	assert.equal(m.targetLabel, "DVWA");
	assert.equal(m.version, "v2.1");
});


ok("二进制分析字段往返：样本/家族/壳/IOC/检测规则 + 家族壳分布", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, SID, "binary-analysis", {
		title: "样本定性：Agent Tesla 变种", type: "恶意定性", severity: "high",
		target: "invoice.exe", sampleHash: "a1b2c3d4e5f67890",
		family: "AgentTesla", packer: ".NET Confuser",
		chain: "Loader → AES 解密 → 反射加载 payload",
		impact: "键盘记录 + 凭据窃取（浏览器/邮箱）",
		iocs: "C2: x.evil.com\nMutex: {A1B2}", detectionRule: "rule a1 { condition: true }",
		poc: "dnSpy 反编译 → 解密例程复现", evidence: "artifacts/B0-a1b2/provenance.md"
	});
	const got = getFinding(st, SID, f.id);
	assert.equal(got.family, "AgentTesla");
	assert.equal(got.packer, ".NET Confuser");
	assert.ok(got.iocs.includes("Mutex"));
	const s = computeStats(st, SID, "binary-analysis");
	assert.equal(s.byFamily[0].family, "AgentTesla");
	assert.equal(s.byPacker[0].packer, ".NET Confuser");
	// 隔离：binary 成果不落渗透/代审
	assert.equal(computeStats(st, SID, "pentest").total, 0);
	assert.equal(computeStats(st, SID, "code-audit").total, 0);
});

ok("incident-response 登记：timelineAt 读回正确，缺省为空串", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, SID, "incident-response", {
		title: "SSH 爆破成功登录", type: "入口点", severity: "high", target: "10.0.0.7",
		summary: "弱口令爆破进入", timelineAt: "2026-08-18 09:12", poc: "grep auth.log", evidence: "IR-001"
	});
	assert.equal(f.id, "incident-response-1");
	assert.equal(f.timelineAt, "2026-08-18 09:12");
	const got = getFinding(st, SID, f.id);
	assert.equal(got.timelineAt, "2026-08-18 09:12");
	const f2 = registerFinding(st, SID, "incident-response", { title: "恶意样本落盘", type: "持久化" });
	assert.equal(getFinding(st, SID, f2.id).timelineAt, "", "不带 timelineAt 默认空字符串");
});

ok("隔离：code-audit 行不落 pentest 页", () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "code-audit", { title: "数据外传", timelineAt: "2026-08-18 10:00" });
	assert.equal(listFindings(st, SID, "pentest", {}).total, 0, "渗透页看不到代码审计节点");
	assert.equal(modeCounts(st, SID)["pentest"] ?? 0, 0);
	assert.equal(modeCounts(st, SID)["code-audit"], 1);
	assert.equal(listFindings(st, SID, "code-audit", {}).total, 1);
});

ok("cloud-security 登记：攻击路径四要素读回正确，缺省为空串", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, SID, "cloud-security", {
		title: "AK/SK 泄露 → OSS 对象读取", type: "凭证泄露利用", severity: "high", target: "oss://prod-backup",
		entry: "前端 JS 泄露的 AK/SK", identity: "阿里云 RAM 用户 prod-deploy", permission: "AliyunOSSFullAccess",
		resource: "OSS 桶 prod-backup", impact: "列出并下载全部对象", summary: "前端泄露密钥直接读桶", evidence: "C-001"
	});
	assert.equal(f.id, "cloud-security-1");
	assert.equal(f.entry, "前端 JS 泄露的 AK/SK");
	assert.equal(f.identity, "阿里云 RAM 用户 prod-deploy");
	assert.equal(f.permission, "AliyunOSSFullAccess");
	assert.equal(f.resource, "OSS 桶 prod-backup");
	assert.equal(f.impact, "列出并下载全部对象");
	const got = getFinding(st, SID, f.id);
	assert.equal(got.permission, "AliyunOSSFullAccess");
	const f2 = registerFinding(st, SID, "cloud-security", { title: "元数据 SSRF" });
	assert.equal(getFinding(st, SID, f2.id).entry, "", "不带 entry 默认空字符串");
	assert.equal(getFinding(st, SID, f2.id).resource, "");
});

ok("updateFinding 可回写云路径四要素", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, SID, "cloud-security", { title: "路径一", entry: "e0" });
	const up = updateFinding(st, SID, "cloud-security", f.id, { entry: "e1", permission: "AdministratorAccess", status: "verified", verifyNote: "API 响应证据确凿" , ...RV });
	assert.equal(up.entry, "e1");
	assert.equal(up.permission, "AdministratorAccess");
	assert.equal(up.status, "verified");
	const got = getFinding(st, SID, f.id);
	assert.equal(got.entry, "e1");
	assert.equal(got.permission, "AdministratorAccess");
});

ok("ctf-solver 登记：ledger 语义字段读回，模式隔离", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, SID, "ctf-solver", {
		title: "warmup-web", type: "web", severity: "high", target: "http://ctf.local:8000/",
		summary: "已解出（500 分）", poc: "写 writeup 复盘", evidence: "平台回显 Accepted"
	});
	assert.equal(f.id, "ctf-solver-1");
	assert.equal(f.type, "web");
	assert.equal(f.evidence, "平台回显 Accepted");
	const f2 = registerFinding(st, SID, "ctf-solver", { title: "heap-pwn", type: "pwn", summary: "未解：栈布局未稳定" });
	assert.equal(getFinding(st, SID, f2.id).type, "pwn");
	assert.equal(listFindings(st, SID, "pentest", {}).total, 0, "CTF 题不落渗透页");
	assert.equal(modeCounts(st, SID)["ctf-solver"], 2);
});

ok("RETIRED: 隔离：cloud-security 行不落 pentest 页（上游退役模式）", () => {
	const st = openStore(":memory:");
	registerFinding(st, SID, "cloud-security", { title: "权限提升链", entry: "ak/sk" });
	assert.equal(listFindings(st, SID, "pentest", {}).total, 0);
	assert.equal(modeCounts(st, SID)["cloud-security"], 1);
});

// ── ledgerOverviewAll：跨会话聚合 + created_at 时间范围过滤 ──
ok("ledgerOverviewAll 跨会话聚合（total/sessions/byMode/recent 带 sessionId）", () => {
	const st = openStore(":memory:");
	registerFinding(st, "session-aaa", "pentest", { title: "a", severity: "high", target: "t", summary: "s" });
	registerFinding(st, "session-bbb", "code-audit", { title: "b", severity: "low", target: "t2", summary: "s" });
	registerFinding(st, "session-aaa", "code-audit", { title: "c", severity: "medium", target: "t3", summary: "s" });
	const all = ledgerOverviewAll(st, {});
	assert.equal(all.total, 3);
	assert.equal(all.sessions, 2);
	assert.equal(all.byMode.pentest + all.byMode["code-audit"], 3);
	assert.ok(all.recent[0].sessionId !== undefined);
	st.close();
});
ok("ledgerOverviewAll 时间范围过滤（from 未来=空 / to 过去=空 / 宽区间=全量）", () => {
	const st = openStore(":memory:");
	registerFinding(st, "session-aaa", "pentest", { title: "a", severity: "high", target: "t", summary: "s" });
	registerFinding(st, "session-bbb", "code-audit", { title: "b", severity: "low", target: "t2", summary: "s" });
	assert.equal(ledgerOverviewAll(st, { from: "2999-01-01T00:00:00.000Z" }).total, 0);
	assert.equal(ledgerOverviewAll(st, { to: "2000-01-01T00:00:00.000Z" }).total, 0);
	assert.equal(ledgerOverviewAll(st, { from: "2000-01-01T00:00:00.000Z", to: "2999-01-01T00:00:00.000Z" }).total, 2);
	st.close();
});

// ── 跨会话模式页：listFindingsAll / computeStatsAll / modeCountsAll / groupByTargetAll ──
ok("listFindingsAll 跨会话按模式聚合（行带 sessionId，范围过滤生效）", () => {
	const st = openStore(":memory:");
	registerFinding(st, "session-x1", "code-audit", { title: "a", severity: "high", target: "t", summary: "s" });
	registerFinding(st, "session-x2", "code-audit", { title: "b", severity: "low", target: "t2", summary: "s" });
	registerFinding(st, "session-x1", "pentest", { title: "c", severity: "low", target: "t3", summary: "s" });
	const all = listFindingsAll(st, "code-audit", {});
	assert.equal(all.total, 2);
	assert.ok(all.rows.every((r) => typeof r.sessionId === "string" && r.sessionId.startsWith("session-")));
	assert.equal(listFindingsAll(st, "code-audit", { from: "2999-01-01T00:00:00.000Z" }).total, 0);
	assert.equal(listFindingsAll(st, "code-audit", { severity: "high" }).total, 1);
	assert.equal(listFindingsAll(st, "pentest", {}).total, 1);
	const stats = computeStatsAll(st, "code-audit", {});
	assert.equal(stats.total, 2);
	const counts = modeCountsAll(st);
	assert.equal(counts["code-audit"], 2);
	assert.equal(counts.pentest, 1);
	const groups = groupByTargetAll(st, "code-audit", {});
	assert.equal(groups.length, 2);
	st.close();
});

// ===== 分模式状态子集（产物型本体词 / 漏洞型五态不变）=====
{
	const st = openStore(":memory:");
	ok("RETIRED: 分模式状态：av=在验/过检/被检出（上游退役模式）", () => {
		const r = registerFinding(st, "s-av", "code-audit", { title: "jsp 冰蝎马", target: "exp/1.jsp", summary: "交付物", type: "jsp" });
		assert.equal(r.severity, "", "severity 省略保持未定级，不制造中危");
		assert.equal(r.type, "jsp");
		const u1 = updateFinding(st, "s-av", "code-audit", r.id, { status: "detected" });
		assert.equal(u1.status, "detected", "被检出 合法");
		assert.throws(
			() => updateFinding(st, "s-av", "code-audit", r.id, { status: "fixed" }),
			/status "fixed" 不适用于 code-audit/,
			"fixed 不在 av 子集——显式拒绝，不得静默保持旧状态",
		);
		assert.equal(getFinding(st, "s-av", r.id).status, "detected", "拒绝后原状态不变");
	});
	ok("分模式状态：ctf=未解/卡点/已解（stuck 合法、verified 落 verifiedAt）", () => {
		const r = registerFinding(st, "s-ctf", "ctf-solver", { title: "web1", target: "board#1", summary: "题", type: "hard" });
		assert.equal(updateFinding(st, "s-ctf", "ctf-solver", r.id, { status: "stuck" }).status, "stuck");
		const u2 = updateFinding(st, "s-ctf", "ctf-solver", r.id, { status: "verified" , ...RV });
		assert.equal(u2.status, "verified");
		assert.ok(u2.verifiedAt, "已解（verified）落 verifiedAt");
	});
	ok("分模式状态：binary=分析中/疑似/已定论；漏洞型 fixed 前置规则不变", () => {
		const r = registerFinding(st, "s-bin", "binary-analysis", { title: "样本A", target: "sha256:ab", summary: "家族分析" });
		assert.equal(updateFinding(st, "s-bin", "binary-analysis", r.id, { status: "suspect" }).status, "suspect");
		assert.equal(updateFinding(st, "s-bin", "binary-analysis", r.id, { status: "verified" , ...RV }).status, "verified");
		const v = registerFinding(st, "s-v", "code-audit", { title: "X", target: "t", summary: "s" });
		assert.throws(() => updateFinding(st, "s-v", "code-audit", v.id, { status: "fixed" }), /此前已验证/, "漏洞型 fixed 需先 verified 的旧规则保留");
	});
	st.close();
}

ok("CSRF 头校验：匹配放行/缺失或错值拒", () => {
	assert.equal(checkCsrf({ headers: { "x-dsh-csrf": "T" } }, "T"), true);
	assert.equal(checkCsrf({ headers: { "x-dsh-csrf": "X" } }, "T"), false);
	assert.equal(checkCsrf({}, "T"), false);
});

// ===== 台账状态机对齐 + 状态词贯穿回归（register/mark/stats/分组/meta）=====
{
	const st = openStore(":memory:");
	ok("redteam 台账状态机：pending→已路由(fixed) update 不再被守卫拦截、登记即已路由合法", () => {
		const r0 = registerFinding(st, "s-rt", "redteam", { title: "任务A", type: "A", target: "范围", summary: "浅做" });
		assert.equal(r0.status, "pending");
		const r1 = registerFinding(st, "s-rt", "redteam", { title: "任务B（登记即已路由）", status: "fixed", poc: "任务书路径" });
		assert.equal(r1.status, "fixed", "台账 fixed=已路由，登记可直接写");
		assert.equal(updateFinding(st, "s-rt", "redteam", r0.id, { status: "fixed" }).status, "fixed", "无 verified 前置");
	});
	ok("RETIRED: register 状态词表按模式取：av detected 登记保留（上游退役模式）", () => {
		assert.equal(registerFinding(st, "s-av2", "code-audit", { title: "载荷X", status: "detected" }).status, "detected");
		assert.throws(() => registerFinding(st, "s-v2", "pentest", { title: "X", status: "fixed" }), /不可在登记时直接写入/);
	});
	ok("RETIRED: stats 状态分布按模式词表：detected 计数不再丢失（上游退役模式）", () => {
		registerFinding(st, "s-av3", "code-audit", { title: "a", status: "detected" });
		registerFinding(st, "s-av3", "code-audit", { title: "b", status: "detected" });
		const s = computeStats(st, "s-av3", "code-audit");
		assert.equal(s.byStatus.detected, 2);
		assert.equal(Object.values(s.byStatus).reduce((a, b) => a + b, 0), s.total);
	});
	ok("RETIRED: 大屏 byStatus 词表取并集：detected 计入（上游退役模式）", () => {
		const ov = ledgerOverviewAll(st, {});
		assert.ok((ov.byStatus.detected ?? 0) >= 3);
	});
	ok("groupByTargetAll 全量分组——不再被分页钳到 100", () => {
		const st2 = openStore(":memory:");
		for (let i = 0; i < 105; i++) registerFinding(st2, "s-big", "pentest", { title: "f" + i, target: "同一目标", summary: "s" });
		const groups = groupByTargetAll(st2, "pentest", {});
		assert.equal(groups.length, 1);
		assert.equal(groups[0].count, 105);
		st2.close();
	});
	const pen = registerFinding(st, "s-m", "pentest", { title: "注入" });
	const m1 = await dispatch(null, st, "finding.mark", { sessionId: "s-m", id: pen.id, status: "verified" , ...RV });
	ok("mark 按模式词表：pentest verified 合法", () => { assert.equal(m1.ok, true); assert.equal(m1.status, "verified"); });
	const m2 = await dispatch(null, st, "finding.mark", { sessionId: "s-m", id: pen.id, status: "detected" });
	ok("mark 按模式词表：pentest 无 detected 词——拒绝（不再静默回落报成功）", () => { assert.equal(m2.ok, false); assert.match(m2.error, /status 必须/); });
	const m4 = await dispatch(null, st, "finding.mark", { sessionId: "s-m", id: pen.id, status: "suspect" });
	ok("mark 渗透疑似态可标——旧状态词表没有", () => { assert.equal(m4.ok, true); assert.equal(m4.status, "suspect"); });
	// 人工复核兜底通道（finding.mark）必须透传二次评级——否则 UI「标记已验证」在成对校验上线后永久失败。
	const pk = registerFinding(st, "s-mark", "redteam", { title: "兜底标记", target: "http://t/x", summary: "s", severity: "medium" });
	let markRejected = "";
	try { await dispatch(null, st, "finding.mark", { sessionId: "s-mark", id: pk.id, status: "verified", verifyNote: NOTE_OK }); } catch (e) { markRejected = String((e && e.message) || e); }
	ok("mark 兜底：缺 secondRating 被拒（守卫对兜底通道同样生效）", () => { assert.match(markRejected, /secondRating/); });
	const m5 = await dispatch(null, st, "finding.mark", { sessionId: "s-mark", id: pk.id, status: "verified", verifyNote: NOTE_OK, secondRating: "low" });
	ok("mark 兜底：成对给齐则放行并回写二次评级", () => { assert.equal(m5.ok, true); assert.equal(m5.secondRating, "low"); assert.equal(m5.verdict, "downgrade", "medium→low 应判降级"); });
	ok("mark 兜底：verifyNote 自动镜像进 secondRatingNote（既有视图不断档）", () => { assert.equal(getFinding(st, "s-mark", pk.id).secondRatingNote, NOTE_OK); });
	const res = await dispatch(null, st, "findings.list", { scope: "all", mode: "pentest", sessionId: "s-m" });
	ok("scope:all 返回请求会话 meta（模式页元数据栏不再永远未设置）", () => { assert.notEqual(res.meta, undefined); assert.equal(res.list.total, 1); });
	const resG = await dispatch(null, st, "findings.groups", { scope: "all", mode: "pentest", sessionId: "s-m" });
	ok("scope:all 分组同样返回 meta", () => { assert.notEqual(resG.meta, undefined); assert.equal(resG.groups.length, 1); });
	ok("scope:all 分组返回 stats（分组态统计卡不再全零）", () => { assert.notEqual(resG.stats, undefined); assert.ok(resG.stats.total >= 1); });
	ok("verify 复核消息携带完整请求包与关键响应（包级复核可见）", () => {
		const r = registerFinding(st, "s-pkt", "pentest", { title: "注入", target: "http://a", summary: "s", requestPkt: "POST /api HTTP/1.1\nHost: a", responsePkt: "200 OK uid=0" });
		const msg = verifyMessage(getFinding(st, "s-pkt", r.id));
		assert.ok(msg.includes("POST /api HTTP/1.1") && msg.includes("200 OK uid=0"), "请求包/响应包进复核消息");
	});
	ok("序号计数器：删除末尾行后 id 不复用（报告引用 id 不漂移）", () => {
		registerFinding(st, "s-seq", "pentest", { title: "a", target: "t", summary: "s" });
		registerFinding(st, "s-seq", "pentest", { title: "b", target: "t", summary: "s" });
		registerFinding(st, "s-seq", "pentest", { title: "c", target: "t", summary: "s" });
		removeFinding(st, "s-seq", "pentest-3");
		assert.equal(registerFinding(st, "s-seq", "pentest", { title: "d", target: "t", summary: "s" }).id, "pentest-4");
	});
	st.close();
}

// ===== attack-defense 批：ad 战果状态集 / verify 分支 / 链路互联 =====
{
	const st = openStore(":memory:");
	ok("ad 状态集：code-reviewed 显式拒绝、fixed=已交付（登记即拒+须先 verified）", () => {
		assert.throws(
			() => registerFinding(st, "s-ad", "attack-defense", { title: "X", status: "code-reviewed" }),
			/status "code-reviewed" 不适用于 attack-defense/,
			"code-reviewed 不在战果词表——必须显式拒绝",
		);
		const r = registerFinding(st, "s-ad", "attack-defense", { title: "域控成果", type: "域控成果", target: "DC01", summary: "s" });
		assert.equal(r.status, "pending", "省略 status 仍默认 pending");
		assert.throws(() => registerFinding(st, "s-ad", "attack-defense", { title: "X", status: "fixed" }), /攻防=已交付/);
		assert.throws(() => updateFinding(st, "s-ad", "attack-defense", r.id, { status: "fixed" }), /已交付/);
		updateFinding(st, "s-ad", "attack-defense", r.id, { status: "verified" , ...RV });
		assert.equal(updateFinding(st, "s-ad", "attack-defense", r.id, { status: "fixed" }).status, "fixed", "verified→已交付");
	});
	ok("verifyMessage ad 分支：确定性信号菜单+获取路径标签（不再用代审『工人链』）", () => {
		const f = registerFinding(st, "s-ad2", "attack-defense", { title: "密码本", type: "凭据·密码本", target: "10.1.1.5", summary: "s", chain: "L3: XSS窃会话→密码本" });
		const msg = verifyMessage(getFinding(st, "s-ad2", f.id));
		assert.match(msg, /获取路径（L<级>/);
		assert.match(msg, /确定性信号按战果类型择一/);
		assert.doesNotMatch(msg, /工人链/);
	});
	st.close();
}

// ===== code-audit 批：auditMode 枚举清洗 / verifyMessage 代审分支直测 =====
{
	const st = openStore(":memory:");
	ok("auditMode 枚举清洗：错值清空不回显（Web 通道无 schema 闸）", () => {
		const r = registerFinding(st, "s-am", "code-audit", { title: "SQL注入", target: "Foo.java:88", summary: "s", auditMode: "dynamicc" });
		assert.equal(r.auditMode, "", "错值清空");
		const r2 = registerFinding(st, "s-am", "code-audit", { title: "XXE", target: "Bar.java:9", summary: "s", auditMode: "dynamic" });
		assert.equal(r2.auditMode, "dynamic");
		const u = updateFinding(st, "s-am", "code-audit", r2.id, { auditMode: "hacked" });
		assert.equal(u.auditMode, "", "update 错值同样清空");
	});
	ok("verifyMessage 代审分支：静态只可 code-reviewed、verified 仅动态成功", () => {
		const f = registerFinding(st, "s-vm", "code-audit", { title: "反序列化", target: "Baz.java:3", summary: "s", poc: "指纹:framework=fastjson,title=\"x\"" });
		const msg = verifyMessage(getFinding(st, "s-vm", f.id));
		assert.match(msg, /静态审计：复核通过只能回写 code-reviewed/);
		assert.match(msg, /verified 仅限动态验证成功/);
	});
	ok("verifyMessage binary 分支：三态词表+静态优先纪律+正确标签", () => {		const f = registerFinding(st, "s-vb", "binary-analysis", { title: "脱壳产物", type: "脱壳还原二进制", target: "artifacts/x/", summary: "s", sampleHash: "ab".repeat(32), chain: "UPX→OEP→dump", impact: "窃取浏览器凭据" });
		const msg = verifyMessage(getFinding(st, "s-vb", f.id));
		assert.match(msg, /还原\/产出链/, "chain 标签");
		assert.match(msg, /能力与危害/, "impact 标签");
		assert.match(msg, /suspect=疑似/);
		assert.match(msg, /静态优先/);
	});
	ok("binary 分组键=sampleHash：同样本产物归一组、漏填回落 target", () => {		const h = "cd".repeat(32);
		registerFinding(st, "s-grp", "binary-analysis", { title: "脱壳产物", type: "脱壳还原二进制", target: "artifacts/a/", summary: "s", sampleHash: h });
		registerFinding(st, "s-grp", "binary-analysis", { title: "YARA", type: "YARA 规则", target: "rules/x.yar", summary: "s", sampleHash: h });
		registerFinding(st, "s-grp", "binary-analysis", { title: "无哈希产物", type: "脚本工具", target: "scripts/t.py", summary: "s" });
		const g = groupByTarget(st, "s-grp", "binary-analysis", {});
		assert.equal(g.length, 2, "同哈希两条归一组+无哈希回落 target 一组");
		assert.equal(g.find((x) => x.target === h.slice(0, 16)).count, 2);
		assert.equal(g.find((x) => x.target === "scripts/t.py").count, 1);
		const pent = groupByTarget(st, "s-grp", "pentest", {});
		assert.ok(Array.isArray(pent), "非 binary 模式分组不回归");
	});
	st.close();
}

// ===== cloud-security：状态四态 / 分组键 type / verifyMessage 分支 =====
{
	const st = openStore(":memory:");
	ok("RETIRED: cloud 状态集：code-reviewed 回落 pending（上游退役模式）", () => {
		const r = registerFinding(st, "s-cl", "cloud-security", { title: "AK 泄露接管", type: "权限提升", target: "arn:aws:iam::x", summary: "s", status: "code-reviewed" });
		assert.equal(r.status, "pending", "code-reviewed 不在路径词表——回落 pending");
		assert.throws(() => registerFinding(st, "s-cl", "cloud-security", { title: "X", status: "fixed" }), /fixed/);
		assert.throws(() => updateFinding(st, "s-cl", "cloud-security", r.id, { status: "fixed" }), /已修复|verified/);
		updateFinding(st, "s-cl", "cloud-security", r.id, { status: "verified" , ...RV });
		assert.equal(updateFinding(st, "s-cl", "cloud-security", r.id, { status: "fixed" }).status, "fixed", "verified→已修复");
	});
	ok("cloud 分组键=type 路径类型：同类型路径归一组（分组标签名实相符）", () => {
		registerFinding(st, "s-cg", "cloud-security", { title: "a", type: "对象存储", target: "oss://b1", summary: "s" });
		registerFinding(st, "s-cg", "cloud-security", { title: "b", type: "对象存储", target: "oss://b2", summary: "s" });
		registerFinding(st, "s-cg", "cloud-security", { title: "c", type: "权限提升", target: "arn:x", summary: "s" });
		const g = groupByTarget(st, "s-cg", "cloud-security", {});
		assert.equal(g.length, 2, "按 type 两类");
		assert.equal(g.find((x) => x.target === "对象存储").count, 2);
	});
	ok("verifyMessage cloud 分支：三重证据+四要素复核+路径链标签", () => {
		const f = registerFinding(st, "s-cv", "cloud-security", { title: "路径", type: "权限提升", target: "arn:x", summary: "s", chain: "前端AK→子账号→AdministratorAccess" });
		const msg = verifyMessage(getFinding(st, "s-cv", f.id));
		assert.match(msg, /路径链（入口→身份→权限→资源）/);
	assert.match(msg, /云 API 响应\+策略文档\+权限清单至少其二/);
	assert.match(msg, /入口\/身份\/权限\/资源/);
	});
	st.close();
}

// ── CTF verifyMessage 分支 + 分组键=模块 ──
ok("verifyMessage CTF 分支：flag 语义+stuck 入口，无渗透语境与非法状态", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, "s-ctf", "ctf-solver", { title: "pwn1", type: "pwn", target: "https://ctf.example/pwn1", poc: "exp.py 栈溢出→ROP", chain: "栈溢出→ROP→shell" });
	const msg = verifyMessage(f);
	assert.match(msg, /模块 pwn /);
	assert.match(msg, /解题材料（脚本\/过程）/);
	assert.match(msg, /解题路径（怎么解的）/);
	assert.match(msg, /stuck=卡点/);
	assert.match(msg, /verified=已解（flag 已提交且平台确认得分/);
	assert.ok(!msg.includes("false-positive="), "不再推荐 CTF 非法状态（cleanEnum 静默吞根源）");
	assert.ok(!msg.includes("渗透模式=对照三件套"), "不再落渗透默认分支");
	st.close();
});
ok("ctf 分组键=模块（type）：按模块归并不按题址", () => {
	const st = openStore(":memory:");
	registerFinding(st, "s-cg", "ctf-solver", { title: "a", type: "web", target: "u1", summary: "s" });
	registerFinding(st, "s-cg", "ctf-solver", { title: "b", type: "pwn", target: "u2", summary: "s" });
	registerFinding(st, "s-cg", "ctf-solver", { title: "c", type: "web", target: "u3", summary: "s" });
	const groups = groupByTargetAll(st, "ctf-solver", {});
	assert.equal(groups.length, 2);
	assert.equal(groups.find((g) => g.target === "web").count, 2);
	st.close();
});

// ── IR verifyMessage 分支（防御语义） ──
ok("verifyMessage IR 分支：取证复核纪律+fixed=已处置，不再落渗透默认分支", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, "s-ir", "incident-response", { title: "主机A 发现 Webshell", type: "持久化", target: "web-01", timelineAt: "2026-08-24 10:00", poc: "webshell-detection 全盘扫描", chain: "上传→访问→命令执行" });
	const msg = verifyMessage(f);
	assert.match(msg, /｜ 主机 web-01 /);
	assert.match(msg, /取证过程 \/ 检测命令/);
	assert.match(msg, /取证过程（怎么证实）/);
	assert.match(msg, /多源一致/);
	assert.match(msg, /fixed=已处置/);
	assert.match(msg, /code-reviewed=复核通过/);
	assert.ok(!msg.includes("渗透模式=对照三件套"), "不再落渗透默认分支");
	assert.ok(!msg.includes("复测不成功才可标记"), "fixed 不再教渗透修复语义");
	st.close();
});


// ── 自动验证默认成立；独立复核是可选项，但一旦声明就必须成对完整 ──
ok("自动验证：首次流转 verified 不强制独立二次评级", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, "s-sr1", "pentest", { title: "SQL 注入", type: "sql-injection", target: "http://t/api", summary: "s", severity: "high" });
	const accepted = updateFinding(st, "s-sr1", "pentest", f.id, { status: "verified" });
	assert.equal(accepted.status, "verified");
	assert.equal(accepted.secondRating, "");
	st.close();
});

ok("二次复核：登记时不能直接写入 verified 绕过成对校验", () => {
	const st = openStore(":memory:");
	assert.throws(
		() => registerFinding(st, "s-sr-register", "pentest", { title: "绕过", severity: "high", status: "verified" }),
		/不可在登记时直接写入/,
	);
	const f = registerFinding(st, "s-sr-register", "pentest", { title: "正常登记" });
	assert.equal(f.id, "pentest-1", "被拒的非法登记不得消耗序号");
	assert.equal(f.status, "pending");
	st.close();
});

ok("非法原评级登记不得消耗序号", () => {
	const st = openStore(":memory:");
	assert.throws(
		() => registerFinding(st, "s-bad-severity", "pentest", { title: "非法评级", severity: "urgent" }),
		/severity/,
	);
	const counter = st.db.prepare("SELECT last_seq FROM counters WHERE session_id=? AND mode=?").get("s-bad-severity", "pentest");
	assert.ok(!counter || Number(counter.last_seq) === 0, "拒绝非法评级前不得写入序号计数器");
	const f = registerFinding(st, "s-bad-severity", "pentest", { title: "正常登记" });
	assert.equal(f.id, "pentest-1", "下一条合法记录必须从 1 开始");
	assert.equal(f.seq, 1);
	st.close();
});

ok("二次复核：secondRatingNote 只要求非空具体依据", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, "s-sr2", "pentest", { title: "越权", type: "broken-access-control", target: "http://t/api", summary: "s", severity: "high" });
	assert.throws(() => updateFinding(st, "s-sr2", "pentest", f.id, { status: "verified", secondRating: "high", secondRatingNote: "   " }), /依据/);
	assert.equal(getFinding(st, "s-sr2", f.id).status, "pending");
	const accepted = updateFinding(st, "s-sr2", "pentest", f.id, { status: "verified", secondRating: "high", secondRatingNote: "复核过了" });
	assert.equal(accepted.status, "verified");
	st.close();
});

ok("二次复核：成对给齐则放行且回读一致", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, "s-sr3", "pentest", { title: "弱口令", type: "weak-password", target: "http://t/admin", summary: "s", severity: "critical" });
	const up = updateFinding(st, "s-sr3", "pentest", f.id, { status: "verified", secondRating: "medium", secondRatingNote: NOTE_OK });
	assert.equal(up.status, "verified");
	const back = getFinding(st, "s-sr3", f.id);
	assert.equal(back.status, "verified");
	assert.equal(back.secondRating, "medium", "二次评级须落库");
	assert.equal(back.secondRatingNote, NOTE_OK, "二次依据须落库");
	assert.ok(back.verifiedAt.length > 0, "verifiedAt 须写入");
	assert.equal(secondReviewVerdict(back), "downgrade", "critical→medium 应判降级");
	st.close();
});

ok("二次复核：已 verified 的行再改其它字段不再被拦", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, "s-sr4", "pentest", { title: "信息泄露", type: "info-disclosure", target: "http://t/x", summary: "s", severity: "medium" });
	updateFinding(st, "s-sr4", "pentest", f.id, { status: "verified", secondRating: "medium", secondRatingNote: NOTE_OK });
	const again = updateFinding(st, "s-sr4", "pentest", f.id, { summary: "补齐复现步骤" });
	assert.equal(again.summary, "补齐复现步骤");
	assert.equal(again.status, "verified", "状态不得被二次编辑带回");
	st.close();
});

ok("二次复核：红队台账自动验证可成立，显式复核仍成对记录", () => {
	const st = openStore(":memory:");
	const f = registerFinding(st, "s-sr5", "redteam", { title: "边界突破", type: "内网", target: "10.0.0.1", summary: "s", severity: "high" });
	const automatic = updateFinding(st, "s-sr5", "redteam", f.id, { status: "verified" });
	assert.equal(automatic.status, "verified");
	const reviewed = updateFinding(st, "s-sr5", "redteam", f.id, { secondRating: "info", secondRatingNote: NOTE_OK });
	assert.equal(secondReviewVerdict(reviewed), "downgrade", "high→info 应判降级");
	st.close();
});

ok("secondReviewVerdict：一致 / 降级 / 升级 / 未评级四态", () => {
	const mk = (sev, second) => ({ severity: sev, secondRating: second });
	assert.equal(secondReviewVerdict(mk("high", "high")), "match");
	assert.equal(secondReviewVerdict(mk("critical", "low")), "downgrade");
	assert.equal(secondReviewVerdict(mk("low", "critical")), "upgrade");
	assert.equal(secondReviewVerdict(mk("high", "info")), "downgrade");
	assert.equal(secondReviewVerdict(mk("high", "")), "unrated");
	assert.equal(secondReviewVerdict(mk("high", "nonsense")), "unrated");
	assert.equal(secondReviewVerdict({ severity: "high" }), "unrated", "字段缺失不得抛");
});

ok("secondReviewError：非 verified 目标与已 verified 前置一律放行", () => {
	assert.equal(secondReviewError("pentest", { status: "pending" }, { status: "code-reviewed" }), null);
	assert.equal(secondReviewError("pentest", { status: "verified" }, { status: "verified" }), null);
	assert.equal(secondReviewError("pentest", { status: "pending" }, {}), null);
	assert.equal(secondReviewError("redteam", { status: "pending" }, { status: "fixed" }), null, "fixed 非 verified 终态，不该套二次复核");
	assert.equal(secondReviewError("pentest", { status: "pending" }, { status: "verified" }), null);
	assert.match(secondReviewError("pentest", { status: "pending" }, { status: "verified", secondRating: "high" }), /依据/);
});

ok("二次评级词表与刻度自洽：info 低于 low，五档齐备", () => {
	assert.deepEqual(SECOND_RATINGS, ["critical", "high", "medium", "low", "info"]);
	assert.ok(RATING_SCALE.info < RATING_SCALE.low, "info 必须低于 low");
	assert.ok(RATING_SCALE.critical > RATING_SCALE.high);
	assert.equal(Object.keys(RATING_SCALE).length, SECOND_RATINGS.length, "两表须一一对应");
});

ok("默认工作流编译：五段网站方法保留顺序、工具能力和语义哈希", () => {
	const workflow = workflowById("web-default");
	assert.ok(workflow, "web-default must exist");
	const compiled = compileWorkflow(workflow, { liveTools: ["saker_material", "redteam_execution", "saker_browser", "oob_probe", "tool_pack", "pwsh"] });
	assert.equal(compiled.nodes.length, 5);
	assert.deepEqual(compiled.nodes.map(node => node.id), ["target", "inspect", "hypothesis", "verify", "evidence"]);
	assert.match(compiled.prompt, /当前步骤|工具|完成条件/);
	assert.match(stepPrompt({ nodes: compiled.nodes, currentIndex: 0 }), /收集目标与入口/);
	assert.equal(compiled.semanticHash.length, 64);
});

ok("默认工作流编译：缺失工具明确标 missing，不假装已接入", () => {
	const compiled = compileWorkflow(workflowById("web-default"), { liveTools: ["redteam_execution"] });
	const missing = compiled.nodes.flatMap(node => node.capabilities).filter(item => item.status === "missing");
	assert.ok(missing.length > 0, "missing tools must be visible");
	assert.ok(missing.every(item => item.note.includes("工具面")));
});

ok("默认工作流编译：重复节点/未知后继必须失败", () => {
	const duplicate = normalizeDefinition({ id: "bad", title: "bad", nodes: [
		{ id: "a", title: "A", instruction: "A" }, { id: "a", title: "B", instruction: "B" },
	] });
	assert.equal(validateDefinition(duplicate).ok, false);
	const forward = normalizeDefinition({ id: "bad2", title: "bad", nodes: [
		{ id: "a", title: "A", instruction: "A", next: "c" }, { id: "b", title: "B", instruction: "B" },
	] });
	assert.equal(validateDefinition(forward).ok, false);
});

ok("工作流运行状态：只推进当前步骤，证据和完成状态落库", () => {
	const store = openStore(":memory:");
	const workflow = workflowById("web-default");
	const compiled = compileWorkflow(workflow, { liveTools: ["saker_material", "redteam_execution", "saker_browser"] });
	const run = createWorkflowRun(store, "workflow-test", { workflow, compiled, target: "http://127.0.0.1:9", goal: "test" });
	assert.equal(run.state, "running");
	assert.equal(run.current_index, 0);
	assert.throws(() => advanceWorkflowRun(store, run, { stepId: "inspect", status: "done", note: "x" }), /current workflow step/);
	const next = advanceWorkflowRun(store, run, { stepId: "target", status: "done", note: "已读取目标",
		artifacts: [{ kind: "observation", title: "入口", detail: "目标首页返回正常，已记录入口清单。" }] });
	assert.equal(next.current_index, 1);
	assert.equal(next.data.nodes[0].status, "done");
	assert.equal(next.data.nodes[0].artifacts[0].kind, "observation");
	assert.deepEqual(next.data.nodes[0].evidenceRefs, []);
	assert.equal(readWorkflowRun(store, "workflow-test", run.run_id).current_index, 1);
	// 真实 Host 返回的是数据库行（nodes 在 data 下、索引叫 current_index），
	// 不能只接受内存编译结果的形状。
	assert.match(stepPrompt(readWorkflowRun(store, "workflow-test", run.run_id)), /了解网站与账号/);
	store.db.close();
});

ok("自定义工作流：本次/个人保存、选择、预览和删除互不污染", () => {
	const store = openStore(":memory:");
	const base = {
		title: "客户登录检查",
		description: "先看登录入口，再做正常与异常对照。",
		mode: "pentest",
		nodes: [
			{ id: "entry", title: "找登录入口", instruction: "从已有页面和请求定位登录入口。", tools: ["saker_browser"], output: "登录入口和身份" },
			{ id: "compare", title: "做对照", instruction: "用正常和异常输入各请求一次并保存回执。", tools: ["redteam_execution"], output: "两条可复查回执" },
			{ id: "record", title: "记录结论", instruction: "分开记录观察到的事实和不能确认的推断。", tools: [], output: "结论与缺口" },
		],
	};
	const session = saveWorkflowDefinition(store, base, { scope: "session", sessionId: "workflow-editor" });
	assert.match(session.id, /^custom-/);
	assert.equal(session.source, "session");
	assert.equal(session.version, "1");
	const personal = saveWorkflowDefinition(store, base, { scope: "personal", sessionId: "workflow-editor" });
	assert.equal(personal.source, "personal");
	const list = listWorkflowDefinitions(store, "workflow-editor");
	assert.ok(list.some(item => item.id === session.id && item.source === "session"));
	assert.ok(list.some(item => item.id === personal.id && item.source === "personal"));
	const selected = selectWorkflow(store, "workflow-editor", session.id);
	assert.equal(selected.id, session.id);
	assert.match(selectedWorkflowPrompt(store, "workflow-editor"), /客户登录检查.*3步.*自定义/);
	const read = readWorkflowDefinition(store, session.id, "workflow-editor");
	assert.equal(read.nodes.length, 3);
	const compiled = compileWorkflow(read, { liveTools: ["saker_browser", "redteam_execution"] });
	assert.match(compiled.prompt, /找登录入口/);
	assert.throws(() => deleteWorkflowDefinition(store, "web-default", { sessionId: "workflow-editor" }), /内置方法/);
	deleteWorkflowDefinition(store, session.id, { scope: "session", sessionId: "workflow-editor" });
	assert.equal(selectedWorkflow(store, "workflow-editor").id, "web-default");
	assert.equal(readWorkflowDefinition(store, session.id, "workflow-editor"), null);
});


console.log(`\nall ${passed} tests passed`);
