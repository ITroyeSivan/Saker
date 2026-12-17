// dsh-mode-group 客户端：新建会话屏模式选择 chip。
// pentest / code-audit / ctf-solver 三个专业模式平铺于菜单最前；其余 roster 中可见的模式
// （如宿主 standard，供日常办公会话使用）紧随其后列出——只认 PRO_IDS 会把
// standard 挡在 UI 之外，preset 层放行了也依然选不到。
// 数据与动作走 connection.api.agentPresets，语义与原生 seat 一致：选择=暂存+
// 空白会话即应用；会话列表变化时补投。
window.__ModuleLoader__.load({ id: "@dsh-external/dsh-mode-group", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
"use strict";
/* SAKER-UI-KIT:BEGIN */
var SAKER_UI_KIT_CSS = "/* 5.7 共享组件层：Button / Input / Select / Badge / DataTable / Drawer / InlineNotice / EmptyState\n   单一来源：shared/ui-kit/ui-kit.css（令牌见 shared/ui-kit/ui-kit.json）。\n   由 scripts/sync-ui-kit.mjs 注入到各产品插件；插件里的同类尺寸规则应删除，避免双写。 */\n.saker-ui-btn{height:32px;display:inline-flex;align-items:center;justify-content:center;border-radius:6px}\n.saker-ui-input{height:36px;border-radius:6px}\n.saker-ui-select{height:32px;border-radius:6px}\n.saker-ui-table td{height:38px}\n.saker-ui-badge{border-radius:6px;font-size:12px;line-height:1.5}\n.saker-ui-drawer{border-radius:12px}\n.saker-ui-notice{border-radius:6px;font-size:inherit;line-height:1.5}\n.saker-ui-empty{border-radius:6px;font-size:inherit;line-height:1.5}\n/* 现有插件类别名：与 canonical 类共用同一套尺寸 */\n.dsh-chat-panel-head button,.dsh-chat-actions button,.dsh-chat-task-status button,.dsh-task-nav button,.dsh-task-actions button{height:32px;display:inline-flex;align-items:center;justify-content:center}\n.dsh-prompt-io button,.dsh-prompt-more,.dsh-prompt-scopes button,.dsh-prompt-modes button,.dsh-prompt-foot button{height:32px;display:inline-flex;align-items:center;justify-content:center}\n.dsh-materials-tools button,.dsh-materials-types button,.dsh-materials-foot button,.dsh-materials-table td button{height:32px;display:inline-flex;align-items:center;justify-content:center}\n.dsh-materials-new button,.dsh-materials-import-actions button,.dsh-execution-tools>button,.dsh-test-content-actions button,.dsh-rtr-btn{height:32px;display:inline-flex;align-items:center;justify-content:center}\n.dsh-task-nav select,.dsh-materials-tools select,.dsh-rtr-select{height:32px}\n.dsh-prompt-saveas input,.dsh-prompt-list input[type=search],.dsh-prompt-field input{height:36px}\n.dsh-materials-tools input[type=search],.dsh-materials-import input,.dsh-task-field input,.dsh-rtr-search{height:36px}\n.dsh-materials-table td{height:38px}\n.dsh-chat-setup svg,.dsh-task-workspace svg{width:16px;height:16px}\n.dsh-hnt-btn,.dsh-hnt-tab{height:32px}\n.dsh-hnt-input{height:36px}\n.dsh-hnt-select{height:32px}\n.dsh-mcs-btn,.dsh-mcs-iconbtn,.dsh-mcs-toolscount--btn{height:32px}\n.dsh-mcs-field input,.dsh-mcs-pairrow input,.dsh-mcs-search{height:36px}\n.dsh-mcs-field select,.dsh-mcs-seg button{height:32px}\n.dsh-sp-chip.is-btn{height:32px}\n.dsh-mg-chip{height:32px}\n/* 内联 style 插件（sec-config / skill-browse）：根容器打 data-saker-ui，\n   控件尺寸由共享层统一给，插件自己的 helper 不再写 height。 */\n[data-saker-ui] button{height:32px}\n[data-saker-ui] input:not([type=checkbox]):not([type=radio]):not([type=file]){height:36px}";
/* SAKER-UI-KIT:END */
var React = require("react");
var ReactDOM = require("react-dom");
var useState = React.useState, useEffect = React.useEffect, useRef = React.useRef, useCallback = React.useCallback;

var PRO_IDS = ["pentest"];
var RESEARCHER = "";
var L10N = {
	zh: { group: "渗透测试", groupDesc: "常规测试 / Nday发现 / 0Day挖掘", researcher: "通用模式" },
	en: { group: "Penetration testing", groupDesc: "Regular / Nday / 0Day", researcher: "General" }
};
function t() {
	return /^zh/.test(navigator.language || "") ? L10N.zh : L10N.en;
}
function msgOf(e) {
	return String((e && e.message) || e);
}

// —— 控制器（暂存与应用语义对齐原生 seat）——
function createController(api, currentSession, onApplied) {
	var state = { options: [], current: "", error: null, busy: false };
	var fallback = "";
	var staged;
	var subs = [];
	function snap() { return state; }
	function set(patch) { state = Object.assign({}, state, patch); subs.forEach(function (fn) { fn(state); }); }
	function subscribe(fn) { subs.push(fn); return function () { subs = subs.filter(function (x) { return x !== fn; }); }; }
	function load() {
		return api.agentPresets.list().then(function (res) {
			if (!res.ok) { set({ error: res.error && res.error.message }); return; }
			var presets = res.value.presets || [];
			fallback = (presets.find(function (p) { return p.isDefault; }) || presets[0] || {}).id || "";
			var s = currentSession();
			set({ options: presets.map(function (p) { return { id: p.id, name: p.name || p.id, description: p.description || "", isDefault: !!p.isDefault, trust: p.trust }; }),
				current: staged || (s && s.agentPreset) || fallback, error: null });
		}).catch(function (e) { set({ error: msgOf(e) }); });
	}
	function applyStaged() {
		var s = currentSession();
		if (staged === undefined || s === undefined) return Promise.resolve();
		if (!s.blank || s.agentPreset === staged) { staged = undefined; return Promise.resolve(); }
		set({ busy: true, error: null });
		return api.agentPresets.select(s.id, staged).then(function (res) {
			staged = undefined;
			if (!res.ok) { set({ busy: false, error: res.error && res.error.message, current: fallback }); return; }
			set({ busy: false, current: res.value });
			onApplied && onApplied(s.id, res.value);
		}).catch(function (e) { staged = undefined; set({ busy: false, error: msgOf(e), current: fallback }); });
	}
	function select(id) {
		staged = id;
		set({ current: id, error: null });
		return applyStaged();
	}
	return { snap: snap, subscribe: subscribe, load: load, select: select, applyStaged: applyStaged, currentSession: currentSession };
}

function TaskChoices(props) {
  // Task controls live in the resident composer, including after the hero closes.
  return null;
}

// —— 视口自适应弹层定位 ——
function place(el, anchor, side) {
	el.style.visibility = "hidden";
	el.style.display = "block";
	el.style.maxHeight = "";
	var r = anchor.getBoundingClientRect();
	var vw = window.innerWidth, vh = window.innerHeight;
	var w = Math.min(el.offsetWidth, vw - 16);
	var below = vh - r.bottom - 8, above = r.top - 8;
	var y = r.bottom + 4;
	var avail = below;
	if (below < Math.min(h0(el), 220) && above > below) { y = Math.max(8, r.top - el.offsetHeight - 4); avail = above; }  // 下方放不下且上方更宽→完整翻上
	if (y < 8) y = 8;
	el.style.maxHeight = Math.max(160, avail) + "px";                     // 按可用空间动态滚动
	var x = side === "sub" ? r.right + 4 : r.left;
	if (x + w > vw - 8) x = Math.max(8, (side === "sub" ? r.left : r.left) - w - 4);  // 贴右翻左
	if (x < 8) x = 8;
	el.style.left = x + "px";
	el.style.top = y + "px";
	el.style.visibility = "visible";
}
function h0(el) { var m = el.style.maxHeight; el.style.maxHeight = ""; var h = el.offsetHeight; el.style.maxHeight = m; return h; }

function Chip(props) {
	var ctl = props.ctl;
	var snap = props.useCtl();
	var l = t();
	useEffect(function () { ctl.load(); }, []);   // 挂载即拉取 roster
	var st = useState(false), menuOpen = st[0], setMenuOpen = st[1];
	var sub = useState(false), subOpen = sub[0], setSubOpen = sub[1];
	var pinned = useRef(false);
	var btnRef = useRef(null), menuRef = useRef(null), subRef = useRef(null), groupRef = useRef(null);
	var hoverTimer = useRef(0), closeTimer = useRef(0);

	var options = snap.options || [];
	var pro = options.filter(function (o) { return PRO_IDS.indexOf(o.id) >= 0; })
		.sort(function (a, b) { return PRO_IDS.indexOf(a.id) - PRO_IDS.indexOf(b.id); });
	// 专业模式之外的可见模式（standard 等）：排在专业模式之后平铺，供通用/办公会话选择。
	var others = options.filter(function (o) { return PRO_IDS.indexOf(o.id) < 0 && o.id !== 'code-audit' && o.id !== 'ctf-solver'; });
	var builtin = [];
	var researcher = undefined;
	var groupable = false;                                 // 平铺展示：专业模式在前，其余模式随后
	var chosen = options.find(function (o) { return o.id === snap.current; });
	var label = chosen ? chosen.name : (snap.current || "…");

	var closeAll = useCallback(function () {
		setMenuOpen(false); setSubOpen(false); pinned.current = false;
	}, [setMenuOpen, setSubOpen]);

	useEffect(function () {
		if (!menuOpen) return;
		var onDown = function (e) {
			if (btnRef.current && btnRef.current.contains(e.target)) return;
			if (menuRef.current && menuRef.current.contains(e.target)) return;
			if (subRef.current && subRef.current.contains(e.target)) return;
			closeAll();
		};
		var onKey = function (e) { if (e.key === "Escape") closeAll(); };
		var onResize = function () { if (menuRef.current && btnRef.current) place(menuRef.current, btnRef.current, "root"); };
		window.addEventListener("mousedown", onDown);
		window.addEventListener("keydown", onKey);
		window.addEventListener("resize", onResize);
		return function () {
			window.removeEventListener("mousedown", onDown);
			window.removeEventListener("keydown", onKey);
			window.removeEventListener("resize", onResize);
		};
	}, [menuOpen, closeAll]);

	useEffect(function () {
		if (menuOpen && menuRef.current && btnRef.current) place(menuRef.current, btnRef.current, "root");
		if (subOpen && subRef.current && groupRef.current) place(subRef.current, groupRef.current, "sub");
	});

	function pick(id) {
		closeAll();
		ctl.select(id);
	}
	function item(o) {
		return React.createElement("button", { key: o.id, type: "button", role: "menuitem", className: "dsh-mg-item" + (o.id === snap.current ? " is-cur" : ""), onClick: function () { pick(o.id); } },
			React.createElement("span", { className: "dsh-mg-name" }, o.name),
			o.description ? React.createElement("span", { className: "dsh-mg-desc" }, o.description) : null);
	}

	if (!options.length) return null;
	return React.createElement(React.Fragment, null,
		React.createElement("button", { ref: btnRef, type: "button", className: "dsh-mg-chip", title: snap.error || label, disabled: !!snap.busy,
			onClick: function () { setMenuOpen(function (v) { var n = !v; if (!n) { setSubOpen(false); pinned.current = false; } return n; }); } },
			label,
			React.createElement("span", { className: "dsh-mg-caret" }, "▾")),
		menuOpen ? React.createElement("div", { ref: menuRef, className: "dsh-mg-menu", role: "menu" },
			builtin.map(item),
			researcher ? item(researcher) : null,
			groupable ? React.createElement("div", { ref: groupRef, key: "__group", role: "menuitem", tabIndex: 0,
				"aria-haspopup": "menu", "aria-expanded": subOpen,
				className: "dsh-mg-item dsh-mg-group" + (subOpen ? " is-open" : ""),
				onMouseEnter: function () {
					window.clearTimeout(closeTimer.current);
					window.clearTimeout(hoverTimer.current);
					hoverTimer.current = window.setTimeout(function () { setSubOpen(true); }, 120);   // 悬停预览
				},
				onMouseLeave: function () {
					window.clearTimeout(hoverTimer.current);
					if (pinned.current) return;
					closeTimer.current = window.setTimeout(function () { setSubOpen(false); }, 160);   // 离开缓冲
				},
				onClick: function () { pinned.current = !pinned.current; setSubOpen(true); } },       // 点击固定
				React.createElement("span", { className: "dsh-mg-name" }, l.group),
				React.createElement("span", { className: "dsh-mg-desc" }, l.groupDesc),
				React.createElement("span", { className: "dsh-mg-caret is-sub" }, "▸")) : null,
			!groupable ? pro.map(item) : null,
			!groupable ? others.map(item) : null)
		: null,
		(menuOpen && subOpen && groupable) ? React.createElement("div", { ref: subRef, role: "menu", className: "dsh-mg-menu dsh-mg-sub",
			onMouseEnter: function () { window.clearTimeout(closeTimer.current); },
			onMouseLeave: function () {
				if (pinned.current) return;
				closeTimer.current = window.setTimeout(function () { setSubOpen(false); }, 160);
			} },
			pro.map(item)) : null,
    React.createElement(TaskChoices, { ctl: ctl, current: snap.current }));
}

var SCENE_DEFS = [
	{ id: "free", label: "Web 安全测试", desc: "按授权范围、攻击面、模块和证据推进。", preset: "pentest" }
];
var PRESET_META = {
	standard: {
		label: "通用对话",
		desc: "不注入 Saker 方法、任务、模块或知识，只使用 dsh 原生能力。"
	}
};
var SCENE_IDS = SCENE_DEFS.map(function (s) { return s.id; });
var SCENE_BY_PRESET = { pentest: "free", "ctf-solver": "free" };
var sceneToken = "";
var sceneApiBase = "";
var SCENE_API_BASES = ["/dsh-redteam-results", "/api/dsh-redteam-results"];
var SCENE_API_PROBE_TIMEOUT_MS = 8000;
var SCENE_API_TIMEOUT_MS = 300000;
var pendingOpenedScene = null;
var activeSceneController = null;
var workspaceHookInstalled = false;
function fetchScene(url, options, timeoutMs) {
	options = options || {};
	if (typeof AbortController !== "function") return fetch(url, options);
	var controller = new AbortController();
	var timer = setTimeout(function () { try { controller.abort(); } catch (_error) {} }, timeoutMs);
	return fetch(url, Object.assign({}, options, { signal: controller.signal })).then(function (response) {
		clearTimeout(timer);
		return response;
	}, function (error) {
		clearTimeout(timer);
		throw error;
	});
}
function draftOrAttachmentsPresent() {
	try {
		var card = document.querySelector("[data-composer-card]");
		if (!card) return false;
		var text = "";
		var editor = card.querySelector('[contenteditable="true"]');
		if (editor) text = String(editor.innerText || editor.textContent || "").trim();
		return text !== "" || !!card.querySelector("[data-composer-chip]");
	} catch { return true; }
}
function sceneApi(endpoint, payload) {
	var request = { endpoint: endpoint, payload: payload || {} };
	function fetchToken(base) {
		return fetchScene(base + "/csrf", { credentials: "same-origin" }, SCENE_API_PROBE_TIMEOUT_MS)
			.then(function (response) {
				if (!response.ok) throw new Error("读取场景 CSRF 失败：HTTP " + response.status);
				return response.json();
			})
			.then(function (body) {
				var token = body && body.token || "";
				if (!token) throw new Error("CSRF token unavailable");
				return { base: base, token: token };
			});
	}
	function detectBase() {
		if (sceneApiBase) return Promise.resolve(sceneApiBase);
		var pending = Promise.resolve(null);
		SCENE_API_BASES.forEach(function (base) {
			pending = pending.then(function (hit) {
				if (hit) return hit;
				return fetchToken(base).catch(function () { return null; });
			});
		});
		return pending.then(function (hit) {
			if (!hit) throw new Error("场景接口不可用：CSRF 获取失败");
			sceneApiBase = hit.base;
			sceneToken = hit.token;
			return sceneApiBase;
		});
	}
	function send(token) {
		return fetchScene(sceneApiBase + "/" + endpoint, {
			method: "POST",
			credentials: "same-origin",
			headers: { "content-type": "application/json", "x-dsh-csrf": token },
			body: JSON.stringify(request.payload)
		}, SCENE_API_TIMEOUT_MS).then(function (response) {
			return response.json().catch(function () { return { ok: false, error: "HTTP " + response.status }; }).then(function (body) {
				return { response: response, body: body };
			});
		}).then(function (result) {
			var body = result.body;
			if (result.response.status === 403) return { retry: true };
			if (!body || body.ok === false) {
				var error = new Error((body && body.error) || "场景请求失败");
				error.code = body && body.code;
				throw error;
			}
			return body;
		});
	}
	return detectBase().then(function () {
		return sceneToken || fetchToken(sceneApiBase).then(function (result) {
			sceneToken = result.token;
			return sceneToken;
		});
	}).then(function (token) {
		return send(token);
	}).then(function (result) {
		if (!result || result.retry !== true) return result;
		sceneToken = "";
		return fetchToken(sceneApiBase).then(function (result) {
			sceneToken = result.token;
			return send(sceneToken);
		}).then(function (result) {
			if (!result || result.retry === true) {
				var error = new Error("场景请求令牌已刷新，但仍被拒绝");
				error.code = "route-csrf";
				throw error;
			}
			return result;
		});
	}).catch(function (error) {
		if (error && error.name === "AbortError") {
			var timeoutError = new Error("场景本机接口响应超时；请重新读取，未自动重试");
			timeoutError.code = "request_timeout";
			timeoutError.uncertain = true;
			throw timeoutError;
		}
		throw error;
	});
}
function selectHostPreset(remote, sessionId, preset) {
	return Promise.resolve(remote.agentPresets.select(sessionId, preset)).then(function (result) {
		if (result && result.ok === false) {
			var failure = new Error(result.error && result.error.message || "切换会话模式失败");
			failure.code = result.error && result.error.code;
			throw failure;
		}
		return result && Object.prototype.hasOwnProperty.call(result, "value") ? result.value : preset;
	});
}
function methodDisplayTitle(method) {
	var title = String(method && (method.title || method.id) || "方法").trim();
	return title.replace(/\s+v\d+$/i, "").trim() || title;
}
function methodOwnerKey(method) {
	return String(method && (method.ref && method.ref.ownerKey || method.ownerKey || method.source) || "personal");
}
function methodOwnerLabel(method) { return methodOwnerKey(method) === "builtin" ? "内置" : "个人"; }
function methodRef(method) {
	if (method && method.ref) return method.ref;
	return { ownerKey: methodOwnerKey(method), id: String(method && method.id || ""),
		version: Number(method && method.version) || 1, digest: String(method && method.digest || "") };
}
function methodDescription(method) {
	var guide = method && method.guide || {};
	return String(guide.useWhen || guide.situation || method && method.applicability || "按当前问题与已有材料使用。")
		.replace(/\s+/g, " ").trim();
}
function methodOptionId(method) {
	var ref = methodRef(method);
	return "method:" + String(ref.ownerKey || "personal") + ":" + String(ref.id || "");
}
function uniqueMethods(methods) {
	var seen = Object.create(null);
	return (Array.isArray(methods) ? methods : []).filter(function (method) {
		var key = methodOptionId(method);
		if (seen[key]) return false;
		seen[key] = true;
		return true;
	});
}
function modeMatchesQuery(parts, query) {
	var needle = String(query || "").trim().toLowerCase();
	if (!needle) return true;
	return (Array.isArray(parts) ? parts : [parts]).map(function (part) {
		return String(part || "").toLowerCase();
	}).join(" ").indexOf(needle) >= 0;
}
function methodChoiceFor(option) {
	if (option && option.kind === "recommend") return { mode: "recommend", methodRef: null };
	return { mode: "reference", methodRef: methodRef(option && option.method) };
}
function methodSelected(choice, method) {
	if (!choice || choice.mode !== "reference" || !choice.methodRef) return false;
	var ref = methodRef(method);
	return String(choice.methodRef.id || "") === String(ref.id || "")
		&& String(choice.methodRef.ownerKey || methodOwnerKey(method)) === String(ref.ownerKey || "personal");
}
function notifyModeChanged(sessionId) {
	try {
		if (typeof window !== "undefined" && typeof window.dispatchEvent === "function")
			window.dispatchEvent(new CustomEvent("saker-session-mode-changed", { detail: { sessionId: sessionId } }));
	} catch { /* browser-only notification */ }
}
function portalToBody(node) {
	try {
		if (typeof document !== "undefined" && document.body) return ReactDOM.createPortal(node, document.body);
	} catch { /* portal is an Electron browser capability, not a state dependency */ }
	return node;
}
function sceneController(remote, sessions, uiWorkspace, workspaceList, currentSession, options) {
	var state = {
		scenes: SCENE_DEFS.slice(), presets: [], currentScene: "", currentPreset: "", canSwitchInPlace: false,
		ready: false, busy: false, error: null, pendingTaskChoice: null, sessionId: "", currentSessionBlank: false,
		currentRunning: false, saker: false, methods: [], methodChoice: null, methodActive: null, selectedMethod: null,
		methodRevision: 0, methodLocked: false, methodLoaded: false, methodReadError: null, methodBusy: false,
		methodError: null, lastAttempt: null, pendingWrite: null
	};
	var subs = [];
	var refreshGeneration = 0, selectGeneration = 0, methodGeneration = 0;
	var commandTimeoutMs = options && Number(options.commandTimeoutMs) > 0 ? Number(options.commandTimeoutMs) : 15000;
	function snap() { return state; }
	function set(patch) { state = Object.assign({}, state, patch); subs.forEach(function (fn) { fn(state); }); }
	function subscribe(fn) { subs.push(fn); return function () { subs = subs.filter(function (x) { return x !== fn; }); }; }
	function withRequestTimeout(work) {
		var timer = 0;
		return Promise.race([
			Promise.resolve(work),
			new Promise(function (_resolve, reject) {
				timer = setTimeout(function () {
					var error = new Error("保存请求超时，结果待确认");
					error.code = "request_timeout";
					error.uncertain = true;
					reject(error);
				}, commandTimeoutMs);
			})
		]).finally(function () { clearTimeout(timer); });
	}
	function isUncertainWriteError(error) {
		var code = String(error && error.code || "");
		return !!(error && (error.uncertain === true || error.transport === true
			|| code === "request_timeout" || code === "ECONNRESET" || code === "ETIMEDOUT"
			|| /timeout|timed out|network|fetch failed|AbortError|网络|连接/i.test(msgOf(error))));
	}
	function choiceMatchesReadback(choice, option) {
		if (option && option.kind === "recommend")
			return !!(choice && choice.mode === "recommend");
		return !!(state.selectedMethod && methodSelected(choice, option && option.method));
	}
	function pendingWriteMatchesReadback(pending) {
		if (!pending || String(state.sessionId || "") !== String(pending.sessionId || "")) return false;
		if (pending.kind === "general") {
			var target = String(pending.target || "");
			return target === "standard"
				? state.currentPreset === "standard" || state.currentPreset === "chat"
				: SCENE_IDS.indexOf(target) >= 0 ? state.currentScene === target : state.currentPreset === target;
		}
		if (String(state.sessionId || "") !== String(pending.sourceSessionId || pending.sessionId || "")) return false;
		if (!state.methodLoaded || state.methodReadError) return false;
		var beforeRevision = Number(pending.beforeRevision);
		var revisionAdvanced = Number.isFinite(beforeRevision)
			? Number(state.methodRevision) > beforeRevision : true;
		return revisionAdvanced && choiceMatchesReadback(state.methodChoice, pending.option);
	}
	function markWriteUncertain(pending) {
		var message = "保存结果待确认。请先重新读取，未确认前不会重复写入。";
		pending.operationId = pending.operationId
			|| "mode-write-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
		pending.operation = pending.kind === "method"
			? (pending.option && pending.option.kind === "recommend" ? "method:recommend"
				: "method:" + methodOptionId(pending.option && pending.option.method))
			: "general:" + String(pending.target || "");
		set({
			busy: false, methodBusy: false, pendingWrite: pending, lastAttempt: null,
			error: pending.kind === "general" ? message : null,
			methodError: pending.kind === "method" ? message : null
		});
		return reconcilePendingWrite();
	}
	function reconcilePendingWrite() {
		var pending = state.pendingWrite;
		if (!pending) return Promise.resolve(false);
		return refresh().then(function () {
			if (state.pendingWrite !== pending) return false;
			if (!pendingWriteMatchesReadback(pending)) {
				var message = "保存结果待确认：服务器尚未回读到所选模式，未确认前不会重复写入。";
				set(pending.kind === "general" ? { error: message } : { methodError: message });
				return false;
			}
			set({ pendingWrite: null, lastAttempt: null, error: pending.kind === "general" ? null : state.error,
				methodError: pending.kind === "method" ? null : state.methodError });
			notifyModeChanged(pending.sessionId);
			return true;
		}).catch(function (error) {
			var message = "保存结果待确认：重新读取失败（" + msgOf(error) + "），未确认前不会重复写入。";
			set(pending.kind === "general" ? { error: message } : { methodError: message });
			return false;
		});
	}
	function returnToOriginal() {
		var pending = state.pendingWrite;
		if (!pending || !pending.sourceSessionId || String(pending.sourceSessionId) === String(state.sessionId || ""))
			return Promise.resolve(true);
		if (!uiWorkspace || typeof uiWorkspace.openSession !== "function") return Promise.resolve(false);
		return Promise.resolve(uiWorkspace.openSession(pending.sourceSessionId)).then(function () {
			return refresh();
		}).then(function () { return String(state.pendingWrite && state.pendingWrite.sourceSessionId || "") === String(state.sessionId || ""); })
			.catch(function (error) {
				var message = "返回原会话失败：" + msgOf(error);
				set(pending.kind === "general" ? { error: message } : { methodError: message });
				return false;
			});
	}
	function loadMethods(sessionId) {
		var context = sessionId ? { sessionId: sessionId, entrySessionId: sessionId } : {};
		return sceneApi("workbench.query", { kind: "analysisMethods.list", context: context, filter: {}, page: { limit: 100 } })
			.then(function (result) {
				if (!result || result.ok === false) throw new Error(result && result.error || "方法列表未读取");
				return {
					rows: Array.isArray(result.data) ? result.data : [],
					choice: result.nextChoice || null,
					active: result.activeSelection || null,
					selectedMethod: result.selectedMethod || null,
					revision: Number(result.selectionRevision) || 0,
					locked: result.selectionLocked === true
				};
			}).catch(function (error) { return { error: msgOf(error) }; });
	}
	function refresh() {
		var s = currentSession();
		var generation = ++refreshGeneration;
		var sessionId = s && s.id;
		if (String(state.sessionId || "") !== String(sessionId || "")) {
			var retainedPending = state.pendingWrite;
			methodGeneration += 1;
			selectGeneration += 1;
			set({ sessionId: String(sessionId || ""), methods: [], methodChoice: null, methodActive: null,
				selectedMethod: null, methodRevision: 0, methodLocked: false, methodLoaded: false,
				methodReadError: null, busy: false, methodBusy: false,
				methodError: retainedPending && retainedPending.kind === "method" ? state.methodError : null,
				error: retainedPending && retainedPending.kind === "general" ? state.error : null,
				lastAttempt: null,
				currentSessionBlank: !!(s && s.blank), currentRunning: !!(s && s.running) });
		}
		var sceneRequest = sessionId
			? sceneApi("scene.get", { sessionId: sessionId, hasDraft: draftOrAttachmentsPresent() })
				.catch(function (error) { return { __error: msgOf(error) }; })
			: Promise.resolve(null);
		var presetsRequest = remote.agentPresets.list()
			.catch(function (error) { return { ok: false, error: { message: msgOf(error) } }; });
		var methodRequest = loadMethods(sessionId);
		return Promise.all([presetsRequest, sceneRequest, methodRequest]).then(function (out) {
			if (generation !== refreshGeneration) return;
			var active = currentSession();
			if ((active && active.id || "") !== (sessionId || "")) return;
			var presetsResult = out[0];
			var presetsError = presetsResult && presetsResult.ok === false
				? String(presetsResult.error && presetsResult.error.message || "读取会话模式失败") : "";
			var presets = presetsResult && presetsResult.value && Array.isArray(presetsResult.value.presets)
				? presetsResult.value.presets : [];
			var view = out[1] || null;
			var methods = out[2] || { error: "方法列表未读取" };
			var preset = active && active.agentPreset
				|| (presets.find(function (p) { return p.isDefault; }) || presets[0] || {}).id || "";
			var sceneView = view && view.saker === true ? view : null;
			if (sceneView && sceneView.presetId) preset = sceneView.presetId;
			var sceneError = view && (view.__error || view.error) || presetsError || null;
			set({
				currentScene: sceneView ? (sceneView.scene && sceneView.scene.id || sceneView.sceneId || SCENE_BY_PRESET[preset] || "") : "",
				currentPreset: preset,
				canSwitchInPlace: !!(sceneView && sceneView.canSwitchInPlace === true),
				presets: presets,
				ready: true,
				error: sceneError,
				saker: !!sceneView,
				sessionId: String(sessionId || ""),
				currentSessionBlank: !!(active && active.blank),
				currentRunning: !!(active && active.running) || !!(sceneView && sceneView.task && sceneView.task.agentRunning),
				methods: methods.error ? [] : methods.rows,
				methodChoice: methods.error ? null : methods.choice,
				methodActive: methods.error ? null : methods.active,
				selectedMethod: methods.error ? null : methods.selectedMethod,
				methodRevision: methods.error ? 0 : methods.revision,
				methodLocked: methods.error ? false : (methods.locked || !!(sceneView && sceneView.task && sceneView.task.agentRunning)),
				methodLoaded: !methods.error,
				methodReadError: methods.error || null,
				methodBusy: state.methodBusy && String(state.sessionId || "") === String(sessionId || "")
			});
		}).catch(function (error) { set({ ready: true, error: msgOf(error), methodBusy: false }); });
	}
	function openCreated(sessionId, expectedCurrentId) {
		var now = currentSession();
		if (!now || now.id !== expectedCurrentId) return Promise.resolve(sessionId);
		var opened;
		try { if (sessionId && uiWorkspace && typeof uiWorkspace.openSession === "function") opened = uiWorkspace.openSession(sessionId); } catch { /* next list refresh still exposes it */ }
		return Promise.resolve(opened).then(function () {
			return new Promise(function (resolve) { setTimeout(resolve, 80); });
		}).then(function () {
			var current = currentSession();
			return current && current.id !== expectedCurrentId ? current.id : sessionId;
		});
	}
	function waitForMainSessionChange(expectedId) {
		return new Promise(function (resolve) {
			var attempts = 0;
			function check() {
				var current = currentSession();
				if (current && current.id !== expectedId) return resolve(current.id);
				attempts += 1;
				if (attempts >= 40) return resolve("");
				setTimeout(check, 50);
			}
			check();
		});
	}
	function waitForCurrentSessionId(targetId, attemptsLeft) {
		var current = currentSession();
		if (current && current.id === targetId) return Promise.resolve(true);
		if (!attemptsLeft) return Promise.resolve(false);
		return new Promise(function (resolve) { setTimeout(resolve, 50); })
			.then(function () { return waitForCurrentSessionId(targetId, attemptsLeft - 1); });
	}
	function ensureOpenedScene(sessionId, targetScene, targetPreset, expectedCurrentId) {
		if (!sessionId || sessionId === expectedCurrentId) return Promise.resolve(sessionId);
		return sceneApi("scene.get", { sessionId: sessionId, hasDraft: false }).then(function (view) {
			if (view && view.saker === true && view.sceneId === targetScene && view.presetId === targetPreset)
				return sessionId;
			return selectHostPreset(remote, sessionId, targetPreset).then(function () {
				return sceneApi("scene.bind", {
					sessionId: sessionId, scene: targetScene, expectedRevision: Number(view?.sceneRevision) || 0,
					requestId: "scene-rebind-" + Date.now() + "-" + Math.random().toString(36).slice(2),
				});
			}).then(function () { return sessionId; });
		});
	}
	function completePendingWorkspace(workspaceId) {
		var pending = pendingOpenedScene;
		if (!pending || Date.now() - pending.at >= 120000) return Promise.resolve();
		return sessions.create({ agentPreset: pending.presetId, workspaceId: workspaceId }).then(function (created) {
			return sceneApi("scene.bind", {
				sessionId: created, scene: pending.sceneId, expectedRevision: 0,
				requestId: "scene-workspace-" + Date.now() + "-" + Math.random().toString(36).slice(2),
			}).then(function () { return created; });
		}).then(function (created) {
			try { if (uiWorkspace && typeof uiWorkspace.openSession === "function") uiWorkspace.openSession(created); } catch { /* list refresh still exposes it */ }
			pendingOpenedScene = null;
			return created;
		});
	}
	function createWithPreset(summary, preset) {
		var workspaceId = summary && summary.workspaceId;
		if (!workspaceId && summary && summary.id) {
			try {
				var workspaceState = workspaceList && workspaceList.getSnapshot && workspaceList.getSnapshot();
				var matchedWorkspace = workspaceState && (workspaceState.items || []).find(function (item) {
					return Array.isArray(item.sessionIds) && item.sessionIds.includes(summary.id);
				});
				if (!matchedWorkspace && workspaceState && summary.cwd) {
					matchedWorkspace = (workspaceState.items || []).find(function (item) {
						return String(item.path || "").toLowerCase() === String(summary.cwd || "").toLowerCase();
					});
				}
				workspaceId = matchedWorkspace && (matchedWorkspace.workspaceId || matchedWorkspace.id);
			} catch { /* current folder metadata remains usable */ }
		}
		var request = {
			agentPreset: preset,
			sessionId: "session-" + ((globalThis.crypto && typeof globalThis.crypto.randomUUID === "function")
				? globalThis.crypto.randomUUID()
				: Date.now() + "-" + Math.random().toString(16).slice(2))
		};
		if (workspaceId) request.workspaceId = workspaceId;
		else if (summary && summary.cwd) request.cwd = summary.cwd;
		return sessions.create(request);
	}
	function performSwitch(s, target, view) {
		var scene = SCENE_DEFS.find(function (item) { return item.id === target; });
		var generation = selectGeneration;
		var work;
		if (scene) {
			var hasDraft = draftOrAttachmentsPresent();
			work = Promise.resolve(view).then(function (view) {
				var inPlace = view.saker === true && view.canSwitchInPlace === true && hasDraft === false && view.presetId === scene.preset;
				if (inPlace) {
					return selectHostPreset(remote, s.id, scene.preset).then(function () {
						return sceneApi("scene.select", { sessionId: s.id, scene: scene.id, expectedRevision: view.sceneRevision, requestId: "scene-" + Date.now() + "-" + Math.random().toString(36).slice(2), hasDraft: false });
					}).then(function () { return s.id; });
				}
				return createWithPreset(s, scene.preset).then(function (sessionId) {
					return sceneApi("scene.bind", { sessionId: sessionId, scene: scene.id, expectedRevision: 0, requestId: "scene-bind-" + Date.now() + "-" + Math.random().toString(36).slice(2) }).then(function () { return sessionId; });
				}).then(function (sessionId) { return openCreated(sessionId, s.id); })
					.then(function (openedId) {
						return ensureOpenedScene(openedId, scene.id, scene.preset, s.id).then(function (finalId) {
							pendingOpenedScene = { sceneId: scene.id, presetId: scene.preset, openedSessionId: finalId, at: Date.now() };
							return finalId;
						});
					});
			});
		} else {
			pendingOpenedScene = null;
			work = selectHostPreset(remote, s.id, target).then(function () {
				return sceneApi("scene.get", { sessionId: s.id, hasDraft: draftOrAttachmentsPresent() });
			}).then(function (view) {
				if (view && view.__error) throw new Error(view.__error);
				if (target === "standard" && view && view.saker === true) throw new Error("宿主未应用通用对话预设");
				if (target !== "standard" && view && view.presetId && view.presetId !== target) throw new Error("宿主未应用所选预设");
				return s.id;
			}).catch(function () {
				if (uiWorkspace && typeof uiWorkspace.startSession === "function") {
					uiWorkspace.startSession(undefined, { agentPreset: target, clearPreviousDraft: false });
					return waitForMainSessionChange(s.id).then(function (openedId) {
						if (!openedId) return "__new-session__";
						return selectHostPreset(remote, openedId, target).then(function () { return openedId; })
							.catch(function () { return "__new-session__"; });
					});
				}
				return createWithPreset(s, target).then(function (sessionId) { return openCreated(sessionId, s.id); });
			});
		}
		return work.then(function (sessionId) {
			var current = currentSession();
			if (sessionId === "__new-session__" && current && current.id !== s.id) sessionId = current.id;
			if (generation !== selectGeneration && (!sessionId || !current || current.id !== sessionId)) return "";
			if (!sessionId) {
				if (generation === selectGeneration) set({ busy: false, error: "切换未完成：新会话未打开" });
				return "";
			}
			set({ busy: false, error: null });
			if (SCENE_IDS.indexOf(target) >= 0) {
				try {
					window.__sakerSelectedScene = target;
					window.dispatchEvent(new CustomEvent("saker-scene-selected", { detail: { scene: target } }));
				} catch { /* 非浏览器环境忽略 */ }
			}
			if (sessionId === s.id || (current && current.id === sessionId)) {
				return refresh().then(function () { return sessionId; });
			}
			return sessionId;
		});
	}
	function select(target) {
		var s = currentSession();
		if (!s || state.busy || state.methodBusy) return Promise.resolve(false);
		if (target === state.currentScene || (!state.currentScene && target === state.currentPreset)) return Promise.resolve(true);
		if (state.currentRunning || state.methodLocked) {
			set({ error: "当前轮进行中，结束后可切换", lastAttempt: { kind: "general", target: target } });
			return Promise.resolve(false);
		}
		var generation = ++selectGeneration;
		set({ busy: true, error: null, methodError: null, pendingTaskChoice: null,
			lastAttempt: { kind: "general", target: target } });
		return withRequestTimeout(sceneApi("scene.get", { sessionId: s.id, hasDraft: draftOrAttachmentsPresent() })).then(function (view) {
			if (generation !== selectGeneration) return false;
			if (view && view.__error) throw new Error(view.__error);
			if (view.task && view.task.active && (view.task.agentRunning || ['preparing','running','waiting'].includes(view.task.projectState))) {
				set({ busy: false, pendingTaskChoice: { target: target, session: s, view: view } });
				return false;
			}
			return withRequestTimeout(performSwitch(s, target, view)).then(function (sessionId) {
				if (!sessionId) return false;
				if (sessionId === s.id) {
					var readBack = state;
					var generalOk = target !== "standard" || readBack.currentPreset === "standard" || readBack.currentPreset === "chat";
					var sceneOk = SCENE_IDS.indexOf(target) < 0 || readBack.currentScene === target;
					if (!generalOk || !sceneOk) {
						set({ busy: false, error: "切换未完成：独立回读仍是旧模式，请重新读取或返回原会话。",
							lastAttempt: { kind: "general", target: target } });
						return false;
					}
				}
				set({ lastAttempt: null });
				return true;
			});
		}).catch(function (error) {
			if (isUncertainWriteError(error) && generation === selectGeneration) {
				return markWriteUncertain({ kind: "general", sourceSessionId: String(s.id), sessionId: String(state.sessionId || s.id),
					target: target, label: target === "standard" ? "通用对话" : target });
			}
			set({ busy: false, error: msgOf(error) });
			return false;
		});
	}
	function selectMethodForSession(sessionId, option, expectedRevision) {
		var body = option.kind === "recommend"
			? { mode: "recommend", expectedRevision: expectedRevision }
			: { mode: "reference", methodRef: methodRef(option.method), expectedRevision: expectedRevision };
		var request = sceneApi("workbench.command", {
			commandId: "mode-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8),
			kind: "analysisMethod.select",
			context: { sessionId: sessionId, entrySessionId: sessionId },
			payload: body
		});
		return withRequestTimeout(request).then(function (res) {
			if (!res || res.ok === false) throw new Error(res && res.error || "切换会话模式失败");
			var result = res.result && res.result.selection ? res.result : (res.selection ? res : null);
			if (!result || !result.selection) throw new Error("未确认会话模式，请重试");
			var revision = Number(result.revision);
			if (!Number.isSafeInteger(revision)) throw new Error("未确认会话模式修订，请重试");
			return { selection: result.selection, revision: revision };
		});
	}
	function selectMethod(option) {
		var s = currentSession();
		if (!s || state.methodBusy || state.busy) return Promise.resolve(false);
		if (state.currentPreset === "pentest" && option && option.kind === "recommend"
			&& state.methodChoice && state.methodChoice.mode === "recommend")
			return Promise.resolve(true);
		if (state.currentPreset === "pentest" && option && option.kind === "method"
			&& methodSelected(state.methodChoice, option.method)
			&& state.selectedMethod && String(state.selectedMethod.id) === String(option.method.id))
			return Promise.resolve(true);
		if (state.currentRunning || state.methodLocked) {
			set({ methodError: "当前轮进行中，结束后可切换", lastAttempt: { kind: "method", option: option } });
			return Promise.resolve(false);
		}
		if (!state.methodLoaded) {
			set({ methodError: state.methodReadError || "方法列表未读取，请重试", lastAttempt: { kind: "method", option: option } });
			return Promise.resolve(false);
		}
		var generation = ++methodGeneration;
		var liveGeneration = generation;
		var sessionId = s.id;
		var beforeRevision = state.methodRevision;
		set({ methodBusy: true, methodError: null, lastAttempt: { kind: "method", option: option } });
		if (state.currentPreset === "pentest") {
			return selectMethodForSession(sessionId, option, state.methodRevision).then(function (confirmation) {
				if (generation !== methodGeneration) return false;
				var now = currentSession();
				if (!now || now.id !== sessionId) return false;
				return refresh().then(function () {
					if (generation !== methodGeneration) return false;
					var readBack = state;
					var sessionUnchanged = String(readBack.sessionId || "") === String(sessionId);
					var revisionMatches = Number(readBack.methodRevision) === Number(confirmation.revision);
					var choiceMatches = option.kind === "recommend"
						? !!(readBack.methodChoice && readBack.methodChoice.mode === "recommend")
						: methodSelected(readBack.methodChoice, option.method) && !!readBack.selectedMethod;
					if (!readBack.methodLoaded || readBack.methodReadError || !sessionUnchanged
						|| !revisionMatches || !choiceMatches) {
						throw new Error("切换未完成：独立回读仍是旧选择，请重新读取或返回原会话。");
					}
					set({ methodBusy: false, methodError: null, lastAttempt: null });
					notifyModeChanged(sessionId);
					return true;
				});
			}).catch(function (error) {
				if (generation !== methodGeneration) return false;
				if (isUncertainWriteError(error)) {
					return markWriteUncertain({ kind: "method", sourceSessionId: String(sessionId),
						sessionId: String(state.sessionId || sessionId), option: option, beforeRevision: beforeRevision,
						label: option && option.kind === "recommend" ? "智能判断" : methodDisplayTitle(option && option.method) });
				}
				set({ methodBusy: false, methodError: msgOf(error) });
				return false;
			});
		}
		return withRequestTimeout(sceneApi("scene.get", { sessionId: s.id, hasDraft: draftOrAttachmentsPresent() })).then(function (view) {
			if (generation !== methodGeneration) return "";
			if (view && view.__error) throw new Error(view.__error);
			return performSwitch(s, "free", view);
		}).then(function (switchedId) {
			if (!switchedId) {
				if (liveGeneration === methodGeneration) set({ methodBusy: false, methodError: "切换未完成：新会话未打开" });
				return false;
			}
			return waitForCurrentSessionId(switchedId, 12).then(function (opened) {
				if (!opened) {
					if (liveGeneration === methodGeneration) set({ methodBusy: false, methodError: "切换未完成：新会话尚未打开" });
					return false;
				}
				return refresh().then(function () {
					if (String(state.sessionId || "") !== String(switchedId)) return false;
					if (state.currentPreset === "pentest" && option.kind === "recommend"
						&& state.methodChoice && state.methodChoice.mode === "recommend") {
						set({ methodBusy: false, methodError: null, lastAttempt: null });
						notifyModeChanged(switchedId);
						return true;
					}
					if (state.currentPreset === "pentest" && option.kind === "method"
						&& methodSelected(state.methodChoice, option.method)
						&& state.selectedMethod && String(state.selectedMethod.id) === String(option.method.id)) {
						set({ methodBusy: false, methodError: null, lastAttempt: null });
						notifyModeChanged(switchedId);
						return true;
					}
					var selectionGeneration = ++methodGeneration;
					liveGeneration = selectionGeneration;
					set({ methodBusy: true, methodError: null });
					return selectMethodForSession(switchedId, option, state.methodRevision).then(function (confirmation) {
						if (selectionGeneration !== methodGeneration) return false;
						return refresh().then(function () {
							if (selectionGeneration !== methodGeneration) return false;
							var readBack = state;
							var sessionMatches = String(readBack.sessionId || "") === String(switchedId);
							var revisionMatches = Number(readBack.methodRevision) === Number(confirmation.revision);
							var choiceMatches = option.kind === "recommend"
								? !!(readBack.methodChoice && readBack.methodChoice.mode === "recommend")
								: methodSelected(readBack.methodChoice, option.method) && !!readBack.selectedMethod;
							if (!readBack.methodLoaded || readBack.methodReadError || !sessionMatches
								|| !revisionMatches || !choiceMatches) {
								throw new Error("切换未完成：新会话未回读到所选方法，请重新读取或返回原会话。");
							}
							set({ methodBusy: false, methodError: null, lastAttempt: null });
							notifyModeChanged(switchedId);
							return true;
						});
					});
				});
			});
		}).catch(function (error) {
			if (liveGeneration !== methodGeneration) return false;
			if (isUncertainWriteError(error)) {
				return markWriteUncertain({ kind: "method", sourceSessionId: String(sessionId),
					sessionId: String(state.sessionId || sessionId), option: option, beforeRevision: beforeRevision,
					label: option && option.kind === "recommend" ? "智能判断" : methodDisplayTitle(option && option.method) });
			}
			set({ methodBusy: false, methodError: msgOf(error) });
			return false;
		});
	}
	function retryLast() {
		if (state.pendingWrite) return reconcilePendingWrite();
		var attempt = state.lastAttempt;
		if (!attempt) return Promise.resolve(false);
		if (attempt.kind === "general") return select(attempt.target);
		if (attempt.kind === "method") return selectMethod(attempt.option);
		return Promise.resolve(false);
	}
	function retryRead() {
		set({ methodError: null, methodReadError: null });
		return refresh();
	}
	function resolveTaskChoice(action) {
		var pending = state.pendingTaskChoice;
		if (!pending) return Promise.resolve();
		if (!['continue', 'pause', 'cancel'].includes(action)) return Promise.resolve();
		var generation = ++selectGeneration;
		set({ busy: true, error: null, pendingTaskChoice: null });
		var control = action === 'continue' ? Promise.resolve() : sceneApi("scene.task-control", {
			sessionId: pending.session.id, action: action,
		});
		return control.then(function () {
			if (generation !== selectGeneration) return;
			return performSwitch(pending.session, pending.target, pending.view);
		}).catch(function (error) { set({ busy: false, error: msgOf(error), pendingTaskChoice: pending }); });
	}
	return { snap: snap, subscribe: subscribe, refresh: refresh, select: select, selectMethod: selectMethod,
		retryLast: retryLast, retryRead: retryRead, reconcilePendingWrite: reconcilePendingWrite,
		returnToOriginal: returnToOriginal, resolveTaskChoice: resolveTaskChoice,
		completePendingWorkspace: completePendingWorkspace };
}
function currentModeLabel(snap) {
	if (snap.methodReadError) return "未读取 · 重试";
	if (!snap.methodLoaded) return "读取中…";
	if (snap.currentPreset === "pentest") {
		var choice = snap.methodChoice || { mode: "recommend", methodRef: null };
		if (choice.mode === "recommend") return "智能判断";
		if (choice.mode === "reference" && choice.methodRef) {
			if (!snap.selectedMethod) return "方法不可用 · 请重新选择";
			return methodDisplayTitle(snap.selectedMethod);
		}
		if (choice.mode === "raw" || choice.mode === "chat-only") return "通用对话（旧记录）";
		if (choice.mode === "legacy-flow") return "已有流程";
	}
	if (snap.currentPreset === "standard" || snap.currentPreset === "chat") return "通用对话";
	var preset = (snap.presets || []).find(function (item) { return item.id === snap.currentPreset; });
	return preset ? (preset.name || snap.currentPreset) : (snap.currentPreset || "读取中…");
}
function compactOptionLabel(value) {
	var chars = Array.from(String(value || ""));
	if (chars.length <= 30) return chars.join("");
	return chars.slice(0, 16).join("") + "…" + chars.slice(-10).join("");
}
function SceneChip(props) {
	var ctl = props.ctl, st = useState(ctl.snap()), snap = st[0];
	var menu = useState(false), open = menu[0], setOpen = menu[1];
	var pendingState = useState(""), pendingLabel = pendingState[0], setPendingLabel = pendingState[1];
	var queryState = useState(""), modeQuery = queryState[0], setModeQuery = queryState[1];
	var btnRef = useRef(null), menuRef = useRef(null), searchRef = useRef(null), focusSearchOnOpen = useRef(false);
	useEffect(function () { var off = ctl.subscribe(function (value) { st[1](value); }); ctl.refresh(); return off; }, []);
	useEffect(function () {
		var id = snap.currentScene;
		if (!id || typeof window === "undefined" || window.__sakerSelectedScene === id) return;
		try {
			window.__sakerSelectedScene = id;
			window.dispatchEvent(new CustomEvent("saker-scene-selected", { detail: { scene: id } }));
		} catch { /* 非浏览器环境忽略 */ }
	}, [snap.currentScene]);
	useEffect(function () { setOpen(false); setModeQuery(""); focusSearchOnOpen.current = false; }, [snap.sessionId]);
	useEffect(function () {
		if (!(snap.currentRunning || snap.methodLocked) || snap.busy || snap.methodBusy) return;
		var timer = setInterval(function () { ctl.refresh(); }, 1500);
		return function () { clearInterval(timer); };
	}, [snap.currentRunning, snap.methodLocked, snap.busy, snap.methodBusy]);
	useEffect(function () {
		if (open && menuRef.current && btnRef.current) {
			place(menuRef.current, btnRef.current, "root");
			if (focusSearchOnOpen.current) {
				focusSearchOnOpen.current = false;
				setTimeout(function () { try { searchRef.current?.focus(); } catch { /* best effort */ } }, 0);
			}
		}
		if (!open) return;
		function down(event) {
			if (btnRef.current?.contains(event.target) || menuRef.current?.contains(event.target)) return;
			setOpen(false);
			setModeQuery("");
		}
		function key(event) {
			if (event.isComposing || event.keyCode === 229) return;
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopPropagation();
				setOpen(false);
				setModeQuery("");
				focusTrigger();
				return;
			}
			if (!menuRef.current || ["ArrowDown", "ArrowUp", "Home", "End"].indexOf(event.key) < 0) return;
			if (event.target === searchRef.current && (event.key === "Home" || event.key === "End")) return;
			var items = Array.prototype.slice.call(menuRef.current.querySelectorAll("button:not(:disabled)"))
				.filter(function (item) { return item.getClientRects().length > 0; });
			if (!items.length) return;
			event.preventDefault();
			event.stopPropagation();
			var current = items.indexOf(document.activeElement);
			var next = current < 0 ? (event.key === "ArrowUp" || event.key === "End" ? items.length - 1 : 0)
				: event.key === "Home" ? 0
					: event.key === "End" ? items.length - 1
						: event.key === "ArrowDown" ? (current + 1) % items.length
							: (current - 1 + items.length) % items.length;
			try { items[next].focus(); } catch { /* keyboard focus is best-effort */ }
		}
		document.addEventListener("mousedown", down);
		document.addEventListener("keydown", key);
		return function () { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); };
	}, [open]);
	var switching = !!(snap.busy || snap.methodBusy);
	var locked = !!(switching || snap.currentRunning || snap.methodLocked || snap.pendingWrite);
	var pentest = snap.saker === true || snap.currentPreset === "pentest";
	var methods = uniqueMethods(snap.methods);
	var wish = methods.find(function (method) { return String(method.id) === "wish-review" && methodOwnerKey(method) === "builtin"; });
	var otherBuiltins = methods.filter(function (method) { return methodOwnerKey(method) === "builtin" && method !== wish; });
	var personal = methods.filter(function (method) { return methodOwnerKey(method) !== "builtin"; });
	var hasGeneral = snap.presets.some(function (item) { return item.id === "standard"; }) || snap.currentPreset === "standard";
	var generalDesc = (PRESET_META.standard.desc || "使用 dsh 原生能力。") + (snap.currentPreset !== "standard" && snap.currentSessionBlank !== true ? " · 新会话打开" : "");
	var recommendDesc = "按当前问题选择方法和模块，不固定为某一种方法" + (!pentest ? " · 新会话打开" : "");
	var wishDesc = wish ? methodDescription(wish) + (!pentest ? " · 新会话打开" : "") : "";
	var filteredBuiltins = otherBuiltins.filter(function (method) {
		return modeMatchesQuery([methodDisplayTitle(method), methodDescription(method), "内置", method.id], modeQuery);
	});
	var filteredPersonal = personal.filter(function (method) {
		return modeMatchesQuery([methodDisplayTitle(method), methodDescription(method), "个人", method.id], modeQuery);
	});
	var showGeneral = hasGeneral && modeMatchesQuery(["通用对话", generalDesc, "standard"], modeQuery);
	var showRecommend = modeMatchesQuery(["智能判断", recommendDesc, "recommend"], modeQuery);
	var showWish = !!wish && modeMatchesQuery(["Web 安全测试", wishDesc, "内置", "wish-review"], modeQuery);
	var label = currentModeLabel(snap);
	var methodNeedsNew = !pentest;
	var missingMethod = pentest && snap.methodLoaded && snap.methodChoice && snap.methodChoice.mode === "reference"
		&& snap.methodChoice.methodRef && !snap.selectedMethod;
	var statusError = snap.methodError || snap.error || "";
	var menuOpen = open && snap.ready;
	useEffect(function () { if (snap.pendingTaskChoice) setOpen(true); }, [snap.pendingTaskChoice]);
	function pickGeneral() {
		if (locked) return;
		setPendingLabel("通用对话");
		return ctl.select("standard").then(function (ok) { if (ok) closeMenu(true); })
			.finally(function () { setPendingLabel(""); });
	}
	function pickMethod(option) {
		if (locked || !snap.sessionId) return;
		setPendingLabel(option && option.kind === "recommend" ? "智能判断"
			: methodDisplayTitle(option && option.method));
		return ctl.selectMethod(option).then(function (ok) { if (ok) closeMenu(true); })
			.finally(function () { setPendingLabel(""); });
	}
	function retry() {
		if (!snap.lastAttempt && !snap.pendingWrite) return;
		ctl.retryLast().then(function (ok) { if (ok) closeMenu(true); });
	}
	function goOriginal() {
		ctl.returnToOriginal().then(function () { return ctl.reconcilePendingWrite(); })
			.then(function (ok) { if (ok) closeMenu(true); });
	}
	function closeMenu(refocus) {
		setOpen(false);
		setModeQuery("");
		focusSearchOnOpen.current = false;
		if (refocus) focusTrigger();
	}
	function focusTrigger() {
		setTimeout(function () {
			try { if (btnRef.current && typeof btnRef.current.focus === "function") btnRef.current.focus(); } catch { /* focus is best-effort */ }
		}, 0);
	}
	function optionButton(option) {
		var disabled = locked || option.disabled === true;
		return React.createElement("button", {
			key: option.key, type: "button", role: "menuitemradio",
			"aria-checked": option.selected ? "true" : "false",
			"aria-disabled": disabled ? "true" : "false",
			className: "dsh-mg-item" + (option.selected ? " is-cur" : ""),
			title: option.label + (option.desc ? " — " + option.desc : ""),
			disabled: disabled,
			onClick: function () { option.onClick(); }
		},
			React.createElement("span", { className: "dsh-mg-row" },
				React.createElement("span", { className: "dsh-mg-name", title: option.label }, compactOptionLabel(option.label)),
				option.badge ? React.createElement("span", { className: "dsh-mg-owner" }, option.badge) : null,
				option.selected ? React.createElement("span", { className: "dsh-mg-check", "aria-hidden": "true" }, "✓") : null),
			option.desc ? React.createElement("span", { className: "dsh-mg-desc", title: option.desc }, option.desc) : null);
	}
	if (!snap.ready) return React.createElement("button", { type: "button", className: "dsh-mg-chip is-loading", disabled: true, "aria-busy": "true", title: "正在读取会话模式" }, "读取中…", React.createElement("span", { className: "dsh-mg-caret" }, "▾"));
	var menuItems = [];
	if (snap.currentRunning || snap.methodLocked) {
		menuItems.push(React.createElement("div", { key: "mode-locked", className: "dsh-mg-locknote", role: "status" },
			"当前轮进行中，结束后可切换会话模式。"));
	}
	if (showGeneral) {
		menuItems.push(optionButton({
			key: "mode:standard", label: "通用对话",
			desc: generalDesc,
			selected: snap.currentPreset === "standard" || snap.currentPreset === "chat",
			onClick: pickGeneral
		}));
	}
	if (snap.methodReadError) {
		menuItems.push(React.createElement("div", { key: "method-retry", className: "dsh-mg-error", role: "alert" },
			React.createElement("span", null, "会话模式未读取：" + snap.methodReadError),
			React.createElement("button", { type: "button", className: "dsh-mg-retry", onClick: function () { ctl.retryRead(); } }, "重试读取")));
	} else if (snap.methodLoaded) {
		if (showRecommend) menuItems.push(optionButton({
			key: "mode:recommend", label: "智能判断", desc: recommendDesc,
			selected: pentest && snap.methodChoice && snap.methodChoice.mode === "recommend",
			disabled: !snap.sessionId,
			onClick: function () { return pickMethod({ kind: "recommend" }); }
		}));
		if (showWish && wish) {
			menuItems.push(optionButton({
				key: methodOptionId(wish), label: "Web 安全测试", badge: "内置",
				desc: wishDesc,
				selected: pentest && methodSelected(snap.methodChoice, wish) && !!snap.selectedMethod,
				disabled: !snap.sessionId,
				onClick: function () { return pickMethod({ kind: "method", method: wish }); }
			}));
		}
		if (filteredBuiltins.length) {
			menuItems.push(React.createElement("div", { key: "builtin-label", className: "dsh-mg-section" }, "内置方法"));
			filteredBuiltins.forEach(function (method) {
				menuItems.push(optionButton({
					key: methodOptionId(method), label: methodDisplayTitle(method), badge: "内置",
					desc: methodDescription(method) + (methodNeedsNew ? " · 新会话打开" : ""),
					selected: pentest && methodSelected(snap.methodChoice, method) && !!snap.selectedMethod,
					disabled: !snap.sessionId,
					onClick: function () { return pickMethod({ kind: "method", method: method }); }
				}));
			});
		}
		if (filteredPersonal.length) {
			menuItems.push(React.createElement("div", { key: "personal-label", className: "dsh-mg-section" }, "个人方法"));
			filteredPersonal.forEach(function (method) {
				menuItems.push(optionButton({
					key: methodOptionId(method), label: methodDisplayTitle(method), badge: "个人",
					desc: methodDescription(method) + (methodNeedsNew ? " · 新会话打开" : ""),
					selected: pentest && methodSelected(snap.methodChoice, method) && !!snap.selectedMethod,
					disabled: !snap.sessionId,
					onClick: function () { return pickMethod({ kind: "method", method: method }); }
				}));
			});
		}
		if (!showGeneral && !showRecommend && !showWish && !filteredBuiltins.length && !filteredPersonal.length
			&& String(modeQuery || "").trim()) {
			menuItems.push(React.createElement("div", { key: "mode-empty", className: "dsh-mg-empty", role: "status" },
				"没有匹配“" + String(modeQuery).trim() + "”的会话模式"));
		}
	} else {
		menuItems.push(React.createElement("div", { key: "method-loading", className: "dsh-mg-desc", style: { padding: "8px 12px" } }, "正在读取会话模式…"));
	}
	if (missingMethod) menuItems.push(React.createElement("div", { key: "missing-method", className: "dsh-mg-error", role: "status" }, "当前选择的方法已不可用，请在同一列表重新选择。"));
	if (statusError) {
		menuItems.push(React.createElement("div", { key: "mode-error", className: "dsh-mg-error", role: "alert" },
			React.createElement("span", null, statusError),
			!snap.pendingWrite && snap.lastAttempt
				? React.createElement("button", { type: "button", className: "dsh-mg-retry", disabled: !!switching,
					onClick: retry }, "重试") : null));
	}
	if (snap.pendingWrite) {
		menuItems.push(React.createElement("div", { key: "pending-sessions", className: "dsh-mg-locknote", role: "status" },
			React.createElement("span", null,
				"原会话：" + (snap.pendingWrite.sourceSessionId || "未记录")
				+ " · 当前会话：" + (snap.sessionId || "未打开")),
			React.createElement("div", { className: "dsh-mg-inline-actions" },
				React.createElement("button", { type: "button", className: "dsh-mg-retry", disabled: !!switching, onClick: retry }, "重新读取"),
				snap.pendingWrite.sourceSessionId && snap.pendingWrite.sourceSessionId !== snap.sessionId
					? React.createElement("button", { type: "button", className: "dsh-mg-retry", disabled: !!switching, onClick: goOriginal }, "返回原会话")
					: null)));
	}
	if (snap.pendingTaskChoice) {
		menuItems.push(React.createElement("div", { key: "pending-task", role: "dialog", "aria-label": "切换场景时如何处理正在运行的任务", className: "dsh-mg-section" },
			React.createElement("p", { style: { margin: "0 0 8px", fontSize: "12px" } }, "旧任务仍在运行。选择切换后的处理方式："),
			React.createElement("button", { type: "button", className: "dsh-mg-item", onClick: function () { ctl.resolveTaskChoice("continue"); } }, "保留旧任务继续，在新会话打开所选场景"),
			React.createElement("button", { type: "button", className: "dsh-mg-item", onClick: function () { ctl.resolveTaskChoice("pause"); } }, "暂停旧任务后切换"),
			React.createElement("button", { type: "button", className: "dsh-mg-item", onClick: function () { ctl.resolveTaskChoice("cancel"); } }, "取消旧任务后切换")));
	}
	return React.createElement(React.Fragment, null,
		React.createElement("button", { ref: btnRef, type: "button", className: "dsh-mg-chip",
			title: switching ? "正在保存会话模式" : (locked ? "当前轮进行中，结束后可切换" : (statusError || "切换当前会话模式")),
			"aria-label": "会话模式：" + (pendingLabel ? "正在保存到 " + pendingLabel : label),
			"aria-haspopup": "menu", "aria-expanded": menuOpen,
			"aria-disabled": locked ? "true" : "false", disabled: switching,
			onKeyDown: function (event) {
				if (event.isComposing || event.keyCode === 229) return;
				if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
					event.preventDefault();
					var arrowKey = event.key;
					focusSearchOnOpen.current = false;
					setOpen(true);
					setTimeout(function () {
						var items = menuRef.current && Array.prototype.slice.call(menuRef.current.querySelectorAll("button:not(:disabled)"));
						if (items && items.length) items[arrowKey === "ArrowUp" ? items.length - 1 : 0].focus();
					}, 30);
				}
			},
			onClick: function () {
				if (switching) return;
				var next = !open;
				focusSearchOnOpen.current = next;
				setOpen(next);
				if (!next) setModeQuery("");
			} },
			React.createElement("span", { className: "dsh-mg-chip-label" }, "会话模式"),
			pendingLabel ? ("保存中 · " + pendingLabel) : label,
			React.createElement("span", { className: "dsh-mg-caret" }, "▾")),
		menuOpen ? portalToBody(React.createElement("div", { ref: menuRef, className: "dsh-mg-menu", role: "menu", "aria-label": "会话模式选项" },
			React.createElement("label", { className: "dsh-mg-search" },
				React.createElement("span", { className: "dsh-mg-sr" }, "搜索会话模式"),
				React.createElement("input", {
					ref: searchRef, type: "search", value: modeQuery, placeholder: "搜索会话模式", autoComplete: "off",
					"aria-label": "搜索会话模式", onKeyDown: function (event) {
						if (event.isComposing || event.keyCode === 229) return;
						if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closeMenu(true); }
						if ((event.key === "ArrowDown" || event.key === "ArrowUp") && menuRef.current) {
							event.preventDefault(); event.stopPropagation();
							var targets = Array.prototype.slice.call(menuRef.current.querySelectorAll("button:not(:disabled)"))
								.filter(function (item) { return item.getClientRects().length > 0; });
							if (targets.length) targets[event.key === "ArrowUp" ? targets.length - 1 : 0].focus();
						}
					},
					onChange: function (event) { setModeQuery(event.target.value); }
				})),
			menuItems)) : null);
}

function installStyles() {
	if (document.getElementById("dsh-mg-style")) return function () {};
	var css = [
		".dsh-mg-chip{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:7px;width:max-content;max-width:min(260px,60vw);height:32px;flex:none;border:1px solid var(--dsw-alias-border-l1,#e9e9ec);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);border-radius:6px;padding:0 10px;font:inherit;font-size:var(--dsh-content-font-size-secondary,13px);font-weight:500;line-height:20px;cursor:pointer;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;transition:background .12s ease}",
		".dsh-mg-chip:hover{background:var(--dsw-alias-interactive-bg-hover,#f4f4f5)}",
		".dsh-mg-chip:disabled{opacity:.5;cursor:default}",
		".dsh-mg-chip-label{flex:none;font-size:12px;font-weight:400;color:var(--dsw-alias-label-secondary,#666)}",
		".dsh-mg-chip:focus-visible,.dsh-mg-item:focus-visible{outline:2px solid var(--dsw-alias-accent,#4c6ef5);outline-offset:1px}",
		".dsh-mg-caret{font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary,#8a8a8f);flex:none}",
		".dsh-mg-menu{position:fixed;z-index:300;box-sizing:border-box;width:min(360px,92vw);min-width:min(300px,92vw);max-width:min(460px,92vw);overflow:auto;overscroll-behavior:contain;background:var(--dsw-alias-bg-base,#fff);border:1px solid var(--dsw-alias-border-l2,#e4e4e7);border-radius:12px;box-shadow:0 10px 32px rgba(0,0,0,.14);padding:8px;display:none;font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px;animation:dsh-mg-in .1s ease}",
		"@keyframes dsh-mg-in{from{opacity:0;transform:translateY(2px)}to{opacity:1;transform:none}}",
		".dsh-mg-sub{min-width:min(320px,92vw)}",
		".dsh-mg-item{display:flex;flex-direction:column;gap:3px;width:100%;box-sizing:border-box;text-align:left;border:none;background:none;border-radius:6px;padding:8px 10px;cursor:pointer;font:inherit;font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px;color:var(--dsw-alias-label-primary,#1a1a1a)}",
		".dsh-mg-item:hover{background:var(--dsw-alias-interactive-bg-hover,#f4f4f5)}",
		".dsh-mg-item:disabled{opacity:.55;cursor:default}",
		".dsh-mg-item.is-cur{outline:1px solid color-mix(in srgb,var(--dsw-alias-accent,#4c6ef5) 45%,transparent)}",
		".dsh-mg-row{display:grid;grid-template-columns:minmax(0,1fr) auto 16px;align-items:center;gap:8px;min-width:0;width:100%;min-height:20px}",
		".dsh-mg-name{min-width:0;max-width:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--dsh-content-font-size-secondary,13px);font-weight:500;line-height:20px}",
		".dsh-mg-owner{flex:none;display:inline-flex;align-items:center;justify-content:center;height:16px;box-sizing:border-box;padding:0 6px;border:1px solid var(--dsw-alias-border-l1,#e9e9ec);border-radius:999px;color:var(--dsw-alias-label-tertiary,#8a8a8f);font-size:11px;font-weight:400;line-height:14px;white-space:nowrap}",
		".dsh-mg-check{grid-column:3;justify-self:end;width:16px;color:var(--dsw-alias-state-business-primary,#4c6ef5);font-size:12px;font-weight:600;line-height:20px;text-align:center}",
		".dsh-mg-section{margin-top:8px;padding:7px 10px 4px;border-top:1px solid var(--dsw-alias-border-l1,#e9e9ec);color:var(--dsw-alias-label-tertiary,#8a8a8f);font-size:11px;font-weight:600;line-height:16px}",
		".dsh-mg-error{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:6px 0;padding:8px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-state-error-primary,#c84040) 30%,transparent);border-radius:6px;color:var(--dsw-alias-state-error-primary,#c84040);font-size:12px;line-height:18px}",
		".dsh-mg-search{display:block;padding:2px 2px 8px}",
		".dsh-mg-search input{box-sizing:border-box;width:100%;height:36px;padding:0 10px;border:1px solid var(--dsw-alias-border-l2,#e4e4e7);border-radius:7px;background:var(--dsw-alias-bg-base,#fff);color:inherit;font:inherit}",
		".dsh-mg-search input:focus-visible,.dsh-mg-retry:focus-visible{outline:2px solid var(--dsw-alias-accent,#4c6ef5);outline-offset:1px}",
		".dsh-mg-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}",
		".dsh-mg-empty{padding:8px 10px;color:var(--dsw-alias-label-secondary,#666);font-size:12px;line-height:18px}",
		".dsh-mg-inline-actions{display:flex;gap:6px;margin-top:6px;flex-wrap:wrap}",
		".dsh-mg-locknote{margin:4px 4px 8px;padding:7px 10px;border:1px solid var(--dsw-alias-border-l1,#e9e9ec);border-radius:6px;background:var(--dsw-alias-bg-hover,#f6f6f7);color:var(--dsw-alias-label-secondary,#666);font-size:12px;line-height:18px}",
		".dsh-mg-retry{flex:none;padding:3px 8px;border:1px solid var(--dsw-alias-border-l2,#e4e4e7);border-radius:5px;background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);cursor:pointer;font:inherit}",
		".dsh-mg-more{margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1,#e9e9ec)}",
		".dsh-mg-more>summary{cursor:pointer;padding:4px 8px;font-size:12px;color:var(--dsw-alias-label-secondary,#666);list-style:none}",
		".dsh-mg-more>summary::-webkit-details-marker{display:none}.dsh-mg-more>summary:before{content:'›';display:inline-block;margin-right:8px}.dsh-mg-more[open]>summary:before{transform:rotate(90deg)}",
		".dsh-mg-group{position:relative;align-items:baseline;flex-direction:row;justify-content:space-between;gap:8px}",
		".dsh-mg-group .dsh-mg-desc{flex:1}",
		".dsh-mg-name{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}",
		".dsh-mg-desc{font-size:12px;font-weight:400;line-height:18px;color:var(--dsw-alias-label-tertiary,#8a8a8f);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}",
		".dsh-mg-group.is-open{background:var(--dsw-alias-interactive-bg-hover,#f4f4f5)}",
		"@media (pointer:coarse){.dsh-mg-item{padding:11px 12px}.dsh-mg-chip{padding:8px 12px}}",
		"@media (prefers-reduced-motion:reduce){.dsh-mg-menu{animation:none}}"
	].join("\n");
	var style = document.createElement("style");
	style.id = "dsh-mg-style";
	style.textContent = css;
	style.textContent += SAKER_UI_KIT_CSS;
	document.head.appendChild(style);
	return function () { style.remove(); };
}

function apply(ctx) {
	ctx.effect(function () { return installStyles(); }, "dsh-mode-group: styles");
	ctx.effect(function () {
		var onFocusSelector = function () {
			try {
				var chip = document.querySelector(".dsh-mg-chip");
				if (chip && typeof chip.focus === "function") {
					chip.scrollIntoView({ block: "nearest" });
					chip.focus();
				}
			} catch { /* focus is best-effort */ }
		};
		window.addEventListener("saker-focus-mode-selector", onFocusSelector);
		return function () { window.removeEventListener("saker-focus-mode-selector", onFocusSelector); };
	}, "dsh-mode-group: focus selector");
	ctx.inject(["slots", "conversation", "sessions", "workspaces", "connection", "remote", "uiWorkspace"], function (scope) {
		var active = true;
		var stops = [];
		function addStop(f) { stops.push(f); }
		var api = scope.remote;
		var ctl = sceneController(api, scope.sessions, scope.uiWorkspace, scope.workspaces && scope.workspaces.list, function () {
			if (!active) return undefined;
			try {
				var state = scope.sessions.list.getSnapshot();
				var s = state.current === undefined ? undefined : state.byId[state.current];
				if (!s && typeof document !== "undefined") {
					try {
						var visibleId = document.querySelector("[data-conversation-session]")?.getAttribute("data-conversation-session");
						if (visibleId) s = state.byId[visibleId];
					} catch { /* the DOM is an optional authority for the visible main Session */ }
				}
				if (!s) {
					s = Object.keys(state.byId || {}).map(function (id) { return state.byId[id]; }).find(function (row) {
						if (!row) return false;
						try {
							var info = scope.sessions.retainInfo(row.id).getSnapshot();
							return info && info.retainedBy && (info.retainedBy.mainView || 0) > 0;
						} catch { return false; }
					});
				}
				if (!s) {
					var blanks = Object.keys(state.byId || {}).map(function (id) { return state.byId[id]; }).filter(function (row) {
						return row && row.blank;
					});
					var retained = blanks.filter(function (row) {
						try {
							var info = scope.sessions.retainInfo(row.id).getSnapshot();
							return info && info.retainedBy && (info.retainedBy.mainView || 0) > 0;
						} catch { return false; }
					});
					s = retained[0] || blanks[0];
				}
				return s === undefined ? undefined : {
					id: s.id, blank: s.blank, running: s.running === true,
					cwd: s.cwd || (s.header && s.header.cwd) || (s.projectionValues && s.projectionValues.cwd) || '',
					workspaceId: s.workspaceId || (s.header && s.header.workspaceId)
						|| (s.projectionValues && s.projectionValues.workspaceId) || '',
					agentPreset: s.projectionValues && s.projectionValues.agentPreset,
				};
			} catch { return undefined; }
		});
		activeSceneController = ctl;
		try { if (typeof window !== "undefined") window.__sakerModeCtl = ctl; } catch { /* debug/test inspection only */ }
		if (!workspaceHookInstalled && scope.uiWorkspace && typeof scope.uiWorkspace.openWorkspace === "function") {
			var originalOpenWorkspace = scope.uiWorkspace.openWorkspace;
			scope.uiWorkspace.openWorkspace = function (workspaceId, beforeOpen) {
				return Promise.resolve(originalOpenWorkspace.call(scope.uiWorkspace, workspaceId, beforeOpen)).then(function () {
					return activeSceneController && activeSceneController.completePendingWorkspace(workspaceId);
				});
			};
			workspaceHookInstalled = true;
		}
		addStop(scope.remote.$on("agent-preset/selected", function (sessionId, agentPreset) {
			try { scope.sessions.noteAgentPreset(sessionId, agentPreset); } catch { /* 同上 */ }
			try { ctl.refresh(); } catch { /* 同上 */ }
		}));
		addStop(scope.sessions.list.subscribe(function () {
			if (!active) return;
			try { ctl.refresh(); } catch { /* window may be unmounted */ }
		}));
		scope.slots.inject("conversation.hero.agentPreset", function () {
			var make = function (priority) {
				return scope.slots.register({ name: "conversation.hero.agentPreset", priority: priority }, function () {
				var useCtl = function (sel) {
					var st = useState(ctl.snap());
					useEffect(function () { return ctl.subscribe(function (s) { st[1](s); }); }, []);
					return sel === undefined ? st[0] : sel(st[0]);
				};
				return React.createElement(SceneChip, { ctl: ctl, key: "dsh-mg-scene" });
				});
			};
			try {
				return make(-1);
			} catch (e1) {
				// 同优先级已有占用（另一插件也接管了此槽）——降一档继续遮蔽并留痕
				console.warn("[dsh-mode-group] priority -1 已被占用，回退 -2：", e1 && e1.message);
				try { return make(-2); } catch (e2) { console.warn("[dsh-mode-group] 注册放弃（槽竞争失败），官方选择器保持：", e2 && e2.message); return function () { return null; }; }
			}
		});
		scope.slots.inject("conversation.input.left", function () {
			return scope.slots.register({ name: "conversation.input.left", id: "dsh-mode-group", order: 8 }, function (slotProps) {
				var sessionId = slotProps && (slotProps.sessionId || slotProps.session && (slotProps.session.sessionId || slotProps.session.id));
				if (!sessionId || typeof slotProps.useSessions !== "function") return null;
				var live = slotProps.useSessions(function (sessions) { return sessions.byId[sessionId]; });
				if (!live || live.blank === true) return null;
				return React.createElement(SceneChip, { ctl: ctl, key: "dsh-mg-scene-input" });
			});
		});
		return function () {
			active = false;
			stops.forEach(function (f) { try { f(); } catch { /* 已失效静默 */ } });
		};
	});
}

module.exports = { name: "dsh-mode-group-client", inject: ["slots", "locale", "connection", "remote", "remote.agentPresets"], apply: apply };
return module.exports; } });
