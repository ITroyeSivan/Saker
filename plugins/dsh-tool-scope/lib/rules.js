// 工具作用域规则表 —— 「把插件既有的运行时门禁，前移到可见性层」。
//
// 背景（2026-09-13 实测）：一轮模型请求 164KB 里 **工具定义占 67.8%**（101 个工具 111.5K），
// 其中宿主内置仅 29 个，**插件贡献 72 个**。而这些插件里有一部分**已经声明了模式门禁** ——
// 例如 webshell-mgr 的 `ALLOWED_MODES = ["pentest"]`：在 code-audit 模式下调用
// `webshell_*` 会被**硬拒绝**（`return { ok:false, error:'webshell 工具面仅限…' }`）。
// 也就是说：那些工具的声明在非适用模式下**纯占上下文、一丝用处都没有**。
//
// 参照 BreachWeave `pi-mcp-adapter` 的「单代理入口 + 元数据缓存 + 懒启动」思路，
// 落到 dsh 上最直接的形态不是再造一层代理，而是用**宿主原生的 `tools.restrict()`**
// （per-agent allow/deny 过滤，见 packages/core/tools/src/index.ts:1061）把这些工具的
// 可见性直接收掉。收益是确定的：模型看不到 = 不进请求体。
//
// 【纪律】既有插件门禁必须与源码保持一致；Pentest 另按产品交付边界收起后渗透、
// 内网和流程管理工具。每条规则标明依据并由 test/run.mjs 锁住。

/** 宿主内置的默认模式（Saker 三个 preset 之外的那个「标准」）。 */
export const DEFAULT_MODES = ['pentest', 'code-audit', 'ctf-solver']

// 同一 pentest preset 下还有「自由测试 / 案例测试」两种产品场景。它们不是
// 新 preset，不能用 mode 规则区分；由 redteam-results 提供服务在运行时给出场景。
export const PROJECT_ONLY_TOOLS = ['project_document', 'project_check', 'project_request', 'project_evidence']
export const FREE_ONLY_TOOLS = ['redteam_checks', 'redteam_execution', 'redteam_method', 'redteam_research']
export const COMPETITION_ONLY_TOOLS = ['competition_challenge', 'competition_answer', 'competition_execution', 'competition_knowledge']

// Model-facing bookkeeping is retired from the default catalog. The UI and
// host event observers persist facts; a model should spend calls on reading,
// executing and judging, not on calling a second bookkeeping tool.
export const MANAGEMENT_TOOLS = [
  'redteam_task', 'redteam_context', 'redteam_method', 'redteam_research',
  'redteam_finding_register', 'redteam_finding_update', 'redteam_finding_delete',
  'redteam_checks', 'redteam_delivery', 'project_check', 'project_evidence',
  'competition_challenge', 'competition_answer',
]

// These are not optional bookkeeping in the new practical loop: the request
// import/identity chain and the candidate finding entry are how a real task
// produces a reusable result. Hiding them from the free/pentest scene made
// the model invent tokens or stop at anonymous 401s.
export const FREE_MANAGEMENT_TOOLS = ['redteam_context', 'redteam_finding_register', 'redteam_finding_update']
// 比赛场景真正需要的台账入口：题面和候选答案必须由模型自己落库，
// 否则工作流只能写过程材料，competition_answers 里没有记录。
export const COMPETITION_MANAGEMENT_TOOLS = ['competition_challenge', 'competition_answer']
export const COMPETITION_REDUNDANT_TOOLS = [
  'subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code',
  'workflow', 'ralph', 'interrupt_agent', 'list_agents', 'list_subagent_models',
]

/**
 * 一条规则 = 「某组工具只能在某些模式下可见」。
 * @typedef {object} ToolScopeRule
 * @property {string} id - 稳定标识（设置项按键名）
 * @property {string} label - 中文名（UI 用）
 * @property {string[]} prefixes - 工具名前缀（命中即归本规则）
 * @property {string[]} modes - **可见**的模式白名单；不在此列的模式下这些工具被隐藏
 * @property {string} source - 依据（插件源码里的那行）
 * @property {string} note - 失效语义说明
 */
export const RULES = [
  {
    id: 'webshell',
    label: 'WebShell 工具面',
    prefixes: ['webshell_'],
    modes: ['pentest'],
    source: 'dsh-webshell-mgr/lib/index.js —— ALLOWED_MODES = ["pentest"]',
    note: '非 pentest 模式下调用被硬拒绝（返回错误，非降级），声明纯占上下文',
  },
  {
    id: 'ctf',
    label: 'CTF 解题工具面',
    prefixes: ['ctf_'],
    modes: ['ctf-solver'],
    source: 'dsh-redteam-results competition tools — only the ctf-solver preset mounts competition data and execution',
    note: '工具的准入「只在 ctf-solver 模式、且有工作目录时可用」',
  },
  {
    id: 'security',
    label: '安全作业工具面（成果/记忆/留痕）',
    prefixes: ['redteam_', 'campaign_', 'gates_', 'trace_', 'saker_method'],
    modes: ['pentest', 'code-audit'],
    source: 'dsh-redteam-results MODES / dsh-campaign-memory·dsh-trace-vault 的 MODE_IDS',
    note: '比赛模式使用独立的 competition_* 工具面；这些旧安全作业工具只在自由测试和代码审计中声明',
  },
  {
    id: 'component-research',
    label: '组件事实与公告适用性',
    prefixes: ['saker_component'],
    modes: ['pentest', 'code-audit'],
    source: 'dsh-redteam-results/component-research.js —— component facts only apply to testing and code audit',
    note: 'CTF 与标准模式不显示组件适用性工具，避免把解题会话当成组件审查',
  },
  {
    id: 'test-modules',
    label: '按需测试模块库',
    prefixes: ['saker_test_module'],
    modes: ['pentest', 'code-audit', 'ctf-solver'],
    source: 'dsh-redteam-results/test-module-registry.js —— module library applies to all security workflows',
    note: '模块是专家能力，不是新的 Host 运行时；标准模式不声明，避免无关上下文',
  },
  {
    id: 'internal-adapters',
    label: '本机导出与配置适配器',
    prefixes: ['seatbelt_posture', 'ad_export_ingest', 'js_deobfuscate', 'version_reproduce'],
    modes: ['pentest', 'code-audit'],
    source: 'dsh-scanner-tools/registry.js + ad-export.js —— local read-only posture and AD export parsers',
    note: '只用于安全任务的本地配置/导出解析；标准模式与 CTF 不显示，避免把宿主配置工具带进无关会话',
  },
  {
    id: 'method-orchestration',
    label: '旧方法编排工具面',
    prefixes: ['saker_method'],
    modes: [],
    source: 'dsh-method-stack 已退出产品安装；残留旧安装时也不应进入请求',
    note: '三个安全模式和标准模式都隐藏；旧用户正文只作迁移源保留',
  },
  {
    id: 'pentest-rce-focus',
    label: '渗透测试常用工具',
    prefixes: [
      'webshell_', 'attack_',
      'redteam_atlas_', 'redteam_chain_', 'redteam_coverage_',
      'campaign_', 'trace_',
      'crackmapexec_', 'netexec_', 'impacket_',
      'access_confirm', 'memshell_cli',
    ],
    modes: ['code-audit', 'ctf-solver'],
    source: 'preset/pentest/agent.patch.yml —— 按用户目标和范围推进，收起无关后渗透工具',
    note: '常规测试、Nday发现和0Day挖掘共享证据；按独立问题分派授权资产任务',
  },
  {
    id: 'managed-workers',
    label: '子代理数量与退出控制',
    prefixes: ['subagent', 'send_message', 'interrupt_agent', 'list_agents', 'list_subagent_models', 'workflow'],
    modes: ['code-audit', 'standard', ''],
    source: 'dsh-redteam-results/lib/site-workers.js —— saker_assist 原生创建、自动交回和资源释放',
    note: 'Pentest仅通过 saker_assist 使用程序管理的子任务，防止绕过数量限制或结束后保留活跃子代理',
  },
  {
    id: 'toolPack',
    label: '按需工具包入口',
    prefixes: ['tool_pack'],
    modes: ['pentest', 'ctf-solver'],
    source: 'dsh-tool-scope/lib/packs.js —— 工具包是三个安全预设的运行期能力',
    note: '仅防御旧 profile 残留的 WebShell 工具；当前产品不提供 WebShell 工具包或启用入口',
  },
  {
    id: 'saker-standard',
    label: 'Saker 插件工具面按模式隔离',
    prefixes: [
      'saker_', 'redteam_', 'campaign_', 'gates_', 'trace_', 'ctf_', 'competition_',
      'project_', 'webshell_', 'operation_', 'stage_gate', 'tool_pack', 'semgrep_scan',
      'mcp_search', 'mcp_call', 'mcp__',
      'asset_search', 'asset_search_batch', 'asset_candidate_search_batch', 'asset_ingest',
      'nuclei_scan', 'httpx_probe', 'ffuf_fuzz', 'tls_probe', 'ad_export_ingest',
      'js_deobfuscate', 'version_reproduce', 'oob_probe',
      'katana_crawl', 'afrog_scan', 'fscan_portscan', 'nmap_portscan', 'masscan_portscan',
      'subfinder_enum', 'gau_urls', 'whatweb_fingerprint', 'wafw00f_detect', 'dirsearch_dirs',
      'sqlmap_inject', 'nikto_scan', 'hydra_brute', 'impacket_suite', 'netexec_scan',
      'crackmapexec_scan', 'seatbelt_posture', 'prowler_cloud_audit', 'trivy_scan',
      'checkov_iac_scan', 'kube_hunter_scan', 'arjun_params', 'dalfox_xss',
      'volatility3_analyze', 'binwalk_analyze',
    ],
    modes: ['pentest', 'code-audit', 'ctf-solver'],
    source: 'dsh-saker / @dsh-external/* —— Saker 只是安全测试插件，标准对话不暴露其工具面',
    note: '标准对话与未知模式隐藏全部 Saker 插件工具；三个安全模式仍由各自既有规则决定可见性',
  },
]

/**
 * 算出「在当前模式下应当隐藏」的工具名。
 *
 * **为什么从 `known` 里筛而不是写死名字**：宿主的 `tools.restrict()` 对**未知工具名会抛错**
 * （见 index.ts:1080 `names unknown global tool`），它把「名字写错」当成配置错误而非静默忽略 ——
 * 这是好事，但要求我们只 deny **确实存在**的名字。所以每次都用实时工具清单来筛。
 *
 * @param {string} mode - 当前会话的模式（preset id）；空串 = 宿主默认预设
 * @param {readonly string[]} known - 当前已知的全局工具名
 * @param {readonly ToolScopeRule[]} rules - 生效的规则（已按开关过滤）
 * @returns {string[]} 应隐藏的工具名（去重、稳定排序）
 */
export function computeDeny(mode, known, rules) {
  const deny = new Set()
  for (const rule of rules) {
    if (rule.modes.includes(mode)) continue // 该模式下可见
    for (const name of known) {
      if (rule.exceptions?.includes(name) || rule.modeExceptions?.[mode]?.includes(name)) continue
      if (rule.prefixes.some((p) => name.startsWith(p))) deny.add(name)
    }
  }
  return [...deny].sort()
}

/** 按产品场景隐藏只属于另一场景的工具；未知/非 Saker 场景不静默按自由测试处理。 */
export function computeScenarioDeny(scenario, known, { knowledgeEnabled = false } = {}) {
  let hidden
  if (scenario === 'free' || scenario === 'pentest') hidden = [...PROJECT_ONLY_TOOLS, ...COMPETITION_ONLY_TOOLS,
    ...MANAGEMENT_TOOLS.filter(name => !FREE_MANAGEMENT_TOOLS.includes(name))]
  else if (scenario === 'cases' || scenario === 'project') hidden = [...FREE_ONLY_TOOLS, ...COMPETITION_ONLY_TOOLS, ...MANAGEMENT_TOOLS]
  else if (scenario === 'competition' || scenario === 'ctf-solver') {
    hidden = [...FREE_ONLY_TOOLS, ...PROJECT_ONLY_TOOLS,
      ...MANAGEMENT_TOOLS.filter(name => !COMPETITION_MANAGEMENT_TOOLS.includes(name)),
      ...COMPETITION_REDUNDANT_TOOLS,
      'competition_knowledge']
  } else return []
  return known.filter((name) => hidden.includes(name)).sort()
}

/**
 * 按规则表统计「若应用会省下多少」——给 UI/日志用的预估，不参与过滤。
 * @param {readonly string[]} known - 当前已知工具名
 * @param {readonly ToolScopeRule[]} rules - 规则
 * @returns {Map<string, string[]>} 规则 id -> 该规则命中的工具名
 */
export function matchByRule(known, rules) {
  const out = new Map()
  for (const rule of rules) {
    const hit = known.filter((n) => rule.prefixes.some((p) => n.startsWith(p)))
    if (hit.length) out.set(rule.id, hit.sort())
  }
  return out
}

/**
 * 过滤出启用中的规则。
 * @param {Record<string, unknown>} [toggles] - 规则 id -> 是否启用（缺省视为启用）
 * @returns {ToolScopeRule[]}
 */
export function enabledRules(toggles) {
  const t = toggles && typeof toggles === 'object' ? toggles : {}
  return RULES.filter((r) => t[r.id] !== false)
}
