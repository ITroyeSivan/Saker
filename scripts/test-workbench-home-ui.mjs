import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const source = fs.readFileSync(path.join(root, 'src', 'client', 'index.js'), 'utf8')
const css = fs.readFileSync(path.join(root, 'src', 'client', 'styles', 'workbench.css'), 'utf8')
const modeGroupSource = fs.readFileSync(path.join(root, 'plugins', 'dsh-mode-group', 'lib', 'client.js'), 'utf8')
let failed = 0

async function test(name, fn) {
  try { await fn(); console.log('ok   ' + name) }
  catch (error) { failed += 1; console.log('FAIL ' + name + ': ' + error.message) }
}

await test('目标页有四个页签，概览按新统计口径展示发现与 Token', () => {
  assert.match(source, /var SAKER_HOME_TABS_V2 = \[[\s\S]*id: "overview"[\s\S]*id: "projects"[\s\S]*id: "rounds"[\s\S]*id: "attention"/)
  assert.match(source, /useState\("overview"\), homeTab =/)
  assert.ok(source.includes('"data-saker-metric": metric.id'))
  assert.ok(source.includes('"data-saker-overview": "severity"'))
  assert.ok(source.includes('"data-saker-overview": "tokens"'))
  assert.ok(source.includes('"data-saker-overview": "recent"'))
  assert.ok(source.includes('"data-saker-overview": "priority"'))
  assert.ok(source.includes('summary.findingSeverities'))
  assert.ok(source.includes('summary.tokenUsage'))
  assert.ok(source.includes('className: "saker-ov-metrics"'))
  assert.ok(source.includes('function SakerOverviewSeveritySummary'))
  assert.ok(source.includes('className: "saker-ov-severity-summary"'))
  assert.ok(source.includes('pendingGroups: priorityGroups'))
  assert.ok(source.includes('saker-ov-tokenstack'))
  assert.ok(source.includes('saker-ov-table'))
  assert.ok(css.includes('.saker-wb-v2 .saker-ov-metric::after'))
  assert.ok(css.includes('.saker-wb-v2 .saker-ov-severity-summary'))
  assert.ok(source.includes('onOpenOriginal: function (row)'))
  assert.ok(source.includes('materialKind: "request"'))
  assert.ok(source.includes('data-saker-home-tab'))
  assert.ok(source.includes('var visibleHomeTabs = homeTab === "overview" ? null : homeTabs'))
  assert.ok(source.includes('onNavigate("resources");\n\t\t\t\t\t\tsetResourceTab("http");'))
  assert.ok(!source.includes('onNavigate("evidence");\n\t\t\t\t\t\tsetEvidenceTab("traffic");'),
    'overview HTTP metric must use the global records view')
})

await test('任务页只显示五个固定页签并保留记录/资产子视图', () => {
  assert.match(source, /var SAKER_TASK_TABS_V2 = \[[\s\S]*?id: "overview"[\s\S]*?id: "execution"[\s\S]*?id: "exploration"[\s\S]*?id: "findings"[\s\S]*?id: "assets"[\s\S]*?\];/)
  assert.ok(source.includes('label: "测试资产"'))
  assert.ok(source.includes('"aria-label": "测试资产视图"'))
  assert.ok(source.includes('"执行记录"'))
  assert.ok(source.includes('"模型用量"'))
  assert.ok(source.includes('"data-saker-round-switch": "1"'))
  assert.ok(source.includes('taskSectionState = useState("rounds")'))
  assert.ok(source.includes('"aria-selected": taskSection === item[0] ? "true" : "false"'))
  assert.ok(!source.includes('setHomeTab(item[0]);\n\t\t\t\t\t\tsetPage("dashboard");'),
    'task subpages must stay under the task navigation')
  assert.ok(source.includes('setPage("tasks");\n\t\t\tsetTaskSection("projects");'),
    'returning from a target opened in tasks must restore the projects subpage')
})

await test('顶栏和详情栈使用来源快照，不继承任务子页', () => {
  assert.ok(source.includes('if (["dashboard", "tasks", "evidence", "attention"].includes(id))'))
  assert.ok(source.includes('if (page !== "task") setRootId("")'))
  assert.ok(source.includes('detailTab: detailTab, materialOffset: materialOffset'))
  assert.ok(source.includes('function changeDetailTab(value)'))
  assert.ok(source.includes('function changeMaterialOffset(value)'))
  assert.ok(source.includes('setDetailTab(remainingRef ? (remainingRef.detailTab || "summary") : "summary")'))
  assert.ok(source.includes('page === "target" ? (targetOriginRef.current && targetOriginRef.current.page === "tasks" ? "tasks" : "dashboard")'))
  assert.ok(source.includes('assetMapOriginRef.current = null;\n\t\t\topenAssetMap("", "", null);\n\t\t\tassetMapOriginRef.current = null;'),
    'direct top-level asset navigation must not inherit a return source')
})

await test('发现页只保留发现，全局 HTTP 只在更多记录中', () => {
  assert.match(source, /var SAKER_EVIDENCE_TABS_V2 = \[\s*\{ id: "findings", label: "发现" \},?\s*\];/)
  assert.ok(!source.includes('var SAKER_EVIDENCE_TABS_V2 = [\n\t{ id: "findings", label: "发现" },\n\t{ id: "traffic"'),
    'evidence must not expose a second global HTTP tab')
})

await test('比赛面板只显示资料状态，不提供第二套知识库', () => {
  const start = source.indexOf("} else if(view[0]==='knowledge'){")
  const end = source.indexOf("} else if(view[0]==='detail'", start)
  assert.ok(start >= 0 && end > start, 'competition knowledge status block must exist')
  const block = source.slice(start, end)
  assert.ok(block.includes('dsh 设置 → Saker 知识库'))
  assert.ok(!/knowledge\.(toggle|import|delete)|type:'file'|搜索本地资料|移除索引/.test(block),
    'competition status must not keep its own import/search/delete/toggle UI')
})

await test('首页、顶栏和资产清单共用资产图入口', () => {
  assert.match(source, /var SAKER_WB_NAV_V2 = \[[\s\S]*id: "assetmap", label: "资产"/)
  assert.ok(source.includes('openAssetMap("", "", null)'))
  assert.ok(source.includes('openAssetMap(owner, round, findRoundRow(owner, round), "assetmap:evidence")'))
  assert.ok(!source.includes('"assetmap.rounds"'))
})

await test('资产图默认读资产索引，嵌套详情保持同一画布', () => {
  assert.match(source, /useWorkbenchQuery\("assets\.map"[\s\S]{0,180}page === "assetmap"/)
  assert.ok(source.includes('key: mapSelected?.id || "asset-graph", graph: mapGraph'))
  assert.ok(source.includes('kind: "project"') && source.includes('kind: "service"'))
  assert.ok(source.includes('graphScreen ? (selectedStack.length > 1 ? "返回节点" : page === "assetmap" ? "返回资产图" : "返回图")'))
  assert.ok(source.includes('onClick: props.onClose }, props.returnLabel || "关闭"'))
  assert.ok(source.includes('(graphScreen ? "" : ":" + detailTab + ":" + selectedStack.length)'))
  assert.ok(source.includes('rootId: receipt.rootId || selectedRef.rootId || rootId'))
})

await test('未返回且无错误时显示加载，不把首帧渲染成零或空列表', () => {
  assert.ok(source.includes('if (!dashboard.data && !dashboard.error)'))
  assert.ok(source.includes('!attentionQuery.data && !attentionQuery.error'))
  assert.ok(source.includes('!taskQuery.data && !taskQuery.error'))
  assert.ok(source.includes('var assetBody = !mapSelected'))
  assert.ok(source.includes('assetMapQuery.error ? null'))
  assert.ok(source.includes('!assetMapQuery.data'))
  assert.ok(source.includes('h(SakerInspectorLoading'))
})

await test('轮次表不把资源释放挤进主列，完整内容留给详情', () => {
  assert.ok(source.includes('label: "任务", className: "saker-col-task"'))
  assert.ok(source.includes('label: "视图", className: "saker-col-view"'))
  assert.ok(source.includes('saker-wb-mobile-context'), '窄表把项目、环境和更新时间移到任务次行')
  assert.ok(source.includes('saker-wb-mobile-result'), '最窄的任务表把结果移入任务次行')
  assert.ok(css.includes('.saker-wb-task-table .saker-col-result'), '最窄的任务表隐藏单独结果列')
  assert.ok(!source.includes('"资源释放"'))
})

await test('任务子查询在首开当前轮时也带显式 roundId', () => {
  assert.ok(source.includes('var taskRoundId = selectedRoundId'))
  assert.match(source, /execution\.records", \{ rootId: rootId, roundId: taskRoundId \}/)
  assert.match(source, /exploration\.graph", \{ rootId: rootId, roundId: taskRoundId \}/)
  assert.match(source, /assets\.coverage", \{ rootId: rootId, roundId: taskRoundId \}/)
  assert.match(source, /usage\.round", \{ rootId: rootId, roundId: taskRoundId \}/)
})

await test('短视口模块分类换行显示，不截掉右侧分类', () => {
  assert.match(css, /@media \(max-height:700px\)[\s\S]*?\.saker-module-cats\{[\s\S]*?flex-wrap:wrap[\s\S]*?overflow:visible/)
  assert.ok(!/\.saker-module-cats\{[\s\S]{0,120}flex-wrap:nowrap/.test(css))
})

await test('更多直接提供 HTTP 与文件入口并共用轮次选择', () => {
  assert.match(source, /\{ id: "http", label: "HTTP 记录" \}/)
  assert.match(source, /\{ id: "files", label: "文件" \}/)
  assert.match(source, /resourceHttpQuery = useWorkbenchQuery\("traffic\.list",[\s\S]{0,120}scope: rootId \? "all" : roundScope/)
  assert.match(source, /resourceFilesQuery = useWorkbenchQuery\("assets\.list",[\s\S]{0,120}scope: rootId \? "all" : roundScope/)
  assert.ok(source.includes('aria-label": "选择资源页轮次"'))
  assert.ok(source.includes('"data-saker-http-scope": resourceTab === "http" ? roundScope : undefined'))
  assert.ok(source.includes('"data-saker-file-scope": resourceTab === "files" ? roundScope : undefined'))
  assert.match(source, /onOpenHttp: function \(\) \{[\s\S]{0,240}setRootId\(""\);[\s\S]{0,120}onNavigate\("resources"\);/)
  assert.equal((source.match(/renderPager\("resources\.http"/g) || []).length, 1,
    'HTTP 列表只保留一组分页控件')
  assert.equal((source.match(/renderPager\("resources\.files"/g) || []).length, 1,
    '文件列表只保留一组分页控件')
})

await test('报告预览绑定轮次并在过期后就地刷新', () => {
  assert.match(source, /delivery\.bundle", \{ sessionId: owner, roundId: ownerRound, preview: true \}/)
  assert.match(source, /delivery\.bundle", \{ sessionId: owner, roundId: ownerRound, expectedSnapshot: handoff\.data\.snapshot \}/)
  assert.ok(source.includes('state.stale ? h("div"'))
  assert.ok(source.includes('"刷新预览"'))
  assert.ok(source.includes('if (handoff) openHandoff();'))
})

await test('回原会话前保存任务路由，重新进入时恢复原位置', () => {
  assert.ok(source.includes('const routeKey = "saker.wb.route.v1"') || source.includes('var routeKey = "saker.wb.route.v1"'))
  assert.ok(source.includes('已恢复上次打开的任务位置'))
  assert.match(source, /function openConversationFor\(id\)[\s\S]{0,220}saveRoute\(\)/)
})

await test('图节点优先按 sourceRefs 打开原件，只有摘要的来源禁用打开', () => {
  assert.match(source, /function openGraphSourceRef\(ref, node, ownerOverride, roundOverride\)[\s\S]*\["receipt", "execution", "http"\]/)
  assert.match(source, /function openExplorationNode\(node\)[\s\S]*var sourceRefs = Array\.isArray\(node\.sourceRefs\)/)
  assert.ok(source.includes('openable ? "打开" : "仅摘要"'))
  assert.ok(source.includes('该来源只有摘要，没有可打开的原件'))
  assert.ok(source.includes('selectedRef.kind === "graph"'))
  assert.ok(source.includes('focusGraphNode(selectedRef.node && selectedRef.node.id || selectedRef.id)'))
})

await test('待办返回保留原卡片焦点', () => {
  assert.ok(source.includes('openRoot(row.rootId, "overview", null, "", "attention:" + row.id)'))
  assert.ok(source.includes('function openRoot(id, tab, row, roundId, focusKey)'))
  assert.ok(source.includes('"data-saker-row": "attention:" + row.id'))
  assert.ok(source.includes('function focusRow(key, attempt)'))
  assert.ok(source.includes('focusRow(key, (attempt || 0) + 1)'))
  assert.ok(source.includes('(attempt || 0) < 30'))
})

await test('共用正文内距和长值折行规则实际存在', () => {
  assert.ok(css.includes('--saker-card-pad:18px'))
  assert.ok(css.includes('--saker-card-pad:14px'))
  assert.ok(css.includes('.saker-wb-cardbody{padding:var(--saker-card-pad);min-width:0}'))
  assert.ok(css.includes('.saker-wb-longvalue{min-width:0;white-space:normal;overflow-wrap:anywhere'))
  assert.ok(css.includes('.saker-wb-v2 .saker-wb-linkrow .saker-wb-cell-main'))
  assert.ok(css.includes('overflow-wrap:anywhere;word-break:break-word;user-select:text'))
  assert.ok(css.includes('.saker-wb-detailback{display:none}'))
  assert.ok(css.includes('@container (max-width:860px){.saker-wb-detailback{display:inline-flex}}'))
  assert.ok(source.includes('className: "saker-wb-cardbody"'))
})

await test('数据管理预览首屏给出处理数、跳过数和取消动作', () => {
  assert.ok(source.includes('预览永久清理'))
  assert.ok(source.includes('已选 " + selectedCount + " 轮'))
  assert.ok(source.includes('实际处理 " + preview.impact.rounds + " 轮'))
  assert.ok(source.includes('跳过 " + (preview.impact.skipped || 0) + " 轮'))
  assert.ok(source.includes('onClick: closePreview'))
  assert.ok(source.includes('previewFocus.current = document.activeElement'))
  assert.ok(source.includes('查看需跳过 " + preview.skipped.length + " 项'))
  assert.match(css, /\.saker-wb-management-preview\{[\s\S]{0,160}position:sticky/)
})

await test('页名和任务标题按文档保持在 22–24px 字阶', () => {
  assert.match(css, /\.saker-wb-v2 \.saker-wb-intro h1,\.saker-wb-v2 \.saker-wb-page-title\{\s*font-size:calc\(var\(--dsh-content-font-size,14px\) \* 1\.714\)/)
  assert.match(css, /\.saker-wb-v2 \.saker-wb-task-title\{[\s\S]{0,260}?font-size:calc\(var\(--dsh-content-font-size,14px\) \* 1\.571\)/)
  assert.ok(!css.includes('* 2.142857'))
  assert.ok(!css.includes('* 1.786'))
})

await test('概览最近发现和优先复核关闭后回到触发按钮', () => {
  assert.ok(source.includes('function wbFindingRowKey(row)'))
  assert.ok(source.includes('var rowKey = wbFindingRowKey(row)'))
  assert.ok(source.includes('var titleMarker = (findingView === "priority" ? "overview-priority:" : "overview-title:") + rowKey'))
  assert.ok(source.includes('"data-saker-row": "overview-original:" + rowKey'))
  assert.ok(source.includes('"data-saker-row": titleMarker'))
  assert.ok(source.includes('onOpenFinding(row, titleMarker)'))
  assert.ok(source.includes('onOpenOriginal(row, "overview-original:" + rowKey)'))
  assert.ok(source.includes('if (focusKey) returnFocusRef.current = focusKey'))
})

await test('任务发现页标出未归属当前轮的任务级发现', () => {
  assert.ok(source.includes('currentRoot.unattributedFindings > 0'))
  assert.ok(source.includes('条任务级发现未归属当前轮'))
  assert.ok(source.includes('可在全局「发现」中查看'))
  assert.ok(source.includes('"查看任务级发现"'))
  assert.ok(source.includes('setSelectedRoundId("")'))
  assert.ok(source.includes('setRootId(rootId)'))
  assert.ok(source.includes('任务级发现：包含未归属当前轮的记录。'))
  assert.ok(source.includes('"只看当前轮"'))
})

await test('任务记录关闭后回到原执行行', () => {
  assert.ok(source.includes('function executionRowKey(row)'))
  assert.ok(source.includes('returnFocusRef.current = executionRowKey(row)'))
  assert.ok(source.includes('var key = executionRowKey(row)'))
})

await test('历史轮保留五个任务标签，总览仍是只读快照', () => {
  assert.ok(source.includes('var taskTabbar = h("div", { className: "saker-wb-tabbar saker-wb-task-tabs"'))
  assert.ok(source.includes('历史轮次是只读快照；记录、发现、资产和探索链路只读取该轮已保存的数据。'))
  assert.ok(source.includes('if (taskTab === "overview")'))
  assert.ok(source.includes('body = h("div", { className: "saker-wb-taskgrid", "data-saker-historical": "1" }, historicalSnapshot)'))
  assert.ok(source.includes('historicalSnapshot'))
  assert.ok(source.includes('"data-saker-action": "export", onClick: openHandoff }, "导出报告")'))
  assert.ok(!source.includes('historical ? null : h("button", { type: "button", className: "saker-wb-btn primary", "data-saker-action": "export"'))
})

await test('资源选择显示环境和轮次时间', () => {
  assert.ok(source.includes('" · 环境未记录"'))
  assert.ok(source.includes('" · " + (round.environmentId || "环境未记录")'))
})

await test('诊断显示完整客户端 SHA 和安装包明细', () => {
  assert.ok(source.includes('h("dt", null, "客户端文件 SHA256"), h("dd", { className: "saker-wb-longvalue" }, diagnostics.clientDigest || "未知")'))
  assert.ok(!source.includes('diagnostics.clientDigest || "").slice(0, 16)'))
  assert.ok(source.includes('h("summary", null, "查看安装包名称、路径与 SHA256")'))
  assert.ok(source.includes('item.artifact || "路径未记录"'))
  assert.ok(source.includes('item.sha256 || "SHA256 未记录"'))
  assert.ok(css.includes('.saker-wb-linkrow .saker-wb-cell-main{display:flex;flex-direction:column'))
  assert.ok(source.includes('rootSelected: true'))
})

await test('F01–F05 UI guards keep object versions, stale replies, evidence and per-day usage honest', () => {
  assert.ok(source.includes('var sameObject=!!(selected&&String(selected.id)===String(saved.id)'))
  assert.ok(source.includes('currentSelection[1](result.activeSelection||null)'))
  assert.ok(source.includes('activeSelection?h("small",null,"下一条："'))
  assert.ok(source.includes('function analysisMethodApplicability(method)'))
  assert.ok(source.includes('在会话输入框上方点「方法」即可选择；选择后面板自动关闭'))
  assert.ok(source.includes('row.evidenceHint || (row.evidenceState === "available" ? "查看依据" : "原件未保存")'))
  assert.ok(source.includes('var shownAvailable = selectedDay ? selectedDay.available === true : token.available === true'))
  assert.ok(source.includes('selectedDay.unknownCalls'))
  assert.ok(source.includes('selectedDay.unsettledCalls'))
  assert.ok(source.includes('token.scopeLabel || "当前范围"'))
  assert.ok(source.includes('token.outsideScopeCount'))
  assert.ok(source.includes('bodyMarkdown'))
  assert.ok(source.includes('saker-method-properties'))
  assert.ok(source.includes('h("label",{className:"saker-field"},h("span",null,"正文")'))
})

await test('B02 scope switch, workspace subscription and data management are wired', () => {
  assert.ok(source.includes('{ id: "data", label: "数据管理" }'))
  assert.ok(source.includes('function SakerScopeSwitch(props)'))
  assert.ok(source.includes('function SakerDataManagement(props)'))
  assert.ok(source.includes('kind: "manage.list"'))
  assert.ok(source.includes('kind: "manage.preview"'))
  assert.ok(source.includes('"round.manage"'))
  assert.ok(source.includes('var listErrorState = useState(""), listError = listErrorState[0], setListError = listErrorState[1];'))
  assert.ok(source.includes('var actionErrorState = useState(""), actionError = actionErrorState[0], setActionError = actionErrorState[1];'))
  assert.ok(source.includes('setActionError(failure.message || String(failure));'))
  assert.ok(source.includes('actionError ? h("div", { className: "saker-wb-error", role: "alert" }, actionError) : null'))
  assert.ok(source.includes('"workspace.rebind"'))
  assert.ok(source.includes('"关联到当前工作区"'))
  assert.ok(source.includes('"重新关联工作区"'))
  assert.ok(source.includes('"管理记录"'))
  assert.ok(source.includes('kind: "manage.pending-files"'))
  assert.ok(source.includes('"文件待回收"'))
  assert.ok(source.includes('"重试回收"'))
  assert.ok(source.includes('source.subscribe(schedule)'))
  assert.ok(source.includes('snapshot.phase !== "ready" || snapshot.state !== "idle"'))
  assert.ok(source.includes('history: roundScope === "current" ? "" : "all", scope: roundScope'))
  assert.ok(source.includes('h(SakerScopeSwitch, { value: roundScope, onChange: changeRoundScope })'))
  assert.ok(css.includes('.saker-wb-scopeswitch'))
  assert.ok(css.includes('.saker-wb-management-filters'))
  assert.ok(css.includes('.saker-wb-management-pending'))
  assert.ok(source.includes('记录已变化，已重新生成预览；请再核对本轮对象和共享原件。'),
    'a stale cleanup confirm must regenerate preview in place')
})

await test('F10–F14 expose top pagination, readable skips, unassigned filtering and honest mode copy', () => {
  assert.ok(source.includes('className: "saker-wb-toolbar-pager"'))
  assert.ok(source.includes('className: "saker-wb-pager" + (inline ? " is-inline" : "")'))
  assert.ok(source.includes('pagination: renderPager("tasks", taskQuery'))
  assert.ok(source.includes('pagination: renderPager("evidence." + evidenceTab, evidenceQuery'))
  assert.ok(source.includes('pagination: renderPager("resources.files", resourceFilesQuery'))
  assert.ok(source.includes('className: "saker-wb-listnav"'))
  assert.ok(source.includes('h(SakerPager, { page: meta, loaded: rows.length, hasPrev: stack.length > 0, inline: true'))
  assert.ok(source.includes('h("strong", null, item.title || "未命名轮次")'))
  assert.ok(source.includes('h("summary", null, "查看轮次 ID")'))
  assert.ok(source.includes('item.reason,'))
  assert.ok(source.includes('h("option", { value: "unfiled" }, "未归属")'))
  assert.ok(source.includes('未归属轮次不会被隐藏，也不会被当成项目记录'))
  assert.ok(source.includes('h("button", { type: "button", className: "saker-wb-btn primary", onClick: function () {'))
  assert.ok(source.includes('setHomeTab("rounds");'))
  assert.ok(source.includes('resetList("tasks", { text: "", state: "", unfiled: true });'))
  assert.ok(source.includes('这里只限制请求方法，不保证目标没有副作用'))
  assert.ok(source.includes('需要完全离线时，请关闭上方的“允许测试访问这些地址”'))
  assert.ok(!source.includes('不会提交、修改或删除网站数据。'))
  assert.ok(source.includes('本次参考：读取中…'))
  assert.ok(source.includes('function analysisReferenceLabel'))
  assert.ok(source.includes('本次参考'))
  assert.ok(source.includes('本轮锁定：'))
  assert.ok(source.includes('方法列表未读取'))
  assert.ok(!modeGroupSource.includes('案例测试'))
  assert.ok(!modeGroupSource.includes('比赛模式'))
  assert.match(modeGroupSource, /id: "free", label: "Web 安全测试".*preset: "pentest"/)
  assert.ok(modeGroupSource.includes('ready: false'))
  assert.ok(modeGroupSource.includes('会话场景加载中…'))
  assert.ok(modeGroupSource.includes('aria-busy'))
})

await test('宿主工作区变化会轮询修订并自动刷新，无需手点刷新', () => {
  assert.ok(source.includes('var workspaceCandidates = [ctx, ctx && ctx.root, ctx && ctx.root && ctx.root.root]'))
  assert.ok(source.includes('api("workbench.query", { kind: "workspaces.status" })'))
  assert.ok(source.includes('setTimeout(check, 4000)'))
  assert.ok(source.includes('next !== signature'))
})

await test('本次参考只保留一个入口并区分智能判断、具体方法和原生一次', () => {
  assert.ok(source.includes("if(value.mode==='raw'||value.mode==='chat-only')return '通用对话';"))
  assert.ok(source.includes("if(value.mode==='recommend')return '智能判断';"))
  assert.ok(source.includes("if(value.mode==='raw'||value.mode==='chat-only')return '原生一次';"))
  assert.ok(source.includes('dsh 原生能力'))
  assert.ok(source.includes("会话类型由 dsh 预设决定"))
  assert.ok(!/裸的|裸聊|裸模式/.test(source))
  assert.ok(!/裸的|裸聊|裸模式/.test(modeGroupSource))
  const start = source.indexOf('var snapshot = JSON.parse(localStorage.getItem(routeKey) || "null")')
  const end = source.indexOf('\t}, []);', start)
  assert.ok(start > 0 && end > start)
  const restore = source.slice(start, end)
  assert.ok(restore.includes('kind: "roots.detail"'),
    'a saved task route must be validated before it is restored')
  assert.ok(restore.indexOf('kind: "roots.detail"') < restore.indexOf('setPage("task")'),
    'roots.detail must run before entering the saved task page')
  assert.ok(restore.includes('localStorage.removeItem(routeKey)'),
    'an invalid saved route must be cleared')
  assert.ok(restore.includes('已回到总览'),
    'an invalid saved route must explain the fallback in user-readable Chinese')
})

await test('长搜索占位文字和方法摘要卡保持足够内距', () => {
  assert.ok(css.includes('.saker-wb-v2 .saker-wb-toolbar .saker-wb-search{\n  height:34px;min-width:0;max-width:420px;flex:1 1 340px;'))
  assert.ok(css.includes('.saker-method-facts>div{\n  min-width:0;padding:14px 16px;'))
  assert.ok(css.includes('.saker-method-flowline li{\n  min-width:0;padding:12px 14px;'))
  assert.ok(css.includes('.saker-method-compact-head>.saker-settings-button{flex:0 0 auto;white-space:nowrap}'),
    'method action must stay on one line in narrow settings windows')
  assert.ok(css.includes('.dsh-chat-method-select{'))
  assert.ok(source.includes('className:\'dsh-chat-method-trigger\''))
  assert.ok(source.includes('className:\'dsh-chat-method-option\''))
  assert.ok(source.includes(".dsh-prompt-overlay{position:fixed!important;inset:0!important"))
  assert.ok(source.includes("React.createElement('dialog'"))
  assert.ok(source.includes('node.showModal()'))
  assert.ok(source.includes('.dsh-prompt-overlay::backdrop{'))
  assert.ok(source.includes('hideTrigger:true'))
  assert.ok(!source.includes("if(compactBlocked)compactStatusText+=' · 新建测试'"))
  assert.ok(css.includes('.saker-knowledge-row{'))
  assert.ok(source.includes('新增笔记'))
  assert.ok(!source.includes('项目资料工作区'))
})

await test('知识库按四类来源分别计数，空目录不继承本机旧索引', () => {
  assert.ok(source.includes('var matchedCountState = useState(null)'))
  assert.ok(source.includes('setMatchedCount(debounced ? Number(value.total || 0) : null)'))
  assert.ok(source.includes('var countsState = useState({ pack: 0, public: 0, project: 0, history: 0'))
  assert.ok(source.includes('[["pack", "随包资料"], ["history", "本机历史资料"], ["public", "公共导入"], ["project", "当前项目"]]'))
  assert.ok(!source.includes('builtinTotal > 0'))
  assert.ok(source.includes('bundleCount'))
  assert.ok(source.includes('" · 匹配 " + Number(matchedCount).toLocaleString() + " 篇"'))
  assert.ok(source.includes('function chooseTab(next)'))
  assert.ok(source.includes('setTab(next); setRows([]); setLoading(true); setOffset(0); setNextOffset(null); setMatchedCount(null);'))
  assert.ok(source.includes('knowledge.package-preview'))
})

await test('模块详情按输入、前置、对照、矩阵、证据、交接和安全边界分层', () => {
  for (const text of ['输入', '前置与能力', '正常对照', '测试矩阵', '证据与完成', '误报与安全边界', '知识需求', '交接', '本地试算']) {
    assert.ok(source.includes(`"${text}"`), `module detail must expose ${text}`)
  }
  assert.ok(source.includes("catalog.evaluate"))
  assert.ok(source.includes('"模块本地试算 JSON"'))
  assert.ok(source.includes('function runTrial()'))
  assert.ok(source.includes('saker-module-trial-result'))
  assert.ok(source.includes("catalog.case-save"))
  assert.ok(source.includes("catalog.case-list"))
  assert.ok(source.includes("catalog.case-get"))
  assert.ok(source.includes("catalog.case-delete"))
  assert.ok(source.includes('"已保存样例"'))
  assert.ok(source.includes('"保存样例"'))
  assert.ok(source.includes('"个人参数 JSON'))
  assert.ok(source.includes('moduleOwnerKey'))
  assert.ok(source.includes('function canRunLocal('))
  assert.ok(source.includes('"修订参数"'))
  assert.ok(source.includes('className: "saker-module-panel"'))
  assert.ok(source.includes('className: "saker-module-hero"'))
  assert.ok(css.includes('.saker-module-panel{'))
  assert.ok(css.includes('.saker-module-matrix>div{grid-template-columns:42px repeat(3,minmax(0,1fr));'))
})

await test('方法库标题、模块空字段回退和卡片状态使用具体信息', () => {
  assert.ok(source.includes('title:"Saker 方法库"'))
  assert.ok(source.includes('function sakerModuleMinimumInput(detail, inputs)'))
  assert.ok(source.includes('function sakerModuleDeliverable(detail, evidence)'))
  assert.ok(source.includes('"完成判据"'))
  assert.ok(source.includes('detail.deliverable || detail.outputSummary'))
  const deliverableStart = source.indexOf('function sakerModuleDeliverable')
  const deliverableEnd = source.indexOf('\n}', deliverableStart)
  assert.ok(deliverableStart > 0 && deliverableEnd > deliverableStart)
  assert.ok(!source.slice(deliverableStart, deliverableEnd).includes('evidence.completion'))
  assert.ok(source.includes('材料不足时保留 blocked'))
  assert.ok(source.includes('结果、原始材料、对象与身份、未确认条件'))
  assert.ok(source.includes('当前版本未登记结构化变体。完整说明仍是原定义'))
  assert.ok(source.includes('至少保存原始请求或命令、正常对照、对象与身份、时间和错误码'))
  assert.ok(source.includes('未登记固定误报项。至少核对缓存、软 404'))
  assert.ok(source.includes('未登记变体'))
  assert.ok(source.includes('可按需调用'))
  assert.ok(css.includes('@container (max-width:560px){\n  .saker-settings-reading .saker-method-blueprint{grid-template-columns:minmax(0,1fr)}'))
})

await test('模块与知识搜索保护输入法组合，失败重试和返回焦点不是空动作', () => {
  assert.ok(source.includes('composing.current || (event.nativeEvent && event.nativeEvent.isComposing)'))
  assert.ok(source.includes('document.querySelector(".saker-module-search input")?.focus()'))
  assert.ok(source.includes('detailQuery.error ? h(SakerQueryError, { state: detailQuery, label: "模块详情", onRetry: function () { setRetry'))
  assert.ok(source.includes('query.error ? h(SakerQueryError, { state: query, label: "模块目录", onRetry: function () { setRetry'))
  assert.ok(source.includes('workflowQuery.loading&&!workflowRows.length'))
  assert.ok(source.includes('workflowQuery.error?h(SakerQueryError,{state:workflowQuery,label:"流程",onRetry:props.onRefresh})'))
  assert.ok(source.includes('searchComposing.current || (event.nativeEvent && event.nativeEvent.isComposing)'))
  assert.ok(source.includes('setSearchDraft(null); setDebounced("")'))
  assert.ok(source.includes('var totalModules = Number((data.facetCounts && data.facetCounts.total)'))
  assert.ok(source.includes('"匹配 " + String(matchedModules) + " / 共 " + String(totalModules) + " 个"'))
})

await test('交付面板覆盖权限清除、重复下载、写入失败、截断和任务结束状态', () => {
  assert.ok(source.includes('handoffDownloadRef'))
  assert.ok(source.includes('if (!handoff || !handoff.data || !handoff.data.snapshot || busy || handoffDownloadRef.current) return'))
  assert.ok(source.includes('if (seq !== handoffSeqRef.current) return'))
  assert.ok(source.includes('报告包未保存：'))
  assert.ok(source.includes('读取权限已变化；旧预览已清空，请重新打开报告。'))
  assert.ok(source.includes('data.previewTruncated ? h("div"'))
  assert.ok(source.includes('预览只展示前 120,000 字符'))
  assert.ok(source.includes('"data-saker-action": "view-gaps"'))
  assert.ok(source.includes('"data-saker-action": "view-reviews"'))
  assert.ok(source.includes('本次测试已结束，没有待处理事项'))
  assert.ok(source.includes('未记录负责人'))
  assert.ok(source.includes('未记录人工依据复核'))
  assert.ok(source.includes('workModeSeq'))
  assert.ok(source.includes('if(selectionSeq!==workModeSeq.current)return'))
  assert.ok(source.includes('读取工具') || source.includes('工具清单'))
  assert.ok(source.includes('!rootId ? h("div"'))
  assert.ok(source.includes('项目导出预览'))
  assert.ok(source.includes('确认下载'))
  assert.ok(source.includes('取消导出'))
  assert.ok(source.includes("preview: true"))
})

await test('ChatSetup only loads per session and never observes the whole body for placeholder rewrites', () => {
  assert.ok(!source.includes('[props.sessionId, props.session]'),
    'a new session object must not retrigger the load effect on every render')
  assert.ok(!source.includes('observer.observe(document.body,{subtree:true,childList:true,characterData:true})'),
    'placeholder rewriting must not observe and mutate the entire body')
  assert.ok(source.includes('var retry=setTimeout(apply,500)'),
    'placeholder rewrite gets one bounded retry instead of an observer loop')
  assert.ok(source.includes('return function(){clearTimeout(retry);};'))
})

console.log(failed ? '\n' + failed + ' workbench home UI checks failed' : '\nworkbench home UI wiring passed')
process.exitCode = failed ? 1 : 0
