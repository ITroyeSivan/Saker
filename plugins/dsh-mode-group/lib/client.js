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
var pendingOpenedScene = null;
var activeSceneController = null;
var workspaceHookInstalled = false;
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
		return fetch(base + "/csrf", { credentials: "same-origin" })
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
		return fetch(sceneApiBase + "/" + endpoint, {
			method: "POST",
			credentials: "same-origin",
			headers: { "content-type": "application/json", "x-dsh-csrf": token },
			body: JSON.stringify(request.payload)
		}).then(function (response) {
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
	});
}
function sceneController(remote, sessions, uiWorkspace, workspaceList, currentSession) {
	var state = { scenes: SCENE_DEFS.slice(), presets: [], currentScene: "", currentPreset: "", canSwitchInPlace: false, ready: false, busy: false, error: null, pendingTaskChoice: null };
	var subs = [];
	var refreshGeneration = 0, selectGeneration = 0;
	function snap() { return state; }
	function set(patch) { state = Object.assign({}, state, patch); subs.forEach(function (fn) { fn(state); }); }
	function subscribe(fn) { subs.push(fn); return function () { subs = subs.filter(function (x) { return x !== fn; }); }; }
	function refresh() {
		var s = currentSession();
		var generation = ++refreshGeneration;
		var sessionId = s && s.id;
		var sceneRequest = sessionId ? sceneApi("scene.get", { sessionId: sessionId, hasDraft: draftOrAttachmentsPresent() }) : Promise.resolve(null);
		return Promise.all([remote.agentPresets.list(), sceneRequest]).then(function (out) {
			if (generation !== refreshGeneration || (currentSession() && currentSession().id) !== sessionId) return;
			var presets = (out[0] && out[0].value && out[0].value.presets || []).filter(function (p) {
				return SCENE_IDS.every(function (id) { return SCENE_DEFS.find(function (d) { return d.id === id; }).preset !== p.id; }) || p.id === "standard";
			});
			var view = out[1];
			var preset = s && s.agentPreset || (presets.find(function (p) { return p.isDefault; }) || presets[0] || {}).id || "";
			if (view && view.saker) {
				set({ currentScene: view.scene && view.scene.id || view.sceneId || SCENE_BY_PRESET[preset] || "", currentPreset: preset, canSwitchInPlace: view.canSwitchInPlace === true, presets: presets, ready: true, error: null });
			} else set({ currentScene: "", currentPreset: preset, canSwitchInPlace: false, presets: presets, ready: true, error: null });
		}).catch(function (error) { set({ ready: true, error: msgOf(error) }); });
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
	function ensureOpenedScene(sessionId, targetScene, targetPreset, expectedCurrentId) {
		if (!sessionId || sessionId === expectedCurrentId) return Promise.resolve(sessionId);
		return sceneApi("scene.get", { sessionId: sessionId, hasDraft: false }).then(function (view) {
			if (view && view.saker === true && view.sceneId === targetScene && view.presetId === targetPreset)
				return sessionId;
			return remote.agentPresets.select(sessionId, targetPreset).then(function () {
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
				workspaceId = workspaceState && (workspaceState.items || []).find(function (item) {
					return Array.isArray(item.sessionIds) && item.sessionIds.includes(summary.id);
				})?.workspaceId;
			} catch { /* current folder metadata remains usable */ }
		}
		var request = {
			agentPreset: preset,
			sessionId: "session-" + ((globalThis.crypto && typeof globalThis.crypto.randomUUID === "function")
				? globalThis.crypto.randomUUID()
				: Date.now() + "-" + Math.random().toString(16).slice(2))
		};
		if (summary && summary.cwd) request.cwd = summary.cwd;
		else if (workspaceId) request.workspaceId = workspaceId;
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
					return remote.agentPresets.select(s.id, scene.preset).then(function () {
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
			work = remote.agentPresets.select(s.id, target).then(function () { return s.id; }).catch(function () {
				return createWithPreset(s, target).then(function (sessionId) { return openCreated(sessionId, s.id); });
			});
		}
		return work.then(function (sessionId) {
			if (generation !== selectGeneration) return;
			set({ busy: false, error: null });
			// 广播给同一页面里的 Saker 插件：场景 chip 只改宿主 preset，
			// Saker 的“测试文档/开始检查”仍按自己的 scene 读；不广播就会停在旧场景。
			if (SCENE_IDS.indexOf(target) >= 0) {
				try {
					window.__sakerSelectedScene = target;
					window.dispatchEvent(new CustomEvent("saker-scene-selected", { detail: { scene: target } }));
				} catch { /* 非浏览器环境忽略 */ }
			}
			if (sessionId === s.id) return refresh();
		}).catch(function (error) { set({ busy: false, error: msgOf(error) }); });
	}
	function select(target) {
		var s = currentSession();
		if (!s || state.busy) return Promise.resolve();
		if (target === state.currentScene || (!state.currentScene && target === state.currentPreset)) return Promise.resolve();
		var generation = ++selectGeneration;
		set({ busy: true, error: null, pendingTaskChoice: null });
		return sceneApi("scene.get", { sessionId: s.id, hasDraft: draftOrAttachmentsPresent() }).then(function (view) {
			if (generation !== selectGeneration) return;
			if (view.task && view.task.active && (view.task.agentRunning || ['preparing','running','waiting'].includes(view.task.projectState))) {
				set({ busy: false, pendingTaskChoice: { target: target, session: s, view: view } });
				return;
			}
			return performSwitch(s, target, view);
		}).catch(function (error) { set({ busy: false, error: msgOf(error) }); });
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
	return { snap: snap, subscribe: subscribe, refresh: refresh, select: select, resolveTaskChoice: resolveTaskChoice,
		completePendingWorkspace: completePendingWorkspace };
}
function SceneChip(props) {
	var ctl = props.ctl, st = useState(ctl.snap()), snap = st[0], set = st[1];
	var menu = useState(false), open = menu[0], setOpen = menu[1];
	var btnRef = useRef(null), menuRef = useRef(null);
	useEffect(function () { var off = ctl.subscribe(set); ctl.refresh(); return off; }, []);
	// 首次加载/刷新时把当前场景同步给 Saker 插件；只在 select 时广播会漏掉
	// “页面重开后宿主已是 cases、但 Saker 仍按 free 渲染”的情况。
	useEffect(function () {
		var id = snap.currentScene;
		if (!id || typeof window === "undefined" || window.__sakerSelectedScene === id) return;
		try {
			window.__sakerSelectedScene = id;
			window.dispatchEvent(new CustomEvent("saker-scene-selected", { detail: { scene: id } }));
		} catch { /* 非浏览器环境忽略 */ }
	}, [snap.currentScene]);
	useEffect(function () {
		if (open && menuRef.current && btnRef.current) place(menuRef.current, btnRef.current, "root");
		if (!open) return;
		function down(event) {
			if (btnRef.current?.contains(event.target) || menuRef.current?.contains(event.target)) return;
			setOpen(false);
		}
		function key(event) { if (event.key === "Escape") setOpen(false); }
		document.addEventListener("mousedown", down);
		document.addEventListener("keydown", key);
		return function () { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); };
	}, [open]);
	var current = snap.currentScene && SCENE_DEFS.find(function (s) { return s.id === snap.currentScene; });
	var preset = snap.presets.find(function (p) { return p.id === snap.currentPreset; });
	var knownScene = SCENE_DEFS.find(function (item) { return item.id === SCENE_BY_PRESET[snap.currentPreset]; });
	// 新入口只保留 Web 安全测试和通用对话。案例/比赛/代码审计 preset
	// 仍可由旧会话按原 preset 打开，但不再出现在新建菜单里。
	var extras = snap.presets.filter(function (item) {
		return item && item.id === "standard" && !SCENE_DEFS.some(function (scene) { return scene.preset === item.id; });
	});
	var presetLabel = String(snap.currentPreset || "").trim();
	var label = current ? current.label : (preset ? preset.name : (knownScene ? knownScene.label : (presetLabel || "选择会话")));
	useEffect(function () { if (snap.pendingTaskChoice) setOpen(true); }, [snap.pendingTaskChoice]);
	if (!snap.ready) return React.createElement("button", { type: "button", className: "dsh-mg-chip is-loading", disabled: true, "aria-busy": "true", title: "正在读取会话场景" }, "会话场景加载中…", React.createElement("span", { className: "dsh-mg-caret" }, "▾"));
	return React.createElement(React.Fragment, null,
		React.createElement("button", { ref: btnRef, type: "button", className: "dsh-mg-chip", title: snap.error || "选择会话类型", "aria-label": "会话类型：" + label, "aria-haspopup": "menu", "aria-expanded": open, disabled: snap.busy, onClick: function () { setOpen(!open); } },
			label, React.createElement("span", { className: "dsh-mg-caret" }, "▾")),
		open ? React.createElement("div", { ref: menuRef, className: "dsh-mg-menu", role: "menu" },
			SCENE_DEFS.map(function (scene) {
				return React.createElement("button", { key: scene.id, type: "button", role: "menuitem", className: "dsh-mg-item" + (scene.id === snap.currentScene ? " is-cur" : ""), onClick: function () { setOpen(false); ctl.select(scene.id); } },
					React.createElement("span", { className: "dsh-mg-name" }, scene.label), React.createElement("span", { className: "dsh-mg-desc" }, scene.desc));
			}),
			extras.map(function (item) {
				var meta = PRESET_META[item.id] || {};
				return React.createElement("button", { key: item.id, type: "button", role: "menuitem", className: "dsh-mg-item" + (!snap.currentScene && item.id === snap.currentPreset ? " is-cur" : ""), onClick: function () { setOpen(false); ctl.select(item.id); } },
					React.createElement("span", { className: "dsh-mg-name" }, meta.label || item.name),
					(meta.desc || item.description) ? React.createElement("span", { className: "dsh-mg-desc" }, meta.desc || item.description) : null);
			}),
			snap.pendingTaskChoice ? React.createElement("div", { role: "dialog", "aria-label": "切换场景时如何处理正在运行的任务", style: { padding: "10px 12px 4px", borderTop: "1px solid var(--dsw-alias-border-l1,#e9e9ec)", marginTop: "8px" } },
				React.createElement("p", { style: { margin: "0 0 8px", fontSize: "12px" } }, "旧任务仍在运行。选择切换后的处理方式："),
				React.createElement("button", { type: "button", className: "dsh-mg-item", onClick: function () { ctl.resolveTaskChoice("continue"); } }, "保留旧任务继续，在新会话打开所选场景"),
				React.createElement("button", { type: "button", className: "dsh-mg-item", onClick: function () { ctl.resolveTaskChoice("pause"); } }, "暂停旧任务后切换"),
				React.createElement("button", { type: "button", className: "dsh-mg-item", onClick: function () { ctl.resolveTaskChoice("cancel"); } }, "取消旧任务后切换")) : null,
		snap.error ? React.createElement("div", { role: "alert", className: "dsh-mg-desc", style: { padding: "8px 12px" } }, snap.error) : null
		) : null);
}

function installStyles() {
	if (document.getElementById("dsh-mg-style")) return function () {};
	var css = [
		".dsh-mg-chip{display:inline-flex;align-items:center;gap:8px;border:1px solid var(--dsw-alias-border-l1,#e9e9ec);background:var(--dsw-alias-bg-base,#fff);color:var(--dsw-alias-label-primary,#1a1a1a);border-radius:6px;padding:5px 10px;font-size:inherit;cursor:pointer;max-width:min(260px,60vw);overflow:hidden;white-space:nowrap;text-overflow:ellipsis;transition:background .12s ease}",
		".dsh-mg-chip:hover{background:var(--dsw-alias-interactive-bg-hover,#f4f4f5)}",
		".dsh-mg-chip:disabled{opacity:.5;cursor:default}",
		".dsh-mg-chip:focus-visible,.dsh-mg-item:focus-visible{outline:2px solid var(--dsw-alias-accent,#4c6ef5);outline-offset:1px}",
		".dsh-mg-caret{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8a8f);flex:none}",
		".dsh-mg-menu{position:fixed;z-index:300;width:min(max-content,92vw);min-width:min(300px,92vw);max-width:min(440px,92vw);overflow:auto;overscroll-behavior:contain;background:var(--dsw-specific-menu,var(--dsw-alias-bg-layer-3,var(--dsw-alias-bg-base,#fff)));border:1px solid var(--dsw-alias-border-l2,#e4e4e7);border-radius:12px;box-shadow:0 10px 32px rgba(0,0,0,.14);padding:8px;display:none;animation:dsh-mg-in .1s ease}",
		"@keyframes dsh-mg-in{from{opacity:0;transform:translateY(2px)}to{opacity:1;transform:none}}",
		".dsh-mg-sub{min-width:min(320px,92vw)}",
		".dsh-mg-item{display:flex;flex-direction:column;gap:4px;width:100%;text-align:left;border:none;background:none;border-radius:6px;padding:7px 10px;cursor:pointer;font-size:inherit;color:var(--dsw-alias-label-primary,#1a1a1a)}",
		".dsh-mg-item:hover{background:var(--dsw-alias-interactive-bg-hover,#f4f4f5)}",
		".dsh-mg-item.is-cur{outline:1px solid color-mix(in srgb,var(--dsw-alias-accent,#4c6ef5) 45%,transparent)}",
		".dsh-mg-more{margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1,#e9e9ec)}",
		".dsh-mg-more>summary{cursor:pointer;padding:4px 8px;font-size:12px;color:var(--dsw-alias-label-secondary,#666);list-style:none}",
		".dsh-mg-more>summary::-webkit-details-marker{display:none}.dsh-mg-more>summary:before{content:'›';display:inline-block;margin-right:8px}.dsh-mg-more[open]>summary:before{transform:rotate(90deg)}",
		".dsh-mg-group{position:relative;align-items:baseline;flex-direction:row;justify-content:space-between;gap:8px}",
		".dsh-mg-group .dsh-mg-desc{flex:1}",
		".dsh-mg-name{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}",
		".dsh-mg-desc{font-size:12px;color:var(--dsw-alias-label-tertiary,#8a8a8f);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}",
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
				return s === undefined ? undefined : { id: s.id, blank: s.blank, cwd: s.cwd, workspaceId: s.workspaceId, agentPreset: s.projectionValues && s.projectionValues.agentPreset };
			} catch { return undefined; }
		});
		activeSceneController = ctl;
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
		return function () {
			active = false;
			stops.forEach(function (f) { try { f(); } catch { /* 已失效静默 */ } });
		};
	});
}

module.exports = { name: "dsh-mode-group-client", inject: ["slots", "locale", "connection", "remote", "remote.agentPresets"], apply: apply };
return module.exports; } });
